import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { Entry, Stat, Transport } from './types.ts';

const missing = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
const kind = (s: { isFile(): boolean; isDirectory(): boolean }): Stat['type'] => (s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other');

export class LocalTransport implements Transport {
  readonly concurrency = 8;
  async stat(path: string): Promise<Stat | null> {
    try {
      const s = await fs.stat(path);
      return { type: kind(s), size: s.size };
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  check(path: string): Promise<Stat | null> { return this.stat(path) }
  read(path: string): Promise<Buffer> { return fs.readFile(path) }
  write(path: string, data: Buffer): Promise<void> { return fs.writeFile(path, data) }
  replace(from: string, to: string): Promise<void> { return renameRetry(from, to) }
  remove(path: string): Promise<void> { return fs.unlink(path) }
  async mkdirp(path: string): Promise<void> { await fs.mkdir(path, { recursive: true }) }
  async list(path: string): Promise<Entry[]> {
    return (await fs.readdir(path, { withFileTypes: true })).map(d => ({ name: d.name, type: kind(d), size: 0 }));
  }
  async resolve(path: string): Promise<string> {
    // The engine works with forward slashes only.
    const slashes = (p: string) => (process.platform === 'win32' ? p.replaceAll('\\', '/') : p);
    try { return slashes(await fs.realpath(path)) } catch (e) { if (missing(e)) return slashes(path); throw e }
  }
  async home(): Promise<string> { return '/' }
  async ping(): Promise<void> {}
  close(): void {}
}

/** Windows refuses to replace a file that another program (antivirus, indexer) holds open for a moment. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(from, to) } catch (e) {
      if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise(r => setTimeout(r, 40 * 2 ** attempt));
    }
  }
}

export async function writeFileAtomic(path: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data);
    await renameRetry(tmp, path);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}
