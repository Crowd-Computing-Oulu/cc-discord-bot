// Configuration, limits and allowlists for artefacts (web apps Sissy publishes).
// Everything tunable lives here so the store, content validator, HTTP server and
// the tool description all agree.
import path from 'path';

// ─── Environment ──────────────────────────────────────────────────────────────

export const ARTEFACTS_DIR = path.resolve(process.env.ARTEFACTS_DIR || 'artefacts');
export const APPS_DIR = path.join(ARTEFACTS_DIR, 'apps');       // the ONLY directory the HTTP server can reach
export const TRASH_DIR = path.join(ARTEFACTS_DIR, 'trash');     // soft-deleted artefacts, never served

export const DEFAULT_ARTEFACT_PORT = 3002;
export const ARTEFACT_PORT = parseInt(process.env.ARTEFACT_PORT || String(DEFAULT_ARTEFACT_PORT), 10);

// Public base URL. Either a plain base ("https://apps.example.com" -> /a/<slug>/ paths)
// or a per-slug subdomain template ("https://{slug}.apps.example.com").
export const SLUG_PLACEHOLDER = '{slug}';
export const ARTEFACT_BASE_URL = (process.env.ARTEFACT_BASE_URL || `http://localhost:${ARTEFACT_PORT}`).replace(/\/+$/, '');
export const LOCAL_URL_PREFIXES = ['http://localhost', 'http://127.0.0.1'];

// Discord user IDs (comma separated) who may update/delete anyone's artefacts.
export const ADMIN_USER_IDS = new Set(
  (process.env.ARTEFACT_ADMIN_USER_IDS || '').split(',').map(id => id.trim()).filter(Boolean),
);

export const URL_PATH_PREFIX = '/a';
export const INDEX_FILE = 'index.html';

// ─── Limits ───────────────────────────────────────────────────────────────────

const KIB = 1024;
export const MAX_FILE_BYTES = 1024 * KIB;
export const MAX_TOTAL_BYTES = 5 * 1024 * KIB;
export const MAX_FILES = 30;
export const MAX_ARTEFACTS_PER_USER = 20;
export const MAX_PATH_DEPTH = 4;
export const MAX_PATH_LENGTH = 100;
export const MAX_TITLE_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_LIST_RESULTS = 50;

export const SLUG_BASE_MAX_LENGTH = 40;
export const SLUG_SUFFIX_BYTES = 3;          // 6 hex chars: avoids collisions, makes URLs unguessable
export const SLUG_MAX_ATTEMPTS = 5;
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MAX_LENGTH = 63;           // DNS label limit, so slugs also work as subdomains
export const FALLBACK_SLUG_BASE = 'app';
export const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;   // no dotfiles, spaces, '%', '\'

// ─── File types ───────────────────────────────────────────────────────────────

// binary: true means the tool caller supplies base64 content.
export const FILE_TYPES = {
  html: { mime: 'text/html; charset=utf-8', binary: false },
  css: { mime: 'text/css; charset=utf-8', binary: false },
  js: { mime: 'text/javascript; charset=utf-8', binary: false },
  mjs: { mime: 'text/javascript; charset=utf-8', binary: false },
  json: { mime: 'application/json; charset=utf-8', binary: false },
  svg: { mime: 'image/svg+xml', binary: false },
  txt: { mime: 'text/plain; charset=utf-8', binary: false },
  md: { mime: 'text/markdown; charset=utf-8', binary: false },
  png: { mime: 'image/png', binary: true },
  jpg: { mime: 'image/jpeg', binary: true },
  jpeg: { mime: 'image/jpeg', binary: true },
  webp: { mime: 'image/webp', binary: true },
  wasm: { mime: 'application/wasm', binary: true },
};

// ─── Network policy ───────────────────────────────────────────────────────────

// The only third-party hosts an artefact may load scripts/styles/fonts/data from.
export const CDN_ALLOWLIST = ['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com'];

const CDN_SOURCES = CDN_ALLOWLIST.map(host => `https://${host}`).join(' ');
const SELF = "'self'";

// Apps are LLM-written, so treat them as hostile: the `sandbox` directive (without
// allow-same-origin) gives each page an opaque origin (no cookies, storage or
// access to the rest of this host) while scripts, WebGL/WebGPU, pointer lock
// and alert() still work. Forms, popups, top navigation and downloads stay off.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src ${SELF} 'unsafe-inline' 'wasm-unsafe-eval' blob: ${CDN_SOURCES}`,
  `style-src ${SELF} 'unsafe-inline' ${CDN_SOURCES}`,
  `img-src ${SELF} data: blob: ${CDN_SOURCES}`,
  `media-src ${SELF} data: blob:`,
  `font-src ${SELF} data: ${CDN_SOURCES}`,
  `connect-src ${SELF} data: blob: ${CDN_SOURCES}`,
  `worker-src ${SELF} blob:`,
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  'sandbox allow-scripts allow-pointer-lock allow-modals',
].join('; ');

export const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  // Sandboxed pages have an opaque origin, so module scripts / fetch of their own assets need CORS.
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-cache',
};

// ─── Sissy-facing authoring guide (embedded in tool descriptions) ─────────────

export const ARTEFACT_AUTHORING_GUIDE = [
  'Publish a web app (HTML/CSS/JS, canvas, WebGL/WebGPU demo, small game, visualisation, interactive explainer) at a shareable URL.',
  `Prefer ONE self-contained ${INDEX_FILE} (inline <style> and <script>); use extra files only when needed.`,
  `Allowed file types: ${Object.keys(FILE_TYPES).join(', ')} (png/jpg/jpeg/webp/wasm content must be base64).`,
  `Limits: ${MAX_FILES} files, ${MAX_FILE_BYTES / KIB} KiB per file, ${MAX_TOTAL_BYTES / KIB} KiB total, ${MAX_ARTEFACTS_PER_USER} artefacts per user.`,
  `The page runs sandboxed with a strict CSP: inline scripts/styles work; the only external hosts allowed are ${CDN_ALLOWLIST.join(', ')} (e.g. three.js or d3 from jsdelivr); fetch() to anything else is blocked.`,
  'No cookies/localStorage (opaque origin): wrap any storage access in try/catch.',
  "For GPU demos: feature-detect `navigator.gpu` for WebGPU, fall back to WebGL (canvas.getContext('webgl2')), then to plain 2D canvas, and show a short message if none work.",
  'Never: collect user data or credentials (no password fields, no forms posting anywhere), crypto miners, redirects, content impersonating real organisations or people, phishing.',
  'Code violating these rules is rejected with an error explaining why.',
].join(' ');
