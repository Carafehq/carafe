import { readFileSync } from "fs";
import { zstdDecompressSync as nodeZstdDecompressSync } from "node:zlib";

/** Large enough for real Codex threads (the observed corpus includes >130MB). */
export const CODEX_MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

export interface CodexZstdHeader {
  declaredSize: number | null;
  headerBytes: number;
}

let readObserver: ((kind: "header" | "content", path: string) => void) | null = null;

/** Test/benchmark seam. It never changes the read path or source contents. */
export function setCodexCompressionReadObserver(observer: ((kind: "header" | "content", path: string) => void) | null): void {
  readObserver = observer;
}

function littleEndian(bytes: Uint8Array, start: number, length: number): number | null {
  if (start + length > bytes.length || length > 8) return null;
  let value = 0;
  for (let i = 0; i < length; i++) value += bytes[start + i]! * 2 ** (8 * i);
  return value;
}

/** Parse only the zstd frame header; no frame body is opened here. */
export function parseCodexZstdHeader(bytes: Uint8Array): CodexZstdHeader | null {
  if (bytes.length < 5 || bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd) return null;
  const descriptor = bytes[4]!;
  const fcsFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictionaryFlag = descriptor & 0x03;
  const dictionaryBytes = [0, 1, 2, 4][dictionaryFlag]!;
  const windowBytes = singleSegment ? 0 : 1;
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  const headerBytes = 5 + windowBytes + dictionaryBytes + fcsBytes;
  // Bit 3 is reserved and must be zero. Bit 2 is the content-checksum flag;
  // zstd's CLI enables it with --check and it does not change the header size.
  if (bytes.length < headerBytes || (descriptor & 0x08) !== 0) return null;
  if (fcsBytes === 0) return { declaredSize: null, headerBytes };
  const at = 5 + windowBytes + dictionaryBytes;
  const value = littleEndian(bytes, at, fcsBytes);
  if (value == null || value > CODEX_MAX_DECOMPRESSED_BYTES) return { declaredSize: value, headerBytes };
  // A two-byte FCS is stored with a 256-byte offset for zstd single frames.
  return { declaredSize: fcsFlag === 1 ? value + 256 : value, headerBytes };
}

export async function readCodexZstdHeader(path: string): Promise<CodexZstdHeader | null> {
  readObserver?.("header", path);
  try {
    const bytes = new Uint8Array(await Bun.file(path).slice(0, 32).arrayBuffer());
    return parseCodexZstdHeader(bytes);
  } catch {
    return null;
  }
}

export function decompressCodexZstd(bytes: Uint8Array, path = "<memory>", maxOutputLength = CODEX_MAX_DECOMPRESSED_BYTES): Buffer {
  readObserver?.("content", path);
  const header = parseCodexZstdHeader(bytes);
  if (!header) throw new Error(`Invalid Codex zstd frame: ${path}`);
  const out = Buffer.from(nodeZstdDecompressSync(bytes, { maxOutputLength }));
  if (out.length > maxOutputLength) throw new Error(`Codex rollout exceeds ${maxOutputLength} byte decompressed limit`);
  if (header.declaredSize != null && out.length !== header.declaredSize) throw new Error(`Incomplete Codex zstd frame: ${path}`);
  return out;
}

/** Kept for tests that need an in-memory frame without involving a source path. */
export function decompressCodexZstdFile(path: string): Buffer {
  return decompressCodexZstd(readFileSync(path), path);
}
