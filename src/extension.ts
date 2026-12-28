import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { HistoryItem, RewindApi } from './api.ts';
import { createFilter } from './core/paths.ts';
import { Cancelled, UserError, errorText, type ServerConfig } from './core/types.ts';
import { Deployer } from './deployer.ts';
import { CONFIG, Projects } from './project.ts';
import { Sessions } from './sessions.ts';
import { addServer, importOld, updateServer } from './setup.ts';
import { StatusBar } from './status.ts';
import { HistoryView, RemoteView, Snapshots, type RemoteItem } from './views.ts';

/** Filled in by the build. */
declare const SELLER: { checkout: string };

export async function activate(context: vscode.ExtensionContext): Promise<RewindApi> {
  const log = vscode.window.createOutputChannel('Rewind Deploy', { log: true });
  const projects = new Projects(context), status = new StatusBar(projects), sessions = new Sessions(context, log);
  const deployer = new Deployer(projects, sessions, log, status);
  const history = new HistoryView(projects), remote = new RemoteView(projects, deployer), snapshots = new Snapshots();

  deployer.wakeAddOns = async () => {
    try { await vscode.extensions.getExtension(`${context.extension.id}-pro`)?.activate() } catch (e) { log.warn(`Rewind Deploy Pro did not start: ${errorText(e)}`) }
  };

  const report = async (e: unknown): Promise<void> => {
    if (e instanceof Cancelled || (e as Error)?.name === 'Canceled') return;
    if (!(e instanceof UserError)) log.error(e instanceof Error ? e : String(e));
    const partial = (e as { partial?: ServerConfig }).partial;
    const answer = await vscode.window.showErrorMessage(errorText(e), ...(partial ? ['Undo This Deploy'] : []), 'Show Log');
    if (answer === 'Show Log') log.show();
    else if (answer && partial) await deployer.undoLast(partial).catch(report);
  };
  const command = (id: string, run: (...args: never[]) => unknown) =>
    vscode.commands.registerCommand(`rewindDeploy.${id}`, async (...args: unknown[]) => { try { await run(...(args as never[])) } catch (e) { void report(e) } });
  const targets = (uri?: vscode.Uri, all?: vscode.Uri[]): vscode.Uri[] => {
    const list = all?.length ? all : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
    const files = list.filter(u => u.scheme === 'file');
    if (files.length === 0) throw new UserError('Open a file first, or right-click one in the Explorer.');
    return files;
  };
  const compare = async (server: ServerConfig, local: vscode.Uri, rel: string) => {
    const data = await deployer.readRemote(server, rel);
    if (!data) { void vscode.window.showInformationMessage(`${rel} does not exist on "${server.name}".`); return }
    await deployer.markSeen(server, rel, data);
    const left = snapshots.add(rel, data);
    if (existsSync(local.fsPath)) await vscode.commands.executeCommand('vscode.diff', left, local, `${rel} (${server.name} ↔ local)`);
    else await vscode.window.showTextDocument(left);
  };

  context.subscriptions.push(
    log, projects, status, sessions,
    vscode.window.createTreeView('rewindDeploy.history', { treeDataProvider: history, showCollapseAll: true }),
    vscode.window.createTreeView('rewindDeploy.remote', { treeDataProvider: remote, showCollapseAll: true }),
    vscode.workspace.registerTextDocumentContentProvider(Snapshots.scheme, snapshots),
    projects.onDidChange(() => status.refresh()),
    vscode.window.onDidChangeActiveTextEditor(() => { if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) projects.fire() }),

    vscode.workspace.onDidSaveTextDocument(doc => {
      const project = projects.of(doc.uri), server = project?.active;
      if (!project || !server?.uploadOnSave || server.protected) return;
      const rel = project.rel(server, doc.uri.fsPath);
      if (rel && !createFilter(server.ignore)(rel)) void deployer.upload(project, server, [doc.uri], true).catch(report);
    }),

    command('setup', async () => {
      const project = projects.current;
      if (!project) throw new UserError('Open a project folder first.');
      await addServer(project, sessions);
      projects.fire();
    }),
    command('importSftp', async () => {
      const project = projects.current;
      if (!project) throw new UserError('Open a project folder first.');
      await importOld(project, sessions, log);
      projects.fire();
    }),
    command('openConfig', async () => {
      const project = projects.current;
      if (!project || !existsSync(project.configPath)) return vscode.commands.executeCommand('rewindDeploy.setup');
      await vscode.window.showTextDocument(vscode.Uri.file(project.configPath));
    }),
    command('switchServer', async () => {
      const { project, server } = projects.require();
      const pick = await vscode.window.showQuickPick(project.servers.map(s => ({ label: s.name, description: `${s.username}@${s.host}${s.remotePath}${s === server ? ' (current)' : ''}` })), { title: 'Deploy to' });
      if (pick) { await project.activate(pick.label); projects.fire(); status.idle() }
    }),
    command('upload', async (uri?: vscode.Uri, all?: vscode.Uri[]) => {
      const uris = targets(uri, all), { project, server } = projects.require(uris[0]);
      await deployer.upload(project, server, uris);
    }),
    command('uploadScm', async (...states: vscode.SourceControlResourceState[]) => {
      const uris = targets(undefined, states.flat().map(s => s.resourceUri)).filter(u => existsSync(u.fsPath));
      if (uris.length === 0) throw new UserError('Deleted files are removed from the server with "Deploy Git Changes".');
      const { project, server } = projects.require(uris[0]);
      await deployer.upload(project, server, uris);
    }),
    command('download', async (uri?: vscode.Uri) => {
      const target = targets(uri)[0]!, { project, server } = projects.require(target), rel = project.rel(server, target.fsPath);
      if (rel === null) throw new UserError('This file lies outside the deployed folder.');
      const isDir = existsSync(target.fsPath) && (await vscode.workspace.fs.stat(target)).type === vscode.FileType.Directory;
      await deployer.download(project, server, rel, isDir);
    }),
    command('downloadRemote', async (i: RemoteItem) => {
      const { project } = projects.require();
      await deployer.download(project, i.server, i.rel, i.dir);
    }),
    command('downloadAll', async () => { const { project, server } = projects.require(); await deployer.download(project, server, '', true) }),
    command('compare', async (uri?: vscode.Uri) => {
      const target = targets(uri)[0]!, { project, server } = projects.require(target), rel = project.rel(server, target.fsPath);
      if (!rel) throw new UserError('This file lies outside the deployed folder.');
      await compare(server, target, rel);
    }),
    command('compareRemote', async (i: RemoteItem) => {
      const { project } = projects.require();
      await compare(i.server, vscode.Uri.file(join(project.localRoot(i.server), i.rel)), i.rel);
    }),
    command('refreshRemote', () => remote.refresh()),
    command('deployChanges', async () => { const { project, server } = projects.require(); await deployer.deployChanges(project, server) }),
    command('undoLast', async () => {
      const { server } = projects.require(), r = await deployer.undoLast(server);
      if (r?.status === 'done') void vscode.window.showInformationMessage(`Done. ${r.changed.length} ${r.changed.length === 1 ? 'file is' : 'files are'} back to the previous version.`);
    }),
    command('openBefore', async ({ server, record, rel }: HistoryItem) => {
      const entry = record.entries.find(e => e.rel === rel);
      if (!entry || rel === undefined) return;
      const left = snapshots.add(rel, entry.before === null ? null : await projects.journal(server).load(entry.before));
      const project = projects.current, local = project && join(project.localRoot(server), rel);
      const right = local && existsSync(local) ? vscode.Uri.file(local) : snapshots.add(rel, null);
      await vscode.commands.executeCommand('vscode.diff', left, right, `${rel} (before ${new Date(record.time).toLocaleString()} ↔ local now)`);
    }),
    command('forgetPassword', async () => {
      const { server } = projects.require();
      await sessions.forget(server);
      void vscode.window.showInformationMessage(`The saved password for "${server.name}" was removed.`);
    }),
    command('showLog', () => log.show()),
    command('menu', async () => {
      if (!projects.current?.active) return vscode.commands.executeCommand('rewindDeploy.openConfig');
      const { server } = projects.require(), pro = vscode.extensions.getExtension(`${context.extension.id}-pro`);
      const pick = await vscode.window.showQuickPick([
        { label: '$(git-commit) Deploy Git changes…', command: 'rewindDeploy.deployChanges' },
        { label: '$(cloud-upload) Upload current file', command: 'rewindDeploy.upload' },
        { label: '$(diff) Compare current file with server', command: 'rewindDeploy.compare' },
        { label: '$(discard) Undo last deploy…', command: 'rewindDeploy.undoLast' },
        { label: '$(server) Switch server…', command: 'rewindDeploy.switchServer' },
        { label: '$(add) Add server…', command: 'rewindDeploy.setup' },
        { label: '$(settings-gear) Open settings file', command: 'rewindDeploy.openConfig' },
        { label: '$(output) Show log', command: 'rewindDeploy.showLog' },
        ...(pro ? [] : [{ label: '$(history) Rewind to any deploy, automatic rollback…', description: 'Pro', command: 'rewindDeploy.aboutPro' }]),
      ], { title: `Rewind Deploy: ${server.name}` });
      if (pick) await vscode.commands.executeCommand(pick.command);
    }),
    command('aboutPro', () => vscode.env.openExternal(vscode.Uri.parse(SELLER.checkout))),
  );

  await projects.reload();
  void offerImport(context, projects);

  return {
    version: 1,
    servers: () => { const p = projects.current, a = p?.active; return p && a ? [a, ...p.servers.filter(s => s !== a)] : [] },
    records: s => projects.journal(s).records(),
    backup: (s, id) => projects.journal(s).load(id),
    revert: (s, records, kind, title, onlyFile) => deployer.revert(s, records, kind, title, onlyFile),
    updateServer: async (name, patch) => { await updateServer(projects.require().project, name, patch); projects.fire() },
    registerGuard: g => { deployer.guards.add(g); return new vscode.Disposable(() => deployer.guards.delete(g)) },
    onDidChange: projects.onDidChange,
  };
}

/** Shown once per project, and only when there is something to take over. */
async function offerImport(context: vscode.ExtensionContext, projects: Projects): Promise<void> {
  const p = projects.current;
  if (!p || existsSync(join(p.folder.uri.fsPath, CONFIG)) || !existsSync(join(p.folder.uri.fsPath, '.vscode', 'sftp.json')) || context.workspaceState.get('importOffered')) return;
  await context.workspaceState.update('importOffered', true);
  const a = await vscode.window.showInformationMessage('This project has an sftp.json file. Import its servers and move the passwords to the system keychain?', 'Import', "Don't Show Again");
  if (a === 'Import') await vscode.commands.executeCommand('rewindDeploy.importSftp');
}

export function deactivate(): void {}
