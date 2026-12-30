/**
 * Zero-dependency PKZIP 2.0 archive writer for browser extensions & Node.js.
 * Produces standard .trace.zip archives compatible with yaweb (Blood pkg/zip),
 * Python zipfile, Info-ZIP unzip, macOS Archive Utility, and Windows Explorer.
 *
 * Uses Web CompressionStream("deflate-raw") when available (Chrome 103+, Firefox 113+,
 * Node 20+) and transparently falls back to Stored (method 0) if unavailable or smaller.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream !== "function") {
    return null;
  }
  try {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Create a ZIP archive Uint8Array from entries:
 *   [{ name: "recording.har", data: string | Uint8Array, compress?: boolean }]
 */
export async function createZipBytes(files, options = {}) {
  const encoder = new TextEncoder();
  const now = options.date instanceof Date ? options.date : new Date();
  const { dosTime, dosDate } = toDosTimeDate(now);
  const useDeflate = options.compress !== false;

  const prepared = [];
  let localSectionLength = 0;
  let centralSectionLength = 0;

  for (const file of files) {
    const cleanName = String(file.name || "file").replace(/^\/+/, "");
    const nameBytes = encoder.encode(cleanName);
    const rawBytes =
      file.data instanceof Uint8Array
        ? file.data
        : typeof file.data === "string"
          ? encoder.encode(file.data)
          : new Uint8Array(file.data || 0);

    const crc = crc32(rawBytes);
    let method = 0; // Stored
    let payload = rawBytes;

    if (useDeflate && file.compress !== false && rawBytes.length > 64) {
      const deflated = await deflateRaw(rawBytes);
      if (deflated && deflated.length < rawBytes.length) {
        method = 8; // Deflated
        payload = deflated;
      }
    }

    const localOffset = localSectionLength;
    localSectionLength += 30 + nameBytes.length + payload.length;
    centralSectionLength += 46 + nameBytes.length;

    prepared.push({
      nameBytes,
      rawBytes,
      payload,
      crc,
      method,
      localOffset,
    });
  }

  const totalSize = localSectionLength + centralSectionLength + 22;
  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer);

  // 1. Write Local File Headers + Payloads
  let offset = 0;
  const UTF8_FLAG = 0x0800;

  for (const item of prepared) {
    view.setUint32(offset, 0x04034b50, true); // Local file header signature
    view.setUint16(offset + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 6, UTF8_FLAG, true); // UTF-8 filename flag
    view.setUint16(offset + 8, item.method, true); // Compression method (0 or 8)
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.payload.length, true); // Compressed size
    view.setUint32(offset + 22, item.rawBytes.length, true); // Uncompressed size
    view.setUint16(offset + 26, item.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true); // Extra field length
    offset += 30;

    output.set(item.nameBytes, offset);
    offset += item.nameBytes.length;

    output.set(item.payload, offset);
    offset += item.payload.length;
  }

  // 2. Write Central Directory Headers
  const centralDirOffset = offset;
  for (const item of prepared) {
    view.setUint32(offset, 0x02014b50, true); // Central directory signature
    view.setUint16(offset + 4, 20, true); // Version made by
    view.setUint16(offset + 6, 20, true); // Version needed
    view.setUint16(offset + 8, UTF8_FLAG, true);
    view.setUint16(offset + 10, item.method, true);
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.payload.length, true);
    view.setUint32(offset + 24, item.rawBytes.length, true);
    view.setUint16(offset + 28, item.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true); // Extra field length
    view.setUint16(offset + 32, 0, true); // Comment length
    view.setUint16(offset + 34, 0, true); // Disk number start
    view.setUint16(offset + 36, 0, true); // Internal file attributes
    view.setUint32(offset + 38, 0, true); // External file attributes
    view.setUint32(offset + 42, item.localOffset, true); // Relative offset of local header
    offset += 46;

    output.set(item.nameBytes, offset);
    offset += item.nameBytes.length;
  }

  // 3. Write End of Central Directory (EOCD)
  view.setUint32(offset, 0x06054b50, true); // EOCD signature
  view.setUint16(offset + 4, 0, true); // Disk number
  view.setUint16(offset + 6, 0, true); // Start disk
  view.setUint16(offset + 8, prepared.length, true); // Entries on disk
  view.setUint16(offset + 10, prepared.length, true); // Total entries
  view.setUint32(offset + 12, centralSectionLength, true); // Central dir size
  view.setUint32(offset + 16, centralDirOffset, true); // Central dir offset
  view.setUint16(offset + 20, 0, true); // Comment length

  return output;
}
