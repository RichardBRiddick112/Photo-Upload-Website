// Works out when a photo or video was taken, using only the file on the guest's device.
//   Photos (JPEG/HEIC): EXIF DateTimeOriginal (+ OffsetTimeOriginal when present)
//   Videos (MP4/MOV):   the "mvhd" creation time
// Falls back to the file's last-modified time, which for a fresh camera shot is the capture time.
// Exposes window.captureTime(file) -> Promise<number> (ms since 1970).
(() => {
  const HEAD = 1024 * 1024; // metadata lives near the start (or, for some videos, the end)
  const MIN = Date.UTC(2000, 0, 1);
  const plausible = (t) => Number.isFinite(t) && t > MIN && t < Date.now() + 2 * 86400000;

  async function bytes(blob) {
    return new Uint8Array(await blob.arrayBuffer());
  }

  // Find a byte pattern in a Uint8Array.
  function find(buf, pat, from = 0) {
    outer: for (let i = from; i <= buf.length - pat.length; i++) {
      for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
      return i;
    }
    return -1;
  }

  // ---------- EXIF (JPEG and HEIC both store a TIFF block after "Exif\0\0") ----------
  function exifTime(buf) {
    const EXIF = [0x45, 0x78, 0x69, 0x66, 0, 0];
    let at = 0;
    while ((at = find(buf, EXIF, at)) !== -1) {
      const t = parseTiff(buf, at + 6);
      if (t) return t;
      at += 6;
    }
    return null;
  }

  function parseTiff(buf, base) {
    if (base + 8 > buf.length) return null;
    const le = buf[base] === 0x49 && buf[base + 1] === 0x49;
    const be = buf[base] === 0x4d && buf[base + 1] === 0x4d;
    if (!le && !be) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const u16 = (o) => dv.getUint16(base + o, le);
    const u32 = (o) => dv.getUint32(base + o, le);
    if (u16(2) !== 42) return null;

    const readIfd = (off) => {
      const tags = {};
      if (base + off + 2 > buf.length) return tags;
      const n = u16(off);
      for (let k = 0; k < n; k++) {
        const e = off + 2 + k * 12;
        if (base + e + 12 > buf.length) break;
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
        if (type === 2) { // ASCII
          const start = count > 4 ? u32(e + 8) : e + 8;
          let str = "";
          for (let c = 0; c < count - 1 && base + start + c < buf.length; c++) str += String.fromCharCode(buf[base + start + c]);
          tags[tag] = str;
        } else if (type === 4) {
          tags[tag] = u32(e + 8);
        }
      }
      return tags;
    };

    try {
      const ifd0 = readIfd(u32(4));
      const exif = ifd0[0x8769] ? readIfd(ifd0[0x8769]) : {};
      const when = exif[0x9003] || exif[0x9004] || ifd0[0x0132];
      return parseExifDate(when, exif[0x9011] || exif[0x9010]);
    } catch (_) {
      return null;
    }
  }

  // "2026:06:14 17:32:05" (+ optional "-07:00"). Without an offset, it's read as the
  // guest's local time, which is right for guests at the same event.
  function parseExifDate(s, offset) {
    const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s || "");
    if (!m) return null;
    const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
    const o = /^([+-])(\d{2}):(\d{2})$/.exec(offset || "");
    const t = o
      ? Date.UTC(y, mo - 1, d, h, mi, se) - (o[1] === "-" ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) * 60000
      : new Date(y, mo - 1, d, h, mi, se).getTime();
    return plausible(t) ? t : null;
  }

  // ---------- MP4 / MOV ----------
  function mvhdTime(buf) {
    const at = find(buf, [0x6d, 0x76, 0x68, 0x64]); // "mvhd"
    if (at === -1 || at + 16 > buf.length) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const version = buf[at + 4];
    const secs = version === 1
      ? dv.getUint32(at + 8) * 4294967296 + dv.getUint32(at + 12)
      : dv.getUint32(at + 8);
    if (!secs) return null;
    const t = (secs - 2082844800) * 1000; // seconds since 1904 -> ms since 1970 (UTC)
    return plausible(t) ? t : null;
  }

  window.captureTime = async function captureTime(file) {
    let t = null;
    try {
      const isVideo = (file.type || "").startsWith("video/");
      const head = await bytes(file.slice(0, HEAD));
      if (isVideo) {
        t = mvhdTime(head);
        if (!t && file.size > HEAD) t = mvhdTime(await bytes(file.slice(Math.max(HEAD, file.size - 4 * HEAD))));
      } else {
        t = exifTime(head);
      }
    } catch (_) {}
    if (!t && plausible(file.lastModified)) t = file.lastModified;
    return t || Date.now();
  };
})();
