'use strict';

/** Minimal read-only ZIP central-directory parser (Node built-ins only).
 *  Reads named small entries from a local archive; never extracts the whole
 *  file and never writes to the archive. */

const fs = require('fs');
const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** @returns {Array<{name:string,method:number,compressedSize:number,size:number,offset:number}>} */
function entries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const tailLen = Math.min(stat.size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) return [];
    const count = tail.readUInt16LE(eocd + 10);
    const cenOffset = tail.readUInt32LE(eocd + 16);
    const cen = Buffer.alloc(Math.max(0, stat.size - cenOffset));
    fs.readSync(fd, cen, 0, cen.length, cenOffset);
    const out = [];
    let pos = 0;
    for (let i = 0; i < count && pos + 46 <= cen.length; i++) {
      if (cen.readUInt32LE(pos) !== CEN_SIG) break;
      const method = cen.readUInt16LE(pos + 10);
      const compressedSize = cen.readUInt32LE(pos + 20);
      const size = cen.readUInt32LE(pos + 24);
      const nameLen = cen.readUInt16LE(pos + 28);
      const extraLen = cen.readUInt16LE(pos + 30);
      const commentLen = cen.readUInt16LE(pos + 32);
      const offset = cen.readUInt32LE(pos + 42);
      const name = cen.toString('utf8', pos + 46, pos + 46 + nameLen);
      out.push({ name, method, compressedSize, size, offset });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function readEntry(file, entry, maxBytes) {
  const limit = maxBytes || 4 * 1024 * 1024;
  if (entry.size > limit) return null;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(30);
    fs.readSync(fd, head, 0, 30, entry.offset);
    if (head.readUInt32LE(0) !== LOC_SIG) return null;
    const nameLen = head.readUInt16LE(26);
    const extraLen = head.readUInt16LE(28);
    const dataOffset = entry.offset + 30 + nameLen + extraLen;
    const raw = Buffer.alloc(entry.compressedSize);
    fs.readSync(fd, raw, 0, raw.length, dataOffset);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Find the first entry matching a predicate and return its Buffer. */
function readFirst(file, predicate, maxBytes) {
  for (const entry of entries(file)) {
    if (!predicate(entry.name)) continue;
    const data = readEntry(file, entry, maxBytes);
    if (data) return { name: entry.name, data };
  }
  return null;
}

module.exports = { entries, readEntry, readFirst };
