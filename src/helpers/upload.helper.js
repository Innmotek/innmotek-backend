/**
 * Innmotek V2 - Image Upload & WEBP Conversion Helper with Context Presets & Local Disk Pre-Caching
 */

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const sharp = require('sharp');
const crypto = require('crypto');
const { getImageUrl } = require('../config/storage');
const { saveToDiskCache, removeFromDiskCache } = require('../routes/media.routes');
const db = require('../config/database');

const FOLDER_PRESETS = {
  brands: { width: 400, height: 400, quality: 85 },
  categories: { width: 600, height: 600, quality: 80 },
  services: { width: 600, height: 600, quality: 80 },
  testimonials: { width: 400, height: 400, quality: 80 },
  products: { width: 1200, height: 1200, quality: 80 },
  projects: { width: 1200, height: 1200, quality: 80 },
  blogs: { width: 1200, height: 800, quality: 80 },
  banners: { width: 1600, height: 900, quality: 80 },
  catalogues: { width: 1200, height: 1200, quality: 80 }
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only image and PDF files are permitted'), false);
    }
  }
});

let supabase = null;
function getSupabaseClient() {
  if (!supabase && process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY)) {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY
    );
  }
  return supabase;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB limit

/**
 * Extract active filenames from a product's download field (JSON array or URL string).
 */
function extractFilenamesFromDownload(downloadVal) {
  if (!downloadVal || typeof downloadVal !== 'string') return [];
  const trimmed = downloadVal.trim();
  if (!trimmed) return [];
  const results = [];
  if (trimmed.startsWith('[')) {
    try {
      const items = JSON.parse(trimmed);
      if (Array.isArray(items)) {
        for (const item of items) {
          const urlOrName = item?.file || item?.url || (typeof item === 'string' ? item : '');
          if (urlOrName) {
            const clean = String(urlOrName).split('/').pop().split('?')[0].trim();
            if (clean) results.push(clean);
          }
        }
        return results;
      }
    } catch {}
  }
  const clean = trimmed.split('/').pop().split('?')[0].trim();
  if (clean) results.push(clean);
  return results;
}

/**
 * Save image buffer as compressed WEBP with context-aware sizing presets.
 * Immediately pre-caches to Render /tmp/ disk cache to eliminate Supabase egress on read.
 */
async function processAndSaveWebp(buffer, folder = 'products') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Invalid image buffer');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error('Uploaded image exceeds maximum 10MB limit');
  }

  const filename = `${crypto.randomUUID()}.webp`;
  const preset = FOLDER_PRESETS[folder] || FOLDER_PRESETS.products;

  // Compress and convert to WEBP with sharp enforcing context-aware dimension presets
  const webpBuffer = await sharp(buffer)
    .rotate() // Auto-orient based on EXIF and strip metadata
    .resize({
      width: preset.width,
      height: preset.height,
      fit: 'inside',
      withoutEnlargement: true
    })
    .webp({ quality: preset.quality, effort: 4 })
    .toBuffer();

  // 1. Immediately pre-cache to Render local SSD disk cache
  saveToDiskCache(folder, filename, webpBuffer);

  // 2. Also keep local legacy copy if directory exists
  try {
    const targetDir = path.resolve(__dirname, '../../../innotek-backend-OLD/public/frontend/images', folder);
    if (fs.existsSync(path.resolve(__dirname, '../../../innotek-backend-OLD'))) {
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      fs.writeFileSync(path.join(targetDir, filename), webpBuffer);
    }
  } catch {}

  // 3. Upload to Supabase Storage (prefer folder bucket unless SUPABASE_BUCKET is explicitly set)
  const client = getSupabaseClient();
  if (client) {
    try {
      const configuredBucket = process.env.SUPABASE_BUCKET;
      if (configuredBucket) {
        const { error } = await client.storage.from(configuredBucket).upload(`${folder}/${filename}`, webpBuffer, {
          contentType: 'image/webp',
          upsert: true
        });
        if (error) {
          await client.storage.from(folder).upload(filename, webpBuffer, {
            contentType: 'image/webp',
            upsert: true
          });
        }
      } else {
        await client.storage.from(folder).upload(filename, webpBuffer, {
          contentType: 'image/webp',
          upsert: true
        });
      }
    } catch (e) {
      console.warn(`[upload.helper] Supabase sync upload skipped:`, e.message);
    }
  }

  return {
    filename,
    url: getImageUrl(folder, filename)
  };
}

/**
 * Process base64 data URI to compressed WEBP with presets.
 */
async function processBase64Webp(base64Data, folder = 'products') {
  if (!base64Data || typeof base64Data !== 'string') return null;

  const matches = base64Data.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  const rawBase64 = matches ? matches[2] : base64Data;
  const buffer = Buffer.from(rawBase64, 'base64');

  return await processAndSaveWebp(buffer, folder);
}

/**
 * Process document (PDF, etc.) and pre-cache to disk.
 */
async function processBase64Document(base64Data, originalName = 'document.pdf', folder = 'catalogues') {
  if (!base64Data || typeof base64Data !== 'string') return null;

  let mimeType = 'application/pdf';
  let ext = 'pdf';
  if (originalName && originalName.includes('.')) {
    ext = originalName.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'pdf';
  }

  const mimeMatch = base64Data.match(/^data:([^;]+);base64,(.+)$/);
  let rawBase64 = base64Data;
  if (mimeMatch) {
    mimeType = mimeMatch[1];
    rawBase64 = mimeMatch[2];
  }

  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error('Uploaded document exceeds maximum 10MB limit');
  }

  const filename = `${crypto.randomUUID()}.${ext}`;

  saveToDiskCache(folder, filename, buffer);

  const client = getSupabaseClient();
  if (client) {
    try {
      const configuredBucket = process.env.SUPABASE_BUCKET;
      if (configuredBucket) {
        const { error } = await client.storage.from(configuredBucket).upload(`${folder}/${filename}`, buffer, {
          contentType: mimeType,
          upsert: true
        });
        if (error) {
          await client.storage.from(folder).upload(filename, buffer, {
            contentType: mimeType,
            upsert: true
          });
        }
      } else {
        await client.storage.from(folder).upload(filename, buffer, {
          contentType: mimeType,
          upsert: true
        });
      }
    } catch (e) {
      console.warn(`[upload.helper] Supabase document upload skipped:`, e.message);
    }
  }

  return {
    filename,
    url: getImageUrl(folder, filename)
  };
}

/**
 * Purge asset from Supabase Storage and unlink local disk cache
 */
async function deleteFromStorage(folder, filename) {
  if (!filename || typeof filename !== 'string') return;
  const cleanFilename = filename.split('/').pop().split('?')[0].trim();
  if (!cleanFilename || cleanFilename === '[object Object]') return;

  removeFromDiskCache(folder, cleanFilename);

  const client = getSupabaseClient();
  if (client) {
    try {
      if (process.env.SUPABASE_BUCKET) {
        await client.storage.from(process.env.SUPABASE_BUCKET).remove([`${folder}/${cleanFilename}`]);
      }
      await client.storage.from(folder).remove([cleanFilename]);
    } catch (err) {
      console.warn('[upload.helper] Failed to remove from Supabase:', err.message);
    }
  }
}

/**
 * Maintenance routine: cleans unreferenced orphan files across Supabase Storage
 */
async function cleanSupabaseOrphans() {
  console.log('[Innmotek] Running storage orphan cleanup...');
  const activeFiles = new Set();

  const registerActive = (fn) => {
    if (!fn || typeof fn !== 'string') return;
    const clean = fn.split('/').pop().split('?')[0].trim();
    if (clean && clean.length > 3) activeFiles.add(clean);
  };

  const tables = ['categories', 'products', 'banners', 'blogs', 'brands', 'services', 'projects', 'testimonials', 'pages'];
  for (const tbl of tables) {
    try {
      const rows = db.table(tbl).all();
      (rows || []).forEach(r => {
        registerActive(r.image);
        registerActive(r.icon);
        extractFilenamesFromDownload(r.download).forEach(f => activeFiles.add(f));
      });
    } catch {}
  }

  // Also check images, project_images, and catalogues tables
  try {
    const gallery = db.table('images').all();
    (gallery || []).forEach(g => registerActive(g.filename || g.image));
    const projGallery = db.table('project_images').all();
    (projGallery || []).forEach(g => registerActive(g.filename || g.image));
    const cats = db.table('catalogues').all();
    (cats || []).forEach(c => registerActive(c.file || c.filename || c.image));
  } catch {}

  const client = getSupabaseClient();
  const report = {
    activeFilesFound: activeFiles.size,
    purgedCount: 0,
    purgedFiles: [],
    errors: []
  };

  if (!client) {
    report.errors.push('Supabase client not configured');
    return report;
  }

  const folders = [...tables, 'catalogues'];

  // 1. Scan configured main bucket folders (if any)
  if (process.env.SUPABASE_BUCKET) {
    const mainBucket = process.env.SUPABASE_BUCKET;
    for (const folder of folders) {
      try {
        const { data: files, error } = await client.storage.from(mainBucket).list(folder, { limit: 1000 });
        if (error) continue;

        const orphans = (files || [])
          .filter(f => f.name && !f.name.startsWith('.') && !activeFiles.has(f.name))
          .map(f => `${folder}/${f.name}`);

        if (orphans.length > 0) {
          await client.storage.from(mainBucket).remove(orphans);
          report.purgedCount += orphans.length;
          report.purgedFiles.push(...orphans);
          orphans.forEach(p => removeFromDiskCache(folder, p.split('/').pop()));
        }
      } catch (err) {
        report.errors.push(`Error on ${mainBucket}/${folder}: ${err.message}`);
      }
    }
  }

  // 2. Scan per-folder buckets (default Innmotek Supabase layout)
  for (const bucket of folders) {
    try {
      const { data: files, error } = await client.storage.from(bucket).list('', { limit: 1000 });
      if (error) continue;

      const orphans = (files || [])
        .filter(f => f.id && f.name && !f.name.startsWith('.') && !activeFiles.has(f.name))
        .map(f => f.name);

      if (orphans.length > 0) {
        await client.storage.from(bucket).remove(orphans);
        report.purgedCount += orphans.length;
        report.purgedFiles.push(...orphans.map(f => `${bucket}/${f}`));
        orphans.forEach(f => removeFromDiskCache(bucket, f));
      }
    } catch (err) {
      report.errors.push(`Error on bucket ${bucket}: ${err.message}`);
    }
  }

  return report;
}

module.exports = {
  upload,
  processAndSaveWebp,
  processBase64Webp,
  processBase64Document,
  deleteFromStorage,
  extractFilenamesFromDownload,
  cleanSupabaseOrphans
};
