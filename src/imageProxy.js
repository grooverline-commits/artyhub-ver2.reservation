const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const imageOptimizer = require('./imageOptimizer');

const SAFE_FILE_NAME_REGEX = /^[A-Za-z0-9._-]{1,180}$/;
const MEMORY_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32MB
const CACHE_DIR = path.join(os.tmpdir(), 'artyhub-image-cache');
const FETCH_TIMEOUT_MS = 15000;
const FETCH_MAX_RETRIES = 2;

// Insertion-order Map for simple FIFO/LRU-style eviction
const memoryCache = new Map();
let memoryCacheBytes = 0;

// 同一 fileName への同時fetchを1本にまとめる
const inFlight = new Map();

function ensureCacheDir() {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    return true;
  } catch (err) {
    console.warn('[IMAGE PROXY] キャッシュディレクトリ作成失敗:', err.message);
    return false;
  }
}

function isValidFileName(fileName) {
  if (!fileName || typeof fileName !== 'string') return false;
  if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) return false;
  return SAFE_FILE_NAME_REGEX.test(fileName);
}

function guessMimeFromFileName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function makeEtag(buffer) {
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  return `"${hash}"`;
}

/**
 * Supabase Storage の content-images/contents/<fileName> 公開URLを解析する。
 * 一致しないURLや不正なファイル名の場合は null を返す（SSRF・パストラバーサル防止）。
 */
function parseSupabaseStorageContentImage(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !config.supabaseUrl) return null;
  const trimmed = rawUrl.trim();
  const base = config.supabaseUrl.replace(/\/$/, '');
  const bucket = config.supabaseStorageBucket;
  const prefix = `${base}/storage/v1/object/public/${bucket}/contents/`;
  if (!trimmed.startsWith(prefix)) return null;

  const rest = trimmed.slice(prefix.length).split('?')[0].split('#')[0];
  let decoded = rest;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }
  if (!isValidFileName(decoded)) return null;

  return {
    fileName: decoded,
    objectPath: `contents/${decoded}`,
  };
}

/**
 * Supabase Storage の公開画像URLをアプリ側キャッシュ配信URLに変換する。
 */
function toAppImageUrl(rawUrl) {
  const parsed = parseSupabaseStorageContentImage(rawUrl);
  if (!parsed) return rawUrl || '';
  return `/api/media/content-image/${encodeURIComponent(parsed.fileName)}`;
}

function setMemoryCache(fileName, entry) {
  const size = entry.buffer.length;
  if (size > MEMORY_CACHE_MAX_BYTES) return;

  if (memoryCache.has(fileName)) {
    const old = memoryCache.get(fileName);
    memoryCacheBytes -= old.buffer.length;
    memoryCache.delete(fileName);
  }

  while (memoryCacheBytes + size > MEMORY_CACHE_MAX_BYTES && memoryCache.size > 0) {
    const oldestKey = memoryCache.keys().next().value;
    const oldestEntry = memoryCache.get(oldestKey);
    memoryCacheBytes -= oldestEntry.buffer.length;
    memoryCache.delete(oldestKey);
  }

  memoryCache.set(fileName, entry);
  memoryCacheBytes += size;
}

function getMemoryCache(fileName) {
  const entry = memoryCache.get(fileName);
  if (!entry) return null;
  // Refresh LRU order
  memoryCache.delete(fileName);
  memoryCache.set(fileName, entry);
  return entry;
}

function getDiskPaths(fileName) {
  return {
    binPath: path.join(CACHE_DIR, `${fileName}.bin`),
    metaPath: path.join(CACHE_DIR, `${fileName}.json`),
  };
}

function readDiskCache(fileName) {
  try {
    const { binPath, metaPath } = getDiskPaths(fileName);
    if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const buffer = fs.readFileSync(binPath);
    if (!buffer.length || !meta || !meta.contentType || !meta.etag) return null;
    return {
      buffer,
      contentType: meta.contentType,
      etag: meta.etag,
    };
  } catch {
    return null;
  }
}

function writeDiskCache(fileName, entry) {
  if (!ensureCacheDir()) return;
  try {
    const { binPath, metaPath } = getDiskPaths(fileName);
    const meta = JSON.stringify({
      contentType: entry.contentType,
      etag: entry.etag,
      size: entry.buffer.length,
      cachedAt: new Date().toISOString(),
    });
    fs.writeFileSync(binPath, entry.buffer);
    fs.writeFileSync(metaPath, meta, 'utf8');
  } catch (err) {
    console.warn('[IMAGE PROXY] ディスクキャッシュ書き込み失敗:', err.message);
  }
}

function invalidateCachedContentImage(fileName) {
  if (!isValidFileName(fileName)) return;
  if (memoryCache.has(fileName)) {
    const old = memoryCache.get(fileName);
    memoryCacheBytes -= old.buffer.length;
    memoryCache.delete(fileName);
  }
  try {
    const { binPath, metaPath } = getDiskPaths(fileName);
    if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
  } catch (err) {
    console.warn('[IMAGE PROXY] ディスクキャッシュ削除失敗:', err.message);
  }
}

async function fetchWithRetry(url) {
  let lastErr = null;
  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 404) {
        const err = new Error('指定された画像が見つかりません。');
        err.status = 404;
        throw err;
      }
      if (!res.ok) {
        throw new Error(`画像の取得に失敗しました (HTTP ${res.status})`);
      }
      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const rawContentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      return { buffer, contentType: rawContentType };
    } catch (err) {
      clearTimeout(timer);
      if (err.status === 404) throw err;
      lastErr = err;
      if (attempt < FETCH_MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  const finalErr = lastErr || new Error('画像の取得に失敗しました。');
  if (!finalErr.status) finalErr.status = 502;
  throw finalErr;
}

/**
 * キャッシュ経由で最適化済み画像を取得する。
 * メモリ -> ディスク -> Supabase Storage (自動WebP圧縮＆キャッシュ保存) の順に解決する。
 */
async function getCachedContentImage(fileName) {
  if (!isValidFileName(fileName)) {
    const err = new Error('不正な画像ファイル名です。');
    err.status = 400;
    throw err;
  }

  const memEntry = getMemoryCache(fileName);
  if (memEntry) {
    return { ...memEntry, cacheStatus: 'HIT-MEM' };
  }

  const diskEntry = readDiskCache(fileName);
  if (diskEntry) {
    setMemoryCache(fileName, diskEntry);
    return { ...diskEntry, cacheStatus: 'HIT-DISK' };
  }

  if (inFlight.has(fileName)) {
    const shared = await inFlight.get(fileName);
    return { ...shared, cacheStatus: 'HIT-MEM' };
  }

  if (!config.isSupabaseConfigured) {
    const err = new Error('画像ストレージが設定されていません。');
    err.status = 404;
    throw err;
  }

  const task = (async () => {
    const base = config.supabaseUrl.replace(/\/$/, '');
    const bucket = config.supabaseStorageBucket;
    const sourceUrl = `${base}/storage/v1/object/public/${bucket}/contents/${encodeURIComponent(fileName)}`;

    const { buffer: rawBuffer, contentType: rawContentType } = await fetchWithRetry(sourceUrl);
    const detectedMime =
      rawContentType && rawContentType.startsWith('image/')
        ? rawContentType
        : guessMimeFromFileName(fileName);

    const opt = await imageOptimizer.optimizeImage(rawBuffer, {
      mimetype: detectedMime,
      originalname: fileName,
    });

    const entry = {
      buffer: opt.buffer,
      contentType: opt.mimetype || detectedMime,
      etag: makeEtag(opt.buffer),
    };

    setMemoryCache(fileName, entry);
    writeDiskCache(fileName, entry);
    return entry;
  })();

  inFlight.set(fileName, task);
  try {
    const entry = await task;
    return { ...entry, cacheStatus: 'MISS' };
  } finally {
    inFlight.delete(fileName);
  }
}

function createContentImageHandler() {
  return async (req, res, next) => {
    try {
      const fileName = req.params.fileName;
      const entry = await getCachedContentImage(fileName);

      if (req.headers['if-none-match'] === entry.etag) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('ETag', entry.etag);
        res.setHeader('X-Image-Cache', entry.cacheStatus);
        return res.status(304).end();
      }

      res.setHeader('Content-Type', entry.contentType);
      res.setHeader('Content-Length', String(entry.buffer.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('ETag', entry.etag);
      res.setHeader('X-Image-Cache', entry.cacheStatus);
      return res.send(entry.buffer);
    } catch (err) {
      if (err.status === 400 || err.status === 404 || err.status === 502) {
        return res.status(err.status).json({ error: err.message });
      }
      return next(err);
    }
  };
}

module.exports = {
  isValidFileName,
  parseSupabaseStorageContentImage,
  toAppImageUrl,
  getCachedContentImage,
  invalidateCachedContentImage,
  createContentImageHandler,
};
