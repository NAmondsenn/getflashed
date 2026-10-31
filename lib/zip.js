'use strict';
// Anki packages are read in memory; archive paths are never written to disk.
const zlib = require('node:zlib');
const bad = message => { throw Object.assign(new Error(message), { code: 'BAD_ZIP' }); };
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = (n & 1) ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(buf) { let crc = 0xffffffff; for (const b of buf) crc = crcTable[(crc ^ b) & 255] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; }
function readZip(buf, { maxEntries = 20002, maxTotalBytes = 256 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) bad('Not a ZIP file');
  const safe64 = at => {
    if (at < 0 || at + 8 > buf.length) bad('Truncated ZIP64 data');
    const n = Number(buf.readBigUInt64LE(at)); if (!Number.isSafeInteger(n)) bad('ZIP size is too large'); return n;
  };
  let end = -1;
  for (let p = buf.length - 22, stop = Math.max(0, p - 65535); p >= stop; p--) {
    if (buf.readUInt32LE(p) === 0x06054b50 && p + 22 + buf.readUInt16LE(p + 20) === buf.length) { end = p; break; }
  }
  if (end < 0) bad('Not a ZIP file');
  if (buf.readUInt16LE(end + 4) || buf.readUInt16LE(end + 6)) bad('Split ZIP files are not supported');
  let count = buf.readUInt16LE(end + 10), offset = buf.readUInt32LE(end + 16), centralSize = buf.readUInt32LE(end + 12);
  if (buf.readUInt16LE(end + 8) !== count) bad('Split ZIP files are not supported');
  if (count === 65535 || offset === 0xffffffff || centralSize === 0xffffffff) {
    const loc = end - 20;
    if (loc < 0 || buf.readUInt32LE(loc) !== 0x07064b50 || buf.readUInt32LE(loc + 4) || buf.readUInt32LE(loc + 16) !== 1) bad('Damaged ZIP64 file');
    const at = safe64(loc + 8);
    if (at + 56 > loc || buf.readUInt32LE(at) !== 0x06064b50 || buf.readUInt32LE(at + 16) || buf.readUInt32LE(at + 20)) bad('Damaged ZIP64 file');
    count = safe64(at + 32); offset = safe64(at + 48); centralSize = safe64(at + 40);
    if (safe64(at + 24) !== count) bad('Split ZIP files are not supported');
  }
  if (count > maxEntries) bad('Archive contains too many files');
  if (offset + centralSize > end || offset < 0) bad('Damaged ZIP directory');
  const entries = new Map(); let p = offset, total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > offset + centralSize || buf.readUInt32LE(p) !== 0x02014b50) bad('Damaged ZIP directory');
    const flags = buf.readUInt16LE(p + 8), nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > offset + centralSize || buf.readUInt16LE(p + 34)) bad('Damaged ZIP entry');
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    if (!name || name.length > 1024 || /[\\\x00-\x1f]/.test(name) || name.startsWith('/') || name.includes(':') || name.split('/').includes('..') || entries.has(name)) bad('Unsafe or duplicate ZIP filename');
    if (flags & 1) bad('Encrypted ZIP files are not supported');
    const e = { name, flags, method: buf.readUInt16LE(p + 10), crc: buf.readUInt32LE(p + 16), compressedSize: buf.readUInt32LE(p + 20), size: buf.readUInt32LE(p + 24), offset: buf.readUInt32LE(p + 42) };
    if (![0, 8].includes(e.method)) bad('Unsupported ZIP compression method');
    const extraEnd = p + 46 + nameLen + extraLen;
    for (let q = p + 46 + nameLen; q < extraEnd;) {
      if (q + 4 > extraEnd) bad('Truncated ZIP extra data');
      const id = buf.readUInt16LE(q), len = buf.readUInt16LE(q + 2), stop = q + 4 + len; q += 4;
      if (stop > extraEnd) bad('Truncated ZIP extra data');
      if (id === 1) for (const key of ['size', 'compressedSize', 'offset']) if (e[key] === 0xffffffff) { if (q + 8 > stop) bad('Truncated ZIP64 entry'); e[key] = safe64(q); q += 8; }
      q = stop;
    }
    if ([e.size, e.compressedSize, e.offset].includes(0xffffffff)) bad('Missing ZIP64 sizes');
    total += e.size;
    if (total > maxTotalBytes || e.offset + 30 > offset) bad('Archive is too large or damaged');
    entries.set(name, e); p = next;
  }
  if (p !== offset + centralSize) bad('Damaged ZIP directory length');
  return {
    names: () => [...entries.keys()], has: name => entries.has(name), size: name => entries.get(name)?.size ?? 0,
    read(name, maxBytes = 128 * 1024 * 1024) {
      const e = entries.get(name); if (!e) bad(`${name} is missing from the archive`);
      if (e.size > maxBytes || e.compressedSize > maxTotalBytes) bad(`${name} is too large`);
      const at = e.offset;
      if (buf.readUInt32LE(at) !== 0x04034b50 || buf.readUInt16LE(at + 8) !== e.method || buf.readUInt16LE(at + 6) !== e.flags) bad('Damaged ZIP local header');
      const nl = buf.readUInt16LE(at + 26), xl = buf.readUInt16LE(at + 28), start = at + 30 + nl + xl;
      if (start + e.compressedSize > offset || buf.toString(e.flags & 0x800 ? 'utf8' : 'latin1', at + 30, at + 30 + nl) !== e.name) bad('Damaged ZIP entry range');
      const compressed = buf.subarray(start, start + e.compressedSize);
      let data;
      try { data = e.method === 0 ? compressed : zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, Math.min(maxBytes, e.size)) }); }
      catch { bad(`${name} could not be unpacked within the size limit`); }
      if (data.length !== e.size || crc32(data) !== e.crc) bad(`${name} failed its integrity check`);
      return data;
    },
  };
}
module.exports = { readZip, crc32 };
