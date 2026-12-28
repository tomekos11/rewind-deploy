import { Client, FTPError, type FileInfo } from 'basic-ftp';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { AuthError, UserError, defaultPort, type Entry, type ServerConfig, type Stat, type Transport } from './types.ts';

const replyCode = (e: unknown): number => (e instanceof FTPError ? e.code : 0);
/** 550 is the only reply that can mean "no such file", but servers also use it for files they refuse to show. */
const isMissing = (e: unknown): boolean => replyCode(e) === 550 && !/denied|permission|not allowed|forbidden/i.test((e as Error).message);

const toEntry = (f: FileInfo): Entry => {
  const p = f.permissions;
  const e: Entry = { name: f.name, type: f.isFile ? 'file' : f.isDirectory ? 'dir' : 'other', size: f.size };
  if (p) e.mode = p.user * 64 + p.group * 8 + p.world;
  return e;
};

export class FtpTransport implements Transport {
  /** FTP handles one command at a time. */
  readonly concurrency = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listings = new Map<string, Entry[]>();
  private readonly client: Client;
  private constructor(client: Client) { this.client = client }

  static async connect(server: ServerConfig, password: string, timeoutMs = 20_000): Promise<FtpTransport> {
    const client = new Client(timeoutMs);
    try {
      await client.access({
        host: server.host,
        port: server.port ?? defaultPort(server.protocol),
        user: server.username,
        password,
        secure: server.protocol === 'ftps' ? (server.port === 990 ? 'implicit' : true) : false,
        secureOptions: { rejectUnauthorized: !server.allowInvalidCertificate, servername: /^[\d.:]+$/.test(server.host) ? undefined : server.host },
      });
    } catch (e) {
      client.close();
      if (replyCode(e) === 530) throw new AuthError('The server rejected the login. Check the user name and password.');
      if (/certificate|self.signed|altnames/i.test((e as Error).message)) {
        throw new UserError(`The TLS certificate of ${server.host} is not valid for this address (${(e as Error).message}). Use the host name from your hosting panel. If you accept the risk, set "allowInvalidCertificate": true for this server.`);
      }
      throw e;
    }
    return new FtpTransport(client);
  }

  private run<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => {});
    return next;
  }
  private forget(path: string): void { this.listings.delete(posix.dirname(path)) }
  private async listing(dir: string): Promise<Entry[]> {
    const cached = this.listings.get(dir);
    if (cached) return cached;
    const items = (await this.client.list(dir)).filter(f => f.name !== '.' && f.name !== '..').map(toEntry);
    this.listings.set(dir, items);
    return items;
  }
  private async download(path: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    await this.client.downloadTo(new Writable({ write(c: Buffer, _e, cb) { chunks.push(c); cb() } }), path);
    return Buffer.concat(chunks);
  }

  /**
   * "Missing" must be certain: a file wrongly reported as missing would be overwritten without a backup.
   * Many servers hide dotfiles such as .htaccess in listings, so a file is missing only if
   * the listing, SIZE and a download attempt all agree.
   */
  stat(path: string): Promise<Stat | null> {
    return this.run(async () => {
      if (path === '/') return { type: 'dir', size: 0 };
      try {
        const found = (await this.listing(posix.dirname(path))).find(e => e.name === posix.basename(path));
        if (found?.type === 'file' || found?.type === 'dir') return found;
      } catch (e) { if (replyCode(e) < 500) throw e }
      try { return { type: 'file', size: await this.client.size(path) } } catch (e) { if (replyCode(e) < 500) throw e }
      try { return { type: 'file', size: (await this.download(path)).length } } catch (e) { if (!isMissing(e)) throw e }
      const before = await this.client.pwd();
      try { await this.client.cd(path); await this.client.cd(before); return { type: 'dir', size: 0 } } catch (e) { if (!isMissing(e)) throw e }
      return null;
    });
  }
  async check(path: string): Promise<Stat | null> {
    const size = await this.run(async () => {
      this.forget(path);
      try { return await this.client.size(path) } catch (e) { if (replyCode(e) < 500) throw e; return undefined }
    });
    return size === undefined ? this.stat(path) : { type: 'file', size };
  }
  read(path: string): Promise<Buffer> { return this.run(() => this.download(path)) }
  write(path: string, data: Buffer, mode?: number): Promise<void> {
    return this.run(async () => {
      this.forget(path);
      await this.client.uploadFrom(Readable.from(data.length ? [data] : [], { objectMode: false }), path);
      if (mode !== undefined) await this.client.send(`SITE CHMOD ${mode.toString(8)} ${path}`).catch(e => { if (!replyCode(e)) throw e });
    });
  }
  replace(from: string, to: string): Promise<void> {
    return this.run(async () => {
      this.forget(from); this.forget(to);
      try { await this.client.rename(from, to); return } catch (e) { if (!replyCode(e)) throw e }
      // Some servers refuse to rename onto an existing file.
      await this.client.remove(to);
      await this.client.rename(from, to);
    });
  }
  remove(path: string): Promise<void> { return this.run(async () => { this.forget(path); await this.client.remove(path) }) }
  mkdirp(path: string): Promise<void> {
    return this.run(async () => {
      const back = await this.client.pwd();
      try { await this.client.ensureDir(path) } finally { await this.client.cd(back) }
      this.listings.clear();
    });
  }
  list(path: string): Promise<Entry[]> { return this.run(async () => { this.listings.delete(path); return [...(await this.listing(path))] }) }
  async resolve(path: string): Promise<string> { return path }
  home(): Promise<string> { return this.run(() => this.client.pwd()) }
  ping(): Promise<void> { return this.run(async () => { this.listings.clear(); await this.client.pwd() }) }
  close(): void { this.client.close() }
}
