import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { NoteSnapshot } from './git-notes.js';

const exec = promisify(execFile);
const maxImageBytes = 5 * 1024 * 1024;
const maxPdfBytes = 100 * 1024 * 1024;
const types: Partial<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
};

export const attachmentType = (path: string) => types[extname(path).toLowerCase()];

function matchesImageType(bytes: Buffer, type: string) {
  switch (type) {
    case 'image/png': return bytes.length >= 57 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
      && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082';
    // Motion Photo JPEGs can carry a video after the still image.
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
      && bytes.includes(Buffer.from('ffd9', 'hex'), 3);
    case 'image/gif': return bytes.length > 14 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))
      && bytes.at(-1) === 0x3b;
    case 'image/webp': return bytes.length > 20 && bytes.toString('latin1', 0, 4) === 'RIFF'
      && bytes.toString('latin1', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8;
    default: return false;
  }
}

export async function readAttachmentImage(view: NoteSnapshot, oid: string, type: string, page?: number):
  Promise<{ mimeType: string; data: string } | { status: number; error: string }> {
  const totalBytes = await view.blobSize(oid);
  if (totalBytes > (type === 'application/pdf' ? maxPdfBytes : maxImageBytes)) {
    return { status: 413, error: 'attachment_too_large' };
  }
  if (type !== 'application/pdf') {
    const bytes = await view.readBlob(oid, 0, totalBytes);
    if (!matchesImageType(bytes, type)) return { status: 422, error: 'invalid_image' };
    return { mimeType: type, data: bytes.toString('base64') };
  }
  const dir = await mkdtemp(join(tmpdir(), 'bridge-pdf-'));
  try {
    const file = join(dir, 'attachment.pdf');
    await view.copyBlob(oid, file);
    const selected = String(page);
    try {
      const { stdout } = await exec('pdftoppm', ['-f', selected, '-l', selected, '-singlefile', '-scale-to', '1200', '-png', file], {
        encoding: 'buffer', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: maxImageBytes,
      });
      if (matchesImageType(stdout, 'image/png')) return { mimeType: 'image/png', data: stdout.toString('base64') };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { status: 503, error: 'pdf_renderer_unavailable' };
      }
    }
    return { status: 422, error: 'pdf_page_unavailable' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
