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
 * Image quality rules, judged on the picture scaled to fit 512×512 (so a big photo and a small one are compared fairly):
 *  - contrast: spread (standard deviation) of brightness, 0-255. Below MIN_CONTRAST the picture is blank or one flat colour.
 *  - detail:   strength of the sharpest edges (99.9th percentile of the Laplacian), 0-1020. Blurry, out-of-focus or
 *              small pictures that were enlarged have no sharp edges. Measured on real uploads: sharp photos score 33-470,
 *              the same photos blurred score 10-19.
 * The admin back office and the partners website run the same measurement before uploading.
 */
const QUALITY_RULES = { analysisSize: 512, minContrast: 6, minDetail: 30 };

async function measureImageQuality(input) {
  const sharp = require('sharp');
  const { data, info } = await sharp(input)
    .rotate()
    .flatten({ background: { r: 128, g: 128, b: 128 } })
    .resize(QUALITY_RULES.analysisSize, QUALITY_RULES.analysisSize, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return measureGreyPixels(data, info.width, info.height);
}

/** Same arithmetic as checkImageQuality in the back office and partners website imageSpecs.ts. */
function measureGreyPixels(px, w, h) {
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < px.length; i++) { sum += px[i]; sq += px[i] * px[i]; }
  const n = px.length || 1;
  const mean = sum / n;
  const contrast = Math.sqrt(Math.max(0, sq / n - mean * mean));
  // Histogram of |Laplacian| (values 0..1020) instead of sorting every pixel.
  const hist = new Uint32Array(1021);
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      hist[Math.abs(4 * px[i] - px[i - 1] - px[i + 1] - px[i - w] - px[i + w])]++;
      count++;
    }
  }
  let detail = 0;
  const target = Math.floor(0.999 * Math.max(0, count - 1));
  for (let v = 0, seen = 0; v < hist.length; v++) {
    seen += hist[v];
    if (seen > target) { detail = v; break; }
  }
  return { contrast: Math.round(contrast * 10) / 10, detail };
}

/**
 * Throws ImageUploadError when the picture is blank or blurry.
 * checkBlur false skips the blur rule (icons: small flat graphics are fine).
 */
async function checkImageQuality(input, { label = 'Image', checkBlur = true } = {}) {
  let q;
  try {
    q = await measureImageQuality(input);
  } catch {
    throw new ImageUploadError('This file is not a valid image or is damaged.');
  }
  if (q.contrast < QUALITY_RULES.minContrast) {
    throw new ImageUploadError(`${label} looks blank or is a single flat colour. Please upload a clear picture.`);
  }
  if (checkBlur && q.detail < QUALITY_RULES.minDetail) {
    throw new ImageUploadError(
      `${label} is too blurry or low quality (sharpness ${q.detail}, needs at least ${QUALITY_RULES.minDetail}). ` +
        'Please upload a sharper, higher-resolution picture, not a small image that was enlarged.'
    );
  }
  return q;
}

/**
 * Banner pictures: PNG/JPG/WEBP, at least 75% of the banner type's recommended width and height, and the same shape
 * (width ÷ height within 20% of the recommended one, or the website crops most of it), plus the quality rules.
 * recommended is the banner type's "1440 x 450" text; when it cannot be read only type and quality are checked.
 */
const BANNER_RULES = { minScale: 0.75, ratioTolerance: 0.2, maxBytes: 8 * 1024 * 1024 };

function parseSize(text) {
  const m = /(\d+)\s*[x×*]\s*(\d+)/i.exec(String(text || ''));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

async function checkBannerImage(input, recommendedText, label) {
  const sharp = require('sharp');
  if (input.length > BANNER_RULES.maxBytes) {
    throw new ImageUploadError(`${label} is ${(input.length / 1024 / 1024).toFixed(1)} MB. The maximum is ${BANNER_RULES.maxBytes / 1024 / 1024} MB.`);
  }
  let meta;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new ImageUploadError(`${label} is not a valid image or is damaged.`);
  }
  if (!['png', 'jpeg', 'webp'].includes(meta.format)) {
    throw new ImageUploadError(`${label}: please upload a PNG, JPG or WEBP image.`);
  }
  const rotated = Number(meta.orientation || 1) >= 5;
  const w = rotated ? meta.height : meta.width;
  const h = rotated ? meta.width : meta.height;
  const rec = parseSize(recommendedText);
  if (rec) {
    const minW = Math.round(rec.width * BANNER_RULES.minScale);
    const minH = Math.round(rec.height * BANNER_RULES.minScale);
    if (!w || !h || w < minW || h < minH) {
      throw new ImageUploadError(
        `${label} is too small (${w || 0}×${h || 0} px). It must be at least ${minW}×${minH} px; recommended ${rec.width}×${rec.height} px.`
      );
    }
    const want = rec.width / rec.height;
    const got = w / h;
    if (Math.abs(got - want) / want > BANNER_RULES.ratioTolerance) {
      throw new ImageUploadError(
        `${label} has the wrong shape (${w}×${h} px). Use the recommended ${rec.width}×${rec.height} px shape, or the website will crop it.`
      );
    }
  }
  return checkImageQuality(input, { label });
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
  // Icons are small flat graphics: only the blank rule applies to them.
  await checkImageQuality(input, { label: spec.label, checkBlur: spec.background !== TRANSPARENT });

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
  return { maxBytes: MAX_UPLOAD_BYTES, types: ['image/png', 'image/jpeg', 'image/webp'], specs: out, quality: QUALITY_RULES, banner: BANNER_RULES };
}

module.exports = {
  IMAGE_SPECS,
  MAX_UPLOAD_BYTES,
  QUALITY_RULES,
  BANNER_RULES,
  ImageUploadError,
  normalizeImageUpload,
  publicImageSpecs,
  measureImageQuality,
  checkImageQuality,
  checkBannerImage,
};
