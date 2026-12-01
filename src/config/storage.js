/**
 * Innmotek V2 - Storage & Asset URL Configuration
 * Rewrites media URLs to the local Render /tmp/ cached media streaming route
 * to eliminate raw Supabase Storage egress.
 */

require('dotenv').config();

/**
 * Build the public URL for an asset filename.
 * 
 * @param {string} folder - Asset subfolder/bucket (e.g. 'products', 'categories', 'banners')
 * @param {string|null} filename - Stored image filename (e.g. 'uuid.webp')
 * @returns {string|null} Full cached proxy image URL or null if filename is empty
 */
function getImageUrl(folder, filename) {
  if (!filename) {
    return null;
  }

  // Defensively handle accidentally serialized objects { filename, url }
  let raw = filename;
  if (typeof raw === 'object') {
    raw = raw.filename || raw.url || '';
  }
  if (typeof raw !== 'string' || raw.trim() === '' || raw.trim() === '[object Object]') {
    return null;
  }

  let cleanFilename = raw.trim();

  // Handle legacy stringified JSON object if stored in DB
  if (cleanFilename.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleanFilename);
      cleanFilename = (parsed.filename || parsed.url || '').trim();
      if (!cleanFilename) return null;
    } catch {}
  }

  const port = process.env.PORT || 5000;
  const rawAppUrl = (process.env.APP_URL || '').trim();
  const isHostedProd =
    process.env.RENDER === 'true' ||
    Boolean(process.env.RENDER_EXTERNAL_URL) ||
    process.env.NODE_ENV === 'production';
  const validAppUrl = rawAppUrl && !(isHostedProd && /localhost|127\.0\.0\.1/i.test(rawAppUrl))
    ? rawAppUrl
    : '';
  const fallbackHost = isHostedProd
    ? 'https://innmotek-backend.onrender.com'
    : `http://localhost:${port}`;
  const host = (validAppUrl || process.env.RENDER_EXTERNAL_URL || fallbackHost).replace(/\/+$/, '');

  // Rewrite raw Supabase URLs or existing /api/media/ URLs to canonical proxy route
  if (cleanFilename.includes('supabase.co') || cleanFilename.includes('/api/media/')) {
    cleanFilename = cleanFilename.split('/').pop().split('?')[0];
  }

  // If already an external absolute URL (non-supabase, non-localhost), return as-is
  if ((cleanFilename.startsWith('http://') || cleanFilename.startsWith('https://')) && !cleanFilename.includes('localhost:')) {
    return cleanFilename;
  }

  return `${host}/api/media/${folder}/${cleanFilename}`;
}

module.exports = {
  getImageUrl
};
