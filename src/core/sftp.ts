import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ssh2, { type ConnectConfig, type FileEntry, type SFTPWrapper, type Stats } from 'ssh2';
import { AuthError, HostKeyError, UserError, defaultPort, errorText, type Entry, type ServerConfig, type Stat, type Transport } from './types.ts';

export interface SftpSecrets {
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  agent?: string;
  /** Fingerprint accepted earlier. Without it the connection stops with HostKeyError. */
  knownHost?: string;
  /** Answers server questions such as a one-time code. */
  prompt?: (question: string, echo: boolean) => Promise<string>;
}

const NO_SUCH_FILE = 2;
const code = (e: unknown): unknown => (e as { code?: unknown }).code;
const toStat = (s: Stats): Stat => ({ type: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', size: s.size, mode: s.mode & 0o7777, owner: `${s.uid}:${s.gid}` });

export class SftpTransport implements Transport {
  readonly concurrency = 6;
  private readonly client: ssh2.Client;
  private readonly sftp: SFTPWrapper;
  private failure: Error | null = null;
  private readonly waiting = new Set<(e: Error) => void>();

  private constructor(client: ssh2.Client, sftp: SFTPWrapper) {
    this.client = client;
    this.sftp = sftp;
    const fail = (e?: Error) => {
      this.failure ??= e ?? new Error('The server closed the connection.');
      for (const reject of this.waiting) reject(this.failure);
      this.waiting.clear();
    };
    client.on('error', fail).on('close', () => fail());
    sftp.on('close', () => fail());
  }

  static connect(server: ServerConfig, secrets: SftpSecrets, timeoutMs = 20_000): Promise<SftpTransport> {
    return new Promise((resolve, reject) => {
      const client = new ssh2.Client();
      let hostKeyError: HostKeyError | undefined;
      const fail = (e: Error & { level?: string }) => {
        client.end();
        if (hostKeyError) reject(hostKeyError);
        else if (e.level === 'client-authentication') reject(new AuthError('The server rejected the login. Check the user name and the password or key.'));
        else reject(e);
      };
      client.on('error', fail);
      client.on('close', () => fail(new Error('The server closed the connection.')));
      client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
        void (async () => {
          const answers: string[] = [];
          for (const p of prompts) {
            const isPassword = /password/i.test(p.prompt) && !/one.?time|code|token/i.test(p.prompt);
            answers.push(isPassword && secrets.password !== undefined ? secrets.password : ((await secrets.prompt?.(p.prompt, p.echo ?? false)) ?? ''));
          }
          finish(answers);
        })().catch(e => fail(e instanceof Error ? e : new Error(errorText(e))));
      });
      client.on('ready', () => client.sftp((e, sftp) => {
        if (e) return fail(new UserError(`Logged in, but the server does not offer SFTP (${e.message}).`));
        client.removeAllListeners('error').removeAllListeners('close');
        resolve(new SftpTransport(client, sftp));
      }));
      const config: ConnectConfig = {
        host: server.host,
        port: server.port ?? defaultPort('sftp'),
        username: server.username,
        readyTimeout: secrets.prompt ? 120_000 : timeoutMs,
        timeout: timeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        tryKeyboard: true,
        hostVerifier: (key: Buffer) => {
          const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          if (fingerprint === secrets.knownHost) return true;
          hostKeyError = new HostKeyError(fingerprint, secrets.knownHost);
          return false;
        },
      };
      if (secrets.password !== undefined) config.password = secrets.password;
      if (secrets.privateKey) config.privateKey = secrets.privateKey;
      if (secrets.passphrase !== undefined) config.passphrase = secrets.passphrase;
      if (secrets.agent) config.agent = secrets.agent;
      try { client.connect(config) } catch (e) { fail(e as Error) }
    });
  }

  /** Runs one request. Rejects as soon as the connection drops, so nothing can hang without a message. */
  private call<T>(run: (done: (e: Error | null | undefined, value?: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting.add(reject);
      const settle = (e: Error | null | undefined, value?: T) => {
        this.waiting.delete(reject);
        if (e) reject(e); else resolve(value as T);
      };
      try { run(settle) } catch (e) { settle(e as Error) }
    });
  }

  async stat(path: string): Promise<Stat | null> {
    try { return toStat(await this.call<Stats>(d => this.sftp.stat(path, d))) } catch (e) {
      if (code(e) === NO_SUCH_FILE) return null;
      throw e;
    }
  }
  check(path: string): Promise<Stat | null> { return this.stat(path) }
  read(path: string): Promise<Buffer> { return this.call(d => this.sftp.readFile(path, d)) }
  write(path: string, data: Buffer, mode?: number): Promise<void> {
    return this.call<void>(d => this.sftp.writeFile(path, data, d)).then(async () => {
      if (mode !== undefined) await this.call<void>(d => this.sftp.chmod(path, mode, d)).catch(() => {});
    });
  }
  async replace(from: string, to: string): Promise<void> {
    try { return await this.call<void>(d => this.sftp.ext_openssh_rename(from, to, d)) } catch (e) { if (this.failure) throw e }
    // Servers other than OpenSSH may lack the extension, and a plain rename refuses to overwrite.
    try { return await this.call<void>(d => this.sftp.rename(from, to, d)) } catch (e) { if (this.failure) throw e }
    await this.call<void>(d => this.sftp.unlink(to, d));
    await this.call<void>(d => this.sftp.rename(from, to, d));
  }
  remove(path: string): Promise<void> { return this.call(d => this.sftp.unlink(path, d)) }
  async mkdirp(path: string): Promise<void> {
    const s = await this.stat(path);
    if (s?.type === 'dir') return;
    if (s) throw new UserError(`${path} exists on the server but is not a folder.`);
    if (posix.dirname(path) !== path) await this.mkdirp(posix.dirname(path));
    try { await this.call<void>(d => this.sftp.mkdir(path, d)) } catch (e) {
      if ((await this.stat(path))?.type !== 'dir') throw e; // another worker may have created it
    }
  }
  async list(path: string): Promise<Entry[]> {
    const items = await this.call<FileEntry[]>(d => this.sftp.readdir(path, d));
    return Promise.all(items.map(async i => {
      const type = (i.attrs.mode & 0o170000) === 0o040000 ? 'dir' : (i.attrs.mode & 0o170000) === 0o100000 ? 'file' : 'other';
      return { name: i.filename, type, size: i.attrs.size, mode: i.attrs.mode & 0o7777 } as Entry;
    }));
  }
  async resolve(path: string): Promise<string> {
    try {
      const s = await this.call<Stats>(d => this.sftp.lstat(path, d));
      return s.isSymbolicLink() ? await this.call<string>(d => this.sftp.realpath(path, d)) : path;
    } catch (e) {
      if (code(e) === NO_SUCH_FILE) return path;
      throw e;
    }
  }
  home(): Promise<string> { return this.call(d => this.sftp.realpath('.', d)) }
  async ping(): Promise<void> { await this.call(d => this.sftp.realpath('.', d)) }
  close(): void { this.failure ??= new Error('The connection was closed.'); this.client.end() }
}
