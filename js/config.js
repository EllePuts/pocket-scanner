/* Shared constants for Pocket Scanner. Change numbers here, not inside modules. */

/** The app's version, shown in Settings. dev-tools/build-sw.js keeps it equal to VERSION in sw.js. */
export const APP_VERSION = '0.2.0';

export const MAX_SIDE = 3200;           // long edge of stored originals and processed pages (px)
export const DETECT_FRAME_SIDE = 400;   // long edge of live-camera frames sent for edge detection
export const DETECT_STILL_SIDE = 1000;  // long edge used to detect corners on a still photo
export const THUMB_SIDE = 360;          // thumbnails in lists
export const PREVIEW_SIDE = 1200;       // filter preview images
export const PREVIEW_SOURCE_SIDE = 1600;// cached source image for fast previews
export const ORIGINAL_QUALITY = 0.9;    // JPEG quality of stored originals
export const PROCESSED_QUALITY = 0.9;   // JPEG quality of stored processed pages
export const THUMB_QUALITY = 0.8;

export const FILTERS = [                // order shown in the UI
  { id: 'original', label: 'Original' },
  { id: 'enhanced', label: 'Enhanced' },
  { id: 'gray', label: 'Grayscale' },
  { id: 'bw', label: 'B&W' },
];
export const DEFAULT_FILTER = 'enhanced';

/** Corners are normalized 0..1 in the original image, ordered top-left, top-right, bottom-right, bottom-left. */
export const FULL_CORNERS = [[0, 0], [1, 0], [1, 1], [0, 1]];

export const UNDO_DEPTH = 20;

export const EXPORT_PRESETS = [
  { id: 'original', label: 'Original', maxSide: null, quality: null, hint: 'Full quality' },
  { id: 'high', label: 'High', maxSide: 2339, quality: 0.82, hint: 'Looks the same, much smaller' },
  { id: 'medium', label: 'Medium', maxSide: 1754, quality: 0.72, hint: 'Good for email' },
  { id: 'small', label: 'Small', maxSide: 1240, quality: 0.6, hint: 'Smallest file' },
];

/** PDF page sizes in points (1/72 inch), portrait. */
export const PAGE_SIZES = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008] };
