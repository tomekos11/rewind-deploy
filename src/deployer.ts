import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import * as vscode from 'vscode';
import type { Guard } from './api.ts';
import { deploy, revertOps, type Hooks, type Op, type Result } from './core/engine.ts';
import { Git, type GitChange } from './core/git.ts';
import { deployedCommit, hash, type DeployRecord, type Header, type Kind } from './core/journal.ts';
import { LocalTransport } from './core/local.ts';
import { createFilter, isSafeName, isTempName, joinRemote } from './core/paths.ts';
import { Cancelled, UserError, errorText, type ServerConfig, type Transport } from './core/types.ts';
import type { Project, Projects } from './project.ts';
import type { Sessions } from './sessions.ts';
import type { StatusBar } from './status.ts';

const MAX_BYTES = 200 * 1024 * 1024;
const plural = (n: number, word = 'file') => `${n} ${word}${n === 1 ? '' : 's'}`;

export class Deployer {
  readonly guards = new Set<Guard>();
  /** Makes sure that an installed add-on is awake, so that its guards cannot miss a deploy. */
  wakeAddOns: () => Promise<void> = async () => {};
  private readonly checkedRoots = new WeakMap<Transport, Set<string>>();
  private readonly pruned = new Set<string>();
  private readonly projects: Projects;
  private readonly sessions: Sessions;
  private readonly log: vscode.LogOutputChannel;
  private readonly status: StatusBar;
  constructor(projects: Projects, sessions: Sessions, log: vscode.LogOutputChannel, status: StatusBar) {
    this.projects = projects; this.sessions = sessions; this.log = log; this.status = status;
  }

  // ---------- sending ----------

  async upload(project: Project, server: ServerConfig, uris: readonly vscode.Uri[], onSave = false): Promise<Result | undefined> {
    for (const u of uris) await vscode.workspace.textDocuments.find(d => d.isDirty && d.uri.toString() === u.toString())?.save();
    const { files, blocked } = await this.collect(project, server, uris.map(u => u.fsPath));
    if (files.length === 0) {
      if (onSave) return undefined;
      const first = blocked[0];
      throw new UserError(!first ? 'There is nothing to upload here.' : first.why === 'always'
        ? `${first.rel} is never uploaded, because it can hold passwords or editor settings.`
        : `${first.rel} is on the "ignore" list of server "${server.name}".`);
    }
    if (files.length > 100) await confirm(`Upload ${plural(files.length)} to "${server.name}"?`, 'Files that are already the same on the server are skipped.', 'Upload');
    return this.send(server, { kind: 'upload', title: files.length === 1 ? files[0]! : plural(files.length) }, files.map(rel => this.localOp(project, server, rel)));
  }

  private localOp(project: Project, server: ServerConfig, rel: string): Op {
    return { rel, load: () => fs.readFile(join(project.localRoot(server), rel)) };
  }

  private async collect(project: Project, server: ServerConfig, paths: readonly string[]) {
    const filter = createFilter(server.ignore), files = new Set<string>(), blocked: { rel: string; why: string }[] = [];
    const visit = async (path: string, top: boolean): Promise<void> => {
      const rel = project.rel(server, path);
      if (rel === null) { if (top) throw new UserError(`This file lies outside "${server.localPath}", the folder deployed to "${server.name}".`); return }
      const s = await (top ? fs.stat(path) : fs.lstat(path)), why = rel && (filter(rel) ?? (s.isDirectory() ? filter(rel + '/') : null));
      if (why) { blocked.push({ rel, why }); return }
      if (s.isDirectory()) for (const name of await fs.readdir(path)) await visit(join(path, name), false);
      else if (s.isFile() && s.size > MAX_BYTES) { this.log.warn(`Skipped ${rel}: larger than 200 MB.`); blocked.push({ rel, why: 'size' }) }
      else if (s.isFile()) files.add(rel);
    };
    for (const p of paths) await visit(p, true);
    return { files: [...files].sort(), blocked };
  }

  async deployChanges(project: Project, server: ServerConfig): Promise<Result | undefined> {
    const git = new Git(project.localRoot(server), vscode.workspace.getConfiguration('git').get<string | null>('path') || 'git');
    if (!(await git.isRepo())) throw new UserError('This project is not in a Git repository. Upload files or folders from the Explorer instead.');
    const last = deployedCommit(await this.projects.journal(server).records());
    let base = last ? await git.commit(last) : null, from = 'since the last deploy';
    if (!base) {
      const head = await git.commit('HEAD');
      const picked = await vscode.window.showQuickPick([
        ...(head ? [{ label: '$(edit) Uncommitted changes', detail: 'Only the files changed since your last commit', id: head as string | null }] : []),
        { label: '$(files) All files of the repository', detail: 'Right for the first deploy to an empty server', id: null },
        ...(head ? (await git.recent()).map(c => ({ label: `$(git-commit) ${c.subject}`, description: c.when, detail: 'Everything changed after this commit', id: c.id as string | null })) : []),
      ], { title: `What is already on "${server.name}"?`, placeHolder: 'You choose this once. Later deploys continue from the last one.', matchOnDescription: true });
      if (!picked) throw new Cancelled();
      base = picked.id; from = picked.id === head ? 'not committed yet' : picked.id ? 'after the chosen commit' : 'in the repository';
    }
    const filter = createFilter(server.ignore), all = await git.changes(base), usable = all.filter(c => !filter(c.rel));
    if (usable.length === 0) { void vscode.window.showInformationMessage(`Nothing to deploy to "${server.name}": no changes ${from}.`); return undefined }
    const icon = { added: '$(diff-added)', changed: '$(diff-modified)', deleted: '$(diff-removed)' }, picks = usable.map(c => ({
      label: `${icon[c.status]} ${c.rel}`, description: c.status === 'deleted' ? 'will be removed from the server' : c.status === 'added' ? 'new' : '', picked: true, change: c,
    }));
    const chosen = await vscode.window.showQuickPick(picks, {
      canPickMany: true, title: `Deploy to "${server.name}": ${plural(usable.length)} ${from}${all.length > usable.length ? ` (${all.length - usable.length} ignored)` : ''}`,
      placeHolder: 'Uncheck what should stay as it is, then press Enter', ignoreFocusOut: true,
    });
    if (!chosen) throw new Cancelled();
    if (chosen.length === 0) return undefined;
    const head = await git.commit('HEAD'), extra: Partial<Header> = { complete: chosen.length === usable.length };
    if (head) { extra.commit = head; extra.notes = await git.subjects(base) }
    const toOp = ({ change }: { change: GitChange }): Op => (change.status === 'deleted' ? { rel: change.rel, load: null } : this.localOp(project, server, change.rel));
    return this.send(server, { kind: 'git', title: extra.notes?.[0] ?? plural(chosen.length), ...extra }, chosen.map(toOp));
  }

  private async checkRoot(t: Transport, server: ServerConfig): Promise<void> {
    let done = this.checkedRoots.get(t);
    if (!done) this.checkedRoots.set(t, (done = new Set()));
    if (done.has(server.remotePath)) return;
    if ((await t.stat(server.remotePath.replace(/(.)\/+$/, '$1')))?.type !== 'dir') throw new UserError(`The folder ${server.remotePath} does not exist on "${server.name}". Check "remotePath" in rewind-deploy.json.`);
    done.add(server.remotePath);
  }

  /** Every change on a server goes through here. */
  private async send(server: ServerConfig, head: Pick<Header, 'kind' | 'title'> & Partial<Header>, ops: Op[]): Promise<Result | undefined> {
    const journal = this.projects.journal(server), full: Header = { side: 'remote', server: server.name, root: server.remotePath, ...head };
    const guarded = head.kind === 'upload' || head.kind === 'git';
    if (guarded) await this.wakeAddOns();
    return this.track(server, ops.length, (hooks, say) => this.sessions.run(server, async t => {
      await this.checkRoot(t, server);
      const known = await journal.known();
      const baselines = new Map<Guard, unknown>();
      const result = await deploy(t, journal, full, ops.map(o => (o.expected === undefined && known.has(o.rel) ? { ...o, expected: known.get(o.rel)! } : o)), {
        ...hooks,
        onConflict: rels => this.askConflict(rels, `changed on "${server.name}" since you last synced`, 'Somebody else, or the site itself, has edited them. A backup of the server version is kept either way.'),
        beforeApply: async changes => {
          if (server.protected) await confirm(`Change ${plural(changes)} on "${server.name}"?`, 'This server is marked as protected.', 'Change');
          if (guarded) for (const g of this.guards) baselines.set(g, await g.before(server).catch(e => { this.log.warn(errorText(e)); return undefined }));
        },
      });
      if (guarded && result.status === 'done' && result.id) {
        for (const [g, before] of baselines) {
          say('Checking the site…');
          const verdict = await g.after(server, before).catch(e => { this.log.warn(errorText(e)); return undefined });
          if (!verdict) continue;
          say('Putting the previous files back…');
          const record = (await journal.records()).find(r => r.id === result.id)!;
          const back = await deploy(t, journal, { ...full, kind: 'rollback', title: `Rolled back: ${verdict.rollback}`, reverts: [record.id] }, revertOps(journal, [record]), { onConflict: async () => 'overwrite' });
          throw new UserError(back.status === 'done'
            ? `The site broke after this deploy (${verdict.rollback}), so the previous files are back on "${server.name}". Your local files are unchanged.`
            : `The site broke after this deploy (${verdict.rollback}) and going back failed: ${back.error}. Run "Undo Last Deploy".`);
        }
      }
      return result;
    }));
  }

  // ---------- going back ----------

  async undoLast(server: ServerConfig): Promise<Result | undefined> {
    const last = (await this.projects.journal(server).records()).find(r => r.entries.length > 0);
    if (!last) throw new UserError(`There is no deploy to undo on "${server.name}".`);
    const redo = last.kind === 'undo' || last.kind === 'rewind' || last.kind === 'rollback';
    const names = last.entries.slice(0, 8).map(e => `• ${e.rel}`).join('\n') + (last.entries.length > 8 ? `\n… and ${last.entries.length - 8} more` : '');
    await confirm(redo ? `Take back the last undo on "${server.name}"?` : last.side === 'local' ? 'Undo the last download to this computer?' : `Undo the last deploy to "${server.name}"?`, `${last.title}\n${new Date(last.time).toLocaleString()}\n\n${names}`, redo ? 'Redo' : 'Undo');
    return this.revert(server, [last], 'undo', `${redo ? 'Redo' : 'Undo'}: ${last.title}`);
  }

  async revert(server: ServerConfig, records: DeployRecord[], kind: Kind, title: string, onlyFile?: string): Promise<Result | undefined> {
    const journal = this.projects.journal(server), first = records[0];
    if (!first || records.some(r => r.side !== first.side)) throw new UserError('Nothing to restore.');
    const ops = revertOps(journal, records).filter(o => onlyFile === undefined || o.rel === onlyFile);
    const head: Pick<Header, 'kind' | 'title'> & Partial<Header> = { kind, title };
    if (onlyFile === undefined) head.reverts = records.map(r => r.id);
    if (first.side === 'remote') return this.send(server, head, ops);
    return this.track(server, ops.length, hooks => deploy(new LocalTransport(), journal, { side: 'local', server: server.name, root: first.root, ...head }, ops, { ...hooks, onConflict: r => this.askLocalConflict(r) }));
  }

  // ---------- receiving ----------

  async download(project: Project, server: ServerConfig, rel: string, isDir: boolean): Promise<Result | undefined> {
    const journal = this.projects.journal(server), filter = createFilter(server.ignore), hashes = new Map<string, string>();
    return this.track(server, 0, (hooks, say) => this.sessions.run(server, async t => {
      await this.checkRoot(t, server);
      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        hooks.signal?.throwIfAborted();
        for (const e of await t.list(joinRemote(server.remotePath, dir))) {
          const path = dir ? `${dir}/${e.name}` : e.name;
          if (!isSafeName(e.name)) { this.log.warn(`Skipped a file with an unusable name: ${JSON.stringify(path)}`); continue }
          if (isTempName(e.name) || filter(path) || (e.type === 'dir' && filter(path + '/'))) continue;
          if (e.type === 'dir') await walk(path);
          else if (e.type === 'other') this.log.warn(`Skipped ${path}: a link or a special file.`);
          else if (e.size > MAX_BYTES) this.log.warn(`Skipped ${path}: larger than 200 MB.`);
          else { files.push(path); say(`Found ${plural(files.length)}…`) }
        }
      };
      if (isDir) await walk(rel); else files.push(rel);
      if (files.length === 0) throw new UserError('There is nothing to download here.');
      const known = await journal.known(), ops: Op[] = files.map(f => ({
        rel: f, expected: known.get(f) ?? null,
        load: async () => {
          const have = hashes.get(f);
          if (have) return journal.load(have);
          const path = joinRemote(server.remotePath, f), data = await t.read(path), size = (await t.check(path))?.size;
          if (size !== data.length) throw new UserError(`${f}: only ${data.length} of ${size ?? 0} bytes arrived. No local file was changed.`);
          hashes.set(f, await journal.save(data));
          return data;
        },
      }));
      const target = new LocalTransport();
      const result = await deploy(target, journal, { kind: 'download', side: 'local', server: server.name, root: project.localRoot(server), title: `Download ${rel || 'everything'}` }, ops, { ...hooks, onConflict: r => this.askLocalConflict(r) });
      const skipped = new Set(result.skipped);
      if (result.status === 'done') await journal.remember(new Map([...hashes].filter(([f]) => !skipped.has(f))));
      return result;
    }));
  }

  async readRemote(server: ServerConfig, rel: string): Promise<Buffer | null> {
    return this.sessions.run(server, async t => {
      const path = joinRemote(server.remotePath, rel), s = await t.stat(path);
      return s?.type === 'file' ? t.read(path) : null;
    });
  }
  list(server: ServerConfig, rel: string) {
    return this.sessions.run(server, async t => { await this.checkRoot(t, server); return (await t.list(posix.join(server.remotePath, rel))).filter(e => !isTempName(e.name)) });
  }
  /** The user has seen this version in a comparison, so overwriting it later is a decision, not an accident. */
  async markSeen(server: ServerConfig, rel: string, data: Buffer | null): Promise<void> {
    await this.projects.journal(server).remember(new Map([[rel, data && hash(data)]]));
  }

  // ---------- shared ----------

  private askLocalConflict(rels: string[]) {
    return this.askConflict(rels, 'on this computer differ from the last synced version', 'Your local changes would be replaced. A backup is kept, and "Undo Last Deploy" brings them back.');
  }
  private async askConflict(rels: string[], what: string, detail: string): Promise<'overwrite' | 'skip' | 'cancel'> {
    const list = rels.slice(0, 10).map(r => `• ${r}`).join('\n') + (rels.length > 10 ? `\n… and ${rels.length - 10} more` : '');
    const answer = await vscode.window.showWarningMessage(`${plural(rels.length)} ${what}`, { modal: true, detail: `${list}\n\n${detail}` }, 'Overwrite', 'Skip These');
    return answer === 'Overwrite' ? 'overwrite' : answer ? 'skip' : 'cancel';
  }

  /** Shows progress, reports the outcome in the log and the status bar, and offers a way out of a half-finished deploy. */
  private async track(server: ServerConfig, size: number, job: (hooks: Pick<Hooks, 'signal' | 'onProgress'>, say: (text: string) => void) => Promise<Result>): Promise<Result | undefined> {
    const stop = new AbortController();
    this.status.busy(server.name);
    try {
      const result = await vscode.window.withProgress({ location: size === 1 ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification, title: server.name, cancellable: size !== 1 }, (progress, token) => {
        token.onCancellationRequested(() => stop.abort());
        return job({
          signal: stop.signal,
          onProgress: (n, total, rel, phase) => {
            this.status.busy(`${server.name} ${n}/${total}`);
            progress.report({ message: `${phase === 'check' ? 'Backing up' : 'Changing'} ${n} of ${total}: ${rel}` });
          },
        }, message => progress.report({ message }));
      });
      for (const f of result.changed) this.log.info(`${server.name}: ${f}`);
      this.log.info(`${server.name}: ${result.status}, ${plural(result.changed.length)} changed, ${result.unchanged} already up to date, ${result.skipped.length} skipped`);
      if (result.status !== 'done') {
        const partial = result.changed.length > 0 ? ` ${plural(result.changed.length)} had already been changed.` : ' Nothing was changed.';
        throw Object.assign(new UserError((result.status === 'cancelled' ? 'Stopped.' : `Failed: ${result.error}.`) + partial), { partial: result.changed.length > 0 ? server : undefined });
      }
      this.status.done(server.name, result.changed.length);
      const journal = this.projects.journal(server);
      if (!this.pruned.has(server.name)) {
        this.pruned.add(server.name);
        void journal.prune(vscode.workspace.getConfiguration('rewindDeploy').get<number>('keepHistoryDays', 90)).catch(e => this.log.warn(errorText(e)));
      }
      return result;
    } catch (e) {
      if (e instanceof Cancelled || stop.signal.aborted && !(e instanceof UserError)) this.status.idle();
      else { this.status.failed(errorText(e)); this.log.error(`${server.name}: ${errorText(e)}`) }
      throw stop.signal.aborted && !(e instanceof UserError) ? new Cancelled() : e;
    } finally { this.projects.fire() }
  }
}

export async function confirm(message: string, detail: string, yes: string): Promise<void> {
  if ((await vscode.window.showWarningMessage(message, { modal: true, detail }, yes)) !== yes) throw new Cancelled();
}
