export interface Secrets {
  app_key: string;
  app_secret: string;
  refresh_token: string;
}

export interface FileFingerprint {
  path_lower: string;
  content_hash: string;
  server_modified: string;
  size: number;
}

export interface State {
  schema_version: 1;
  last_run_at: string | null;
  /** Per-folder delta cursors keyed by path_lower */
  folder_cursors: Record<string, string>;
  /** Per-file change detection keyed by path_lower */
  file_fingerprints: Record<string, FileFingerprint>;
  /** Discovered _llm/ paths to poll */
  discovered_paths: string[];
  /** ISO timestamp of last discovery run */
  discovered_at: string | null;
}

export class DropboxApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`Dropbox API HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

/** Signals that the folder cursor is invalid (HTTP 409); caller should restart
 *  with a fresh list_folder against the same path. */
export class DropboxResetError extends Error {
  constructor(public path: string) {
    super(`Dropbox cursor invalid for path ${path}; restart required`);
  }
}
