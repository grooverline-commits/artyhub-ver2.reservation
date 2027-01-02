let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('[IMAGE OPTIMIZER] sharp が読み込めませんでした。元画像をそのまま使用します:', err.message);
}

const IMAGE_MAX_DIMENSION = 960;
const IMAGE_WEBP_QUALITY = 78;
const SKIP_OPTIMIZE_MAX_BYTES = 120 * 1024; // 120KB以下のWebPはすでに軽量化済みと判定

function isSharpAvailable() {
  return typeof sharp === 'function';
}

function inferExtFromMime(mimetype, originalname = '') {
  const mimeMap = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  if (mimeMap[mimetype]) return mimeMap[mimetype];
  const lower = String(originalname || '').toLowerCase();
  if (lower.endsWith('.jpeg') || lower.endsWith('.jpg')) return '.jpg';
  if (lower.endsWith('.png')) return '.png';
  if (lower.endsWith('.webp')) return '.webp';
  if (lower.endsWith('.gif')) return '.gif';
  return '.jpg';
}

/**
 * 画像バッファを最大 maxDimension px の軽量 WebP へ変換・圧縮する。
 * GIF / sharp未利用 / 変換失敗 / 圧縮効果が無いWebP の場合は元バッファを安全に返す。
 */
async function optimizeImage(
  buffer,
  {
    mimetype = 'application/octet-stream',
    originalname = '',
    maxDimension = IMAGE_MAX_DIMENSION,
    quality = IMAGE_WEBP_QUALITY,
  } = {}
) {
  const inputBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const originalBytes = inputBuffer.length;
  const fallbackExt = inferExtFromMime(mimetype, originalname);

  if (!originalBytes || mimetype === 'image/gif' || !isSharpAvailable()) {
    return {
      buffer: inputBuffer,
      mimetype,
      ext: fallbackExt,
      originalBytes,
      optimizedBytes: originalBytes,
      optimized: false,
    };
  }

  try {
    const { data, info } = await sharp(inputBuffer, { failOn: 'none' })
      .rotate()
      .resize({
        width: maxDimension,
        height: maxDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality, effort: 4 })
      .toBuffer({ resolveWithObject: true });

    // 元がすでにWebPで、再圧縮しても小さくならなかった場合は元データを採用
    if (mimetype === 'image/webp' && data.length >= originalBytes) {
      return {
        buffer: inputBuffer,
        mimetype: 'image/webp',
        ext: '.webp',
        originalBytes,
        optimizedBytes: originalBytes,
        width: info?.width || null,
        height: info?.height || null,
        optimized: false,
      };
    }

    return {
      buffer: data,
      mimetype: 'image/webp',
      ext: '.webp',
      originalBytes,
      optimizedBytes: data.length,
      width: info?.width || null,
      height: info?.height || null,
      optimized: true,
    };
  } catch (err) {
    console.warn('[IMAGE OPTIMIZER] 圧縮に失敗したため元画像を使用します:', err.message);
    return {
      buffer: inputBuffer,
      mimetype,
      ext: fallbackExt,
      originalBytes,
      optimizedBytes: originalBytes,
      optimized: false,
    };
  }
}

module.exports = {
  IMAGE_MAX_DIMENSION,
  IMAGE_WEBP_QUALITY,
  SKIP_OPTIMIZE_MAX_BYTES,
  isSharpAvailable,
  optimizeImage,
};
