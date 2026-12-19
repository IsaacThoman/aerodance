// Portable ZIPs: deterministic stored exports and bounded stored/deflated imports. Dance Studio
// writes and reads them; the game reads exported songs with them (apps/web/src/songs/customSongs.ts).
const encoder = new TextEncoder(), decoder = new TextDecoder();
const t0 = new Uint32Array(256), t1 = new Uint32Array(256), t2 = new Uint32Array(256), t3 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let n = i;
  for (let j = 0; j < 8; j++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  t0[i] = n >>> 0;
}
for (let i = 0; i < 256; i++) {
  t1[i] = (t0[i] >>> 8) ^ t0[t0[i] & 0xff];
  t2[i] = (t1[i] >>> 8) ^ t0[t1[i] & 0xff];
  t3[i] = (t2[i] >>> 8) ^ t0[t2[i] & 0xff];
}
function crc(bytes: Uint8Array) {
  let n = 0xffffffff, i = 0;
  const len = bytes.length, end4 = len - 3;
  while (i < end4) {
    n = t3[(n ^ bytes[i]) & 0xff] ^ t2[((n >>> 8) ^ bytes[i + 1]) & 0xff] ^
      t1[((n >>> 16) ^ bytes[i + 2]) & 0xff] ^ t0[((n >>> 24) ^ bytes[i + 3]) & 0xff];
    i += 4;
  }
  while (i < len) n = t0[(n ^ bytes[i++]) & 0xff] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}
export function safePath(name: string): boolean {
  return name.length > 0 && name.length <= 240 && !/[\\\0:]/.test(name) &&
    name.split("/").every(p => p && p !== "." && p !== "..");
}
export function makeZip(files: ReadonlyMap<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  if (files.size > 500) throw Error("Too many archive entries");
  const entries: { filename: Uint8Array; data: Uint8Array; checksum: number; offset: number }[] = [];
  let localSize = 0, centralSize = 0;
  for (const [name, data] of files) {
    if (!safePath(name)) throw Error("Unsafe archive path");
    const filename = encoder.encode(name);
    entries.push({ filename, data, checksum: crc(data), offset: localSize });
    localSize += 30 + filename.length + data.length;
    centralSize += 46 + filename.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22), v = new DataView(out.buffer);
  let at = 0;
  for (const { filename, data, checksum } of entries) {
    v.setUint32(at, 0x04034b50, true); v.setUint16(at + 4, 20, true);
    v.setUint16(at + 6, 0x800, true); v.setUint16(at + 12, 33, true);
    v.setUint32(at + 14, checksum, true); v.setUint32(at + 18, data.length, true);
    v.setUint32(at + 22, data.length, true); v.setUint16(at + 26, filename.length, true);
    at += 30;
    out.set(filename, at); at += filename.length;
    out.set(data, at); at += data.length;
  }
  for (const { filename, data, checksum, offset } of entries) {
    v.setUint32(at, 0x02014b50, true); v.setUint16(at + 4, 20, true);
    v.setUint16(at + 6, 20, true); v.setUint16(at + 8, 0x800, true); v.setUint16(at + 14, 33, true);
    v.setUint32(at + 16, checksum, true); v.setUint32(at + 20, data.length, true);
    v.setUint32(at + 24, data.length, true); v.setUint16(at + 28, filename.length, true);
    v.setUint32(at + 42, offset, true);
    at += 46;
    out.set(filename, at); at += filename.length;
  }
  v.setUint32(at, 0x06054b50, true); v.setUint16(at + 8, entries.length, true);
  v.setUint16(at + 10, entries.length, true); v.setUint32(at + 12, centralSize, true); v.setUint32(at + 16, localSize, true);
  return out;
}
async function inflate(source: Uint8Array, size: number): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter(), reader = ds.readable.getReader();
  const out = new Uint8Array(size);
  let total = 0;
  const chunk = source.buffer instanceof ArrayBuffer ? (source as Uint8Array<ArrayBuffer>) : new Uint8Array(source);
  const writing = writer.write(chunk).then(() => writer.close());
  writing.catch(() => {});
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.length > size) throw Error("Archive exceeds expanded limit");
      out.set(value, total);
      total += value.length;
    }
    await writing;
    return total === size ? out : out.subarray(0, total);
  } finally {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
  }
}
export async function readZip(bytes: Uint8Array, maxBytes = 256 * 1024 * 1024): Promise<Map<string, Uint8Array>> {
  if (bytes.length > maxBytes || bytes.length < 22) throw Error("Invalid/oversized ZIP");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557) && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < Math.max(0, bytes.length - 65557)) throw Error("Invalid ZIP");
  if (v.getUint16(end + 4, true) || v.getUint16(end + 6, true)) throw Error("Multi-disk ZIP unsupported");
  const count = v.getUint16(end + 10, true);
  if (count > 500) throw Error("Too many archive entries");
  let cursor = v.getUint32(end + 16, true), total = 0;
  const files = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || v.getUint32(cursor, true) !== 0x02014b50) throw Error("Invalid ZIP directory");
    const method = v.getUint16(cursor + 10, true), compressed = v.getUint32(cursor + 20, true),
      size = v.getUint32(cursor + 24, true), len = v.getUint16(cursor + 28, true),
      extra = v.getUint16(cursor + 30, true), comment = v.getUint16(cursor + 32, true), offset = v.getUint32(cursor + 42, true);
    if (cursor + 46 + len + extra + comment > end) throw Error("Truncated ZIP directory");
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + len));
    // Folder entries (archives zipped by the Finder or Explorer have them) hold no data.
    if (name.endsWith("/") && safePath(name.slice(0, -1)) && !size && !compressed) { cursor += 46 + len + extra + comment; continue; }
    if (!safePath(name) || files.has(name) || ((v.getUint32(cursor + 38, true) >>> 16) & 0xf000) === 0xa000)
      throw Error("Unsafe/duplicate ZIP entry");
    if (v.getUint16(cursor + 8, true) & 1) throw Error("Encrypted ZIP unsupported");
    total += size;
    if (total > maxBytes) throw Error("Archive exceeds expanded limit");
    if (offset + 30 > cursor || v.getUint32(offset, true) !== 0x04034b50) throw Error("Invalid ZIP entry");
    const begin = offset + 30 + v.getUint16(offset + 26, true) + v.getUint16(offset + 28, true);
    if (begin + compressed > cursor) throw Error("Truncated ZIP");
    const source = bytes.subarray(begin, begin + compressed);
    const data = method === 0 ? source : method === 8 ? await inflate(source, size) : null;
    if (!data || data.length !== size || crc(data) !== v.getUint32(cursor + 16, true)) throw Error("Invalid ZIP content/checksum");
    files.set(name, data); cursor += 46 + len + extra + comment;
  }
  return files;
}
