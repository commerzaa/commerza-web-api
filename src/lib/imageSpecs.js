/**
 * One set of rules for every catalog image that is uploaded (category icons/images, product card and gallery photos),
 * so every image the website shows has a known size and shape.
 *
 * Every upload is:
 *  - checked: PNG, JPG or WEBP only, at most MAX_UPLOAD_BYTES, a real decodable image, at least `min` px on each side;
 *  - normalised: resized to the spec's exact output size (or max box for gallery photos) and saved as WebP.
 *
 * The admin back office and the partners website show the same numbers next to each upload button and check them
 * before uploading; this file is the authority.
 */

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = ['png', 'jpeg', 'jpg', 'webp'];
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

/**
 * fit 'contain' keeps the whole picture and pads the rest (white, or transparent for icons);
 * fit 'cover' fills the square and crops the edges, keeping the most interesting area ('attention').
 * fit 'inside' only shrinks to fit the box (gallery photos keep their own proportions).
 */
const IMAGE_SPECS = {
  // Category hierarchy (admin back office)
  web_icon: { label: 'Web icon', width: 256, height: 256, min: 64, fit: 'contain', background: TRANSPARENT },
  app_icon: { label: 'App icon', width: 256, height: 256, min: 64, fit: 'contain', background: TRANSPARENT },
  web_image: { label: 'Web image', width: 800, height: 800, min: 300, fit: 'cover' },
  app_image: { label: 'App image', width: 800, height: 800, min: 300, fit: 'cover' },
  // Products (partners website)
  card: { label: 'Card image', width: 800, height: 800, min: 400, fit: 'contain', background: WHITE },
  long: { label: 'Long card image', width: 800, height: 1066, min: 400, fit: 'contain', background: WHITE },
  web: { label: 'Gallery photo', width: 1200, height: 1200, min: 500, fit: 'inside' },
};
IMAGE_SPECS.gallery = IMAGE_SPECS.web;

class ImageUploadError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/**
 * Validate a base64 data URL against IMAGE_SPECS[purpose] and return the normalised WebP.
 * Throws ImageUploadError (status 400, user-facing message) when the file does not meet the rules.
 */
async function normalizeImageUpload(dataUrl, purpose) {
  const spec = IMAGE_SPECS[purpose];
  if (!spec) throw new ImageUploadError(`Unknown image type "${purpose}".`);

  const match = /^data:image\/([a-z0-9+.-]+);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
  if (!match) throw new ImageUploadError('Please select an image file (PNG, JPG or WEBP).');
  if (!ALLOWED_TYPES.includes(match[1].toLowerCase())) {
    throw new ImageUploadError(`${match[1].toUpperCase()} files are not allowed. Please upload PNG, JPG or WEBP.`);
  }

  const input = Buffer.from(match[2], 'base64');
  if (input.length > MAX_UPLOAD_BYTES) {
    const mb = (input.length / 1024 / 1024).toFixed(1);
    throw new ImageUploadError(`Image is ${mb} MB. The maximum is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
  }

  const sharp = require('sharp');
  let meta;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new ImageUploadError('This file is not a valid image or is damaged.');
  }
  if (!['png', 'jpeg', 'webp'].includes(meta.format)) {
    throw new ImageUploadError('Please upload a PNG, JPG or WEBP image.');
  }
  // EXIF orientation 5-8 means the picture is shown rotated 90°, so width and height swap.
  const rotated = Number(meta.orientation || 1) >= 5;
  const w = rotated ? meta.height : meta.width;
  const h = rotated ? meta.width : meta.height;
  if (!w || !h || w < spec.min || h < spec.min) {
    throw new ImageUploadError(
      `${spec.label} is too small (${w || 0}×${h || 0} px). It must be at least ${spec.min}×${spec.min} px; ` +
        `recommended ${spec.width}×${spec.height} px.`
    );
  }

  const resize =
    spec.fit === 'inside'
      ? { width: spec.width, height: spec.height, fit: 'inside', withoutEnlargement: true }
      : spec.fit === 'cover'
        ? { width: spec.width, height: spec.height, fit: 'cover', position: 'attention' }
        : { width: spec.width, height: spec.height, fit: 'contain', background: spec.background || WHITE };

  let pipeline = sharp(input).rotate().resize(resize);
  // Photos with a solid background must not keep stray transparency (shows as black/grey in some apps).
  if (spec.background !== TRANSPARENT) pipeline = pipeline.flatten({ background: WHITE });

  const { data, info } = await pipeline.webp({ quality: 84, effort: 4 }).toBuffer({ resolveWithObject: true });
  return { buffer: data, width: info.width, height: info.height, size: data.length, ext: 'webp', mime: 'image/webp' };
}

/** Rules in a form the upload screens can show and check before they upload. */
function publicImageSpecs() {
  const out = {};
  for (const [key, s] of Object.entries(IMAGE_SPECS)) {
    out[key] = { label: s.label, width: s.width, height: s.height, min: s.min, fit: s.fit };
  }
  return { maxBytes: MAX_UPLOAD_BYTES, types: ['image/png', 'image/jpeg', 'image/webp'], specs: out };
}

module.exports = { IMAGE_SPECS, MAX_UPLOAD_BYTES, ImageUploadError, normalizeImageUpload, publicImageSpecs };
