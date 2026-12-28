import { parseJsonc } from './jsonc.ts';
import { DEFAULT_IGNORE } from './paths.ts';
import { UserError, type Protocol, type ServerConfig } from './types.ts';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseConfig(text: string): ServerConfig[] {
  let raw: unknown;
  try { raw = parseJsonc(text) } catch (e) { throw new UserError(`rewind-deploy.json is not valid JSON: ${(e as Error).message}`) }
  const list = isObject(raw) ? raw['servers'] : undefined;
  if (!Array.isArray(list)) throw new UserError('rewind-deploy.json needs a "servers" list.');
  const names = new Set<string>();
  return list.map((s: unknown, i) => {
    const where = `Server ${i + 1} in rewind-deploy.json`;
    if (!isObject(s)) throw new UserError(`${where} is not an object.`);
    for (const key of ['name', 'host', 'username', 'remotePath'] as const) {
      if (typeof s[key] !== 'string' || s[key] === '') throw new UserError(`${where} needs "${key}".`);
    }
    if (!['sftp', 'ftp', 'ftps'].includes(s['protocol'] as string)) throw new UserError(`${where}: "protocol" must be sftp, ftp or ftps.`);
    if ('password' in s || 'passphrase' in s) throw new UserError(`${where} contains a password. Remove it from the file. Rewind Deploy will ask for it and keep it in the system keychain.`);
    if (!(s['remotePath'] as string).startsWith('/')) throw new UserError(`${where}: "remotePath" must start with "/".`);
    if (s['port'] !== undefined && !(Number.isInteger(s['port']) && (s['port'] as number) > 0 && (s['port'] as number) < 65536)) throw new UserError(`${where}: "port" is not a valid port number.`);
    if (s['ignore'] !== undefined && !(Array.isArray(s['ignore']) && s['ignore'].every(x => typeof x === 'string'))) throw new UserError(`${where}: "ignore" must be a list of texts.`);
    if (s['url'] !== undefined && !(typeof s['url'] === 'string' && /^https?:\/\/[^\s/]/i.test(s['url']))) throw new UserError(`${where}: "url" must start with http:// or https://.`);
    if (s['checks'] !== undefined && !(Array.isArray(s['checks']) && s['checks'].every(x => typeof x === 'string' && x.startsWith('/')))) throw new UserError(`${where}: "checks" must be a list of paths such as "/contact".`);
    if (typeof s['localPath'] === 'string' && (/^([/\\]|[a-z]:)/i.test(s['localPath']) || s['localPath'].split(/[/\\]/).includes('..'))) throw new UserError(`${where}: "localPath" must be a folder inside the project.`);
    if (names.has(s['name'] as string)) throw new UserError(`Two servers in rewind-deploy.json are called "${s['name'] as string}".`);
    names.add(s['name'] as string);
    return s as unknown as ServerConfig;
  });
}

export interface Imported { servers: ServerConfig[]; secrets: { server: ServerConfig; password?: string; passphrase?: string }[]; notes: string[] }

/** Reads sftp.json of the liximomo / Natizyskunk extensions, including profiles. */
export function importSftpJson(text: string): Imported {
  let raw: unknown;
  try { raw = parseJsonc(text) } catch (e) { throw new UserError(`sftp.json is not valid JSON: ${(e as Error).message}`) }
  const out: Imported = { servers: [], secrets: [], notes: [] };
  const add = (c: Record<string, unknown>, name: string) => {
    if (typeof c['host'] !== 'string' || typeof c['username'] !== 'string') { out.notes.push(`"${name}" was skipped: it has no host or user name.`); return }
    let unique = name;
    for (let n = 2; out.servers.some(s => s.name === unique); n++) unique = `${name} ${n}`;
    const protocol: Protocol = c['protocol'] === 'ftp' ? (c['secure'] ? 'ftps' : 'ftp') : 'sftp';
    const remote = typeof c['remotePath'] === 'string' ? c['remotePath'] : '/';
    const s: ServerConfig = { name: unique, protocol, host: c['host'], username: c['username'], remotePath: remote.startsWith('/') ? remote : '/' + remote.replace(/^\.\/?/, '') };
    if (!remote.startsWith('/')) out.notes.push(`"${unique}": the relative remote path "${remote}" became "${s.remotePath}". Please check it.`);
    if (typeof c['port'] === 'number') s.port = c['port'];
    if (typeof c['context'] === 'string' && !['', '.', './'].includes(c['context'])) {
      if (/^([/\\]|[a-z]:)|\.\./i.test(c['context'])) out.notes.push(`"${unique}": the local folder "${c['context']}" lies outside the project, so the whole project is used.`);
      else s.localPath = c['context'].replace(/^\.\//, '');
    }
    if (protocol === 'sftp') {
      if (typeof c['privateKeyPath'] === 'string') { s.auth = 'key'; s.privateKeyPath = c['privateKeyPath'] }
      else s.auth = c['agent'] && !c['password'] ? 'agent' : 'password';
    }
    // Uploading on every save is switched on again by hand, so an import never changes a live site by surprise.
    if (c['uploadOnSave'] === true) out.notes.push(`"${unique}": upload on save was on. Set "uploadOnSave": true to turn it on again.`);
    if (c['hop']) out.notes.push(`"${unique}": jump hosts ("hop") are not supported yet, so this server will not connect.`);
    const own = Array.isArray(c['ignore']) ? c['ignore'].filter((x): x is string => typeof x === 'string') : [];
    s.ignore = [...new Set([...DEFAULT_IGNORE, ...own])];
    out.servers.push(s);
    const secret: Imported['secrets'][number] = { server: s };
    if (typeof c['password'] === 'string' && c['password']) secret.password = c['password'];
    if (typeof c['passphrase'] === 'string' && c['passphrase']) secret.passphrase = c['passphrase'];
    if (secret.password || secret.passphrase) out.secrets.push(secret);
  };
  for (const [i, c] of (Array.isArray(raw) ? raw : [raw]).entries()) {
    if (!isObject(c)) continue;
    const name = typeof c['name'] === 'string' && c['name'] ? c['name'] : i === 0 ? 'server' : `server ${i + 1}`;
    if (isObject(c['profiles']) && Object.keys(c['profiles']).length > 0) {
      const { profiles, ...base } = c;
      for (const [profile, p] of Object.entries(profiles as object)) if (isObject(p)) add({ ...base, ...p }, profile);
    } else add(c, name);
  }
  if (out.servers.length === 0) throw new UserError('No usable server was found in sftp.json.');
  return out;
}

/** Removes passwords from sftp.json and leaves everything else as it was. Null when it cannot be done safely. */
export function stripPasswords(text: string): string | null {
  const field = String.raw`"(?:password|passphrase)"\s*:\s*"(?:[^"\\]|\\.)*"\s*,?`;
  let out = text.replace(new RegExp(String.raw`^[ \t]*${field}[ \t]*\r?\n`, 'gm'), '').replace(new RegExp(field + String.raw`[ \t]*`, 'g'), '');
  const strict = (t: string) => { try { JSON.parse(t); return true } catch { return false } };
  if (strict(text) && !strict(out)) out = out.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, m => (m === ',' ? '' : m));
  try { parseJsonc(out) } catch { return null }
  return /"(?:password|passphrase)"\s*:\s*"/.test(out) ? null : out;
}
