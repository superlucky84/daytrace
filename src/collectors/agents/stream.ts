import fs from 'node:fs';
import type { ScanCursorRecord } from '../../core/types.js';

export interface StreamJsonlOptions {
  /** Maximum single JSON line bytes kept in memory before skipping as oversized dump (default 16 MiB). */
  maxLineBytes?: number;
}

export interface StreamJsonlResult {
  nextCursor: ScanCursorRecord;
  linesParsed: number;
  skippedMalformed: number;
  skippedOversized: number;
  wasReset: boolean;
  bytesRead: number;
}

const NEWLINE_BYTE = 0x0a;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Streams newly appended JSONL lines starting from the previous byte offset.
 * - Splits on raw byte 0x0a (`\n`) to avoid multi-byte UTF-8 offset drift.
 * - Resets to offset 0 when inode changes or file shrinks (rotation / truncation).
 * - Leaves incomplete trailing lines unconsumed so partial writes are picked up next scan.
 * - Never loads the entire file into memory (safe for 1GB+ raw agent logs).
 */
export async function streamIncrementalJsonl(
  filePath: string,
  prevCursor: ScanCursorRecord | null,
  onRecord: (record: Record<string, unknown>, lineByteOffset: number) => void,
  options: StreamJsonlOptions = {},
): Promise<StreamJsonlResult> {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }

  const inode = String(stat.ino);
  const mtimeMs = Math.floor(stat.mtimeMs);
  const fileSize = stat.size;

  const rotatedOrTruncated =
    prevCursor !== null &&
    (prevCursor.inode !== inode || fileSize < prevCursor.byte_offset);

  const startOffset =
    prevCursor === null || rotatedOrTruncated ? 0 : prevCursor.byte_offset;

  const preservedMeta: Record<string, unknown> =
    prevCursor && !rotatedOrTruncated ? { ...prevCursor.meta_json } : {};

  if (fileSize <= startOffset) {
    return {
      nextCursor: {
        file_path: filePath,
        inode,
        byte_offset: startOffset,
        mtime_ms: mtimeMs,
        meta_json: preservedMeta,
      },
      linesParsed: 0,
      skippedMalformed: 0,
      skippedOversized: 0,
      wasReset: rotatedOrTruncated,
      bytesRead: 0,
    };
  }

  let linesParsed = 0;
  let skippedMalformed = 0;
  let skippedOversized = 0;
  let bytesRead = 0;
  let consumedOffset = startOffset;

  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let droppingOversizedLine = false;
  let currentLineStartOffset = startOffset;

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath, {
      start: startOffset,
      highWaterMark: 64 * 1024,
    });

    stream.on('data', (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      bytesRead += chunk.length;

      let pos = 0;
      while (pos < chunk.length) {
        const nlIdx = chunk.indexOf(NEWLINE_BYTE, pos);
        if (nlIdx === -1) {
          const slice = chunk.subarray(pos);
          if (!droppingOversizedLine) {
            if (pendingBytes + slice.length > maxLineBytes) {
              droppingOversizedLine = true;
              pendingChunks = [];
              pendingBytes = 0;
            } else {
              pendingChunks.push(Buffer.from(slice));
              pendingBytes += slice.length;
            }
          }
          break;
        }

        const slice = chunk.subarray(pos, nlIdx); // excludes 0x0a
        const lineEndOffset = startOffset + bytesRead - chunk.length + nlIdx + 1;

        if (droppingOversizedLine || pendingBytes + slice.length > maxLineBytes) {
          skippedOversized++;
          droppingOversizedLine = false;
          pendingChunks = [];
          pendingBytes = 0;
          consumedOffset = lineEndOffset;
          currentLineStartOffset = lineEndOffset;
          pos = nlIdx + 1;
          continue;
        }

        const fullLineBuf =
          pendingChunks.length === 0
            ? slice
            : Buffer.concat([...pendingChunks, slice], pendingBytes + slice.length);

        pendingChunks = [];
        pendingBytes = 0;
        const lineStart = currentLineStartOffset;
        consumedOffset = lineEndOffset;
        currentLineStartOffset = lineEndOffset;
        pos = nlIdx + 1;

        const text = fullLineBuf.toString('utf8').trim();
        if (!text) continue;

        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            onRecord(parsed as Record<string, unknown>, lineStart);
            linesParsed++;
          } else {
            skippedMalformed++;
          }
        } catch {
          skippedMalformed++;
        }
      }
    });

    stream.on('error', reject);
    stream.on('end', () => resolve());
  });

  return {
    nextCursor: {
      file_path: filePath,
      inode,
      byte_offset: consumedOffset,
      mtime_ms: mtimeMs,
      meta_json: preservedMeta,
    },
    linesParsed,
    skippedMalformed,
    skippedOversized,
    wasReset: rotatedOrTruncated,
    bytesRead,
  };
}

// Discard stale parser state before the first callback on a replacement file.
export function validCursor(file: string, cursor: ScanCursorRecord | null) {
  if (!cursor) return null;
  const stat = fs.lstatSync(file);
  return String(stat.ino) === cursor.inode && stat.size >= cursor.byte_offset ? cursor : null;
}

// Discovery may encounter inaccessible agent homes and links to unrelated directories.
export function isLogDirectory(directory: string): boolean {
  try {
    return fs.lstatSync(directory).isDirectory();
  } catch {
    return false;
  }
}
