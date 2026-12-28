import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import * as vscode from 'vscode';
import { importSftpJson, parseConfig, stripPasswords } from './core/config.ts';
import { writeFileAtomic } from './core/local.ts';
import { DEFAULT_IGNORE } from './core/paths.ts';
import { Cancelled, UserError, defaultPort, type Protocol, type ServerConfig } from './core/types.ts';
import type { Project } from './project.ts';
import type { Sessions } from './sessions.ts';

async function ask(options: vscode.InputBoxOptions): Promise<string> {
  const v = await vscode.window.showInputBox({ ignoreFocusOut: true, ...options });
  if (v === undefined) throw new Cancelled();
  return v.trim();
}
const required = (v: string) => (v.trim() ? undefined : 'This field is required');

async function save(project: Project, added: ServerConfig[]): Promise<void> {
  if (project.problem) throw new UserError(project.problem);
  const raw = await fs.readFile(project.configPath, 'utf8').catch(() => '{"servers":[]}');
  const doc = { servers: [...parseConfig(raw), ...added] };
  await writeFileAtomic(project.configPath, JSON.stringify(doc, null, 2) + '\n');
  await project.load();
}

export async function updateServer(project: Project, name: string, patch: Partial<ServerConfig>): Promise<void> {
  if (project.problem) throw new UserError(project.problem);
  const servers = parseConfig(await fs.readFile(project.configPath, 'utf8')).map(s => (s.name === name ? { ...s, ...patch } : s));
  await writeFileAtomic(project.configPath, JSON.stringify({ servers }, null, 2) + '\n');
  await project.load();
}

/** Asks only for what is needed to connect, then lets the user point at the folder on the server. */
export async function addServer(project: Project, sessions: Sessions): Promise<void> {
  const title = 'New server';
  const protocol = await vscode.window.showQuickPick([
    { label: 'SFTP', description: 'recommended, needs SSH access', id: 'sftp' as Protocol },
    { label: 'FTPS', description: 'encrypted FTP, most shared hosting', id: 'ftps' as Protocol },
    { label: 'FTP', description: 'not encrypted, the password can be intercepted', id: 'ftp' as Protocol },
  ], { title, placeHolder: 'How do you connect? Your hosting panel lists it under FTP or SSH accounts.', ignoreFocusOut: true });
  if (!protocol) throw new Cancelled();
  const address = (await ask({ title, prompt: 'Server address', placeHolder: 'example.com or example.com:2222', validateInput: v => (/^[^\s/@]+$/.test(v.trim()) ? undefined : 'Only the address, without ftp:// and without a folder') }));
  const port = /^[^:]+:(\d+)$/.exec(address)?.[1], host = port ? address.slice(0, address.lastIndexOf(':')) : address;
  const username = await ask({ title, prompt: 'User name', validateInput: required });
  const server: ServerConfig = { name: host, protocol: protocol.id, host, username, remotePath: '/' };
  if (port && Number(port) !== defaultPort(protocol.id)) server.port = Number(port);
  if (protocol.id === 'sftp') {
    const auth = await vscode.window.showQuickPick([
      { label: 'Password', id: 'password' as const }, { label: 'Private key file', id: 'key' as const }, { label: 'SSH agent', description: '1Password, Pageant, ssh-agent', id: 'agent' as const },
    ], { title, placeHolder: 'How do you log in?', ignoreFocusOut: true });
    if (!auth) throw new Cancelled();
    server.auth = auth.id;
    if (auth.id === 'key') {
      const file = (await vscode.window.showOpenDialog({ title: 'Private key', defaultUri: vscode.Uri.file(join(homedir(), '.ssh')), openLabel: 'Use This Key' }))?.[0];
      if (!file) throw new Cancelled();
      server.privateKeyPath = file.fsPath;
    }
  }
  server.remotePath = await chooseFolder(server, sessions);
  const taken = new Set(project.servers.map(s => s.name));
  server.name = await ask({ title, prompt: 'Name of this server', value: taken.size === 0 ? 'production' : host, validateInput: v => required(v) ?? (taken.has(v.trim()) ? 'This name is already used' : undefined) });
  const mode = await vscode.window.showQuickPick([
    { label: 'Only when I say so', description: 'recommended for live sites', id: 'manual' },
    { label: 'Every time I save a file', description: 'handy for a test server', id: 'save' },
    { label: 'Only when I say so, and always ask first', description: 'protected', id: 'protected' },
  ], { title, placeHolder: 'When should files be uploaded?', ignoreFocusOut: true });
  if (!mode) throw new Cancelled();
  if (mode.id === 'save') server.uploadOnSave = true;
  if (mode.id === 'protected') server.protected = true;
  server.ignore = [...DEFAULT_IGNORE];
  await save(project, [server]);
  await project.activate(server.name);
  void vscode.window.showInformationMessage(`"${server.name}" is ready. Right-click a file and choose Rewind Deploy, or deploy your Git changes.`, 'Deploy Git Changes', 'Open Settings File').then(a => {
    if (a) void vscode.commands.executeCommand(a === 'Deploy Git Changes' ? 'rewindDeploy.deployChanges' : 'rewindDeploy.openConfig');
  });
}

async function chooseFolder(server: ServerConfig, sessions: Sessions): Promise<string> {
  let path = await sessions.run(server, async t => { const p = await t.home().catch(() => '/'); return p.startsWith('/') ? p : '/' });
  for (;;) {
    const entries = await sessions.run(server, t => t.list(path));
    const site = entries.some(e => /^(index\.(php|html?)|wp-config\.php)$/i.test(e.name));
    const pick = await vscode.window.showQuickPick([
      { label: '$(check) Use this folder', description: path, detail: site ? 'It contains a website' : '', go: null as string | null },
      ...(path === '/' ? [] : [{ label: '$(arrow-up) Up', description: '', detail: '', go: posix.dirname(path) as string | null }]),
      ...entries.filter(e => e.type !== 'file').sort((a, b) => a.name.localeCompare(b.name)).map(e => ({ label: `$(folder) ${e.name}`, description: /^(public_html|www|htdocs|httpdocs|html)$/.test(e.name) ? 'usually the website' : '', detail: '', go: posix.join(path, e.name) as string | null })),
    ], { title: `Folder on the server: ${path}`, placeHolder: 'Open the folder that matches your project', ignoreFocusOut: true });
    if (!pick) throw new Cancelled();
    if (pick.go === null) return path;
    path = pick.go;
  }
}

export async function importOld(project: Project, sessions: Sessions, log: vscode.LogOutputChannel): Promise<void> {
  const file = join(project.folder.uri.fsPath, '.vscode', 'sftp.json');
  const text = await fs.readFile(file, 'utf8').catch(() => { throw new UserError('This project has no .vscode/sftp.json file.') });
  const found = importSftpJson(text), taken = new Set(project.servers.map(s => s.name));
  for (const s of found.servers) {
    const base = s.name;
    for (let n = 2; taken.has(s.name); n++) s.name = `${base} ${n}`;
    taken.add(s.name);
  }
  await save(project, found.servers);
  for (const s of found.secrets) await sessions.remember(s.server, s);
  for (const n of found.notes) log.warn(n);
  const count = found.servers.length;
  if (found.secrets.length > 0) {
    const a = await vscode.window.showInformationMessage(`Imported ${count} server${count === 1 ? '' : 's'}. Remove the passwords from sftp.json?`, { modal: true, detail: `They are now in the system keychain. As long as they stay in sftp.json, anyone who gets the file can log in to your server.\n\nThe old extension will ask for the password again.${found.notes.length ? '\n\nTo check:\n' + found.notes.map(n => '• ' + n).join('\n') : ''}` }, 'Remove Passwords');
    if (a) {
      const clean = stripPasswords(text);
      if (clean === null) throw new UserError('The passwords could not be removed safely. Please delete them from sftp.json by hand.');
      await writeFileAtomic(file, clean);
    }
  } else void vscode.window.showInformationMessage(`Imported ${count} server${count === 1 ? '' : 's'}.${found.notes.length ? ' ' + found.notes.join(' ') : ''}`);
}
