// Streams every photo and video as one .zip, straight from R2, without holding files in memory.
// Files are stored (not compressed): photos and videos are already compressed, and this keeps
// CPU low. ZIP64 is used automatically when the archive passes 4 GB.
import { crc32 } from "node:zlib";

const enc = new TextEncoder();
const MAX32 = 0xffffffff; // the "see ZIP64 record" marker
const LIMIT = 0xffffffff; // sizes/offsets at or past this need ZIP64

// Zip files store local wall-clock time, so convert to the event's time zone.
let tz = "UTC";
export function setZipTimeZone(zone) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); tz = zone; } catch (_) { tz = "UTC"; }
}
function dosDateTime(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));
  const time = (parts.hour << 11) | (parts.minute << 5) | (parts.second >> 1);
  const date = (Math.max(0, parts.year - 1980) << 9) | (parts.month << 5) | parts.day;
  return { time, date };
}

// Plans the archive: file names, offsets and the exact total size (so browsers can show progress).
export function planZip(items) {
  let offset = 0;
  const entries = items.map((it) => {
    const name = enc.encode(it.name);
    const big = it.size >= LIMIT;
    const e = { ...it, nameBytes: name, offset, big };
    offset += 30 + name.length + it.size + (big ? 24 : 16);
    return e;
  });
  const cdStart = offset;
  let cdSize = 0;
  for (const e of entries) {
    e.zip64cd = e.big || e.offset >= LIMIT;
    cdSize += 46 + e.nameBytes.length + (e.zip64cd ? 28 : 0);
  }
  const zip64end = entries.length >= 0xffff || cdStart >= LIMIT || cdSize >= LIMIT || entries.some((e) => e.zip64cd);
  const total = cdStart + cdSize + (zip64end ? 56 + 20 : 0) + 22;
  return { entries, cdStart, cdSize, zip64end, total };
}

function localHeader(e) {
  const b = new DataView(new ArrayBuffer(30));
  const { time, date } = dosDateTime(e.date);
  b.setUint32(0, 0x04034b50, true);
  b.setUint16(4, e.big ? 45 : 20, true);
  b.setUint16(6, 0x0808, true); // sizes/CRC follow in a data descriptor; UTF-8 names
  b.setUint16(8, 0, true); // stored
  b.setUint16(10, time, true);
  b.setUint16(12, date, true);
  // CRC and sizes are zero here, given in the data descriptor.
  b.setUint16(26, e.nameBytes.length, true);
  return concat(new Uint8Array(b.buffer), e.nameBytes);
}

function dataDescriptor(e) {
  const b = new DataView(new ArrayBuffer(e.big ? 24 : 16));
  b.setUint32(0, 0x08074b50, true);
  b.setUint32(4, e.crc >>> 0, true);
  if (e.big) {
    b.setBigUint64(8, BigInt(e.size), true);
    b.setBigUint64(16, BigInt(e.size), true);
  } else {
    b.setUint32(8, e.size, true);
    b.setUint32(12, e.size, true);
  }
  return new Uint8Array(b.buffer);
}

function centralEntry(e) {
  const extra = e.zip64cd ? 28 : 0;
  const b = new DataView(new ArrayBuffer(46 + e.nameBytes.length + extra));
  const { time, date } = dosDateTime(e.date);
  b.setUint32(0, 0x02014b50, true);
  b.setUint16(4, (3 << 8) | 45, true); // made by: Unix, spec 4.5
  b.setUint16(6, e.zip64cd ? 45 : 20, true);
  b.setUint16(8, 0x0808, true);
  b.setUint16(10, 0, true);
  b.setUint16(12, time, true);
  b.setUint16(14, date, true);
  b.setUint32(16, e.crc >>> 0, true);
  b.setUint32(20, e.zip64cd ? MAX32 : e.size, true);
  b.setUint32(24, e.zip64cd ? MAX32 : e.size, true);
  b.setUint16(28, e.nameBytes.length, true);
  b.setUint16(30, extra, true);
  b.setUint32(38, 0o100644 << 16, true); // regular file, rw-r--r--
  b.setUint32(42, e.zip64cd ? MAX32 : e.offset, true);
  const out = new Uint8Array(b.buffer);
  out.set(e.nameBytes, 46);
  if (extra) {
    const x = new DataView(b.buffer, 46 + e.nameBytes.length);
    x.setUint16(0, 1, true);
    x.setUint16(2, 24, true);
    x.setBigUint64(4, BigInt(e.size), true);
    x.setBigUint64(12, BigInt(e.size), true);
    x.setBigUint64(20, BigInt(e.offset), true);
  }
  return out;
}

function endRecords(plan) {
  const n = plan.entries.length;
  const parts = [];
  if (plan.zip64end) {
    const z = new DataView(new ArrayBuffer(56));
    z.setUint32(0, 0x06064b50, true);
    z.setBigUint64(4, 44n, true);
    z.setUint16(12, 45, true);
    z.setUint16(14, 45, true);
    z.setBigUint64(24, BigInt(n), true);
    z.setBigUint64(32, BigInt(n), true);
    z.setBigUint64(40, BigInt(plan.cdSize), true);
    z.setBigUint64(48, BigInt(plan.cdStart), true);
    const l = new DataView(new ArrayBuffer(20));
    l.setUint32(0, 0x07064b50, true);
    l.setBigUint64(8, BigInt(plan.cdStart + plan.cdSize), true);
    l.setUint32(16, 1, true);
    parts.push(new Uint8Array(z.buffer), new Uint8Array(l.buffer));
  }
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, plan.zip64end ? 0xffff : n, true);
  e.setUint16(10, plan.zip64end ? 0xffff : n, true);
  e.setUint32(12, plan.zip64end ? MAX32 : plan.cdSize, true);
  e.setUint32(16, plan.zip64end ? MAX32 : plan.cdStart, true);
  parts.push(new Uint8Array(e.buffer));
  return concat(...parts);
}

function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// items: [{ key, name, size, date }] -> writes the zip into `writable`.
export async function writeZip(bucket, plan, writable) {
  const w = writable.getWriter();
  const write = async (chunk) => { await w.ready; await w.write(chunk); };
  try {
    for (const e of plan.entries) {
      await write(localHeader(e));
      const obj = await bucket.get(e.key);
      if (!obj) throw new Error(`Missing ${e.key}`);
      let crc = 0, seen = 0;
      const reader = obj.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        crc = crc32(value, crc);
        seen += value.length;
        await write(value);
      }
      if (seen !== e.size) throw new Error(`Size changed for ${e.key}`);
      e.crc = crc;
      await write(dataDescriptor(e));
    }
    for (const e of plan.entries) await write(centralEntry(e));
    await write(endRecords(plan));
    await w.close();
  } catch (err) {
    console.error(err);
    await w.abort(err).catch(() => {});
  }
}
