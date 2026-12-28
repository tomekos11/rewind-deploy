import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { FtpTransport } from './core/ftp.ts';
import { SftpTransport, type SftpSecrets } from './core/sftp.ts';
import { AuthError, Cancelled, HostKeyError, UserError, accountKey, defaultPort, errorText, type ServerConfig, type Transport } from './core/types.ts';

interface Session { transport?: Transport; tail: Promise<unknown>; idle?: NodeJS.Timeout }
const IDLE_MS = 90_000;

/** Keeps one connection per account, runs jobs one after another and asks for whatever is missing to log in. */
export class Sessions implements vscode.Disposable {
  private readonly sessions = new Map<string, Session>();
  private readonly context: vscode.ExtensionContext;
  private readonly log: vscode.LogOutputChannel;
  constructor(context: vscode.ExtensionContext, log: vscode.LogOutputChannel) { this.context = context; this.log = log }

  run<T>(server: ServerConfig, job: (t: Transport) => Promise<T>): Promise<T> {
    // Everything that changes how we connect is part of the key, so an edited config gets a fresh connection.
    const key = JSON.stringify([accountKey(server), server.protocol, server.auth, server.privateKeyPath, server.allowInvalidCertificate]);
    let s = this.sessions.get(key);
    if (!s) this.sessions.set(key, (s = { tail: Promise.resolve() }));
    const session = s;
    const next = session.tail.then(async () => {
      clearTimeout(session.idle);
      if (session.transport) {
        try { await withTimeout(session.transport.ping(), 8000) } catch { session.transport.close(); delete session.transport }
      }
      try {
        session.transport ??= await this.login(server);
        return await job(session.transport);
      } finally {
        session.idle = setTimeout(() => { session.transport?.close(); delete session.transport }, IDLE_MS);
      }
    });
    session.tail = next.catch(() => {});
    return next;
  }

  private async login(server: ServerConfig): Promise<Transport> {
    this.log.info(`Connecting to ${accountKey(server)}`);
    const account = accountKey(server);
    let typed: { password?: string; passphrase?: string } = {};
    for (let attempt = 0; ; attempt++) {
      try {
        const t = server.protocol === 'sftp' ? await this.loginSftp(server, typed, attempt) : await this.loginFtp(server, typed, attempt);
        // Stored only after the server accepted them.
        if (typed.password !== undefined) await this.context.secrets.store(`password:${account}`, typed.password);
        if (typed.passphrase !== undefined) await this.context.secrets.store(`passphrase:${account}`, typed.passphrase);
        this.log.info('Connected.');
        return t;
      } catch (e) {
        if (e instanceof HostKeyError) { await this.trustHost(server, e); continue }
        const retry = e instanceof AuthError || /passphrase|bad decrypt|integrity check|malformed openssh/i.test(errorText(e));
        if (!retry || attempt >= 3 || server.auth === 'agent') throw e;
        this.log.warn(errorText(e));
        await this.forget(server);
        typed = {};
      }
    }
  }

  private async ask(server: ServerConfig, what: 'password' | 'passphrase', attempt: number): Promise<string> {
    const value = await vscode.window.showInputBox({
      title: `${attempt > 0 ? 'Not accepted, try again: ' : ''}${server.username}@${server.host}`,
      prompt: what === 'password' ? 'Password. It is kept in the system keychain, never in the project.' : 'Passphrase of the private key. It is kept in the system keychain.',
      password: true, ignoreFocusOut: true,
    });
    if (value === undefined) throw new Cancelled();
    return value;
  }

  private async loginFtp(server: ServerConfig, typed: { password?: string }, attempt: number): Promise<Transport> {
    const password = (await this.context.secrets.get(`password:${accountKey(server)}`)) ?? (typed.password ??= await this.ask(server, 'password', attempt));
    return FtpTransport.connect(server, password);
  }

  private async loginSftp(server: ServerConfig, typed: { password?: string; passphrase?: string }, attempt: number): Promise<Transport> {
    const account = accountKey(server), secrets: SftpSecrets = {
      prompt: async (question, echo) => {
        const answer = await vscode.window.showInputBox({ title: `${server.username}@${server.host}`, prompt: question, password: !echo, ignoreFocusOut: true });
        if (answer === undefined) throw new Cancelled();
        return answer;
      },
    };
    const known = this.context.globalState.get<string>(hostKeyId(server));
    if (known) secrets.knownHost = known;
    if (server.auth === 'agent') {
      secrets.agent = process.env['SSH_AUTH_SOCK'] ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '');
      if (!secrets.agent) throw new UserError('No SSH agent is running. Start it, or use a key file or a password for this server.');
    } else if (server.auth === 'key') {
      if (!server.privateKeyPath) throw new UserError(`Server "${server.name}" uses a key, but "privateKeyPath" is empty.`);
      const file = server.privateKeyPath.replace(/^~(?=[/\\])/, homedir());
      try { secrets.privateKey = await fs.readFile(isAbsolute(file) ? file : join(homedir(), '.ssh', file)) } catch (e) { throw new UserError(`Cannot read the private key: ${errorText(e)}`) }
      const stored = await this.context.secrets.get(`passphrase:${account}`);
      if (stored !== undefined) secrets.passphrase = stored;
      else if (attempt > 0) secrets.passphrase = typed.passphrase ??= await this.ask(server, 'passphrase', attempt - 1);
    } else secrets.password = (await this.context.secrets.get(`password:${account}`)) ?? (typed.password ??= await this.ask(server, 'password', attempt));
    return SftpTransport.connect(server, secrets);
  }

  private async trustHost(server: ServerConfig, e: HostKeyError): Promise<void> {
    const answer = e.known
      ? await vscode.window.showWarningMessage(`The identity of ${server.host} has changed`, { modal: true, detail: `This happens after a server is reinstalled, but also when someone intercepts the connection. Ask your hosting provider if you are not sure.\n\nBefore: ${e.known}\nNow: ${e.fingerprint}` }, 'Trust the New Identity')
      : await vscode.window.showInformationMessage(`Connect to ${server.host} for the first time?`, { modal: true, detail: `Compare the fingerprint with the one from your hosting provider, if you have it:\n\n${e.fingerprint}\n\nYou will be warned if it ever changes.` }, 'Trust and Connect');
    if (!answer) throw new Cancelled();
    await this.context.globalState.update(hostKeyId(server), e.fingerprint);
  }

  async remember(server: ServerConfig, secret: { password?: string; passphrase?: string }): Promise<void> {
    if (secret.password) await this.context.secrets.store(`password:${accountKey(server)}`, secret.password);
    if (secret.passphrase) await this.context.secrets.store(`passphrase:${accountKey(server)}`, secret.passphrase);
  }
  async forget(server: ServerConfig): Promise<void> {
    await this.context.secrets.delete(`password:${accountKey(server)}`);
    await this.context.secrets.delete(`passphrase:${accountKey(server)}`);
  }
  dispose(): void { for (const s of this.sessions.values()) { clearTimeout(s.idle); s.transport?.close() } }
}

const hostKeyId = (s: ServerConfig): string => `hostkey:${s.host.toLowerCase()}:${s.port ?? defaultPort(s.protocol)}`;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms) })]).finally(() => clearTimeout(timer));
}
