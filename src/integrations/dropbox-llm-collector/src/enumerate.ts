import type { Dropbox } from 'dropbox';
import type { files } from 'dropbox';
import { DropboxApiError, DropboxResetError } from './types.js';

/**
 * Sync a single Dropbox folder (recursively) using the delta cursor API.
 *
 * - If priorCursor is provided, calls filesListFolderContinue; on HTTP 409
 *   (cursor expired/invalid), throws DropboxResetError so the caller can retry
 *   with a fresh list_folder.
 * - Else calls filesListFolder with recursive:true.
 * - Pages through has_more automatically.
 *
 * Returns all Metadata entries (file, folder, deleted) plus the final cursor.
 */
export async function syncFolder(
  dbx: Dropbox,
  path: string,
  priorCursor: string | null,
): Promise<{ entries: files.MetadataReference[]; cursor: string }> {
  const entries: files.MetadataReference[] = [];

  if (priorCursor) {
    // Delta path — only changed entries since last cursor
    try {
      let res = await dbx.filesListFolderContinue({ cursor: priorCursor });
      entries.push(...(res.result.entries as files.MetadataReference[]));
      while (res.result.has_more) {
        res = await dbx.filesListFolderContinue({ cursor: res.result.cursor });
        entries.push(...(res.result.entries as files.MetadataReference[]));
      }
      return { entries, cursor: res.result.cursor };
    } catch (e: unknown) {
      if (isDropboxStatus(e, 409)) throw new DropboxResetError(path);
      throw wrapDropboxError(e);
    }
  } else {
    // Full listing — first time for this folder
    try {
      let res = await dbx.filesListFolder({ path, recursive: true, include_media_info: false });
      entries.push(...(res.result.entries as files.MetadataReference[]));
      while (res.result.has_more) {
        const cont = await dbx.filesListFolderContinue({ cursor: res.result.cursor });
        entries.push(...(cont.result.entries as files.MetadataReference[]));
        // Use the continue result for the next iteration check
        res = { ...res, result: { ...cont.result } };
      }
      return { entries, cursor: res.result.cursor };
    } catch (e: unknown) {
      throw wrapDropboxError(e);
    }
  }
}

function isDropboxStatus(e: unknown, status: number): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'status' in e &&
    (e as Record<string, unknown>).status === status
  );
}

function wrapDropboxError(e: unknown): Error {
  if (e instanceof Error) return e;
  if (typeof e === 'object' && e !== null && 'status' in e) {
    const err = e as Record<string, unknown>;
    const body = typeof err.error === 'string' ? err.error : JSON.stringify(err.error ?? '');
    return new DropboxApiError(Number(err.status), body);
  }
  return new Error(String(e));
}
