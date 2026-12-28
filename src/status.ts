import * as vscode from 'vscode';
import type { Projects } from './project.ts';

/** Always says what happened to the last file. A failure stays visible until the next success. */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('rewindDeploy.status', vscode.StatusBarAlignment.Left, 10);
  private timer: NodeJS.Timeout | undefined;
  private stuck = false;
  private readonly projects: Projects;
  constructor(projects: Projects) {
    this.projects = projects;
    this.item.name = 'Rewind Deploy';
    this.item.command = 'rewindDeploy.menu';
  }
  private set(text: string, tooltip: string, error = false): void {
    clearTimeout(this.timer);
    this.item.text = text; this.item.tooltip = tooltip;
    this.item.backgroundColor = error ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.item.show();
  }
  refresh(): void { if (!this.stuck && !this.item.text.includes('~spin') && !this.item.text.startsWith('$(check)')) this.idle() }
  idle(): void {
    this.stuck = false;
    const p = this.projects.current, s = p?.active;
    if (!s && !p?.problem) { this.item.text = ''; this.item.hide(); return }
    if (!s) return this.set('$(warning) Rewind Deploy', p!.problem!, true);
    this.set(`$(history) ${s.name}${s.protected ? ' $(lock)' : s.uploadOnSave ? ' $(cloud-upload)' : ''}`, `Rewind Deploy: ${s.username}@${s.host}${s.uploadOnSave && !s.protected ? '\nUploads on save' : ''}`);
  }
  busy(text: string): void { this.stuck = false; this.set(`$(sync~spin) ${text}`, 'Rewind Deploy is working') }
  done(server: string, changed: number): void {
    this.stuck = false;
    this.set(`$(check) ${server}: ${changed === 0 ? 'up to date' : changed + ' sent'}`, 'Rewind Deploy: finished');
    this.timer = setTimeout(() => this.idle(), 4000);
  }
  failed(message: string): void { this.set('$(error) Deploy failed', message, true); this.stuck = true }
  dispose(): void { clearTimeout(this.timer); this.item.dispose() }
}
