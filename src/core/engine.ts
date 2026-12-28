import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { hash, type DeployRecord, type Header, type Journal, type JournalEntry, type Status } from './journal.ts';
import { safeRel } from './paths.ts';
import { Cancelled, UserError, errorText, type Stat, type Transport } from './types.ts';

export interface Op {
  rel: string;
  /** Null removes the file. */
  load: (() => Promise<Buffer>) | null;
  mode?: number;
  /** Content the target should have now. Undefined: no opinion, so no conflict check. */
  expected?: string | null;
}
export type ConflictChoice = 'overwrite' | 'skip' | 'cancel';
export interface Hooks {
  onConflict: (rels: string[]) => Promise<ConflictChoice>;
  /** Last stop before the first change. Backups are already complete. */
  beforeApply?: (changes: number) => Promise<void>;
  onProgress?: (done: number, total: number, rel: string, phase: 'check' | 'apply') => void;
  signal?: AbortSignal;
}
export interface Result {
  /** Undefined when there was nothing to change. */
  id?: string;
  status: Status;
  error?: string;
  changed: string[];
  unchanged: number;
  skipped: string[];
}

interface Planned { op: Op; path: string; stat: Stat | null; entry: Omit<JournalEntry, 'applied'> }

/**
 * Applies a set of changes in two phases. First every current file is copied to the journal,
 * and only when all copies are safe does the first change happen.
 */
export async function deploy(target: Transport, journal: Journal, head: Header, ops: readonly Op[], hooks: Hooks): Promise<Result> {
  const { signal } = hooks;
  for (const op of ops) safeRel(op.rel);
  const planned: Planned[] = [], conflicts = new Set<Planned>(), seen = new Map<string, string | null>();
  let unchanged = 0, checked = 0;

  await pool(ops, target.concurrency, signal, async op => {
    const path = await target.resolve(posix.join(head.root, op.rel));
    const { stat, data } = await readCurrent(target, path, op.rel);
    const before = data && hash(data), next = op.load && hash(await op.load());
    hooks.onProgress?.(++checked, ops.length, op.rel, 'check');
    if (before === next) { unchanged++; seen.set(op.rel, next); return }
    if (data) await journal.save(data);
    const entry: Planned['entry'] = { rel: op.rel, before, after: next };
    const mode = stat?.mode ?? op.mode;
    if (mode !== undefined) entry.mode = mode;
    const item = { op, path, stat, entry };
    planned.push(item);
    if (op.expected !== undefined && op.expected !== before) conflicts.add(item);
  });

  let skipped: string[] = [], work = planned;
  if (conflicts.size > 0) {
    const rels = [...conflicts].map(c => c.op.rel).sort();
    const choice = await hooks.onConflict(rels);
    if (choice === 'cancel') throw new Cancelled();
    if (choice === 'skip') { work = planned.filter(p => !conflicts.has(p)); skipped = rels }
  }
  if (work.length === 0) {
    if (head.side === 'remote') await journal.remember(seen);
    return { status: 'done', changed: [], unchanged, skipped };
  }
  // New content first, removals last, so that a page never points at a file that is already gone.
  work.sort((a, b) => Number(a.op.load === null) - Number(b.op.load === null) || a.op.rel.localeCompare(b.op.rel));
  await hooks.beforeApply?.(work.length);
  signal?.throwIfAborted();
  await target.ping(); // also drops cached listings

  const writer = await journal.begin(head, work.map(w => w.entry));
  const changed: string[] = [], folders = new Map<string, Promise<void>>();
  let status: Status = 'done', error: string | undefined;
  try {
    await pool(work, target.concurrency, signal, async (item, i) => {
      const { op, path, stat } = item;
      let after: string | null = null;
      try {
        const now = await target.check(path);
        if ((now?.size ?? -1) !== (stat?.size ?? -1)) throw new UserError('the file changed on the server a moment ago. Deploy again.');
        if (op.load) {
          const data = await op.load();
          after = hash(data);
          const dir = posix.dirname(path);
          if (!stat) {
            let ready = folders.get(dir);
            if (!ready) folders.set(dir, (ready = target.mkdirp(dir)));
            await ready;
          }
          await put(target, path, data, stat, item.entry.mode, item.entry.before ? () => journal.load(item.entry.before!) : null);
        } else await target.remove(path);
      } catch (e) {
        throw new UserError(`${op.rel}: ${errorText(e)}`, { cause: e });
      }
      await writer.applied(i, after);
      seen.set(op.rel, after);
      changed.push(op.rel);
      hooks.onProgress?.(changed.length, work.length, op.rel, 'apply');
    });
  } catch (e) {
    status = signal?.aborted ? 'cancelled' : 'failed';
    if (status === 'failed') error = errorText(e);
  }
  await writer.end(status, error);
  if (head.side === 'remote') await journal.remember(seen);
  const result: Result = { id: writer.id, status, changed: changed.sort(), unchanged, skipped };
  if (error) result.error = error;
  return result;
}

/** Changes that bring the target back to the state from before the given records. */
export function revertOps(journal: Journal, records: readonly DeployRecord[]): Op[] {
  const ops = new Map<string, Op>();
  for (const r of [...records].sort((a, b) => b.id.localeCompare(a.id))) { // newest first
    for (const e of r.entries) {
      const op: Op = ops.get(e.rel) ?? { rel: e.rel, load: null, expected: e.after };
      const { before } = e;
      op.load = before === null ? null : () => journal.load(before);
      if (e.mode !== undefined) op.mode = e.mode;
      ops.set(e.rel, op);
    }
  }
  return [...ops.values()];
}

async function readCurrent(target: Transport, path: string, rel: string): Promise<{ stat: Stat | null; data: Buffer | null }> {
  for (let attempt = 0; ; attempt++) {
    const stat = attempt === 0 ? await target.stat(path) : await target.check(path);
    if (!stat) return { stat, data: null };
    if (stat.type !== 'file') throw new UserError(`${rel}: there is a folder with this name on the other side.`);
    const data = await target.read(path);
    if (data.length === stat.size) return { stat, data };
    // Without a complete copy there would be nothing to go back to, so the deploy must not start.
    if (attempt === 2) throw new UserError(`${rel}: could not download a complete backup (${data.length} of ${stat.size} bytes). Nothing was changed.`);
  }
}

/** Uploads next to the target, checks the size and only then swaps the files. */
async function put(target: Transport, path: string, data: Buffer, old: Stat | null, mode: number | undefined, backup: (() => Promise<Buffer>) | null): Promise<void> {
  // The temporary name keeps the extension: a PHP file must never be served as plain text.
  const tmp = posix.join(posix.dirname(path), `.rwd-${randomBytes(8).toString('hex')}-${posix.basename(path)}`);
  const complete = async (p: string): Promise<Stat> => {
    const s = await target.check(p);
    if (s?.size !== data.length) throw new UserError(`only ${s?.size ?? 0} of ${data.length} bytes arrived`);
    return s;
  };
  let inPlace = false;
  try {
    await target.write(tmp, data, mode);
    const s = await complete(tmp);
    // Swapping would change the owner, and the web server could lose access to the file.
    if (old?.owner && s.owner && old.owner !== s.owner) inPlace = true;
    else await target.replace(tmp, path);
  } catch (e) {
    await target.remove(tmp).catch(() => {});
    // The folder may be read-only while the file itself can be changed.
    if (!old || !isPermission(e)) throw e;
    inPlace = true;
  }
  if (inPlace) {
    await target.remove(tmp).catch(() => {});
    try {
      await target.write(path, data);
      await complete(path);
    } catch (e) {
      if (backup) {
        try { await target.write(path, await backup()) } catch (e2) {
          throw new UserError(`${errorText(e)}. Restoring the previous version failed too (${errorText(e2)}). Use "Undo last deploy" when the connection is back.`);
        }
      }
      throw e;
    }
  } else await complete(path);
}

const isPermission = (e: unknown): boolean => [3, 550, 553, 'EACCES', 'EPERM'].includes((e as { code?: number | string }).code ?? '');

/** Runs jobs in parallel and stops starting new ones after the first error. */
async function pool<T>(items: readonly T[], size: number, signal: AbortSignal | undefined, job: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0, failed = false;
  const results = await Promise.allSettled(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { signal?.throwIfAborted(); await job(items[i]!, i) } catch (e) { failed = true; throw e }
    }
  }));
  const bad = results.find(r => r.status === 'rejected');
  if (bad) throw bad.reason;
}
