import type { Note, NoteSummary, Folder } from './types.js';
import { GranolaApiError, NoteNotReadyError } from './types.js';

const BASE = 'https://public-api.granola.ai';

function headers(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
}

export async function listNotes(apiKey: string, since?: string): Promise<NoteSummary[]> {
  const out: NoteSummary[] = [];
  let cursor: string | null = null;
  do {
    const url = new URL(`${BASE}/v1/notes`);
    if (since) url.searchParams.set('created_after', since);
    url.searchParams.set('page_size', '30');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, { headers: headers(apiKey) });
    if (!res.ok) throw new GranolaApiError(res.status, await res.text());
    const body = await res.json() as { notes: NoteSummary[]; hasMore: boolean; cursor: string | null };
    out.push(...body.notes);
    cursor = body.hasMore ? body.cursor : null;
  } while (cursor);
  return out;
}

export async function getNote(apiKey: string, id: string): Promise<Note> {
  const url = `${BASE}/v1/notes/${id}?include=transcript`;
  const res = await fetch(url, { headers: headers(apiKey) });
  if (res.status === 404) throw new NoteNotReadyError(id);
  if (!res.ok) throw new GranolaApiError(res.status, await res.text());
  return await res.json() as Note;
}

export async function listFolders(apiKey: string): Promise<Folder[]> {
  const out: Folder[] = [];
  let cursor: string | null = null;
  do {
    const url = new URL(`${BASE}/v1/folders`);
    url.searchParams.set('page_size', '30');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, { headers: headers(apiKey) });
    if (!res.ok) throw new GranolaApiError(res.status, await res.text());
    const body = await res.json() as { folders: Folder[]; hasMore: boolean; cursor: string | null };
    out.push(...body.folders);
    cursor = body.hasMore ? body.cursor : null;
  } while (cursor);
  return out;
}
