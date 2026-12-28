export type Protocol = 'sftp' | 'ftp' | 'ftps';

export interface ServerConfig {
  name: string;
  protocol: Protocol;
  host: string;
  port?: number;
  username: string;
  /** Folder on the server that matches `localPath`. */
  remotePath: string;
  /** Folder inside the workspace that is deployed. Defaults to the workspace root. */
  localPath?: string;
  auth?: 'password' | 'key' | 'agent';
  privateKeyPath?: string;
  uploadOnSave?: boolean;
  /** Ask before every change on this server and never upload on save. */
  protected?: boolean;
  ignore?: string[];
  /** Public address of the site. Used by Rewind Deploy Pro for checks after a deploy. */
  url?: string;
  /** Pages to check after a deploy, relative to `url`. Defaults to the home page. */
  checks?: string[];
  allowInvalidCertificate?: boolean;
}

export interface Stat { type: 'file' | 'dir' | 'other'; size: number; mode?: number; owner?: string }
export interface Entry extends Stat { name: string }

/** One side of a transfer. The local disk and every server implement the same operations. */
export interface Transport {
  /** How many files may be processed at the same time. */
  readonly concurrency: number;
  /** Null means the path certainly does not exist. */
  stat(path: string): Promise<Stat | null>;
  /** Fresh look at one file after a write. Never answers from a cache. */
  check(path: string): Promise<Stat | null>;
  read(path: string): Promise<Buffer>;
  /** Writes a file in place. The caller verifies the result. */
  write(path: string, data: Buffer, mode?: number): Promise<void>;
  /** Moves a file, replacing the target if it exists. */
  replace(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdirp(path: string): Promise<void>;
  list(path: string): Promise<Entry[]>;
  /** Follows a symlink, so that an upload changes the file and keeps the link. */
  resolve(path: string): Promise<string>;
  /** Folder shown after login. */
  home(): Promise<string>;
  /** Cheap check that the connection still works. */
  ping(): Promise<void>;
  close(): void;
}

export class UserError extends Error { override name = 'UserError' }
/** The user backed out. Shown as nothing at all. */
export class Cancelled extends Error { override name = 'Cancelled' }
export class AuthError extends UserError { override name = 'AuthError' }
export class HostKeyError extends UserError {
  override name = 'HostKeyError';
  readonly fingerprint: string;
  readonly known: string | undefined;
  constructor(fingerprint: string, known: string | undefined) {
    super(known ? 'The identity of the server has changed.' : 'The server is not known yet.');
    this.fingerprint = fingerprint;
    this.known = known;
  }
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const defaultPort = (p: Protocol): number => (p === 'sftp' ? 22 : 21);
/** Identifies an account on a server. Passwords are stored under it, so an edited host never receives an old password. */
export const accountKey = (s: ServerConfig): string =>
  `${s.protocol === 'sftp' ? 'sftp' : 'ftp'}://${s.username}@${s.host.toLowerCase()}:${s.port ?? defaultPort(s.protocol)}`;
