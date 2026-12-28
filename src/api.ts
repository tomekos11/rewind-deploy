import type { Event, Disposable } from 'vscode';
import type { DeployRecord, Kind } from './core/journal.ts';
import type { Result } from './core/engine.ts';
import type { ServerConfig } from './core/types.ts';

/** Watches a deploy. `before` runs when all backups are ready, `after` when the files are in place. */
export interface Guard {
  before(server: ServerConfig): Promise<unknown>;
  /** Returning a reason puts the previous files back. */
  after(server: ServerConfig, before: unknown): Promise<{ rollback: string } | undefined>;
}
export interface RewindApi {
  readonly version: 1;
  /** Servers of the current project, the active one first. */
  servers(): ServerConfig[];
  records(server: ServerConfig): Promise<DeployRecord[]>;
  backup(server: ServerConfig, hash: string): Promise<Buffer>;
  revert(server: ServerConfig, records: DeployRecord[], kind: Kind, title: string, onlyFile?: string): Promise<Result | undefined>;
  updateServer(name: string, patch: Partial<ServerConfig>): Promise<void>;
  registerGuard(guard: Guard): Disposable;
  readonly onDidChange: Event<void>;
}
/** Shape of an item in the History view, passed to menu commands. */
export interface HistoryItem { server: ServerConfig; record: DeployRecord; rel?: string }
