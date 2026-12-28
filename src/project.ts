import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { parseConfig } from './core/config.ts';
import { Journal } from './core/journal.ts';
import { UserError, accountKey, errorText, type ServerConfig } from './core/types.ts';

export const CONFIG = '.vscode/rewind-deploy.json';

/** One workspace folder with its servers. */
export class Project {
  servers: ServerConfig[] = [];
  problem: string | undefined;
  readonly folder: vscode.WorkspaceFolder;
  private readonly context: vscode.ExtensionContext;
  constructor(folder: vscode.WorkspaceFolder, context: vscode.ExtensionContext) { this.folder = folder; this.context = context }

  get configPath(): string { return join(this.folder.uri.fsPath, CONFIG) }
  async load(): Promise<void> {
    this.problem = undefined;
    try { this.servers = parseConfig(await fs.readFile(this.configPath, 'utf8')) } catch (e) {
      this.servers = [];
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.problem = errorText(e);
    }
  }
  private get stateKey(): string { return `active:${this.folder.uri.toString()}` }
  get active(): ServerConfig | undefined {
    const name = this.context.workspaceState.get<string>(this.stateKey);
    return this.servers.find(s => s.name === name) ?? this.servers[0];
  }
  async activate(name: string): Promise<void> { await this.context.workspaceState.update(this.stateKey, name) }

  localRoot(server: ServerConfig): string { return join(this.folder.uri.fsPath, server.localPath ?? '.') }
  /** Path relative to the deployed folder, with forward slashes. Null when the file lies outside it. */
  rel(server: ServerConfig, file: string): string | null {
    const r = relative(this.localRoot(server), file);
    return r.startsWith('..') || isAbsolute(r) ? null : r.split(sep).join('/');
  }
}

export class Projects implements vscode.Disposable {
  private readonly all = new Map<string, Project>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly subs: vscode.Disposable[] = [];
  private readonly context: vscode.ExtensionContext;
  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    const w = vscode.workspace.createFileSystemWatcher('**/' + CONFIG), reload = () => void this.reload();
    this.subs.push(w, w.onDidChange(reload), w.onDidCreate(reload), w.onDidDelete(reload), vscode.workspace.onDidChangeWorkspaceFolders(reload), this.changed);
  }
  async reload(): Promise<void> {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
    for (const key of this.all.keys()) if (!folders.some(f => f.uri.toString() === key)) this.all.delete(key);
    await Promise.all(folders.map(async f => {
      const key = f.uri.toString(), p = this.all.get(key) ?? new Project(f, this.context);
      this.all.set(key, p);
      await p.load();
    }));
    await vscode.commands.executeCommand('setContext', 'rewindDeploy.configured', [...this.all.values()].some(p => p.servers.length > 0));
    this.changed.fire();
  }
  fire(): void { this.changed.fire() }
  of(uri: vscode.Uri | undefined): Project | undefined {
    const f = uri && vscode.workspace.getWorkspaceFolder(uri);
    return f && this.all.get(f.uri.toString());
  }
  get current(): Project | undefined {
    const list = [...this.all.values()];
    return this.of(vscode.window.activeTextEditor?.document.uri) ?? list.find(p => p.servers.length > 0) ?? list[0];
  }
  require(uri?: vscode.Uri): { project: Project; server: ServerConfig } {
    const project = uri ? this.of(uri) : this.current;
    if (!project) throw new UserError(uri ? 'This file does not belong to an open project.' : 'Open a project folder first.');
    if (project.problem) throw new UserError(project.problem);
    const server = project.active;
    if (!server) throw new UserError('No server is set up in this project yet.');
    return { project, server };
  }

  private readonly journals = new Map<string, Journal>();
  /** History follows the server folder, so it survives moving or renaming the project. */
  journal(server: ServerConfig): Journal {
    const id = createHash('sha256').update(`${accountKey(server)}${server.remotePath.replace(/\/+$/, '')}/`).digest('hex').slice(0, 24);
    let j = this.journals.get(id);
    if (!j) this.journals.set(id, (j = new Journal(join(this.context.globalStorageUri.fsPath, 'servers', id))));
    return j;
  }
  dispose(): void { vscode.Disposable.from(...this.subs).dispose() }
}
