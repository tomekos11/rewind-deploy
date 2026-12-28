import { basename, posix } from 'node:path';
import * as vscode from 'vscode';
import type { HistoryItem } from './api.ts';
import type { Kind } from './core/journal.ts';
import { revertedIds } from './core/journal.ts';
import { joinRemote } from './core/paths.ts';
import type { ServerConfig } from './core/types.ts';
import type { Deployer } from './deployer.ts';
import type { Projects } from './project.ts';

const ICON: Record<Kind, string> = { upload: 'cloud-upload', download: 'cloud-download', git: 'git-commit', undo: 'discard', rollback: 'shield', rewind: 'history' };

export function ago(time: number, now = Date.now()): string {
  const s = Math.max(0, (now - time) / 1000), rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]] as const) if (s >= size) return rtf.format(-Math.floor(s / size), unit);
  return 'just now';
}

export class HistoryView implements vscode.TreeDataProvider<HistoryItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private dead = new Set<string>();
  private readonly projects: Projects;
  constructor(projects: Projects) { this.projects = projects; projects.onDidChange(() => this.changed.fire()) }
  async getChildren(parent?: HistoryItem): Promise<HistoryItem[]> {
    if (parent) return parent.record.entries.map(e => ({ server: parent.server, record: parent.record, rel: e.rel }));
    const server = this.projects.current?.active;
    if (!server) return [];
    const records = (await this.projects.journal(server).records()).filter(r => r.entries.length > 0);
    this.dead = revertedIds(records);
    return records.slice(0, 300).map(record => ({ server, record }));
  }
  getTreeItem({ server, record, rel }: HistoryItem): vscode.TreeItem {
    if (rel !== undefined) {
      const e = record.entries.find(x => x.rel === rel)!, item = new vscode.TreeItem(basename(rel));
      const what = !e.applied ? 'not changed' : e.before === null ? 'added' : e.after === null ? 'removed' : '';
      item.description = [posix.dirname(rel) === '.' ? '' : posix.dirname(rel), what].filter(Boolean).join(' · ');
      item.iconPath = new vscode.ThemeIcon(e.before === null ? 'diff-added' : e.after === null ? 'diff-removed' : 'diff-modified');
      item.contextValue = record.side === 'remote' && e.applied ? 'file' : 'localFile';
      item.tooltip = 'Compare the version from before this deploy with your current file';
      item.command = { command: 'rewindDeploy.openBefore', title: 'Compare', arguments: [{ server, record, rel } satisfies HistoryItem] };
      return item;
    }
    const undone = this.dead.has(record.id), item = new vscode.TreeItem(record.title, vscode.TreeItemCollapsibleState.Collapsed);
    const bad = record.status !== 'done' ? record.status : '';
    item.id = record.id;
    item.description = [ago(record.time), `${record.entries.length} ${record.entries.length === 1 ? 'file' : 'files'}`, bad, undone ? 'undone' : ''].filter(Boolean).join(' · ');
    item.iconPath = bad ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground')) : new vscode.ThemeIcon(ICON[record.kind], undone ? new vscode.ThemeColor('disabledForeground') : undefined);
    item.contextValue = record.side === 'remote' ? 'deploy' : 'download';
    const tip = new vscode.MarkdownString();
    tip.appendText([record.title, new Date(record.time).toLocaleString(), record.error ?? '', ...(record.notes ?? []).map(n => '– ' + n)].filter(Boolean).join('\n'));
    item.tooltip = tip;
    return item;
  }
}

export interface RemoteItem { server: ServerConfig; rel: string; dir: boolean }
export class RemoteView implements vscode.TreeDataProvider<RemoteItem> {
  private readonly changed = new vscode.EventEmitter<RemoteItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly projects: Projects;
  private readonly deployer: Deployer;
  /** The first connection is always the user's decision, so the view starts disconnected. */
  private open = false;
  private last: string | undefined;
  constructor(projects: Projects, deployer: Deployer) {
    this.projects = projects; this.deployer = deployer;
    projects.onDidChange(() => {
      const now = JSON.stringify(projects.current?.active ?? null);
      if (now !== this.last) { this.last = now; this.setOpen(false) }
    });
  }
  private setOpen(open: boolean): void {
    this.open = open;
    void vscode.commands.executeCommand('setContext', 'rewindDeploy.connected', open);
    this.changed.fire(undefined);
  }
  refresh(): void { this.setOpen(true) }
  async getChildren(parent?: RemoteItem): Promise<RemoteItem[]> {
    const server = parent?.server ?? this.projects.current?.active;
    if (!server || !this.open) return [];
    try {
      const entries = await this.deployer.list(server, parent?.rel ?? '');
      return entries.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name))
        .map(e => ({ server, rel: parent?.rel ? `${parent.rel}/${e.name}` : e.name, dir: e.type === 'dir' }));
    } catch (e) { if (!parent) this.setOpen(false); throw e }
  }
  getTreeItem(i: RemoteItem): vscode.TreeItem {
    const item = new vscode.TreeItem(vscode.Uri.from({ scheme: 'rewind-tree', path: joinRemote('/', i.rel) }), i.dir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.contextValue = i.dir ? 'remoteDir' : 'remoteFile';
    item.iconPath = i.dir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    if (!i.dir) item.command = { command: 'rewindDeploy.compareRemote', title: 'Compare', arguments: [i] };
    return item;
  }
}

/** Read-only documents with server versions and backups, used in comparisons. */
export class Snapshots implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'rewind-snapshot';
  private readonly texts = new Map<string, string>();
  private next = 0;
  add(rel: string, data: Buffer | null): vscode.Uri {
    const id = String(this.next++);
    this.texts.set(id, data?.includes(0) ? `(binary file, ${data.length} bytes)` : (data?.toString('utf8') ?? ''));
    if (this.texts.size > 60) this.texts.delete(this.texts.keys().next().value!);
    return vscode.Uri.from({ scheme: Snapshots.scheme, path: '/' + rel, query: id });
  }
  provideTextDocumentContent(uri: vscode.Uri): string { return this.texts.get(uri.query) ?? '(this version is no longer loaded, open the comparison again)' }
}
