/* Sharing and saving files (PDFs, JPGs). See docs/STAGE1-SPEC.md §5.3.
 *
 * iPhone rule: the share sheet only opens while the tap that asked for it is still "fresh". So
 * shareFiles() calls navigator.share() straight away, before anything asynchronous, and callers must
 * call shareFiles() as the very first thing in their tap handler, with the File already prepared.
 *
 * We share files only (no `text`): on iPhone, "Save to Files" would save any text as an extra .txt.
 *
 * download() is the fallback when sharing isn't available: an <a download> link, URL revoked after 60 s.
 */

// Characters that file systems (and the Files app) refuse or treat specially. Each run of them is
// REPLACED (not deleted), so '12/03/2026' stays readable as '12-03-2026' instead of '12032026'.
// ':' and '"' are handled separately (see cleanBase).
const FORBIDDEN_RUN = /[/\\*?<>|]+/g;
// Control characters (C0, DEL, C1) become spaces, so "Line 1\nLine 2" stays readable.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
// Invisible formatting characters, including right-to-left overrides that can disguise a file's
// real extension ("invoice‮fdp.exe"). The zero-width joiner U+200D is not in this list: it glues
// emoji such as 👨‍👩‍👧 together, so it is kept there and dropped elsewhere (dropStrayJoiners).
const INVISIBLE_CHARS = /[­؜᠎​‌‎‏‪-‮⁠-⁩﻿]/g;
const ZWJ = '‍';
// Variation selector-16 and skin tones may sit between an emoji and the joiner (🏳️‍🌈, 👩🏽‍💻).
const EMOJI_MODIFIER = /^[️\u{1f3fb}-\u{1f3ff}]$/u;

const MAX_NAME_LENGTH = 80; // characters, including the extension
const MAX_NAME_BYTES = 255; // what iOS/macOS file systems allow, in UTF-8 bytes

let pictographic = null;
/** True for an emoji-like character. (Built lazily: a regex the engine doesn't know must not stop
 *  this module from loading.) */
function isPictographic(ch) {
  if (pictographic === null) {
    try { pictographic = new RegExp('^\\p{Extended_Pictographic}$', 'u'); } catch (e) { pictographic = false; }
  }
  if (pictographic) return pictographic.test(ch);
  const cp = ch.codePointAt(0);
  return (cp >= 0x2190 && cp <= 0x2bff) || (cp >= 0x1f000 && cp <= 0x1faff);
}

/** Keeps U+200D only where it joins two emoji into one picture; anywhere else it is invisible. */
function dropStrayJoiners(text) {
  if (!text.includes(ZWJ)) return text;
  const cps = Array.from(text);
  let out = '';
  for (let i = 0; i < cps.length; i++) {
    if (cps[i] !== ZWJ) { out += cps[i]; continue; }
    let j = i - 1;
    while (j >= 0 && EMOJI_MODIFIER.test(cps[j])) j--;
    if (j >= 0 && i + 1 < cps.length && isPictographic(cps[j]) && isPictographic(cps[i + 1])) out += ZWJ;
  }
  return out;
}

/** Splits text into user-visible characters, so an emoji or accent is never cut in half. */
function characters(text) {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment);
    }
  } catch (e) { /* fall back to code points */ }
  return Array.from(text);
}

function utf8Length(text) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}/gi, 'x').length;
}

/** The cleaned-up name without extension ('' when nothing usable is left). See safeFileName. */
function cleanBase(name, suffix) {
  let base = String(name == null ? '' : name);
  try { base = base.normalize('NFC'); } catch (e) { /* very old engines */ }
  base = dropStrayJoiners(base.replace(CONTROL_CHARS, ' ').replace(INVISIBLE_CHARS, ''))
    .replace(/(\d):(?=\d)/g, '$1.')   // a time keeps its shape: '14:30' -> '14.30'
    .replace(/\s*:+\s*/g, ' - ')      // 'Bills: March' -> 'Bills - March'
    .replace(/"/g, "'")               // quotes keep their meaning
    .replace(FORBIDDEN_RUN, '-')      // '12/03/2026' -> '12-03-2026'
    .replace(/-(?:\s*-)+/g, '-')      // no '--' or '- -' left behind
    .replace(/\s+/g, ' ')
    .trim();
  if (suffix && base.toLowerCase().endsWith(suffix)) base = base.slice(0, -suffix.length);
  // Leading dots hide a file; trailing dots and spaces confuse Windows and some apps; a dash left
  // over at either end ('What?' -> 'What-') only looks broken.
  base = base.replace(/^[.\s-]+/, '').replace(/[.\s-]+$/, '');

  let chars = characters(base);
  const maxChars = MAX_NAME_LENGTH - suffix.length;
  if (chars.length > maxChars) chars = chars.slice(0, maxChars);
  while (chars.length && utf8Length(chars.join('') + suffix) > MAX_NAME_BYTES) chars.pop();
  return chars.join('').replace(/[.\s-]+$/, '');
}

/**
 * Makes a safe file name: safeFileName('My scan', 'pdf') -> 'My scan.pdf'.
 * Each run of / \ * ? < > | becomes '-', ':' becomes ' - ' ('14:30' becomes '14.30'), '"' becomes
 * "'", control and invisible characters go (emoji stay whole), spaces and repeated dashes are
 * collapsed, spaces, dots and dashes are trimmed at both ends, a doubled extension is avoided
 * ('a.pdf' + 'pdf' -> 'a.pdf'), and the whole name (with extension) is at most 80 characters.
 * When nothing is left, `fallback` (cleaned the same way) is used, and then 'Scan'.
 */
export function safeFileName(name, ext = '', fallback = 'Scan') {
  const extension = String(ext == null ? '' : ext).replace(/^\.+/, '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 10);
  const suffix = extension ? '.' + extension : '';
  let base = cleanBase(name, suffix);
  if (!base && fallback != null) base = cleanBase(fallback, suffix);
  return (base || 'Scan') + suffix;
}

function asList(files) {
  if (!files) return [];
  if (Array.isArray(files)) return files.filter(Boolean);
  if (typeof files.length === 'number' && typeof files !== 'string' && !(typeof Blob !== 'undefined' && files instanceof Blob)) {
    return Array.from(files).filter(Boolean); // FileList
  }
  return [files]; // a single File
}

/** True when this browser can open the share sheet with these files (Files must be File objects). */
export function canShareFiles(files) {
  const list = asList(files);
  if (!list.length || typeof navigator === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
  try {
    return navigator.canShare({ files: list }) === true;
  } catch (e) {
    return false;
  }
}

/** Turns a share failure into an Error with a plain-English message and a .code callers can check. */
function shareError(err) {
  const name = err && err.name;
  let code = 'failed';
  let message = "Sharing didn't work. Try again, or use Save to device.";
  if (name === 'NotAllowedError') {
    code = 'not-allowed';
    message = "The share sheet didn't open. Tap Share again.";
  } else if (name === 'InvalidStateError') {
    code = 'busy';
    message = 'The share sheet is already open.';
  } else if (name === 'TypeError' || name === 'DataError' || name === 'NotSupportedError' || name === 'Unsupported') {
    code = 'unsupported';
    message = "Sharing these files isn't possible here. Use Save to device instead.";
  }
  const wrapped = new Error(message);
  wrapped.name = 'ShareError';
  wrapped.code = code;
  wrapped.originalName = name || '';
  wrapped.cause = err;
  return wrapped;
}

/**
 * Opens the share sheet with files. MUST be called synchronously as the first thing in a tap
 * handler. Resolves 'shared' or 'cancelled' (the user closed the sheet). Other problems reject with
 * an Error whose .code is 'not-allowed' | 'busy' | 'unsupported' | 'failed' (offer download()).
 * Note: on some iOS versions the promise settles only after the sheet closes, so don't block the
 * screen while waiting for it.
 */
export function shareFiles(files, { title } = {}) {
  const list = asList(files);
  let pending;
  try {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
      const err = new Error('Web Share is not available');
      err.name = 'Unsupported';
      throw err;
    }
    const data = { files: list };
    if (title) data.title = String(title);
    pending = navigator.share(data); // first thing, while the tap still counts
  } catch (err) {
    return Promise.reject(shareError(err));
  }
  return Promise.resolve(pending).then(
    () => 'shared',
    (err) => {
      if (err && err.name === 'AbortError') return 'cancelled';
      throw shareError(err);
    },
  );
}

/**
 * Saves a File/Blob with an <a download> link (fallback when sharing isn't possible).
 * name is optional (defaults to file.name). The object URL is revoked after 60 seconds.
 */
export function download(file, name) {
  if (!file || typeof document === 'undefined') return;
  const fileName = name || file.name || 'Scan';
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Not sooner: iPhone may first ask "Do you want to download …?" and read the file afterwards.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
