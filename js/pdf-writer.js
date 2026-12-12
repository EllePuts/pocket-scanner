/* Streaming PDF writer for Pocket Scanner (no pdf-lib).
 *
 * Builds a PDF 1.4 file in which every page is one JPEG picture. JPEGs are embedded exactly as they
 * are (/Filter /DCTDecode), so nothing is decoded or re-compressed here, and the finished file is
 * assembled with `new Blob(parts)`: the JPEG Blobs (usually straight from IndexedDB, i.e. backed by
 * files on disk) are only referenced, never read into JavaScript memory. Memory therefore stays flat
 * whether a document has 5 pages or 500 – important on an iPhone, which closes pages that use too
 * much memory.
 *
 * File layout (object numbers):
 *   1 catalog · 2 page tree (written last, when all pages are known) · 3 document info
 *   then for every page: image XObject, content stream, page object (3 objects per page).
 * While writing, the byte offset of every object is tracked – text parts are ASCII only, so their
 * byte length is their string length; JPEGs count with Blob.size – to build an exact cross-reference
 * table (every entry exactly 20 bytes, "0000000123 00000 n\r\n") and the startxref pointer.
 *
 * API (docs/STAGE1-SPEC.md §10.1):
 *   createPdf({ title }) -> writer
 *   writer.addImagePage({ jpeg: Blob, width, height, pageSize: 'a4'|'letter'|'legal'|'fit', dpi = 200 })
 *       a4/letter/legal: the page turns landscape when the picture is landscape (wider than tall);
 *       the picture is fitted inside the page (contain) and centred.
 *       fit: the page is the picture's size at `dpi` (points = pixels × 72 / dpi).
 *   writer.pageCount -> number
 *   writer.finish() -> Blob ('application/pdf')
 * Compatible extras:
 *   addImagePage also accepts `components` (1 = grayscale JPEG, 3 = colour, default 3) and `margin`
 *   (points, a4/letter/legal only, default 0); createPdf accepts `date` (default now).
 *   pageLayout(...)      pure page/picture geometry used by addImagePage (handy for tests and previews).
 *   readJpegInfo(blob)   reads only the JPEG header (a few KB) to learn the real pixel size, number of
 *                        colour channels and EXIF orientation, and whether the file can be embedded as-is.
 *
 * Pure JavaScript with no DOM use, so it also runs in Node (tests/pdf-writer.test.mjs). */

import { PAGE_SIZES } from './config.js';

const DEFAULT_DPI = 200;
const MIN_PAGE_PT = 3;          // smallest page side PDF readers accept (1/72 inch units)
const MAX_PAGE_PT = 14400;      // largest page side in PDF 1.4 (200 inches)
const MAX_JPEG_SIDE = 65535;    // JPEG stores width/height in 16 bits
const MAX_TITLE_LENGTH = 1000;
const PRODUCER = 'Pocket Scanner';
const NON_ASCII = /[^\x00-\x7f]/;
const encoder = new TextEncoder();

/** Page sizes addImagePage understands. */
export const PDF_PAGE_SIZES = ['a4', 'letter', 'legal', 'fit'];

// ---------------------------------------------------------------------------------------------
// Small formatting helpers
// ---------------------------------------------------------------------------------------------

/** A PDF number: at most 3 decimals, never exponent notation ("1e-7"), no "-0". */
function num(n) {
  if (!Number.isFinite(n)) throw new Error('Invalid number for the PDF: ' + n);
  const s = (Math.round(n * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

/** Text string as UTF-16BE hex with a byte-order mark (<FEFF…>): any language and emoji work, and
 *  the PDF file itself stays pure ASCII (no escaping problems with brackets or backslashes). */
function pdfTextHex(text) {
  let s = String(text);
  if (typeof s.toWellFormed === 'function') s = s.toWellFormed(); // lone surrogates → U+FFFD
  if (s.length > MAX_TITLE_LENGTH) s = s.slice(0, MAX_TITLE_LENGTH);
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return '<' + hex + '>';
}

/** PDF date string in local time with the UTC offset, PDF 1.4 style: D:20261212143000+08'00' */
function pdfDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  let s = 'D:' + pad(d.getFullYear(), 4) + pad(d.getMonth() + 1) + pad(d.getDate()) +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  const east = -d.getTimezoneOffset(); // minutes east of UTC
  if (east === 0) s += 'Z';
  else s += (east > 0 ? '+' : '-') + pad(Math.floor(Math.abs(east) / 60)) + "'" + pad(Math.abs(east) % 60) + "'";
  return s;
}

/** Random hex for the trailer /ID (lets readers tell two exports apart). */
function randomHex(byteCount) {
  const bytes = new Uint8Array(byteCount);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < byteCount; i++) bytes[i] = Math.floor(Math.random() * 256);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).toUpperCase().padStart(2, '0');
  return hex;
}

function isBlob(value) {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

function checkImageSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_JPEG_SIDE || height > MAX_JPEG_SIDE) {
    throw new RangeError('Picture width and height must be whole numbers from 1 to ' + MAX_JPEG_SIDE +
      ' (got ' + width + ' × ' + height + ').');
  }
}

function clampPagePt(v) {
  return Math.min(MAX_PAGE_PT, Math.max(MIN_PAGE_PT, v));
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

/**
 * Where a width × height picture goes on its page. All values in PDF points, origin bottom-left.
 * @returns {{ pageW: number, pageH: number, x: number, y: number, w: number, h: number, landscape: boolean }}
 */
export function pageLayout({ width, height, pageSize = 'a4', dpi = DEFAULT_DPI, margin = 0 } = {}) {
  checkImageSize(width, height);

  if (pageSize === 'fit') {
    const d = Number.isFinite(dpi) && dpi > 0 ? dpi : DEFAULT_DPI;
    let pageW = (width * 72) / d;
    let pageH = (height * 72) / d;
    // Stay inside the page sizes readers accept. Scale both sides together so the shape is kept;
    // only absurd shapes (thousands of times wider than tall) still need a side clamped on its own.
    const shrink = Math.min(1, MAX_PAGE_PT / Math.max(pageW, pageH));
    pageW *= shrink;
    pageH *= shrink;
    const grow = Math.max(1, MIN_PAGE_PT / Math.min(pageW, pageH));
    pageW = clampPagePt(pageW * grow);
    pageH = clampPagePt(pageH * grow);
    return { pageW, pageH, x: 0, y: 0, w: pageW, h: pageH, landscape: pageW > pageH };
  }

  if (!Object.prototype.hasOwnProperty.call(PAGE_SIZES, pageSize)) {
    throw new RangeError('Unknown page size: ' + pageSize);
  }
  const [shortSide, longSide] = PAGE_SIZES[pageSize];
  // A landscape picture gets a landscape page, so it is not shrunk to fit a tall page.
  const landscape = width > height;
  const pageW = landscape ? longSide : shortSide;
  const pageH = landscape ? shortSide : longSide;
  const m = Number.isFinite(margin) && margin > 0 ? Math.min(margin, Math.min(pageW, pageH) / 4) : 0;
  const scale = Math.min((pageW - 2 * m) / width, (pageH - 2 * m) / height);
  const w = width * scale;
  const h = height * scale;
  return { pageW, pageH, x: (pageW - w) / 2, y: (pageH - h) / 2, w, h, landscape };
}

// ---------------------------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------------------------

/**
 * Start a new PDF. Add pages one at a time with addImagePage, then call finish().
 * @param {{ title?: string, date?: Date }} [options]
 */
export function createPdf({ title = '', date = new Date() } = {}) {
  const parts = [];          // Uint8Array | Blob, in file order
  let pendingText = [];      // ASCII strings not yet encoded (joined into one part before each Blob)
  let offset = 0;            // bytes written so far = byte offset of the next thing written
  const objectOffsets = [];  // objectOffsets[objectNumber] = byte offset of "N 0 obj"
  const pageObjects = [];    // object numbers of the page objects, in page order
  let nextObject = 4;        // 1 catalog, 2 page tree, 3 info; pages start at 4
  let result = null;         // the finished Blob

  /** Queue ASCII text. Because it is ASCII, its byte length is exactly its string length. */
  function text(s) {
    if (NON_ASCII.test(s)) throw new Error('Internal error: PDF text must be ASCII.');
    pendingText.push(s);
    offset += s.length;
  }
  function flushText() {
    if (!pendingText.length) return;
    const s = pendingText.join('');
    pendingText = [];
    const bytes = encoder.encode(s);
    if (bytes.length !== s.length) throw new Error('Internal error: PDF text byte count mismatch.');
    parts.push(bytes);
  }
  function bytes(u8) {
    flushText();
    parts.push(u8);
    offset += u8.length;
  }
  function blob(b) {
    flushText();
    parts.push(b); // referenced, not read: the browser streams it when the PDF is shared or saved
    offset += b.size;
  }
  function beginObject(n) {
    objectOffsets[n] = offset;
    text(n + ' 0 obj\n');
  }

  // Header. The second line is a comment with 4 bytes above 127: it tells transfer tools the
  // file is binary (written as raw bytes, so they are counted exactly).
  text('%PDF-1.4\n%');
  bytes(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  beginObject(1);
  text('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  const created = pdfDate(date);
  const titleText = title === null || title === undefined ? '' : String(title);
  beginObject(3);
  text('<< ' + (titleText ? '/Title ' + pdfTextHex(titleText) + ' ' : '') +
    '/Producer (' + PRODUCER + ') /Creator (' + PRODUCER + ') ' +
    '/CreationDate (' + created + ') /ModDate (' + created + ') >>\nendobj\n');

  const writer = {
    /** Number of pages added so far. */
    get pageCount() { return pageObjects.length; },

    /**
     * Add one page showing a JPEG picture.
     * @param {{ jpeg: Blob, width: number, height: number, pageSize?: string, dpi?: number,
     *           components?: 1|3, margin?: number }} page  width/height = the JPEG's real pixel size
     * @returns {{ pageNumber: number, pageWidth: number, pageHeight: number }}
     */
    addImagePage({ jpeg, width, height, pageSize = 'a4', dpi = DEFAULT_DPI, components = 3, margin = 0 } = {}) {
      if (result) throw new Error('This PDF is already finished.');
      if (jpeg instanceof ArrayBuffer || ArrayBuffer.isView(jpeg)) jpeg = new Blob([jpeg], { type: 'image/jpeg' });
      if (!isBlob(jpeg) || jpeg.size === 0) throw new TypeError('The page picture must be a JPEG Blob.');
      if (!PDF_PAGE_SIZES.includes(pageSize)) throw new RangeError('Unknown page size: ' + pageSize);
      if (components !== 1 && components !== 3) {
        throw new RangeError('Only grayscale (1) or colour (3) JPEGs can be embedded, not ' + components + ' channels.');
      }
      // Validates width/height too, before anything is written, so a bad call leaves the file intact.
      const layout = pageLayout({ width, height, pageSize, dpi, margin });

      const imageObj = nextObject++;
      const contentObj = nextObject++;
      const pageObj = nextObject++;

      // The picture: the JPEG bytes go in unchanged.
      beginObject(imageObj);
      text('<< /Type /XObject /Subtype /Image /Width ' + width + ' /Height ' + height +
        ' /ColorSpace ' + (components === 1 ? '/DeviceGray' : '/DeviceRGB') +
        ' /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.size + ' >>\nstream\n');
      blob(jpeg);
      text('\nendstream\nendobj\n');

      // Drawing instructions: scale the 1×1 image space to w × h and move it to (x, y).
      const content = 'q ' + num(layout.w) + ' 0 0 ' + num(layout.h) + ' ' + num(layout.x) + ' ' + num(layout.y) +
        ' cm /Im1 Do Q';
      beginObject(contentObj);
      text('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream\nendobj\n');

      beginObject(pageObj);
      text('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + num(layout.pageW) + ' ' + num(layout.pageH) + ']' +
        ' /Resources << /XObject << /Im1 ' + imageObj + ' 0 R >> /ProcSet [/PDF ' +
        (components === 1 ? '/ImageB' : '/ImageC') + '] >> /Contents ' + contentObj + ' 0 R >>\nendobj\n');

      pageObjects.push(pageObj);
      return { pageNumber: pageObjects.length, pageWidth: layout.pageW, pageHeight: layout.pageH };
    },

    /**
     * Write the page tree, cross-reference table and trailer, and return the PDF.
     * Calling it again returns the same Blob.
     * @returns {Blob}
     */
    finish() {
      if (result) return result;
      if (!pageObjects.length) throw new Error('Add at least one page before finishing the PDF.');

      beginObject(2);
      const kids = [];
      // A few references per line keeps lines short for picky tools.
      for (let i = 0; i < pageObjects.length; i++) kids.push((i % 10 === 0 ? '\n' : ' ') + pageObjects[i] + ' 0 R');
      text('<< /Type /Pages /Count ' + pageObjects.length + ' /Kids [' + kids.join('') + '\n] >>\nendobj\n');

      const xrefOffset = offset;
      const size = nextObject; // objects 0 … nextObject-1
      const xref = ['xref\n0 ' + size + '\n', '0000000000 65535 f\r\n'];
      for (let n = 1; n < size; n++) {
        const at = objectOffsets[n];
        if (!Number.isInteger(at) || at > 9999999999) throw new Error('Internal error: object ' + n + ' has no position.');
        xref.push(String(at).padStart(10, '0') + ' 00000 n\r\n'); // exactly 20 bytes
      }
      text(xref.join(''));
      const id = randomHex(16);
      text('trailer\n<< /Size ' + size + ' /Root 1 0 R /Info 3 0 R /ID [<' + id + '> <' + id + '>] >>\n' +
        'startxref\n' + xrefOffset + '\n%%EOF\n');
      flushText();

      result = new Blob(parts, { type: 'application/pdf' });
      parts.length = 0; // the Blob keeps its own references now
      return result;
    },
  };
  return writer;
}

// ---------------------------------------------------------------------------------------------
// JPEG header reader
// ---------------------------------------------------------------------------------------------

const JPEG_CHUNK = 65536;

/** Start-of-frame markers (they carry the picture size). C4 = DHT, C8 = JPG, CC = DAC are not frames. */
function isStartOfFrame(marker) {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Reads small windows of a Blob on demand, so even a huge file costs only a few KB of memory. */
function blobWindowReader(source) {
  let start = 0;
  let view = new Uint8Array(0);
  return {
    /** Make bytes [pos, pos + length) available. Resolves false if they are past the end. */
    async ensure(pos, length) {
      if (pos < 0 || pos + length > source.size) return false;
      if (pos >= start && pos + length <= start + view.length) return true;
      const end = Math.min(source.size, pos + Math.max(length, JPEG_CHUNK));
      view = new Uint8Array(await source.slice(pos, end).arrayBuffer());
      start = pos;
      return view.length >= length;
    },
    u8(pos) { return view[pos - start]; },
    u16(pos) { return (view[pos - start] << 8) | view[pos - start + 1]; },
  };
}

/** EXIF orientation from an APP1 segment payload: null when the segment is not EXIF (APP1 is also
 *  used for XMP), otherwise 1–8 (1 when the tag is missing or unreadable). */
async function readExifOrientation(r, start, length) {
  if (length < 6 || !(await r.ensure(start, 6))) return null;
  // "Exif\0\0"
  if (r.u8(start) !== 0x45 || r.u8(start + 1) !== 0x78 || r.u8(start + 2) !== 0x69 ||
      r.u8(start + 3) !== 0x66 || r.u8(start + 4) !== 0 || r.u8(start + 5) !== 0) return null;
  if (length < 14 || !(await r.ensure(start, length))) return 1;
  const tiff = start + 6;
  const end = start + length;
  const order = r.u16(tiff);
  const little = order === 0x4949; // "II"; "MM" (0x4D4D) is big-endian
  if (!little && order !== 0x4d4d) return 1;
  const g16 = (p) => (little ? r.u8(p) | (r.u8(p + 1) << 8) : r.u16(p));
  const g32 = (p) => (little
    ? (r.u8(p) | (r.u8(p + 1) << 8) | (r.u8(p + 2) << 16)) + r.u8(p + 3) * 0x1000000
    : r.u8(p) * 0x1000000 + ((r.u8(p + 1) << 16) | (r.u8(p + 2) << 8) | r.u8(p + 3)));
  if (tiff + 8 > end || g16(tiff + 2) !== 42) return 1;
  const ifd = tiff + g32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const count = g16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) break;
    if (g16(entry) === 0x0112) { // Orientation, a SHORT stored in the first 2 bytes of the value
      const value = g16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/**
 * Read a JPEG's frame header without loading the whole file.
 * @param {Blob} source
 * @returns {Promise<null | { width: number, height: number, components: number, precision: number,
 *   baseline: boolean, progressive: boolean, orientation: number, pdfSafe: boolean }>}
 *   null when it is not a readable JPEG. pdfSafe = can go into a PDF unchanged (baseline or
 *   progressive Huffman JPEG, 8 bits, grayscale or colour). orientation = EXIF orientation (1 = as stored);
 *   PDF readers ignore EXIF, so a picture with orientation ≠ 1 must be re-encoded upright first.
 */
export async function readJpegInfo(source) {
  if (!isBlob(source) || source.size < 4) return null;
  const r = blobWindowReader(source);
  if (!(await r.ensure(0, 2)) || r.u8(0) !== 0xff || r.u8(1) !== 0xd8) return null;
  let pos = 2;
  let orientation = 1;
  let sawExif = false;
  // Real files have a few dozen segments; the cap only protects against corrupt input.
  for (let guard = 0; guard < 10000; guard++) {
    if (!(await r.ensure(pos, 2))) return null;
    if (r.u8(pos) !== 0xff) return null;            // lost sync: corrupt file
    const marker = r.u8(pos + 1);
    if (marker === 0xff) { pos += 1; continue; }     // fill byte before a marker
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // no length
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / scan data before any frame header
    if (!(await r.ensure(pos + 2, 2))) return null;
    const length = r.u16(pos + 2);                   // includes the 2 length bytes, not the marker
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (length < 8 || !(await r.ensure(pos + 4, 6))) return null;
      const precision = r.u8(pos + 4);
      const height = r.u16(pos + 5);
      const width = r.u16(pos + 7);
      const components = r.u8(pos + 9);
      if (!width || !height || !components) return null; // height 0 = defined later (DNL): unsupported
      const baseline = marker === 0xc0;
      const progressive = marker === 0xc2;
      // C0 baseline, C1 extended sequential, C2 progressive (all Huffman) are what PDF readers decode.
      const pdfSafe = (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && precision === 8 &&
        (components === 1 || components === 3);
      return { width, height, components, precision, baseline, progressive, orientation, pdfSafe };
    }
    if (marker === 0xe1 && !sawExif) { // only the first EXIF segment counts
      const o = await readExifOrientation(r, pos + 4, length - 2);
      if (o !== null) { sawExif = true; orientation = o; }
    }
    pos += 2 + length;
  }
  return null;
}
