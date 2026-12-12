/* Pocket Scanner – facts about a photo FILE that help put pages in order ("Sort pages"):
 *   name     – the file name, e.g. "IMG_1234.JPG" (null if there is none);
 *   takenAt  – when the photo was taken, from the JPEG's EXIF data (DateTimeOriginal, with its
 *              sub-seconds and time-zone offset when present), in ms since 1970, or null;
 *   fileTime – the file's own date (File.lastModified), or null.
 *
 * readPhotoInfo(file) never throws. It reads at most the first 256 KB of the file: EXIF sits at the
 * start of a JPEG. HEIC, PNG and other formats give takenAt null (the iPhone photo picker hands over
 * JPEGs anyway; on a computer, JPEGs copied from a phone keep their EXIF date).
 * Used by js/importer.js; js/pages.js stores the values on the page as sourceName, takenAt and
 * fileTime. Works in Node too (tests): only Blob/File methods are used.
 */

const HEAD_BYTES = 256 * 1024;

// EXIF tags we read
const TAG_EXIF_IFD = 0x8769;
const TAG_DATETIME = 0x0132;            // IFD0: last changed
const TAG_DATETIME_ORIGINAL = 0x9003;   // Exif IFD: taken
const TAG_DATETIME_DIGITIZED = 0x9004;
const TAG_OFFSET_ORIGINAL = 0x9011;     // e.g. "+08:00"
const TAG_OFFSET_DIGITIZED = 0x9012;
const TAG_SUBSEC_ORIGINAL = 0x9291;     // e.g. "123" (burst photos taken in the same second)
const TAG_SUBSEC_DIGITIZED = 0x9292;

export async function readPhotoInfo(file) {
  const info = { name: null, takenAt: null, fileTime: null };
  if (!file) return info;
  if (typeof file.name === 'string' && file.name.trim()) info.name = file.name.trim().slice(0, 255);
  const modified = Number(file.lastModified);
  if (Number.isFinite(modified) && modified > 0) info.fileTime = modified;
  try {
    if (typeof file.slice === 'function') {
      const head = await file.slice(0, HEAD_BYTES).arrayBuffer();
      info.takenAt = exifTakenAt(new DataView(head));
    }
  } catch (e) {
    /* unreadable: no date */
  }
  return info;
}

/** The EXIF "date taken" of JPEG bytes (a DataView of the start of the file) in ms, or null. */
export function exifTakenAt(view) {
  try {
    if (!view || view.byteLength < 4 || view.getUint16(0) !== 0xFFD8) return null; // not a JPEG
    let off = 2;
    while (off + 4 <= view.byteLength) {
      if (view.getUint8(off) !== 0xFF) return null;
      const marker = view.getUint8(off + 1);
      if (marker === 0xFF) { off += 1; continue; }                 // fill byte
      if (marker === 0xD9 || marker === 0xDA) return null;         // end of image / pixels start: no EXIF
      if ((marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) { off += 2; continue; } // no length
      const length = view.getUint16(off + 2);
      if (length < 2) return null;
      const segmentEnd = Math.min(view.byteLength, off + 2 + length);
      if (marker === 0xE1 && off + 10 <= segmentEnd &&
          view.getUint32(off + 4) === 0x45786966 && view.getUint16(off + 8) === 0) { // "Exif\0\0"
        const t = readTiff(view, off + 10, segmentEnd);
        if (t != null) return t;
      }
      off += 2 + length;
    }
  } catch (e) {
    /* damaged EXIF: no date */
  }
  return null;
}

function readTiff(view, start, end) {
  if (start + 8 > end) return null;
  const order = view.getUint16(start);
  const little = order === 0x4949; // "II"
  if (!little && order !== 0x4D4D) return null; // not "MM" either
  const u16 = (p) => view.getUint16(p, little);
  const u32 = (p) => view.getUint32(p, little);
  if (u16(start + 2) !== 42) return null;

  const tags = new Map();
  const readIfd = (ifdOffset, wanted) => {
    const p = start + ifdOffset;
    if (ifdOffset < 8 || p + 2 > end) return;
    const count = u16(p);
    for (let i = 0; i < count; i++) {
      const entry = p + 2 + i * 12;
      if (entry + 12 > end) return;
      const tag = u16(entry);
      if (!wanted.has(tag)) continue;
      const type = u16(entry + 2);
      const n = u32(entry + 4);
      if (tag === TAG_EXIF_IFD) {
        if (type === 4 || type === 13) tags.set(tag, u32(entry + 8)); // LONG or IFD
        continue;
      }
      if (type !== 2 || n === 0 || n > 64) continue; // dates are short ASCII strings
      const dataAt = n <= 4 ? entry + 8 : start + u32(entry + 8);
      if (dataAt + n > end) continue;
      let text = '';
      for (let k = 0; k < n; k++) {
        const c = view.getUint8(dataAt + k);
        if (c === 0) break;
        text += String.fromCharCode(c);
      }
      tags.set(tag, text.trim());
    }
  };

  readIfd(u32(start + 4), new Set([TAG_EXIF_IFD, TAG_DATETIME]));
  if (tags.has(TAG_EXIF_IFD)) {
    readIfd(tags.get(TAG_EXIF_IFD), new Set([
      TAG_DATETIME_ORIGINAL, TAG_DATETIME_DIGITIZED, TAG_OFFSET_ORIGINAL, TAG_OFFSET_DIGITIZED,
      TAG_SUBSEC_ORIGINAL, TAG_SUBSEC_DIGITIZED,
    ]));
  }
  const original = exifDateToMs(tags.get(TAG_DATETIME_ORIGINAL), tags.get(TAG_SUBSEC_ORIGINAL), tags.get(TAG_OFFSET_ORIGINAL));
  if (original != null) return original;
  const digitized = exifDateToMs(tags.get(TAG_DATETIME_DIGITIZED), tags.get(TAG_SUBSEC_DIGITIZED), tags.get(TAG_OFFSET_DIGITIZED));
  if (digitized != null) return digitized;
  return exifDateToMs(tags.get(TAG_DATETIME), null, null);
}

/**
 * "2026:12:12 14:30:05" (+ sub-seconds "123", + offset "+08:00") → ms since 1970, or null.
 * Without an offset the time is read as local time, which is what the camera's clock showed.
 */
export function exifDateToMs(text, subSec, offset) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(text || '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null; // "0000:00:00 …" = unset
  const sub = String(subSec || '').trim();
  const ms = /^\d+$/.test(sub) ? Math.min(999, Math.round(Number('0.' + sub) * 1000)) : 0;
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(String(offset || '').trim());
  let t;
  if (om) {
    const sign = om[1] === '-' ? -1 : 1;
    t = Date.UTC(y, mo - 1, d, h, mi, s, ms) - sign * (Number(om[2]) * 60 + Number(om[3])) * 60000;
  } else {
    t = new Date(y, mo - 1, d, h, mi, s, ms).getTime();
  }
  return Number.isFinite(t) ? t : null;
}
