/**
 * Browser-side: build Nasty native bundles for the current project
 * (linux-x64 AppImage overlay, android-arm64 APK inject + resign).
 */
import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.2/+esm';
import { ApkSigner, SigningKey } from 'https://cdn.jsdelivr.net/npm/apk_sign_ts@1.0.1/browser/+esm';
import rfiles from '../repos/rfiles.js';
import { appendOverlay, createTarGz } from './tar.js';
import { fetchGoogleFontFaces, fontFileStem, gfontTokenToFamily, scanGfontNames } from './gfonts.js';

// Generic Nasty runtimes (no app), hosted on the Nasty site with CORS headers (its _headers file).
let NASTY_RUNTIME_BASE = 'https://nasty-engine.netlify.app/runtime/';
let LINUX_BUNDLE_URL = `${NASTY_RUNTIME_BASE}nasty-runtime-x86_64.AppImage`;
let ANDROID_BUNDLE_URL = `${NASTY_RUNTIME_BASE}nasty-runtime-arm64.apk`;

function clampDim(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(200, Math.min(10000, Math.round(n)));
}

/** Sanitize to Nasty Window appId: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ */
function sanitizeAppId(name) {
  let id = String(name || 'app').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!id) id = 'webfoundry-app';
  if (!/^[A-Za-z0-9]/.test(id)) id = `wf-${id}`;
  return id.slice(0, 64);
}

const RESIZABLE_MODES = new Set(['both', 'horizontal', 'vertical', 'none']);
const ORIENTATIONS = new Set(['auto', 'portrait', 'landscape']);

function normalizeClassNames(value) {
  return String(value ?? '')
    .trim()
    .split(/[\t\n\f\r ]+/)
    .filter(Boolean)
    .join(' ');
}

function normalizeResizable(value) {
  let mode = String(value ?? 'both').trim().toLowerCase();
  return RESIZABLE_MODES.has(mode) ? mode : 'both';
}

function normalizeOrientation(value) {
  let mode = String(value ?? 'auto').trim().toLowerCase();
  return ORIENTATIONS.has(mode) ? mode : 'auto';
}

/**
 * Collect project + adapter files for a native overlay (shared by linux/android).
 * @returns {Promise<Record<string, Uint8Array>>}
 */
async function buildOverlayFiles(project, opts = {}) {
  const projectName = (opts.name || project.split(':')[0] || 'app').replace(/[^\w.-]+/g, '-');
  opts.onProgress?.({ phase: 'files' });

  const files = {};
  for (const path of await rfiles.list(project)) {
    if (/(^\.git\/|(^|\/)node_modules\/)/.test(path)) continue;
    const blob = await rfiles.load(project, path);
    if (!blob) continue;
    files[path] = new Uint8Array(await blob.arrayBuffer());
  }
  // Snapshot before adapter/runtime files join, so the font scan sees only project sources.
  let projectFiles = { ...files };

  for (const name of [
    'main.js',
    'shim.js',
    'wf-globals.mjs',
    'nasty-loader.mjs',
    'https-loader.mjs',
  ]) {
    const res = await fetch(new URL(`./${name}`, import.meta.url));
    if (!res.ok) throw new Error(`Missing adapter file nasty/${name} (${res.status})`);
    files[name] = new Uint8Array(await res.arrayBuffer());
  }

  for (const name of ['app.js', 'dominant.js']) {
    const res = await fetch(new URL(`../webfoundry/${name}`, import.meta.url));
    if (!res.ok) throw new Error(`Missing webfoundry/${name} (${res.status})`);
    files[`webfoundry/${name}`] = new Uint8Array(await res.arrayBuffer());
  }

  files['.nasty-entry'] = new TextEncoder().encode('main.js\n');
  if (!files['package.json']) {
    files['package.json'] = new TextEncoder().encode(
      `${JSON.stringify({ name: projectName, private: true, type: 'module' }, null, 2)}\n`,
    );
  }

  // Optional branding: project icons/, else the stock Webfoundry logo (webfoundry/icon.png).
  await ensureOverlayIcons(project, files);

  // Vendor Google Fonts the project's own pages/components/controllers reference
  // (gfont-[Font_Name], theme classes) so first launch works offline.
  opts.onProgress?.({ phase: 'fonts' });
  await ensureOverlayGfonts(files, projectFiles);

  const windowConfig = {
    width: clampDim(opts.width, 1280),
    height: clampDim(opts.height, 800),
    startMaximized: !!opts.startMaximized,
    rememberDimensions: opts.rememberDimensions !== false,
    borderless: !!opts.borderless,
    dragAnywhere: !!opts.dragAnywhere,
    resizable: normalizeResizable(opts.resizable),
    orientation: normalizeOrientation(opts.orientation),
    documentClassNames: normalizeClassNames(opts.documentClassNames),
    // Theme: adwaita | kendo | beer (forced), system (host OS), none (web look).
    theme: ['adwaita', 'kendo', 'beer', 'system'].includes(opts.theme) ? opts.theme : 'none',
    // File name of the exported bundle (window.bundleName fallback when the host
    // doesn't report it, e.g. Android; Linux reads the running AppImage's name).
    bundleFileName: typeof opts.bundleFileName === 'string' ? opts.bundleFileName : undefined,
    appId: sanitizeAppId(projectName),
    title: projectName,
  };
  files['nasty-window.json'] = new TextEncoder().encode(`${JSON.stringify(windowConfig, null, 2)}\n`);
  return files;
}

// Fonts a theme's classes need at runtime, vendored like gfont-[…] so first launch
// neither waits on nor depends on downloads. Beer (and-*) draws every icon with
// Material Symbols ligatures (~1 MB per weight; only regular is used) and sets
// text in Inter, the first family of its --font stack. Suffixes follow
// fetchGoogleFontFaces file names ('' = 400, _500, _bold = 700).
const THEME_FONTS = [
  { classRe: /(?:^|[\s"'`:])and-[a-z]/, family: 'Material Symbols Outlined', suffixes: [''] },
  { classRe: /(?:^|[\s"'`:])and-[a-z]/, family: 'Inter', suffixes: ['', '_500', '_bold'] },
];

// Files whose text counts as font usage: the project's own markup, scripts and
// styles. Skipped: webfoundry/ (runtime: *.tw.css define every and-* class,
// head.js/app.js mention gfont-[…], and templates.json only mirrors the project's
// .html files, which are scanned directly), docs such as AGENTS.md, and binaries.
function isFontUsageSource(path) {
  if (path.startsWith('webfoundry/') || path === 'wf.config.js') return false;
  return /\.(html?|[cm]?js|jsx|tsx?|css|json|svg)$/i.test(path);
}

async function ensureOverlayGfonts(files, sources = files) {
  const names = new Set();
  const themeFonts = new Map();
  const decoder = new TextDecoder();
  for (const [path, bytes] of Object.entries(sources)) {
    if (!isFontUsageSource(path)) continue;
    try {
      const text = decoder.decode(bytes);
      for (const name of scanGfontNames(text)) names.add(name);
      for (const font of THEME_FONTS) if (font.classRe.test(text)) themeFonts.set(font.family, font.suffixes);
    } catch {
      // Non-text bytes — skip.
    }
  }
  const hasFamily = family => {
    const stem = fontFileStem(family);
    return Object.keys(files).some(path => {
      if (!path.startsWith('fonts/')) return false;
      const base = path.slice('fonts/'.length).toLowerCase().replace(/\.[^.]+$/, '');
      return base === stem || base.startsWith(`${stem}_`) || base.startsWith(`${stem}-`);
    });
  };
  for (const token of names) {
    const family = gfontTokenToFamily(token);
    if (!family || hasFamily(family)) continue;
    themeFonts.delete(family);
    try {
      const faces = await fetchGoogleFontFaces(family);
      for (const face of faces) files[`fonts/${face.fileName}`] = face.data;
    } catch (error) {
      console.warn(`Webfoundry native export: skip gfont-[${token}]:`, error?.message || error);
    }
  }
  for (const [family, suffixes] of themeFonts) {
    if (hasFamily(family)) continue;
    const stem = fontFileStem(family);
    try {
      const faces = await fetchGoogleFontFaces(family);
      for (const face of faces) {
        const base = face.fileName.toLowerCase().replace(/\.[^.]+$/, '');
        if (suffixes.some(suffix => base === `${stem}${suffix}`)) files[`fonts/${face.fileName}`] = face.data;
      }
    } catch (error) {
      console.warn(`Webfoundry native export: skip theme font ${family}:`, error?.message || error);
    }
  }
}

async function ensureOverlayIcons(project, files) {
  if (files['icons/icon.png'] || files['icons/icon-256.png']) return;
  // No project icons: use the stock Webfoundry logo (new projects are seeded with it too).
  for (const name of ['icon.png', 'icon-256.png']) {
    try {
      const res = await fetch(new URL(`../webfoundry/${name}`, import.meta.url));
      if (res.ok) files[`icons/${name}`] = new Uint8Array(await res.arrayBuffer());
    } catch {
      // optional
    }
  }
}

/**
 * Read a runtime bundle response, reporting { phase: 'download', loaded, total }.
 * total is null when unknown (no Content-Length, or it's the compressed size).
 */
async function readBundle(res, onProgress) {
  if (!onProgress || !res.body) return res.blob();
  let total = res.headers.get('Content-Encoding') ? null : Number(res.headers.get('Content-Length')) || null;
  let reader = res.body.getReader();
  let chunks = [];
  let loaded = 0;
  onProgress({ phase: 'download', loaded, total });
  while (true) {
    let { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress({ phase: 'download', loaded, total: total && Math.max(total, loaded) });
  }
  return new Blob(chunks);
}

// Runtime bundles are 80–130 MB and the same for every export, so they're kept in Cache Storage
// and only downloaded again when the server's copy changes, judged by a cheap HEAD request: its ETag,
// or its size where CORS hides the ETag (the Nasty site's _headers expose only Content-Length). Each
// cached copy carries the SHA-256 of what was downloaded and is re-hashed before use, so a corrupt
// entry is dropped and fetched again instead of producing a broken app. Offline, the cache is used.
const BUNDLE_CACHE = 'nasty-runtime-bundles';

async function sha256Hex(buf) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function fetchRuntimeBundle(url, label, onProgress) {
  let cache = await globalThis.caches?.open(BUNDLE_CACHE).catch(() => null);
  let head = await fetch(url, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
  let version = !head?.ok ? null : head.headers.get('ETag') || (head.headers.get('Content-Length') && `size:${head.headers.get('Content-Length')}`);
  let cached = await cache?.match(url).catch(() => null);
  if (cached) {
    if (!head?.ok || (version && cached.headers.get('X-Bundle-Version') === version)) {
      onProgress?.({ phase: 'cached' });
      let buf = await cached.arrayBuffer();
      if (await sha256Hex(buf) === cached.headers.get('X-Bundle-SHA256')) return new Blob([buf]);
      console.warn(`Cached ${label} runtime bundle failed its hash check; downloading it again.`);
    }
    await cache.delete(url).catch(() => {});
  }
  let res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to download ${label} runtime bundle (${res.status}). Expected ${url}`);
  let blob = await readBundle(res, onProgress);
  let size = res.headers.get('Content-Encoding') ? null : Number(res.headers.get('Content-Length')) || null;
  if (size && blob.size !== size) throw new Error(`The ${label} runtime download was cut short (${blob.size} of ${size} bytes). Try again.`);
  if (cache) {
    let sha = await sha256Hex(await blob.arrayBuffer());
    let headers = { 'Content-Type': 'application/octet-stream', 'X-Bundle-Version': version || '', 'X-Bundle-SHA256': sha };
    await cache.put(url, new Response(blob, { headers })).catch(err => console.warn(`Couldn't cache the ${label} runtime bundle:`, err));
  }
  return blob;
}

/**
 * @param {string} project
 * @param {object} [opts] window options, plus optional onProgress({ phase, loaded?, total?, percent? })
 *   with phases files, fonts, compress, cached or download, build.
 * @returns {Promise<Blob>}
 */
export async function exportLinuxAppImage(project, opts = {}) {
  const files = await buildOverlayFiles(project, { bundleFileName: `${opts.name || 'app'}-x86_64.AppImage`, ...opts });
  opts.onProgress?.({ phase: 'compress' });
  const tarGz = await createTarGz(files);
  const runtimeBlob = await fetchRuntimeBundle(LINUX_BUNDLE_URL, 'linux-x64', opts.onProgress);
  opts.onProgress?.({ phase: 'build' });
  return appendOverlay(runtimeBlob, tarGz);
}

// Android identity. The runtime APK is generic (package org.nasty.runtime, label "Nasty Runtime",
// stock launcher icon); each export rewrites the package and label in the binary manifest and redraws
// res/mipmap-*/ic_launcher.png from the project's icons (same sources as Nasty's bundler).
const ANDROID_RUNTIME_PACKAGE = 'org.nasty.runtime';
const ANDROID_RUNTIME_LABEL = 'Nasty Runtime';
const ANDROID_ICON_SIZES = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
const ANDROID_ICON_SOURCES = ['icons/android/ic_launcher.png', 'icons/android/icon.png', 'icons/icon.png', 'icons/icon-256.png'];

/** Application id for a project: app.webfoundry.<name>, each segment starting with a letter. */
export function androidApplicationId(name) {
  let slug = String(name || 'app').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
  if (!/^[a-z]/.test(slug)) slug = `app_${slug}`;
  return `app.webfoundry.${slug}`.slice(0, 120);
}

function projectTitle(files) {
  let html = files['index.html'] && new TextDecoder().decode(files['index.html']);
  let title = html?.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim();
  if (!title) return null;
  let el = document.createElement('textarea');
  el.innerHTML = title; // decode entities
  return el.value.trim() || null;
}

// Replaces whole strings in a binary XML (AXML) file's string pool. Attributes refer to strings by
// index, so swapping a string's contents in place renames every use of it.
function rewriteAxmlStrings(bytes, replacements) {
  let dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint16(0, true) !== 0x0003) throw new Error('AndroidManifest.xml is not binary XML.');
  let pool = dv.getUint16(2, true);
  if (dv.getUint16(pool, true) !== 0x0001) throw new Error('AndroidManifest.xml has no string pool.');
  let headerSize = dv.getUint16(pool + 2, true);
  let poolSize = dv.getUint32(pool + 4, true);
  let count = dv.getUint32(pool + 8, true);
  let styleCount = dv.getUint32(pool + 12, true);
  let flags = dv.getUint32(pool + 16, true);
  let stringsStart = dv.getUint32(pool + 20, true);
  if (styleCount) throw new Error('AndroidManifest.xml has styled strings.');
  let utf8 = !!(flags & 0x100);
  let len8 = off => bytes[off] & 0x80 ? [((bytes[off] & 0x7f) << 8) | bytes[off + 1], 2] : [bytes[off], 1];
  let len16 = off => { let v = dv.getUint16(off, true); return v & 0x8000 ? [((v & 0x7fff) << 16) | dv.getUint16(off + 2, true), 4] : [v, 2] };
  let strings = [];
  for (let i = 0; i < count; i++) {
    let off = pool + stringsStart + dv.getUint32(pool + headerSize + i * 4, true);
    if (utf8) {
      let [, n1] = len8(off);
      let [blen, n2] = len8(off + n1);
      strings.push(new TextDecoder().decode(bytes.subarray(off + n1 + n2, off + n1 + n2 + blen)));
    } else {
      let [clen, n] = len16(off);
      strings.push(String.fromCharCode(...Array.from({ length: clen }, (_, j) => dv.getUint16(off + n + j * 2, true))));
    }
  }
  let changed = false;
  strings = strings.map(x => Object.hasOwn(replacements, x) ? (changed = true, replacements[x]) : x);
  if (!changed) return bytes;
  let enc8 = n => n < 0x80 ? [n] : [0x80 | (n >> 8), n & 0xff];
  let enc16 = n => n < 0x8000 ? [n] : [0x8000 | (n >> 16), n & 0xffff];
  let data = [], offsets = [];
  for (let x of strings) {
    offsets.push(data.length);
    if (utf8) {
      let b = new TextEncoder().encode(x);
      data.push(...enc8(x.length), ...enc8(b.length), ...b, 0);
    } else {
      for (let u of [...enc16(x.length), ...Array.from(x, (_, j) => x.charCodeAt(j)), 0]) data.push(u & 0xff, u >> 8);
    }
  }
  while (data.length % 4) data.push(0);
  let newStart = headerSize + count * 4;
  let newPool = new Uint8Array(newStart + data.length);
  newPool.set(bytes.subarray(pool, pool + headerSize));
  let pdv = new DataView(newPool.buffer);
  pdv.setUint32(4, newPool.length, true);
  pdv.setUint32(20, newStart, true);
  pdv.setUint32(24, 0, true);
  offsets.forEach((o, i) => pdv.setUint32(headerSize + i * 4, o, true));
  newPool.set(data, newStart);
  let rest = bytes.subarray(pool + poolSize);
  let out = new Uint8Array(pool + newPool.length + rest.length);
  out.set(bytes.subarray(0, pool));
  out.set(newPool, pool);
  out.set(rest, pool + newPool.length);
  new DataView(out.buffer).setUint32(4, out.length, true);
  return out;
}

async function androidLauncherIcons(files) {
  let src = ANDROID_ICON_SOURCES.map(p => files[p]).find(Boolean);
  if (!src) return {};
  let bitmap = await createImageBitmap(new Blob([src]));
  let out = {};
  for (let [density, size] of Object.entries(ANDROID_ICON_SIZES)) {
    let canvas = new OffscreenCanvas(size, size);
    let ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    let k = Math.min(size / bitmap.width, size / bitmap.height);
    ctx.drawImage(bitmap, (size - bitmap.width * k) / 2, (size - bitmap.height * k) / 2, bitmap.width * k, bitmap.height * k);
    out[density] = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  }
  return out;
}

/**
 * Inject project overlay into the hosted android-arm64 runtime APK and resign
 * with opts.signingKey ({ keyPem, certPem }; Files.exportNative passes the project's, see
 * apk-signing-key.js). Required: there's no shared fallback key.
 * @param {string} project
 * @param {object} [opts] window options, plus optional onProgress({ phase, loaded?, total?, percent? })
 *   with phases files, fonts, cached or download, build, pack (percent), sign.
 * @returns {Promise<Blob>}
 */
export async function exportAndroidApk(project, opts = {}) {
  if (!opts.signingKey?.keyPem || !opts.signingKey?.certPem) throw new Error('exportAndroidApk needs opts.signingKey ({ keyPem, certPem }), the project\'s APK signing key.');
  const files = await buildOverlayFiles(project, { bundleFileName: `${opts.name || 'app'}.apk`, ...opts });
  const runtimeBuf = new Uint8Array(await (await fetchRuntimeBundle(ANDROID_BUNDLE_URL, 'android-arm64', opts.onProgress)).arrayBuffer());
  opts.onProgress?.({ phase: 'build' });
  const zip = await JSZip.loadAsync(runtimeBuf);

  // Drop previous project files under assets/nasty/, keep runtime fonts + node_modules/nasty.
  const keepPrefix = [
    'assets/nasty/fonts/',
    'assets/nasty/node_modules/nasty/',
  ];
  for (const path of Object.keys(zip.files)) {
    if (!path.startsWith('assets/nasty/')) continue;
    if (path === 'assets/nasty/' || path === 'assets/nasty') continue;
    if (keepPrefix.some(p => path === p || path.startsWith(p))) continue;
    zip.remove(path);
  }

  for (const [rel, bytes] of Object.entries(files)) {
    zip.file(`assets/nasty/${rel}`, bytes);
  }
  zip.file('assets/nasty/entry', 'main.js\n');

  // The app's own identity instead of the runtime's (see androidApplicationId / rewriteAxmlStrings).
  let label = opts.label || projectTitle(files) || opts.name || 'App';
  let applicationId = opts.applicationId || androidApplicationId(opts.name || project.split(':')[0]);
  let manifest = await zip.file('AndroidManifest.xml').async('uint8array');
  zip.file('AndroidManifest.xml', rewriteAxmlStrings(manifest, { [ANDROID_RUNTIME_PACKAGE]: applicationId, [ANDROID_RUNTIME_LABEL]: label }));
  for (let [density, png] of Object.entries(await androidLauncherIcons(files))) {
    let path = `res/mipmap-${density}-v4/ic_launcher.png`;
    if (zip.file(path)) zip.file(path, png); // Runtimes before the launcher icon resource have none.
  }

  // Regenerate files.list from remaining assets/nasty entries.
  const listed = Object.keys(zip.files)
    .filter(p => p.startsWith('assets/nasty/') && !zip.files[p].dir)
    .map(p => p.slice('assets/nasty/'.length))
    .filter(p => p && p !== 'files.list' && !p.split('/').some(seg => seg.startsWith('.')))
    .sort();
  zip.file('assets/nasty/files.list', `${listed.join('\n')}\n`);

  // Strip old signatures so resign can attach a new block.
  for (const path of Object.keys(zip.files)) {
    if (!path.startsWith('META-INF/')) continue;
    if (/\.(SF|RSA|DSA|EC)$/i.test(path) || /MANIFEST\.MF$/i.test(path)) {
      zip.remove(path);
    }
  }

  let onPack = opts.onProgress && (meta => opts.onProgress({ phase: 'pack', percent: meta.percent }));
  const unsigned = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }, onPack);
  opts.onProgress?.({ phase: 'sign' });
  const { keyPem, certPem } = opts.signingKey;
  let signedApk;
  try {
    signedApk = await signApkInWorker(unsigned, keyPem, certPem);
  } catch (err) {
    if (!err?.workerUnavailable) throw err;
    console.warn('Webfoundry native export: signing on the main thread:', err.message);
    let signer = new ApkSigner({ signingKey: SigningKey.fromPEM(keyPem, certPem) });
    signedApk = (await signer.sign(unsigned)).signedApk;
  }
  return new Blob([signedApk], { type: 'application/vnd.android.package-archive' });
}

// Rejects with err.workerUnavailable when the worker can't start, so the caller can sign inline.
function signApkInWorker(apk, keyPem, certPem) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./sign-apk-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      return reject(Object.assign(new Error(err?.message || String(err)), { workerUnavailable: true }));
    }
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.signedApk);
    };
    worker.onerror = ev => {
      ev.preventDefault?.();
      worker.terminate();
      reject(Object.assign(new Error(ev.message || 'APK signing worker failed to load'), { workerUnavailable: true }));
    };
    // Not transferred: the inline fallback may still need the bytes.
    worker.postMessage({ apk, keyPem, certPem });
  });
}

export function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.className = 'hidden';
  a.download = filename;
  a.href = URL.createObjectURL(blob);
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}
