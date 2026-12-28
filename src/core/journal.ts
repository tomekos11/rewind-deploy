import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { writeFileAtomic } from './local.ts';
import { UserError } from './types.ts';

const zip = promisify(gzip), unzip = promisify(gunzip);
export const hash = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export type Kind = 'upload' | 'download' | 'git' | 'undo' | 'rollback' | 'rewind';
export type Status = 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface JournalEntry {
  rel: string;
  /** Content hash before the change. Null: the file did not exist. */
  before: string | null;
  /** Content hash after the change. Null: the file was removed. */
  after: string | null;
  mode?: number;
  applied: boolean;
}
export interface Header {
  kind: Kind;
  /** Which side was changed. */
  side: 'remote' | 'local';
  server: string;
  root: string;
  title: string;
  /** Commit that was deployed, and the subjects of the commits it contains. */
  commit?: string;
  notes?: string[];
  /** True when every change since the previous deploy was included. Only then the next one may start from `commit`. */
  complete?: boolean;
  /** Ids of the records this one reverts. */
  reverts?: string[];
}
export interface DeployRecord extends Header { id: string; time: number; status: Status; error?: string; entries: JournalEntry[] }

type Line =
  | ({ t: 'head'; v: 1; id: string; time: number } & Header)
  | { t: 'entry'; rel: string; before: string | null; after: string | null; mode?: number }
  | { t: 'applied'; i: number; after: string | null }
  | { t: 'end'; status: Status; error?: string };

export class RecordWriter {
  readonly id: string;
  private readonly file: string;
  private tail: Promise<void> = Promise.resolve();
  constructor(file: string, id: string) { this.file = file; this.id = id }
  private append(line: Line): Promise<void> {
    return (this.tail = this.tail.then(() => fs.appendFile(this.file, JSON.stringify(line) + '\n')));
  }
  applied(i: number, after: string | null): Promise<void> { return this.append({ t: 'applied', i, after }) }
  end(status: Status, error?: string): Promise<void> { return this.append(error ? { t: 'end', status, error } : { t: 'end', status }) }
}

/** History and backups of one server folder. Lives on the user's computer, outside the project. */
export class Journal {
  private readonly dir: string;
  private readonly cache = new Map<string, { size: number; record: DeployRecord }>();
  constructor(dir: string) { this.dir = dir }

  private blobPath(id: string): string {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new UserError('The history file is damaged.');
    return join(this.dir, 'blobs', id.slice(0, 2), id + '.gz');
  }
  async save(data: Buffer): Promise<string> {
    const id = hash(data), path = this.blobPath(id), now = new Date();
    // The fresh date protects a reused backup from a cleanup running in another window.
    try { await fs.utimes(path, now, now) } catch { await writeFileAtomic(path, await zip(data)) }
    return id;
  }
  async load(id: string): Promise<Buffer> {
    let data: Buffer;
    try { data = await unzip(await fs.readFile(this.blobPath(id))) } catch (e) {
      throw new UserError(`A backup is missing or damaged (${(e as Error).message}).`);
    }
    if (hash(data) !== id) throw new UserError('A backup is damaged: its content does not match its checksum.');
    return data;
  }

  async begin(head: Header, entries: Omit<JournalEntry, 'applied'>[]): Promise<RecordWriter> {
    const time = Date.now(), id = `${String(time).padStart(14, '0')}-${randomBytes(4).toString('hex')}`;
    const file = join(this.dir, 'records', id + '.jsonl');
    const lines: Line[] = [{ t: 'head', v: 1, id, time, ...head }, ...entries.map(e => ({ t: 'entry' as const, ...e }))];
    await writeFileAtomic(file, lines.map(l => JSON.stringify(l) + '\n').join(''));
    return new RecordWriter(file, id);
  }

  /** Newest first. */
  async records(): Promise<DeployRecord[]> {
    let names: string[];
    try { names = await fs.readdir(join(this.dir, 'records')) } catch { return [] }
    const out: DeployRecord[] = [];
    for (const name of names.filter(n => n.endsWith('.jsonl')).sort().reverse()) {
      const file = join(this.dir, 'records', name);
      try {
        const { size } = await fs.stat(file), cached = this.cache.get(name);
        const record = cached?.size === size ? cached.record : parse(await fs.readFile(file, 'utf8'));
        if (!record) continue;
        this.cache.set(name, { size, record });
        out.push(record);
      } catch { /* removed by a cleanup in another window */ }
    }
    return out;
  }

  /** Last content seen on the server, per file. A different content means that someone else changed it. */
  async known(): Promise<Map<string, string | null>> {
    try { return new Map(Object.entries(JSON.parse(await fs.readFile(join(this.dir, 'known.json'), 'utf8')) as Record<string, string | null>)) } catch { return new Map() }
  }
  async remember(changes: ReadonlyMap<string, string | null>): Promise<void> {
    if (changes.size === 0) return;
    const all = await this.known();
    for (const [rel, id] of changes) all.set(rel, id);
    await writeFileAtomic(join(this.dir, 'known.json'), JSON.stringify(Object.fromEntries(all)));
  }

  /** Drops old records and the backups that nothing refers to. The newest records always stay. */
  async prune(keepDays: number, keepAtLeast = 20): Promise<void> {
    const records = await this.records(), limit = Date.now() - keepDays * 86_400_000;
    const drop = records.filter((r, i) => i >= keepAtLeast && r.time < limit);
    for (const r of drop) { await fs.rm(join(this.dir, 'records', r.id + '.jsonl'), { force: true }); this.cache.delete(r.id + '.jsonl') }
    const used = new Set((await this.records()).flatMap(r => r.entries.map(e => e.before)));
    for (const sub of await fs.readdir(join(this.dir, 'blobs')).catch(() => [])) {
      for (const name of await fs.readdir(join(this.dir, 'blobs', sub))) {
        const file = join(this.dir, 'blobs', sub, name);
        // A recent backup may belong to a deploy that is just starting in another window.
        if (!used.has(name.slice(0, 64)) && (await fs.stat(file)).mtimeMs < Date.now() - 86_400_000) await fs.rm(file, { force: true });
      }
    }
  }
}

/** Ids of records whose effect was taken back. An undone undo brings the original back to life. */
export function revertedIds(records: readonly DeployRecord[]): Set<string> {
  const dead = new Set<string>();
  for (const r of [...records].sort((a, b) => b.id.localeCompare(a.id))) if (!dead.has(r.id)) for (const id of r.reverts ?? []) dead.add(id);
  return dead;
}
/** Commit the server is at, as far as the history can tell. */
export function deployedCommit(records: readonly DeployRecord[]): string | undefined {
  const dead = revertedIds(records);
  return records.find(r => r.side === 'remote' && r.status === 'done' && r.commit && r.complete && !dead.has(r.id))?.commit;
}

function parse(text: string): DeployRecord | null {
  let record: DeployRecord | null = null;
  for (const raw of text.split('\n')) {
    if (!raw) continue;
    let line: Line;
    try { line = JSON.parse(raw) as Line } catch { continue } // last line cut off by a crash
    if (line.t === 'head') {
      const { t: _t, v: _v, ...head } = line;
      record = { ...head, status: 'interrupted', entries: [] };
    } else if (!record) return null;
    else if (line.t === 'entry') { const { t: _t, ...e } = line; record.entries.push({ ...e, applied: false }) }
    else if (line.t === 'applied') { const e = record.entries[line.i]; if (e) { e.applied = true; e.after = line.after } }
    else { record.status = line.status; if (line.error) record.error = line.error }
  }
  return record;
}
