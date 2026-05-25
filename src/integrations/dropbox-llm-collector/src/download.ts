import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Dropbox } from 'dropbox';
import { DropboxApiError } from './types.js';

const DOWNLOAD_URL = 'https://content.dropboxapi.com/2/files/download';

/**
 * ASCII-safe serialization of a Dropbox-API-Arg object.
 * Non-ASCII characters (code points >= 0x80) in string values are escaped as
 * \uXXXX so the HTTP header stays within the printable-ASCII range required by
 * the Dropbox content endpoints.
 */
function asciiSafeArg(obj: Record<string, string>): string {
  // JSON.stringify produces valid JSON; then escape any non-ASCII chars
  return JSON.stringify(obj).replace(/[-￿]/g, (c) => {
    return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

/**
 * Download a Dropbox file by streaming the response body to disk.
 *
 * Bypasses the SDK's filesDownload() which buffers the entire response into
 * memory — fatal for large PDFs. Instead, POSTs directly to the Dropbox
 * content endpoint and pipes the response stream to a WriteStream.
 *
 * The accessToken is obtained by calling dbx.auth.checkAndRefreshAccessToken()
 * followed by dbx.auth.getAccessToken(). This ensures the SDK's auto-refresh
 * logic has run before we build the raw HTTP request.
 *
 * @returns { bytes } — total bytes written (from Content-Length header if
 *   available, otherwise counted from stream chunks).
 */
export async function downloadFile(
  dbx: Dropbox,
  pathLower: string,
  destPath: string,
): Promise<{ bytes: number }> {
  // Ensure the SDK has a live access token (triggers refresh if expired)
  // The Dropbox class exposes `auth` at runtime but not in its TypeScript types.
  const auth = (dbx as unknown as Record<string, unknown>).auth as {
    checkAndRefreshAccessToken: () => Promise<void>;
    getAccessToken: () => string;
  };
  await auth.checkAndRefreshAccessToken();
  const accessToken = auth.getAccessToken();

  const arg = asciiSafeArg({ path: pathLower });

  const res = await fetch(DOWNLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Dropbox-API-Arg': arg,
    },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '<unreadable>');
    throw new DropboxApiError(res.status, body);
  }

  if (!res.body) {
    throw new Error(`dropbox-llm-collector: no response body for ${pathLower}`);
  }

  // Ensure destination directory exists
  await mkdir(dirname(destPath), { recursive: true });

  // Stream response body → disk without buffering. pipeline() handles backpressure
  // and propagates errors in either direction (read or write), unlike a hand-wired
  // data/end/error chain. Single code path keeps the cleanup contract simple.
  const nodeReadable = Readable.fromWeb(res.body as unknown as import('stream/web').ReadableStream<Uint8Array>);
  const writeStream = createWriteStream(destPath);
  await pipeline(nodeReadable, writeStream);

  // Prefer the server-declared Content-Length when present (cheap; covers ~all
  // responses). Fall back to statting the file once pipeline resolved (the file
  // already exists at destPath on success).
  const contentLength = res.headers.get('Content-Length');
  const declaredBytes = contentLength ? parseInt(contentLength, 10) : NaN;
  if (Number.isFinite(declaredBytes)) return { bytes: declaredBytes };

  const { statSync } = await import('node:fs');
  return { bytes: statSync(destPath).size };
}
