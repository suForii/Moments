/**
 * Builds a .zip of files without compressing them. Photos are already compressed JPEGs,
 * so storing them as they are is fast and keeps the zip the same size.
 */
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// MS-DOS date and time, which zip uses for every entry.
function dosTime(date) {
  return [
    (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  ];
}

/** files: [{ name, data: Uint8Array }]. Returns a Blob of type application/zip. */
export function makeZip(files, date = new Date()) {
  const [time, day] = dosTime(date),
    encoder = new TextEncoder(),
    parts = [],
    central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = encoder.encode(name),
      crc = crc32(data),
      local = new DataView(new ArrayBuffer(30));
    // Local file header: signature, version 2.0, UTF-8 names, no compression.
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(local, nameBytes, data);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, 0, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, day, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, data.length, true);
    entry.setUint16(28, nameBytes.length, true);
    entry.setUint32(42, offset, true);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const size = central.reduce((n, part) => n + part.byteLength, 0),
    end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

/** Gives each photo a safe file name, adding (2), (3)… when names repeat. */
export function fileNames(names) {
  const seen = new Map();
  return names.map((raw) => {
    const base =
      raw
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-z0-9_ -]+/gi, '-')
        .trim() || 'moment';
    const n = (seen.get(base.toLowerCase()) || 0) + 1;
    seen.set(base.toLowerCase(), n);
    return `${base}${n > 1 ? ` (${n})` : ''}.jpg`;
  });
}
