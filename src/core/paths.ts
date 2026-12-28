import ignoreFactory from 'ignore';
import { posix } from 'node:path';
import { UserError } from './types.ts';

// `ignore` is CommonJS, so the callable ends up on `.default` under Node's ESM types.
const createIgnore = ((ignoreFactory as unknown as { default?: unknown }).default ?? ignoreFactory) as () => {
  add(p: readonly string[]): unknown; ignores(p: string): boolean;
};

/** Never uploaded, whatever the settings say: these files hold credentials or editor state. */
export const ALWAYS_BLOCKED = ['.vscode/', '.git/', '.ssh/', '.cursor/', '.idea/', 'sftp.json', '.ftpconfig', '.ftppass', 'id_rsa', 'id_ed25519', 'id_ecdsa', '*.ppk'] as const;
/** Written into a new config, where the user can change them. */
export const DEFAULT_IGNORE = ['.env', '.env.*', 'node_modules/', '.claude/', '.DS_Store', 'Thumbs.db', '*.log', '*.sql'] as const;

export type Blocked = 'always' | 'settings' | null;

export function createFilter(ignore: readonly string[] = []): (rel: string) => Blocked {
  const always = createIgnore();
  always.add(ALWAYS_BLOCKED);
  const own = createIgnore();
  own.add(ignore);
  return rel => (rel === '' ? null : always.ignores(rel) ? 'always' : own.ignores(rel) ? 'settings' : null);
}

/** Checks a path relative to the deployed folder. Refuses anything that could leave that folder. */
export function safeRel(rel: string): string {
  const parts = rel.split('/');
  if (rel === '' || rel.startsWith('/') || rel.includes('\0') || parts.some(p => p === '' || p === '.' || p === '..')) {
    throw new UserError(`Unsafe path: ${JSON.stringify(rel)}`);
  }
  return rel;
}

/** File names come from the server, so a hostile one must not be able to point outside the local folder. */
export const isSafeName = (name: string, windows = process.platform === 'win32'): boolean =>
  name !== '' && name !== '.' && name !== '..' && !/[/\0\r\n]/.test(name) && !(windows && /[\\:*?"<>|]/.test(name));

export const joinRemote = (root: string, rel: string): string => posix.join(root || '/', rel);
export const isTempName = (name: string): boolean => /^\.rwd-[0-9a-f]{16}-/.test(name);
