import { execFile } from 'node:child_process';
import { UserError } from './types.ts';

export interface GitChange { rel: string; status: 'added' | 'changed' | 'deleted' }

export class Git {
  private readonly cwd: string;
  private readonly bin: string;
  constructor(cwd: string, bin = 'git') { this.cwd = cwd; this.bin = bin }
  private run(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.bin, args, { cwd: this.cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (e, stdout, stderr) => {
        if (!e) resolve(stdout);
        else reject(new UserError(e.code === 'ENOENT' ? 'Git was not found on this computer.' : `Git: ${stderr.trim().split('\n')[0] || e.message}`));
      });
    });
  }
  /** Full hash of a commit, or null if it does not exist (a new repository, a rewritten branch). */
  async commit(ref: string): Promise<string | null> {
    try { return (await this.run('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim() || null } catch { return null }
  }
  async isRepo(): Promise<boolean> { try { return (await this.run('rev-parse', '--is-inside-work-tree')).trim() === 'true' } catch { return false } }
  /** Differences between a commit and the files on disk, limited to the current folder. */
  async changes(base: string | null): Promise<GitChange[]> {
    const out = new Map<string, GitChange>();
    if (base) {
      const parts = (await this.run('diff', '--name-status', '--no-renames', '--relative', '-z', base, '--')).split('\0');
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const rel = parts[i + 1]!, s = parts[i]!;
        out.set(rel, { rel, status: s === 'A' ? 'added' : s === 'D' ? 'deleted' : 'changed' });
      }
    }
    for (const rel of (await this.run('ls-files', '-z', '--others', ...(base ? [] : ['--cached']), '--exclude-standard')).split('\0')) if (rel) out.set(rel, { rel, status: 'added' });
    return [...out.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  }
  async subjects(from: string | null, limit = 50): Promise<string[]> {
    if (!from) return [];
    return (await this.run('log', `--max-count=${limit}`, '--no-merges', '--format=%s', `${from}..HEAD`, '--')).split('\n').filter(Boolean);
  }
  async recent(limit = 30): Promise<{ id: string; subject: string; when: string }[]> {
    return (await this.run('log', `--max-count=${limit}`, '--format=%H%x1f%s%x1f%cr')).split('\n').filter(Boolean).map(l => {
      const [id = '', subject = '', when = ''] = l.split('\x1f');
      return { id, subject, when };
    });
  }
}
