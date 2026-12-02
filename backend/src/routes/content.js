const express = require('express');
const dns = require('dns').promises;
const net = require('net');
const { protect } = require('../middleware/auth');

const router = express.Router();

const MAX_REDIRECTS = 6;
const FETCH_TIMEOUT_MS = 15000;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;

const resolveCache = new Map();

function getCached(key) {
  const entry = resolveCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    resolveCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (resolveCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = resolveCache.keys().next().value;
    if (oldestKey) resolveCache.delete(oldestKey);
  }
  resolveCache.set(key, { ts: Date.now(), data });
}

// ── SSRF Guard ──────────────────────────────────────────
function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

async function assertSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Local or internal hostnames are not allowed');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private IP addresses are not allowed');
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Could not resolve hostname');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('Hostname resolves to a private network address');
    }
  }
  return parsed;
}

async function readBodyWithLimit(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('Remote document exceeds maximum allowed size');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

// Follow redirects manually so every hop is SSRF-checked and cookies are preserved
async function fetchExternalSafely(startUrl, { accept = 'text/html,application/xhtml+xml,application/pdf,*/*;q=0.8' } = {}) {
  let currentUrl = startUrl;
  let redirectCount = 0;
  const cookieJar = new Map();

  while (true) {
    await assertSafeExternalUrl(currentUrl);

    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept': accept,
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
    };
    if (cookieJar.size > 0) {
      headers['Cookie'] = Array.from(cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    // Collect Set-Cookie headers if present
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) break;
      if (redirectCount >= MAX_REDIRECTS) {
        throw new Error('Too many redirects from remote server');
      }
      currentUrl = new URL(location, currentUrl).href;
      redirectCount++;
      continue;
    }

    return { res, finalUrl: currentUrl, redirectCount };
  }
}

// ── Frame Policy Inspection ─────────────────────────────
function inspectFramePolicy(headers) {
  const xfo = (headers.get('x-frame-options') || '').trim();
  if (xfo) {
    const upper = xfo.toUpperCase();
    if (upper.includes('DENY') || upper.includes('SAMEORIGIN') || upper.includes('ALLOW-FROM')) {
      return { blocked: true, reason: `X-Frame-Options: ${xfo}` };
    }
  }

  const csp = headers.get('content-security-policy') || '';
  const match = csp.match(/frame-ancestors\s+([^;]+)/i);
  if (match) {
    const directive = match[1].trim();
    const tokens = directive.split(/\s+/).map((t) => t.toLowerCase());
    if (!tokens.includes('*') && !tokens.includes('https:') && !tokens.includes('http:')) {
      return { blocked: true, reason: `CSP frame-ancestors: ${directive}` };
    }
  }

  return { blocked: false, reason: null };
}

// ── HTML Metadata & Reader Content Extraction ───────────
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function getMetaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+(?:name|property)=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${escaped}["'][^>]*>`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeHtmlEntities(m[1].trim()) : '';
}

function extractBalancedTagBlock(html, openTagRegex) {
  openTagRegex.lastIndex = 0;
  const match = openTagRegex.exec(html);
  if (!match) return '';
  const tagNameMatch = match[0].match(/^<([a-z0-9]+)/i);
  if (!tagNameMatch) return '';
  const tagName = tagNameMatch[1].toLowerCase();
  const startIdx = match.index;

  const tokenRe = new RegExp(`<(/?)${tagName}(?:\\s[^>]*)?>`, 'gi');
  tokenRe.lastIndex = startIdx;
  let depth = 0;
  let t;
  while ((t = tokenRe.exec(html)) !== null) {
    if (t[1] === '/') {
      depth--;
      if (depth === 0) {
        return html.slice(startIdx, t.index + t[0].length);
      }
    } else if (!t[0].endsWith('/>')) {
      depth++;
    }
  }
  return html.slice(startIdx);
}

function removeBalancedTagBlocks(html, openTagRegex) {
  let out = html;
  for (let i = 0; i < 20; i++) {
    const block = extractBalancedTagBlock(out, openTagRegex);
    if (!block) break;
    out = out.replace(block, '');
  }
  return out;
}

function stripNoiseBlocks(html) {
  let out = html;
  // Remove whole noisy/dangerous tags and their contents
  const dropTags = [
    'script', 'noscript', 'style', 'iframe', 'object', 'embed',
    'svg', 'canvas', 'form', 'nav', 'footer', 'aside', 'template',
  ];
  for (const tag of dropTags) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, 'gi');
    out = out.replace(re, '');
    const selfRe = new RegExp(`<${tag}(?:\\s[^>]*)?/?>`, 'gi');
    out = out.replace(selfRe, '');
  }
  // Remove HTML comments
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // Remove standalone link/meta/base/button/input tags
  out = out.replace(/<\/?(?:link|meta|base|button|input|select|textarea)\b[^>]*>/gi, '');
  return out;
}

function stripTextLength(html) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).length;
}

function toAbsoluteUrl(raw, baseUrl) {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return trimmed;
  if (/^(?:javascript|vbscript|data:text\/html):/i.test(trimmed)) return '';
  if (/^data:image\//i.test(trimmed)) return trimmed;
  if (/^(?:mailto|tel):/i.test(trimmed)) return trimmed;
  try {
    const resolved = new URL(trimmed, baseUrl).href;
    if (!/^https?:\/\//i.test(resolved)) return '';
    return resolved;
  } catch {
    return '';
  }
}

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'div', 'span', 'section', 'article', 'main', 'header',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'kbd', 'samp',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'mark', 'small',
  'a', 'img', 'figure', 'figcaption', 'picture',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

function sanitizeAndResolveHtml(fragment, baseUrl) {
  // Process tag by tag, preserving only allowlisted tags & safe attributes
  return fragment.replace(/<(\/?)([a-z0-9-]+)([^>]*)>/gi, (full, slash, rawTag, rawAttrs) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return '';
    if (slash === '/') {
      return VOID_TAGS.has(tag) ? '' : `</${tag}>`;
    }

    const attrs = {};
    const attrRe = /([a-z0-9:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
    let m;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      const name = m[1].toLowerCase();
      const val = m[2] ?? m[3] ?? m[4] ?? '';
      if (name.startsWith('on')) continue; // strip all event handlers
      attrs[name] = val;
    }

    const outAttrs = [];
    if (tag === 'a') {
      const href = toAbsoluteUrl(attrs.href, baseUrl);
      if (href) {
        outAttrs.push(`href="${href.replace(/"/g, '&quot;')}"`);
        if (/^https?:\/\//i.test(href)) {
          outAttrs.push('target="_blank"');
          outAttrs.push('rel="noopener noreferrer"');
        }
      }
    } else if (tag === 'img') {
      const candidateSrc =
        attrs['data-lazy-src'] ||
        attrs['data-src'] ||
        attrs['data-original'] ||
        attrs['data-actualsrc'] ||
        attrs.src ||
        '';
      const src = toAbsoluteUrl(candidateSrc, baseUrl);
      if (!src) return ''; // drop empty/tracking/invalid images
      outAttrs.push(`src="${src.replace(/"/g, '&quot;')}"`);
      if (attrs.alt) outAttrs.push(`alt="${attrs.alt.replace(/"/g, '&quot;')}"`);
      outAttrs.push('loading="lazy"');
    } else if (tag === 'td' || tag === 'th') {
      if (attrs.colspan && /^\d+$/.test(attrs.colspan)) outAttrs.push(`colspan="${attrs.colspan}"`);
      if (attrs.rowspan && /^\d+$/.test(attrs.rowspan)) outAttrs.push(`rowspan="${attrs.rowspan}"`);
    } else if (tag === 'ol') {
      if (attrs.start && /^\d+$/.test(attrs.start)) outAttrs.push(`start="${attrs.start}"`);
    }

    const attrStr = outAttrs.length ? ' ' + outAttrs.join(' ') : '';
    return `<${tag}${attrStr}>`;
  });
}

function extractArticleContent(rawHtml, finalUrl) {
  const titleTag = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title =
    getMetaContent(rawHtml, 'og:title') ||
    getMetaContent(rawHtml, 'twitter:title') ||
    (titleTag ? decodeHtmlEntities(titleTag[1].replace(/\s+/g, ' ').trim()) : '');

  const siteName =
    getMetaContent(rawHtml, 'og:site_name') ||
    new URL(finalUrl).hostname.replace(/^www\./, '');

  const description =
    getMetaContent(rawHtml, 'description') ||
    getMetaContent(rawHtml, 'og:description');

  const byline =
    getMetaContent(rawHtml, 'author') ||
    getMetaContent(rawHtml, 'article:author');

  const cleanHtml = stripNoiseBlocks(rawHtml);

  const candidates = [
    /<article\b[^>]*>/i,
    /<main\b[^>]*>/i,
    /<div\b[^>]*(?:class|id)=["'][^"']*(?:entry-content|post-content|article-content|article-body|blog-post-content|blog-content|markdown-body|prose|td-post-content|single-post-content|main-content)[^"']*["'][^>]*>/i,
    /<body\b[^>]*>/i,
  ];

  let chosen = '';
  for (const re of candidates) {
    const block = extractBalancedTagBlock(cleanHtml, re);
    if (block && stripTextLength(block) >= 200) {
      chosen = block;
      break;
    }
  }
  if (!chosen) {
    chosen = extractBalancedTagBlock(cleanHtml, /<body\b[^>]*>/i) || cleanHtml;
  }

  // Strip common social-share / comment / newsletter wrappers inside the chosen container
  chosen = removeBalancedTagBlocks(
    chosen,
    /<div\b[^>]*(?:class|id)=["'][^"']*(?:share-buttons|sharedaddy|social-share|addtoany|heateor|jp-relatedposts|related-posts|comments-area|comment-respond|newsletter|cookie-banner|ez-toc-container)[^"']*["'][^>]*>/i
  );

  const readerHtml = sanitizeAndResolveHtml(chosen, finalUrl);
  const textLength = stripTextLength(readerHtml);

  return { title, siteName, description, byline, readerHtml, textLength };
}

function looksLikePdfUrl(url) {
  try {
    const u = new URL(url);
    return /\.pdf$/i.test(u.pathname);
  } catch {
    return /\.pdf(?:\?|#|$)/i.test(url || '');
  }
}

// ── GET /api/content/resolve?url=... ────────────────────
router.get('/resolve', protect, async (req, res) => {
  const rawUrl = (req.query.url || '').toString().trim();
  if (!rawUrl) return res.status(400).json({ message: 'url query parameter is required' });

  const cached = getCached(rawUrl);
  if (cached) return res.json(cached);

  try {
    const { res: remoteRes, finalUrl, redirectCount } = await fetchExternalSafely(rawUrl);
    const contentType = (remoteRes.headers.get('content-type') || '').toLowerCase();
    const framePolicy = inspectFramePolicy(remoteRes.headers);

    if (!remoteRes.ok) {
      if (looksLikePdfUrl(finalUrl)) {
        return res.json({
          kind: 'pdf',
          originalUrl: rawUrl,
          finalUrl,
          redirected: redirectCount > 0 || finalUrl !== rawUrl,
          iframeBlocked: framePolicy.blocked,
          proxyBlocked: true,
          blockReason: `Remote server returned HTTP ${remoteRes.status}`,
          status: remoteRes.status,
        });
      }
      // Cloud/datacenter IPs are often blocked (403/429/503) by site WAFs while
      // the user's own browser can still load the page directly in an iframe.
      const isWafOrBotStatus = [401, 403, 429, 503].includes(remoteRes.status);
      return res.json({
        kind: isWafOrBotStatus && !framePolicy.blocked ? 'embed-fallback' : 'external-blocked',
        originalUrl: rawUrl,
        finalUrl,
        redirected: redirectCount > 0 || finalUrl !== rawUrl,
        serverFetchBlocked: true,
        iframeBlocked: framePolicy.blocked,
        blockReason: `Remote server returned HTTP ${remoteRes.status}`,
        status: remoteRes.status,
      });
    }

    if (contentType.includes('application/pdf') || looksLikePdfUrl(finalUrl)) {
      const payload = {
        kind: 'pdf',
        originalUrl: rawUrl,
        finalUrl,
        redirected: redirectCount > 0 || finalUrl !== rawUrl,
        iframeBlocked: framePolicy.blocked,
        blockReason: framePolicy.reason,
        contentType,
        status: remoteRes.status,
      };
      setCached(rawUrl, payload);
      return res.json(payload);
    }

    if (contentType.startsWith('video/')) {
      const payload = {
        kind: 'video',
        originalUrl: rawUrl,
        finalUrl,
        redirected: redirectCount > 0 || finalUrl !== rawUrl,
        iframeBlocked: false,
        contentType,
        status: remoteRes.status,
      };
      setCached(rawUrl, payload);
      return res.json(payload);
    }

    const buf = await readBodyWithLimit(remoteRes, MAX_HTML_BYTES);
    const html = buf.toString('utf8');
    const extracted = extractArticleContent(html, finalUrl);

    const payload = {
      kind: 'article',
      originalUrl: rawUrl,
      finalUrl,
      redirected: redirectCount > 0 || finalUrl !== rawUrl,
      iframeBlocked: framePolicy.blocked,
      blockReason: framePolicy.reason,
      contentType,
      status: remoteRes.status,
      ...extracted,
    };
    setCached(rawUrl, payload);
    return res.json(payload);
  } catch (err) {
    // If server-side fetch fails/times out, let the user's browser attempt direct embed
    if (looksLikePdfUrl(rawUrl)) {
      return res.json({
        kind: 'pdf',
        originalUrl: rawUrl,
        finalUrl: rawUrl,
        redirected: false,
        iframeBlocked: false,
        proxyBlocked: true,
        blockReason: err.name === 'AbortError' ? 'Remote server timed out' : err.message,
        status: 0,
      });
    }
    return res.json({
      kind: 'embed-fallback',
      originalUrl: rawUrl,
      finalUrl: rawUrl,
      redirected: false,
      serverFetchBlocked: true,
      iframeBlocked: false,
      blockReason: err.name === 'AbortError' ? 'Remote server timed out' : err.message,
      status: 0,
    });
  }
});

// ── GET /api/content/proxy-pdf?url=... ──────────────────
router.get('/proxy-pdf', protect, async (req, res) => {
  const rawUrl = (req.query.url || '').toString().trim();
  if (!rawUrl) return res.status(400).json({ message: 'url query parameter is required' });

  try {
    const { res: remoteRes, finalUrl } = await fetchExternalSafely(rawUrl, {
      accept: 'application/pdf,application/octet-stream,*/*;q=0.8',
    });

    if (!remoteRes.ok) {
      return res.status(502).json({ message: `Remote server returned HTTP ${remoteRes.status}` });
    }

    const buf = await readBodyWithLimit(remoteRes, MAX_PDF_BYTES);
    const contentType = (remoteRes.headers.get('content-type') || '').toLowerCase();
    const isPdfBytes = buf.slice(0, 5).toString('ascii') === '%PDF-';

    if (!contentType.includes('pdf') && !isPdfBytes) {
      return res.status(415).json({ message: 'Remote resource is not a valid PDF document', finalUrl });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="lecture-notes.pdf"');
    res.setHeader('Cache-Control', 'private, max-age=600');
    return res.send(buf);
  } catch (err) {
    return res.status(502).json({ message: err.message || 'Failed to fetch PDF document' });
  }
});

router._internals = {
  isPrivateIp,
  assertSafeExternalUrl,
  inspectFramePolicy,
  extractArticleContent,
  sanitizeAndResolveHtml,
  looksLikePdfUrl,
};

module.exports = router;
