/**
 * Tests for src/core/binary-extract/extract.ts.
 *
 * Drives every branch of the ExtractResult tagged union via the _exec
 * test seam — no real markitdown install, no real filesystem (except
 * tmpdir for sizing).
 *
 * Pins the IRON-RULE contracts:
 *   - argv-only invocation (no shell metachar can land in the command)
 *   - converter_missing short-circuit when probe fails
 *   - oversize, empty_output, unsupported_format skips
 *   - timeout + non-zero-exit failures captured as `fail` not `throw`
 */

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  extractBinary,
  fileMatchesFormats,
  SUPPORTED_EXTENSIONS_LIST,
  type ExecFileSyncLike,
} from '../../src/core/binary-extract/extract.ts';

/**
 * Helper: build an exec stub that returns ok for `which` (so the probe
 * passes) and routes converter calls to the provided handler.
 */
function execStub(opts: {
  whichOk?: boolean;
  onConverter?: (cmd: string, args: readonly string[]) => string | never;
}): ExecFileSyncLike {
  return (cmd, args, _opts) => {
    if (cmd === 'which') {
      if (opts.whichOk === false) {
        const err = new Error(`${args[0]}: not found`);
        throw err;
      }
      return `/usr/bin/${args[0]}\n`;
    }
    if (opts.onConverter) {
      return opts.onConverter(cmd, args);
    }
    return '';
  };
}

function tmpFile(name: string, body = 'binary-bytes'): string {
  const dir = mkdtempSync(join(tmpdir(), 'extract-test-'));
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
}

describe('extractBinary — extension allow-list', () => {
  it('skips unsupported_format for .txt', async () => {
    const path = tmpFile('foo.txt');
    const r = await extractBinary(path, { _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'unsupported_format' });
    rmSync(path, { force: true });
  });

  it('skips unsupported_format for .png', async () => {
    const path = tmpFile('foo.png');
    const r = await extractBinary(path, { _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'unsupported_format' });
    rmSync(path, { force: true });
  });

  it('skips unsupported_format for files with no extension', async () => {
    const path = tmpFile('noext');
    const r = await extractBinary(path, { _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'unsupported_format' });
    rmSync(path, { force: true });
  });

  it('case-insensitive on extension (FOO.PDF accepted)', async () => {
    const path = tmpFile('FOO.PDF', 'x'.repeat(100));
    const exec = execStub({
      onConverter: () => '# Hello world\n\nThis is the extracted body.',
    });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });
});

describe('extractBinary — converter_missing short-circuit', () => {
  it('skips converter_missing when probe says off', async () => {
    const path = tmpFile('foo.pdf');
    const r = await extractBinary(path, { _converterAvailable: false });
    expect(r).toEqual({ kind: 'skip', reason: 'converter_missing' });
    rmSync(path, { force: true });
  });

  it('skips converter_missing when execFile-based which probe throws', async () => {
    const path = tmpFile('foo.pdf');
    const exec = execStub({ whichOk: false });
    const r = await extractBinary(path, { _exec: exec });
    expect(r).toEqual({ kind: 'skip', reason: 'converter_missing' });
    rmSync(path, { force: true });
  });
});

describe('extractBinary — oversize', () => {
  it('skips oversize when fileSize > maxBytes', async () => {
    const path = tmpFile('big.pdf');
    const r = await extractBinary(path, {
      _converterAvailable: true,
      fileSize: 100_000_000,
      maxBytes: 50_000_000,
    });
    expect(r).toEqual({ kind: 'skip', reason: 'oversize' });
    rmSync(path, { force: true });
  });

  it('accepts exactly at maxBytes (boundary)', async () => {
    const path = tmpFile('exactly.pdf');
    const exec = execStub({
      onConverter: () => '# extracted '.repeat(20),
    });
    const r = await extractBinary(path, {
      _exec: exec,
      _converterAvailable: true,
      fileSize: 50_000_000,
      maxBytes: 50_000_000,
    });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });
});

describe('extractBinary — happy path', () => {
  it('returns ok with markdown body for a PDF', async () => {
    const path = tmpFile('doc.pdf');
    const body = '# Title\n\nFirst paragraph with several words to clear the floor.';
    const exec = execStub({ onConverter: () => body });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r).toEqual({ kind: 'ok', markdown: body });
    rmSync(path, { force: true });
  });

  it('returns ok for DOCX', async () => {
    const path = tmpFile('doc.docx');
    const exec = execStub({ onConverter: () => '# DocX content with enough text body.' });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });

  it('returns ok for PPTX', async () => {
    const path = tmpFile('slides.pptx');
    const exec = execStub({ onConverter: () => '# Slide content with text on it' });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });

  it('returns ok for XLSX', async () => {
    const path = tmpFile('sheet.xlsx');
    const exec = execStub({
      onConverter: () => '| col | col |\n|---|---|\n| a | b |\n| c | d |',
    });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });
});

describe('extractBinary — empty_output guard', () => {
  it('skips empty_output when converter returns no content', async () => {
    const path = tmpFile('blank.pdf');
    const exec = execStub({ onConverter: () => '' });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'empty_output' });
    rmSync(path, { force: true });
  });

  it('skips empty_output when converter returns only whitespace', async () => {
    const path = tmpFile('ws.pdf');
    const exec = execStub({ onConverter: () => '   \n\n\t\t  \n' });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'empty_output' });
    rmSync(path, { force: true });
  });

  it('skips empty_output when converter returns <16 non-whitespace chars', async () => {
    const path = tmpFile('short.pdf');
    const exec = execStub({ onConverter: () => '# Hi\n' }); // 4 non-ws chars
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r).toEqual({ kind: 'skip', reason: 'empty_output' });
    rmSync(path, { force: true });
  });

  it('accepts exactly 16 non-whitespace chars (boundary)', async () => {
    const path = tmpFile('boundary.pdf');
    // 'abcdefghijklmnop' = 16 chars
    const exec = execStub({ onConverter: () => 'abcdefghijklmnop' });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('ok');
    rmSync(path, { force: true });
  });
});

describe('extractBinary — failure surfaces', () => {
  it('returns fail with timeout reason on ETIMEDOUT', async () => {
    const path = tmpFile('hang.pdf');
    const exec = execStub({
      onConverter: () => {
        const err = new Error('timed out') as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        throw err;
      },
    });
    const r = await extractBinary(path, {
      _exec: exec,
      _converterAvailable: true,
      timeoutMs: 5000,
    });
    expect(r.kind).toBe('fail');
    if (r.kind === 'fail') expect(r.reason).toContain('timeout after 5000ms');
    rmSync(path, { force: true });
  });

  it('returns fail with stderr text on non-zero exit', async () => {
    const path = tmpFile('corrupt.pdf');
    const exec = execStub({
      onConverter: () => {
        const err = new Error('command failed') as NodeJS.ErrnoException & { stderr: string };
        err.stderr = 'PDFKit: file appears to be corrupted';
        throw err;
      },
    });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('fail');
    if (r.kind === 'fail') {
      expect(r.reason).toBe('PDFKit: file appears to be corrupted');
    }
    rmSync(path, { force: true });
  });

  it('truncates very long stderr to 200 chars', async () => {
    const path = tmpFile('verbose.pdf');
    const long = 'x'.repeat(5000);
    const exec = execStub({
      onConverter: () => {
        const err = new Error('command failed') as NodeJS.ErrnoException & { stderr: string };
        err.stderr = long;
        throw err;
      },
    });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('fail');
    if (r.kind === 'fail') {
      expect(r.reason.length).toBe(200);
    }
    rmSync(path, { force: true });
  });

  it('falls back to error message when stderr is undefined', async () => {
    const path = tmpFile('weird.pdf');
    const exec = execStub({
      onConverter: () => {
        throw new Error('spawn ENOENT');
      },
    });
    const r = await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(r.kind).toBe('fail');
    if (r.kind === 'fail') {
      expect(r.reason).toContain('spawn ENOENT');
    }
    rmSync(path, { force: true });
  });

  it('returns fail when statSync fails (file gone mid-scan)', async () => {
    const r = await extractBinary('/nonexistent/path/that/disappeared.pdf', {
      _converterAvailable: true,
    });
    expect(r.kind).toBe('fail');
    if (r.kind === 'fail') {
      expect(r.reason).toContain('stat failed');
    }
  });
});

describe('extractBinary — argv-only invocation (security regression)', () => {
  it('passes binaryPath as a single argv element (no shell-metachar injection surface)', async () => {
    const path = tmpFile('foo.pdf');
    const captured: { cmd?: string; args?: readonly string[] } = {};
    const exec: ExecFileSyncLike = (cmd, args) => {
      if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
      captured.cmd = cmd;
      captured.args = args;
      return '# extracted body with enough content';
    };
    await extractBinary(path, { _exec: exec, _converterAvailable: true });
    expect(captured.cmd).toBe('markitdown');
    expect(captured.args).toEqual([path]);
    rmSync(path, { force: true });
  });

  it('honors the converter override but still as an argv name', async () => {
    const path = tmpFile('foo.pdf');
    const captured: { cmd?: string } = {};
    const exec: ExecFileSyncLike = (cmd, args) => {
      if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
      captured.cmd = cmd;
      return '# extracted body with enough content';
    };
    await extractBinary(path, {
      _exec: exec,
      _converterAvailable: true,
      converter: 'docling',
    });
    expect(captured.cmd).toBe('docling');
    rmSync(path, { force: true });
  });
});

describe('fileMatchesFormats — helper', () => {
  it('matches by lowercase extension', () => {
    expect(fileMatchesFormats('foo.pdf', new Set(['pdf']))).toBe(true);
    expect(fileMatchesFormats('foo.PDF', new Set(['pdf']))).toBe(true);
    expect(fileMatchesFormats('foo.docx', new Set(['pdf']))).toBe(false);
  });

  it('accepts an array of formats too', () => {
    expect(fileMatchesFormats('foo.pdf', ['pdf', 'docx'])).toBe(true);
  });

  it('returns false for files without extension', () => {
    expect(fileMatchesFormats('Makefile', ['pdf'])).toBe(false);
  });

  it('SUPPORTED_EXTENSIONS_LIST covers the four declared formats', () => {
    expect(SUPPORTED_EXTENSIONS_LIST.sort()).toEqual(
      ['.docx', '.pdf', '.pptx', '.xlsx'].sort(),
    );
  });
});
