/**
 * Minimal zero-dependency RFC-1951 / PKZIP 2.0 archive builder using Node's built-in `node:zlib`.
 * Supports UTF-8 entry names (general purpose flag bit 11), DEFLATE compression with automatic
 * STORE fallback for already-compressed formats (PNG/JPG/WebP), and standard IEEE CRC-32.
 */
import { promisify } from "node:util";
import { deflateRaw, deflateRawSync } from "node:zlib";

const deflateRawAsync = promisify(deflateRaw);

export interface ZipEntryInput {
  /** Entry path/filename inside the archive (sanitized to prevent zip-slip). */
  name: string;
  /** Raw file content bytes. */
  data: Buffer;
  /** Optional last-modified timestamp (defaults to now). */
  mtime?: Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const ALREADY_COMPRESSED_EXT_RE = /\.(?:png|jpe?g|webp|gif|zip|gz|mp4|mp3|aac|woff2)$/i;

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/** Sanitize an archive entry name to prevent Zip Slip traversal (`../`, leading `/`, Windows drives, NUL). */
export function sanitizeZipEntryName(rawName: string, fallback: string): string {
  const cleaned = rawName
    .replace(/\\/g, "/")
    .replace(/\0/g, "")
    .split("/")
    .map((seg) => seg.replace(/^[A-Za-z]:/, "").trim())
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  const trimmed = [...cleaned].slice(0, 180).join("").replace(/\/+$/, "");
  return trimmed || fallback;
}

interface PreparedZipEntry {
  safeName: string;
  nameBytes: Buffer;
  raw: Buffer;
  checksum: number;
  dosTime: number;
  dosDate: number;
  shouldDeflate: boolean;
}

function prepareZipEntries(entries: readonly ZipEntryInput[]): PreparedZipEntry[] {
  if (entries.length > 0xffff) {
    throw new Error("ZIP 归档文件数量超出 ZIP32 上限（65535）。");
  }
  const seenNames = new Set<string>();
  const prepared: PreparedZipEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    let safeName = sanitizeZipEntryName(entry.name, `file-${i + 1}`);
    if (seenNames.has(safeName)) {
      const dot = safeName.lastIndexOf(".");
      const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
      const ext = dot > 0 ? safeName.slice(dot) : "";
      let seq = 2;
      while (seenNames.has(`${stem}-${seq}${ext}`)) seq += 1;
      safeName = `${stem}-${seq}${ext}`;
    }
    seenNames.add(safeName);
    const raw = entry.data;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());
    prepared.push({
      safeName,
      nameBytes: Buffer.from(safeName, "utf8"),
      raw,
      checksum: crc32(raw),
      dosTime,
      dosDate,
      shouldDeflate: raw.length > 64 && !ALREADY_COMPRESSED_EXT_RE.test(safeName),
    });
  }
  return prepared;
}

interface CompressedZipEntry extends PreparedZipEntry {
  method: number;
  payload: Buffer;
}

function assembleZipArchive(entries: readonly CompressedZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const { nameBytes, raw, checksum, dosTime, dosDate, method, payload } = entry;

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localChunks.push(localHeader, nameBytes, payload);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir header signature
    centralHeader.writeUInt16LE(0x0314, 4); // version made by: Unix (3) + 2.0 (20)
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0x81a40000, 38); // external attrs: -rw-r--r--
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
    if (offset > 0xffffffff) {
      throw new Error("ZIP 归档体积超出 ZIP32 4 GiB 上限。");
    }
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

/** Build a standards-compliant `.zip` archive buffer synchronously (preserved for sync callers/tests). */
export function buildZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  const prepared = prepareZipEntries(entries);
  const compressed: CompressedZipEntry[] = prepared.map((entry) => {
    let method = 0; // STORE
    let payload: Buffer = entry.raw;
    if (entry.shouldDeflate) {
      const deflated = deflateRawSync(entry.raw, { level: 6 });
      if (deflated.length < entry.raw.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }
    return { ...entry, method, payload };
  });
  return assembleZipArchive(compressed);
}

/** Build a standards-compliant `.zip` archive buffer asynchronously without blocking the event loop. */
export async function createZipBufferAsync(entries: readonly ZipEntryInput[]): Promise<Buffer> {
  const prepared = prepareZipEntries(entries);
  const compressed: CompressedZipEntry[] = [];
  for (const entry of prepared) {
    let method = 0; // STORE
    let payload: Buffer = entry.raw;
    if (entry.shouldDeflate) {
      const deflated = await deflateRawAsync(entry.raw, { level: 6 });
      if (deflated.length < entry.raw.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }
    compressed.push({ ...entry, method, payload });
  }
  return assembleZipArchive(compressed);
}

/** Compatibility aliases for callers importing createZipBuffer / buildZipBufferAsync. */
export const createZipBuffer = buildZipBuffer;
export const buildZipBufferAsync = createZipBufferAsync;
