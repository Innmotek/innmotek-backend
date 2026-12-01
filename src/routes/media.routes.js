const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();

const CACHE_DIR = process.env.MEDIA_CACHE_DIR || path.join(os.tmpdir(), 'innmotek_media_cache');
if (!fs.existsSync(CACHE_DIR)) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch (err) {
    console.warn('[InnmotekMedia] Could not initialize cache directory:', err.message);
  }
}

let supabase = null;
function getSupabase() {
  if (!supabase) {
    if (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY)) {
      supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY
      );
    }
  }
  return supabase;
}

const MIME_MAP = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  gif: 'image/gif',
  pdf: 'application/pdf',
  ico: 'image/x-icon'
};

function getMime(filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function generateETag(buffer) {
  const hash = crypto.createHash('md5').update(buffer).digest('hex');
  return `"${buffer.length.toString(16)}-${hash.substring(0, 16)}"`;
}

const missingAssetCache = new Map();
const MISSING_TTL_MS = 5 * 60 * 1000;

function sanitizeSegment(seg) {
  return String(seg || '').replace(/[^a-zA-Z0-9._-]/g, '');
}

function getCacheFilePath(bucket, filename) {
  const safeBucket = sanitizeSegment(bucket);
  const safeFile = sanitizeSegment(filename);
  if (!safeBucket || !safeFile) return null;
  return path.join(CACHE_DIR, safeBucket, safeFile);
}

function getFromDiskCache(bucket, filename) {
  // Check namespaced path first, then legacy flat path
  const cachePath = getCacheFilePath(bucket, filename);
  if (cachePath && fs.existsSync(cachePath)) {
    try {
      return fs.readFileSync(cachePath);
    } catch {}
  }
  const legacyFlat = path.join(CACHE_DIR, sanitizeSegment(filename));
  if (fs.existsSync(legacyFlat)) {
    try {
      const buf = fs.readFileSync(legacyFlat);
      saveToDiskCache(bucket, filename, buf);
      return buf;
    } catch {}
  }
  return null;
}

function saveToDiskCache(bucket, filename, buffer) {
  // Support legacy 2-arg calls (filename, buffer) safely
  if (Buffer.isBuffer(filename)) {
    buffer = filename;
    filename = bucket;
    bucket = '';
  }
  const cachePath = bucket
    ? getCacheFilePath(bucket, filename)
    : path.join(CACHE_DIR, sanitizeSegment(filename));
  if (!cachePath) return;
  try {
    const dir = path.dirname(cachePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cachePath, buffer);
    missingAssetCache.delete(`${bucket}/${filename}`);
  } catch (err) {
    console.warn('[InnmotekMedia] Disk cache write failed:', err.message);
  }
}

function removeFromDiskCache(bucket, filename) {
  if (!filename) {
    filename = bucket;
    bucket = '';
  }
  const targets = [path.join(CACHE_DIR, sanitizeSegment(filename))];
  if (bucket) {
    const namespaced = getCacheFilePath(bucket, filename);
    if (namespaced) targets.push(namespaced);
  }
  for (const target of targets) {
    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {}
    }
  }
}

function serveMediaResponse(req, res, filename, buffer, cacheHit = false) {
  const etag = generateETag(buffer);
  res.setHeader('Content-Type', getMime(filename));
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('ETag', etag);
  res.setHeader('X-Media-Cache', cacheHit ? 'HIT-DISK' : 'MISS-SUPABASE');

  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  return res.send(buffer);
}

/**
 * Streaming media endpoint with Render /tmp/ local SSD disk cache & HTTP 304 conditional revalidation
 * GET /api/media/:bucketOrFolder/:filename
 */
router.get('/:bucket/:filename', async (req, res) => {
  const { bucket, filename } = req.params;

  if (
    !bucket || !filename ||
    filename === 'null' || filename === 'undefined' ||
    bucket.includes('..') || filename.includes('..') ||
    filename === '[object Object]'
  ) {
    return res.status(404).send('Media not found');
  }

  // 1. FAST PATH: Check Render local SSD disk cache
  const cached = getFromDiskCache(bucket, filename);
  if (cached) {
    return serveMediaResponse(req, res, filename, cached, true);
  }

  // 2. Fallback check: local static assets (frontend/backend bundled images if present)
  const localCandidates = [
    path.resolve(__dirname, '../../public/frontend/images', bucket, filename),
    path.resolve(__dirname, '../../../innmotek-frontend-NEW/public/frontend/images', bucket, filename),
    path.resolve(__dirname, '../../../innotek-backend-OLD/public/frontend/images', bucket, filename)
  ];
  for (const localFile of localCandidates) {
    if (fs.existsSync(localFile)) {
      try {
        const buffer = fs.readFileSync(localFile);
        saveToDiskCache(bucket, filename, buffer);
        return serveMediaResponse(req, res, filename, buffer, false);
      } catch {}
    }
  }

  // Negative cache: avoid repeated failed Supabase storage calls for missing assets
  const cacheKey = `${bucket}/${filename}`;
  const missTs = missingAssetCache.get(cacheKey);
  if (missTs && Date.now() - missTs < MISSING_TTL_MS) {
    return res.status(404).send(`Asset "${filename}" not found in storage.`);
  }

  // 3. COLD MISS: Download once from Supabase Storage
  const client = getSupabase();
  if (!client) {
    return res.status(404).send('Storage provider not configured.');
  }

  try {
    let downloadRes = await client.storage.from(bucket).download(filename);
    if ((downloadRes.error || !downloadRes.data) && process.env.SUPABASE_BUCKET) {
      downloadRes = await client.storage.from(process.env.SUPABASE_BUCKET).download(`${bucket}/${filename}`);
    }

    if (downloadRes.error || !downloadRes.data) {
      missingAssetCache.set(cacheKey, Date.now());
      return res.status(404).send(`Asset "${filename}" not found in storage.`);
    }

    const arrayBuffer = await downloadRes.data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    saveToDiskCache(bucket, filename, buffer);

    return serveMediaResponse(req, res, filename, buffer, false);
  } catch (err) {
    console.error('[InnmotekMedia] Error streaming media:', err.message);
    return res.status(500).send('Internal media serving error');
  }
});

module.exports = {
  router,
  saveToDiskCache,
  removeFromDiskCache,
  CACHE_DIR
};
