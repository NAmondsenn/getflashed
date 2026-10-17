'use strict';
function varint(buf, p) {
  let n = 0n;
  for (let i = 0; i < 10; i++) {
    if (p >= buf.length) throw new Error('Truncated protobuf');
    const b = buf[p++]; n |= BigInt(b & 127) << BigInt(7 * i);
    if (b < 128) { if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Protobuf integer too large'); return [Number(n), p]; }
  }
  throw new Error('Invalid protobuf varint');
}
function fields(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('Invalid protobuf data');
  const result = [];
  for (let p = 0; p < buf.length;) {
    let key, value; [key, p] = varint(buf, p);
    const field = Math.floor(key / 8), wire = key % 8;
    if (!field || field > 0x1fffffff || result.length >= 100000) throw new Error('Invalid protobuf field');
    if (wire === 0) [value, p] = varint(buf, p);
    else {
      let len;
      if (wire === 2) [len, p] = varint(buf, p);
      else if (wire === 1) len = 8;
      else if (wire === 5) len = 4;
      else throw new Error('Unsupported protobuf wire type');
      if (len > buf.length - p) throw new Error('Truncated protobuf');
      value = buf.subarray(p, p + len); p += len;
    }
    result.push({ field, wire, value });
  }
  return result;
}
const first = (list, field) => list.find(item => item.field === field)?.value;
module.exports = { varint, fields, first };
