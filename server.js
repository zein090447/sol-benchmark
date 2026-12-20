'use strict';

/*
 * sol - benchmark utility server.
 * Zero dependencies. Serves the app UI and drives the bundled actiVIty bench kit
 * (kit/) on this PC: reads its queue, build catalog, results and launches Setup / the bench.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const ROOT = __dirname;
const APP_DIR = path.join(ROOT, 'app');
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const DEFAULT_KIT = path.join(ROOT, 'kit');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;
const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.PORT) || 4173;
const NO_OPEN = process.argv.includes('--no-open');

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

function defaultResultsFolder() {
  const drive = process.env.SystemDrive || 'C:';
  return path.join(drive + path.sep, 'sol', 'Results');
}

function defaultConfig() {
  return {
    kitPath: DEFAULT_KIT,
    theme: 'light',
    accent: '#C6F47C',
    language: 'en',
    resultsFolder: defaultResultsFolder(),
    notifications: true,
    openReport: false,
    localBuilds: []
  };
}

let config = loadConfig();

function loadConfig() {
  const base = defaultConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const merged = Object.assign(base, raw);
    if (!Array.isArray(merged.localBuilds)) merged.localBuilds = [];
    if (!['light', 'dark', 'system'].includes(merged.theme)) merged.theme = 'light';
    if (!/^#[0-9a-fA-F]{6}$/.test(merged.accent || '')) merged.accent = '#C6F47C';
    if (!['en', 'es', 'de', 'fr'].includes(merged.language)) merged.language = 'en';
    if (typeof merged.notifications !== 'boolean') merged.notifications = true;
    if (typeof merged.openReport !== 'boolean') merged.openReport = false;
    if (typeof merged.resultsFolder !== 'string' || !merged.resultsFolder) merged.resultsFolder = defaultResultsFolder();
    if (typeof merged.kitPath !== 'string' || !merged.kitPath) merged.kitPath = DEFAULT_KIT;
    return merged;
  } catch (e) {
    return base;
  }
}

function saveConfig() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return null;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    return '';
  }
}

function listLines(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'build';
}

function prettify(s) {
  return String(s)
    .replace(/\.(exe|git)$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function prettyExeName(exePath) {
  const base = path.basename(exePath, path.extname(exePath));
  const cleaned = base.replace(/^game[_-]/i, '');
  return prettify(cleaned);
}

function kitNumber(s) {
  const m = /kit[-_\s]*(\d+)/i.exec(String(s || ''));
  return m ? 'Kit ' + m[1] : '';
}

function kitDisplayName(kitPath) {
  const base = path.basename(kitPath || '');
  if (base && base.toLowerCase() !== 'kit') {
    return kitNumber(base) || prettify(base) || 'Kit';
  }
  for (const f of ['CHANGELOG-FIXES.md', 'README.md']) {
    const n = kitNumber(readText(path.join(kitPath, f)));
    if (n) return n;
  }
  return 'Kit';
}

function parseLocalDate(str) {
  if (!str) return null;
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

/* ------------------------------------------------------------------ */
/* Kit inspection                                                      */
/* ------------------------------------------------------------------ */

function parseConfigPs1(kitRoot) {
  const text = readText(path.join(kitRoot, 'config.ps1'));
  const pick = (name) => {
    const m = text.match(new RegExp('^\\$' + name + "\\s*=\\s*'((?:[^']|'')*)'", 'm'));
    return m ? m[1].replace(/''/g, "'") : '';
  };
  const gameExe = pick('GameExe');
  let buildsDir = pick('BuildsDir');
  if (!buildsDir) {
    const root = path.parse(kitRoot).root || (process.env.SystemDrive || 'C:') + path.sep;
    buildsDir = path.join(root, 'activity-bench-work');
  }
  return { gameExe, buildsDir };
}

function parseCatalog(text) {
  const out = [];
  for (const line of listLines(text)) {
    if (line.startsWith('#')) continue;
    const f = line.split('|').map((x) => x.trim());
    if (!f[0]) continue;
    out.push({
      id: f[0],
      name: f[1] || f[0],
      url: f[2] || '',
      version: f[3] || '',
      cards: f[4] || '',
      launcher: f[5] || 'auto'
    });
  }
  return out;
}

function parseQueue(text) {
  const entries = [];
  const errors = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const f = line.split('|').map((x) => x.trim());
    const err = (msg) => errors.push({ line: idx + 1, message: msg });
    if (f.length < 6) {
      err('expected name|play script|process|preparation script|mandatory|timeout|data env|ray tracing kind');
      return;
    }
    if (!f[0] || !f[1] || !f[2]) {
      err('name, play script and process are required');
      return;
    }
    if (!['0', '1'].includes(f[4])) {
      err('mandatory must be 0 or 1');
      return;
    }
    if (!/^\d+$/.test(f[5]) || Number(f[5]) <= 0) {
      err('timeout must be a positive number of seconds');
      return;
    }
    entries.push({
      id: f[0],
      play: f[1],
      process: f[2],
      prep: f[3] || '',
      mandatory: f[4] === '1',
      timeout: Number(f[5]),
      dataEnv: f[6] || 'BENCH_DATA_DIR',
      rt: f[7] || 'none'
    });
  });
  return { entries, errors };
}

function installedBuilds(kit) {
  const dir = path.join(kit.buildsDir, 'build-info');
  const map = {};
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch (e) {
    return map;
  }
  for (const n of names) {
    const info = readJson(path.join(dir, n));
    if (info && info.name) map[info.name] = info;
  }
  return map;
}

function inspectKit(kitRoot) {
  const resolved = path.resolve(kitRoot || '');
  const result = {
    path: resolved,
    valid: false,
    hasStartBench: false,
    hasQueue: false,
    hasCatalog: false,
    hasPresentMon: false,
    hasSetup: false,
    gameExe: '',
    gameExeFound: false,
    buildsDir: '',
    buildsDirFound: false,
    gameName: '',
    queueText: '',
    queueEntries: [],
    queueErrors: [],
    catalog: [],
    installed: {}
  };
  if (!kitRoot) return result;
  try {
    if (!fs.statSync(resolved).isDirectory()) return result;
  } catch (e) {
    return result;
  }
  result.hasStartBench = fs.existsSync(path.join(resolved, 'Start-Bench.ps1'));
  result.hasQueue = fs.existsSync(path.join(resolved, 'queue.txt'));
  result.hasCatalog = fs.existsSync(path.join(resolved, 'builds', 'catalog.txt'));
  result.hasPresentMon = fs.existsSync(path.join(resolved, 'tools', 'PresentMon.exe'));
  result.hasSetup = fs.existsSync(path.join(resolved, 'scripts', 'setup.ps1'));
  result.valid = result.hasStartBench && result.hasQueue && result.hasCatalog && fs.existsSync(path.join(resolved, 'config.ps1'));
  if (!result.valid) return result;

  const cfg = parseConfigPs1(resolved);
  result.gameExe = cfg.gameExe;
  result.buildsDir = cfg.buildsDir;
  result.gameExeFound = !!(cfg.gameExe && fs.existsSync(cfg.gameExe) && fs.statSync(cfg.gameExe).isFile());
  result.gameName = result.gameExeFound ? prettyExeName(cfg.gameExe) : '';
  try {
    result.buildsDirFound = fs.existsSync(cfg.buildsDir) && fs.statSync(cfg.buildsDir).isDirectory();
  } catch (e) {
    result.buildsDirFound = false;
  }
  result.queueText = readText(path.join(resolved, 'queue.txt'));
  const q = parseQueue(result.queueText);
  result.queueEntries = q.entries;
  result.queueErrors = q.errors;
  result.catalog = parseCatalog(readText(path.join(resolved, 'builds', 'catalog.txt')));
  result.installed = installedBuilds({ buildsDir: cfg.buildsDir });
  return result;
}

function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

/* ------------------------------------------------------------------ */
/* activity.wtf repos (build library source)                           */
/* ------------------------------------------------------------------ */

const ACTIVITY_SITE = 'https://activity.wtf';
const ACTIVITY_API = process.env.SOL_ACTIVITY_API || (ACTIVITY_SITE + '/api/builds');
const ACTIVITY_CACHE_FILE = path.join(DATA_DIR, 'activity-builds.json');
const ACTIVITY_TTL_MS = 10 * 60 * 1000;
const ACTIVITY_RETRY_MS = 60 * 1000;
const ACTIVITY_TIMEOUT_MS = 8000;

const activity = {
  payload: null,
  sites: [],
  fetchedAt: 0,
  fetchedAtIso: '',
  error: '',
  loaded: false,
  lastAttempt: 0
};
let activityFetch = null;

function normRepoUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
}

function normalizeSiteBuilds(payload) {
  const list = payload && Array.isArray(payload.builds) ? payload.builds : [];
  const out = [];
  const seen = new Set();
  for (const b of list) {
    if (!b || !b.id || b.removedAt) continue;
    const repo = b.repo || {};
    if (repo.kind === 'untracked') continue;
    const url = String(b.repoUrl || repo.webUrl || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const id = slugify(b.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const vendors = Array.isArray(b.vendors) ? b.vendors : [];
    const cards = vendors.map((v) => (v === 'nvidia' ? 'NVIDIA' : v === 'amd' ? 'AMD' : String(v).toUpperCase())).join(', ');
    const cfs = Array.isArray(b.consoleFps) ? b.consoleFps : [];
    const pickConsole = (key) => {
      const hit = cfs.find((x) => x && x.console === key && typeof x.fps === 'number');
      return hit ? hit.fps : null;
    };
    let host = String(b.repoHost || repo.host || '');
    if (!host) { try { host = new URL(url).hostname; } catch (e) { host = ''; } }
    out.push({
      id,
      name: String(b.name || b.id),
      author: String(b.author || ''),
      url,
      host,
      repoKind: String(repo.kind || ''),
      cards,
      vendors,
      rank: typeof b.rank === 'number' ? b.rank : null,
      score: b.score && typeof b.score.value === 'number' ? b.score.value : null,
      scoreDelta: typeof b.scoreDelta === 'number' ? b.scoreDelta : 0,
      verified: !!b.verified,
      status: String(b.status || ''),
      fps: b.benchmark && typeof b.benchmark.avgFps === 'number' ? b.benchmark.avgFps : null,
      gpu: b.benchmark && b.benchmark.gpu ? String(b.benchmark.gpu) : '',
      seriesS: pickConsole('series-s'),
      seriesX: pickConsole('series-x'),
      benchedVersion: b.fair && b.fair.integrity && b.fair.integrity.version ? String(b.fair.integrity.version) : '',
      stars: repo && typeof repo.stars === 'number' ? repo.stars : null,
      summary: String(b.summary || ''),
      updatedAt: String(b.updatedAt || '')
    });
  }
  out.sort((a, b) => {
    const ra = a.rank == null ? 9999 : a.rank;
    const rb = b.rank == null ? 9999 : b.rank;
    return ra - rb;
  });
  return out;
}

function applyActivityPayload(payload, fetchedAtIso, fromCache) {
  activity.payload = payload;
  activity.sites = normalizeSiteBuilds(payload);
  activity.fetchedAtIso = fetchedAtIso || '';
  activity.fetchedAt = fetchedAtIso ? (Date.parse(fetchedAtIso) || Date.now()) : 0;
  activity.loaded = true;
  if (!fromCache) activity.error = '';
}

function loadActivityCache() {
  const data = readJson(ACTIVITY_CACHE_FILE);
  if (!data) return;
  const payload = data.payload && typeof data.payload === 'object'
    ? data.payload
    : (Array.isArray(data.builds) ? { builds: data.builds } : null);
  if (!payload || !Array.isArray(payload.builds)) return;
  applyActivityPayload(payload, data.fetchedAt || '', true);
}

function activitySites() {
  return activity.sites && activity.sites.length ? activity.sites : [];
}

function activityIsStale() {
  return !activity.fetchedAt || (Date.now() - activity.fetchedAt) > ACTIVITY_TTL_MS;
}

function refreshActivity() {
  if (activityFetch) return activityFetch;
  activity.lastAttempt = Date.now();
  activityFetch = (async () => {
    try {
      const buf = await httpGetBuffer(ACTIVITY_API, {
        timeoutMs: ACTIVITY_TIMEOUT_MS,
        headers: { 'User-Agent': 'sol-benchmark', Accept: 'application/json' }
      });
      let data;
      try { data = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new Error('bad_response'); }
      if (!data || !Array.isArray(data.builds)) throw new Error('bad_response');
      const fetchedAt = new Date().toISOString();
      applyActivityPayload(data, fetchedAt, false);
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(ACTIVITY_CACHE_FILE, JSON.stringify({ fetchedAt, payload: data }), 'utf8');
      } catch (e) { /* read-only location: keep in memory */ }
    } catch (e) {
      activity.error = (e && e.message) || String(e);
    } finally {
      activityFetch = null;
    }
    return activity;
  })();
  return activityFetch;
}

function ensureActivityFresh(force) {
  if (!activityIsStale() && !force) return;
  if (activityFetch) return;
  if (!force && activity.lastAttempt && (Date.now() - activity.lastAttempt) < ACTIVITY_RETRY_MS) return;
  refreshActivity();
}

function activityMeta() {
  const has = !!(activity.loaded && activity.payload);
  const loading = !!activityFetch;
  let status = 'loading';
  if (has) status = activity.error ? 'stale' : 'ok';
  else if (activity.error && !loading) status = 'offline';
  return {
    source: 'activity.wtf',
    url: ACTIVITY_SITE,
    status,
    loading,
    fetchedAt: activity.fetchedAtIso || null,
    count: activitySites().length,
    error: activity.error || ''
  };
}

function findActivitySite(id) {
  return activitySites().find((s) => s.id === id) || null;
}

function siteMeta(s) {
  return {
    id: s.id,
    rank: s.rank,
    score: s.score,
    scoreDelta: s.scoreDelta,
    verified: s.verified,
    status: s.status,
    author: s.author,
    fps: s.fps,
    gpu: s.gpu,
    seriesS: s.seriesS,
    seriesX: s.seriesX,
    benchedVersion: s.benchedVersion,
    host: s.host,
    repoKind: s.repoKind,
    stars: s.stars,
    page: ACTIVITY_SITE + '/builds/' + encodeURIComponent(s.id)
  };
}

function buildLibrary(kit) {
  const queueIds = new Set(kit.queueEntries.map((e) => e.id));
  const installed = kit.installed || {};
  const seen = new Set();
  const items = [];
  const siteList = activitySites();

  const pushCatalogItem = (c, site) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    const info = installed[c.id] || null;
    items.push({
      id: c.id,
      name: (info && info.display) || (site && site.name) || c.name || c.id,
      version: (info && info.version) || c.version || '',
      catalogVersion: c.version || '',
      url: (site && site.url) || c.url || '',
      cards: (site && site.cards) || c.cards || '',
      launcher: (info && info.launcher) || c.launcher || 'auto',
      installed: !!info,
      inQueue: queueIds.has(c.id),
      local: false,
      localPath: '',
      source: site ? 'activity' : 'kit',
      family: info ? info.family : '',
      rayTracing: info ? info.rayTracing : '',
      fairReadback: info ? !!info.fairReadback : false,
      updateAvailable: !!(info && c.version && normalizeVersion(info.version) !== normalizeVersion(c.version)),
      site: site ? siteMeta(site) : null
    });
  };

  if (siteList.length) {
    const catalogByUrl = new Map();
    const catalogById = new Map();
    for (const c of kit.catalog || []) {
      catalogById.set(c.id, c);
      if (c.url) catalogByUrl.set(normRepoUrl(c.url), c);
    }
    for (const s of siteList) {
      const c = catalogByUrl.get(normRepoUrl(s.url)) || catalogById.get(s.id) || null;
      if (c) { pushCatalogItem(c, s); continue; }
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const info = installed[s.id] || null;
      items.push({
        id: s.id,
        name: (info && info.display) || s.name || s.id,
        version: (info && info.version) || '',
        catalogVersion: '',
        url: s.url,
        cards: s.cards || '',
        launcher: (info && info.launcher) || 'auto',
        installed: !!info,
        inQueue: queueIds.has(s.id),
        local: false,
        localPath: '',
        source: 'activity',
        family: info ? info.family : '',
        rayTracing: info ? info.rayTracing : '',
        fairReadback: info ? !!info.fairReadback : false,
        updateAvailable: false,
        site: siteMeta(s)
      });
    }
    for (const c of kit.catalog || []) {
      if (seen.has(c.id)) continue;
      if (siteList.some((s) => normRepoUrl(s.url) === normRepoUrl(c.url))) continue;
      pushCatalogItem(c, null);
    }
  } else {
    for (const c of kit.catalog || []) pushCatalogItem(c, null);
  }

  for (const name of Object.keys(installed)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const info = installed[name];
    items.push({
      id: name,
      name: info.display || name,
      version: info.version || '',
      catalogVersion: '',
      url: info.source || '',
      cards: '',
      launcher: info.launcher || 'auto',
      installed: true,
      inQueue: queueIds.has(name),
      local: false,
      localPath: '',
      source: 'kit',
      family: info.family || '',
      rayTracing: info.rayTracing || '',
      fairReadback: !!info.fairReadback,
      updateAvailable: false,
      site: null
    });
  }
  for (const l of config.localBuilds || []) {
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    items.push({
      id: l.id,
      name: l.name,
      version: '',
      catalogVersion: '',
      url: '',
      cards: '',
      launcher: '',
      installed: false,
      inQueue: false,
      local: true,
      localPath: l.path,
      source: 'local',
      family: '',
      rayTracing: '',
      fairReadback: false,
      updateAvailable: false,
      site: null
    });
  }
  return items;
}

function buildDisplayName(kit, id) {
  if (kit && kit.installed && kit.installed[id]) return kit.installed[id].display || id;
  const c = ((kit && kit.catalog) || []).find((x) => x.id === id);
  if (c) return c.name || c.id;
  const s = findActivitySite(id);
  return (s && s.name) || prettify(id);
}

loadActivityCache();
ensureActivityFresh();

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

function frameSeriesFromCsv(csvFile, buckets) {
  let text;
  try {
    const st = fs.statSync(csvFile);
    if (!st.isFile() || st.size === 0 || st.size > 80 * 1024 * 1024) return [];
    text = fs.readFileSync(csvFile, 'utf8');
  } catch (e) {
    return [];
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 4) return [];
  const header = lines[0].split(',').map((h) => h.trim());
  let col = header.findIndex((h) => /^frametime$/i.test(h));
  if (col < 0) col = header.findIndex((h) => /^(msbetweenpresents|msbetweendisplaychange)$/i.test(h));
  if (col < 0) col = header.findIndex((h) => /frametime|msbetween/i.test(h));
  if (col < 0) return [];
  const values = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    const v = parseFloat(parts[col]);
    if (isFinite(v) && v > 0) values.push(v);
    if (values.length > 400000) break;
  }
  if (values.length < 10) return [];
  const n = Math.max(8, Math.min(buckets || 48, values.length));
  const out = [];
  for (let b = 0; b < n; b++) {
    const start = Math.floor((b * values.length) / n);
    const end = Math.max(start + 1, Math.floor(((b + 1) * values.length) / n));
    let sum = 0;
    for (let i = start; i < end && i < values.length; i++) sum += values[i];
    const avg = sum / (end - start);
    out.push(avg > 0 ? Math.round((1000 / avg) * 10) / 10 : 0);
  }
  return out;
}

function demoSeries(avg, seed) {
  const pts = [];
  const n = 46;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    const trend = 0.88 + 0.12 * Math.pow(x, 0.62);
    const wiggle = 0.012 * Math.sin(i * 1.35 + seed) + 0.009 * Math.sin(i * 0.58 + 1.3 * seed) + 0.004 * Math.sin(i * 2.3 + seed);
    pts.push(trend + wiggle);
  }
  const mean = pts.reduce((a, b) => a + b, 0) / pts.length;
  return pts.map((p) => Math.round((avg * (p / mean)) * 10) / 10);
}

function demoRuns() {
  const d1 = parseLocalDate('2026-12-19T11:20:00');
  const d2 = parseLocalDate('2026-12-18T16:45:00');
  return [
    {
      id: 'demo-1',
      demo: true,
      buildId: 'scarlett-master',
      build: 'Scarlett Master · 1.8.2',
      title: 'Scarlett Master',
      variant: '1.8.2',
      console: '',
      timestamp: d1.toISOString(),
      avgFps: 124.8,
      low1Fps: 91.2,
      frameTimeMs: 8.01,
      freezes: 0,
      peakVramMb: 0,
      status: 'completed',
      runCode: '',
      series: demoSeries(124.8, 1),
      hasDetail: true
    },
    {
      id: 'demo-2',
      demo: true,
      buildId: 'scarlett-master',
      build: 'Scarlett Master · 1.8.1',
      title: 'Scarlett Master',
      variant: '1.8.1',
      console: '',
      timestamp: d2.toISOString(),
      avgFps: 119.3,
      low1Fps: 86.4,
      frameTimeMs: 8.38,
      freezes: 0,
      peakVramMb: 0,
      status: 'completed',
      runCode: '',
      series: demoSeries(119.3, 2.2),
      hasDetail: true
    }
  ];
}

function listZips(kit) {
  const dir = kit && kit.valid ? path.join(kit.path, 'zips') : '';
  const items = [];
  if (!dir) return { dir: '', exists: false, items };
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !/\.zip$/i.test(d.name)) continue;
      try {
        const st = fs.statSync(path.join(dir, d.name));
        items.push({ name: d.name, size: st.size, modified: st.mtime.toISOString() });
      } catch (e) { /* skip */ }
    }
  } catch (e) { /* no zips folder yet */ }
  items.sort((a, b) => new Date(b.modified) - new Date(a.modified));
  return { dir, exists: fs.existsSync(dir), items };
}

function loadResults(kit) {
  const runs = [];
  if (!kit || !kit.valid) return runs;
  const dir = path.join(kit.path, 'results');
  let folders = [];
  try {
    folders = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    return runs;
  }
  const done = new Set(listLines(readText(path.join(dir, 'done.txt'))));
  const displayName = (id) => buildDisplayName(kit, id);
  for (const name of folders) {
    const runDir = path.join(dir, name);
    const site = readJson(path.join(runDir, 'site.json'));
    const open = readJson(path.join(runDir, 'openworld.json'));
    const prologue = readJson(path.join(runDir, 'prologue.json'));
    if (!open && !site && !prologue) continue;
    const m = name.match(/^(.*)-(ss|sx)(?:-.*)?$/);
    const buildId = m ? m[1] : name;
    const cKey = m ? m[2] : '';
    const title = displayName(buildId);
    const consoleLabel = cKey === 'ss' ? 'Series S' : cKey === 'sx' ? 'Series X' : '';
    const started = parseLocalDate((open && open.started) || (prologue && prologue.started) || (site && site.started));
    let ts = started;
    if (!ts) {
      try { ts = fs.statSync(runDir).mtime; } catch (e) { ts = new Date(); }
    }
    const avg = open && typeof open.avg_fps === 'number' ? open.avg_fps : null;
    const low1 = open && typeof open.low1_fps === 'number' ? open.low1_fps : null;
    const crashed = !!(open && open.crashed);
    const freezes = open && typeof open.freezes === 'number' ? open.freezes : 0;
    let series = frameSeriesFromCsv(path.join(runDir, 'openworld.frames.csv'), 46);
    if (!series.length && avg) series = demoSeries(avg, 1.7);
    const status = crashed ? 'crashed' : 'completed';
    const zipFile = path.join(kit.path, 'zips', name + '.zip');
    runs.push({
      id: name,
      demo: false,
      buildId,
      build: consoleLabel ? title + ' · ' + consoleLabel : title,
      title,
      variant: consoleLabel,
      console: cKey,
      timestamp: ts.toISOString(),
      avgFps: avg,
      low1Fps: low1,
      frameTimeMs: avg ? Math.round((1000 / avg) * 100) / 100 : null,
      freezes,
      peakVramMb: open && typeof open.vram_peak_mb === 'number' ? open.vram_peak_mb : 0,
      status,
      done: done.has(name),
      zipped: fs.existsSync(zipFile),
      runCode: (open && open.run_code) || '',
      series,
      hasDetail: true
    });
  }
  runs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  return runs;
}

function collectRunDetail(kit, id) {
  const runDir = path.join(kit.path, 'results', id);
  const open = readJson(path.join(runDir, 'openworld.json'));
  const prologue = readJson(path.join(runDir, 'prologue.json'));
  const rtoff = readJson(path.join(runDir, 'openworld-rtoff.json'));
  const site = readJson(path.join(runDir, 'site.json'));
  const fair = readJson(path.join(runDir, 'fair.json'));
  const runInfo = readJson(path.join(kit.path, 'results', 'run-info.json'));
  const m = id.match(/^(.*)-(ss|sx)(?:-.*)?$/);
  const buildId = m ? m[1] : id;
  const title = buildDisplayName(kit, buildId);
  const consoleLabel = m && m[2] === 'ss' ? 'Series S' : m && m[2] === 'sx' ? 'Series X' : '';
  const started = parseLocalDate((open && open.started) || (prologue && prologue.started));
  let shots = [];
  let sheet = null;
  try {
    const sdir = path.join(runDir, 'shots_openworld');
    shots = fs.readdirSync(sdir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort();
    if (fs.existsSync(path.join(runDir, 'sheet_openworld.png'))) sheet = 'sheet_openworld.png';
  } catch (e) { /* no screenshots */ }
  return {
    id,
    title,
    consoleLabel,
    started: started ? started.toISOString() : null,
    runCode: (open && open.run_code) || (runInfo && runInfo.code) || '',
    openworld: open,
    prologue,
    rtoff,
    site,
    fair,
    shots,
    sheet
  };
}

/* ------------------------------------------------------------------ */
/* Reports                                                             */
/* ------------------------------------------------------------------ */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function svgChart(series, opts) {
  const o = opts || {};
  const w = 1000;
  const h = 140;
  const vals = (series || []).filter((v) => typeof v === 'number' && isFinite(v));
  if (vals.length < 2) vals.push(1, 1);
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  if (max - min < 1) { max += 1; min -= 1; }
  const pad = (max - min) * 0.12;
  min -= pad; max += pad;
  const pts = vals.map((v, i) => {
    const x = (i / (vals.length - 1)) * w;
    const y = h - ((v - min) / (max - min)) * h;
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  });
  const line = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0] + ' ' + p[1]).join(' ');
  const area = line + ' L' + w + ' ' + h + ' L0 ' + h + ' Z';
  const id = 'g' + Math.random().toString(36).slice(2, 8);
  const grid = o.grid
    ? '<line x1="0" y1="' + (h * 0.25) + '" x2="' + w + '" y2="' + (h * 0.25) + '" class="grid"/>' +
      '<line x1="0" y1="' + (h * 0.55) + '" x2="' + w + '" y2="' + (h * 0.55) + '" class="grid"/>' +
      '<line x1="0" y1="' + (h * 0.85) + '" x2="' + w + '" y2="' + (h * 0.85) + '" class="grid"/>'
    : '';
  return (
    '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
    '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="#C6F47C" stop-opacity="0.55"/><stop offset="100%" stop-color="#C6F47C" stop-opacity="0.06"/>' +
    '</linearGradient></defs>' + grid +
    '<path d="' + area + '" fill="url(#' + id + ')"/>' +
    '<path d="' + line + '" fill="none" stroke="#2F6B4A" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>' +
    '</svg>'
  );
}

function reportCss() {
  return `:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#F5F7F2;color:#15251C;font-family:Inter,"Segoe UI Variable Display","Segoe UI",system-ui,-apple-system,sans-serif;line-height:1.5}
.wrap{max-width:1060px;margin:0 auto;padding:32px 28px 60px}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:26px}
.brand{display:flex;align-items:center;gap:12px}
.mark{width:42px;height:42px;border-radius:12px;background:#C6F47C;display:flex;align-items:center;justify-content:center}
.brand b{font-size:21px;letter-spacing:-.02em;display:block;line-height:1.1}
.brand small{font-size:9px;letter-spacing:.16em;color:#7C8A81;font-weight:700}
.chip{display:inline-flex;align-items:center;gap:7px;background:#EAF4E6;color:#2F6A47;border-radius:999px;padding:6px 14px;font-size:12.5px;font-weight:700}
.chip.gray{background:#EEF1EC;color:#5B6A60}.chip.amber{background:#FBF1D9;color:#8A6415}.chip.red{background:#FBE9E7;color:#9B3B2E}
h1{font-size:34px;font-weight:800;letter-spacing:-.03em;margin:0 0 4px}
h2{font-size:18px;font-weight:750;letter-spacing:-.01em;margin:30px 0 12px}
.sub{color:#6F7D73;font-size:14.5px;margin:0}
.meta{display:flex;flex-wrap:wrap;gap:8px 22px;margin:16px 0 22px;color:#6F7D73;font-size:13px}
.meta b{color:#15251C;font-weight:650}
.hero{background:#203C2E;color:#F7FAF4;border-radius:18px;padding:24px 28px;margin-bottom:20px;display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap}
.hero .lbl{font-size:10.5px;letter-spacing:.14em;font-weight:700;color:#C6F47C}
.hero .big{font-size:44px;font-weight:800;letter-spacing:-.03em;line-height:1.1;margin-top:4px}
.hero .big small{font-size:14px;font-weight:600;color:#B9CDBF;margin-left:6px}
.hero .side{display:flex;gap:26px;flex-wrap:wrap}
.hero .side div{font-size:12px;color:#B9CDBF}.hero .side b{display:block;font-size:20px;color:#F7FAF4;letter-spacing:-.01em}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:14px}
.card{background:#fff;border:1px solid #E2E8DF;border-radius:14px;padding:16px 18px}
.card .k{font-size:12.5px;color:#6F7D73;margin-bottom:5px}
.card .v{font-size:26px;font-weight:800;letter-spacing:-.02em}
.card .v small{font-size:12px;color:#849188;font-weight:600;margin-left:4px}
.panel{background:#fff;border:1px solid #E2E8DF;border-radius:14px;padding:18px 20px}
.chartbox{display:flex;align-items:center;gap:22px}
.chartbox .cap{min-width:120px}.chartbox .cap b{display:block;font-size:13.5px}.chartbox .cap span{font-size:12.5px;color:#6F7D73}
.chart{width:100%;height:120px;display:block}
.chart .grid{stroke:#DCE5D9;stroke-width:1;stroke-dasharray:2 4;vector-effect:non-scaling-stroke}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-size:12px;color:#516357;font-weight:650;padding:9px 14px;background:#F1F5EE;border-bottom:1px solid #E2E8DF}
td{padding:10px 14px;border-bottom:1px solid #EDF1EA}
tr:last-child td{border-bottom:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.shots{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.shots img{width:100%;border-radius:10px;border:1px solid #E2E8DF;display:block;background:#111}
.sheet{width:100%;border-radius:12px;border:1px solid #E2E8DF;display:block}
.note{font-size:12.5px;color:#6F7D73;margin-top:10px}
@media(max-width:820px){.cards{grid-template-columns:repeat(2,1fr)}.grid2{grid-template-columns:1fr}.shots{grid-template-columns:repeat(2,1fr)}}`;
}

function brandMarkSvg() {
  return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#12231D" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l2.5-7 4 14 2.5-7H22"/></svg>';
}

function kvTable(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const rows = [];
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v == null || typeof v === 'object') continue;
    rows.push('<tr><td>' + esc(k) + '</td><td class="num">' + esc(v) + '</td></tr>');
  }
  return rows.length ? '<table>' + rows.join('') + '</table>' : '';
}

function buildReportHtml(detail, opts) {
  const o = opts || {};
  const standalone = !!o.standalone;
  const open = detail.openworld || {};
  const title = detail.title + (detail.consoleLabel ? ' · ' + detail.consoleLabel : '');
  const dateText = detail.started ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(detail.started)) : '';
  const avg = typeof open.avg_fps === 'number' ? open.avg_fps : null;
  const low1 = typeof open.low1_fps === 'number' ? open.low1_fps : null;
  const ft = avg ? Math.round((1000 / avg) * 100) / 100 : null;
  const crashed = !!open.crashed;
  const statusChip = crashed
    ? '<span class="chip red">Crashed</span>'
    : '<span class="chip"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>Completed</span>';
  const series = detail.series || (open.avg_fps ? demoSeries(open.avg_fps, 1.3) : []);
  const chart = svgChart(series, { grid: true });

  const cards = [];
  if (avg != null) cards.push(['Average FPS', avg, 'fps']);
  if (low1 != null) cards.push(['1% low', low1, 'fps']);
  if (ft != null) cards.push(['Average frame time', ft, 'ms']);
  if (typeof open.freezes === 'number') cards.push(['Freezes', open.freezes, '']);
  if (open.vram_peak_mb) cards.push(['Peak VRAM', Math.round(open.vram_peak_mb), 'MB']);
  if (open.gpu_util_avg_pct != null) cards.push(['GPU load (avg)', open.gpu_util_avg_pct, '%']);
  const cardsHtml = cards.map((c) => '<div class="card"><div class="k">' + esc(c[0]) + '</div><div class="v">' + esc(c[1]) + (c[2] ? ' <small>' + esc(c[2]) + '</small>' : '') + '</div></div>').join('');

  let fairHtml = '';
  if (detail.fair) {
    const f = detail.fair;
    const held = f.consoleValuesHeld;
    const findings = Array.isArray(f.findings) ? f.findings : [];
    fairHtml += '<h2>Fair test</h2><div class="panel">' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:10px">' +
      (held ? '<span class="chip">Console values held</span>' : '<span class="chip amber">Console values not fully held</span>') +
      (f.ranOnOwnSettings ? '<span class="chip amber">Ran on the build\'s own settings</span>' : '<span class="chip">Console settings ran</span>') +
      '<span class="chip gray">Target ' + esc(f.fps || 60) + ' fps</span></div>';
    if (Array.isArray(f.restored) && f.restored.length) {
      fairHtml += '<p class="note">Restored to the build\'s own default: ' + f.restored.map((r) => esc(typeof r === 'string' ? r : r.switch || JSON.stringify(r))).join(', ') + '</p>';
    }
    if (findings.length) {
      fairHtml += '<table><thead><tr><th>Pass</th><th>Finding</th><th>Detail</th></tr></thead><tbody>' +
        findings.slice(0, 20).map((x) => '<tr><td>' + esc(x.pass || '') + '</td><td>' + esc(x.kind || '') + '</td><td>' + esc(x.detail || x.what || (x.keys ? x.keys.join(', ') : '') || '') + '</td></tr>').join('') +
        '</tbody></table>';
    } else {
      fairHtml += '<p class="note">No shortcut findings in the logs or screenshots.</p>';
    }
    fairHtml += '</div>';
  }

  let shotHtml = '';
  const imgSrc = (name) => standalone ? null : '/api/shot?run=' + encodeURIComponent(detail.id) + '&name=' + encodeURIComponent(name);
  if (detail.shotData && detail.shotData.length) {
    shotHtml = '<h2>Screenshots</h2><div class="panel"><img class="sheet" src="' + detail.shotData[0].src + '" alt="Contact sheet"/><p class="note">' + esc(detail.shotData[0].name) + '</p></div>';
  } else if (detail.sheet || detail.shots.length) {
    let inner = '';
    if (detail.sheet) inner += '<img class="sheet" src="' + imgSrc(detail.sheet) + '" alt="Contact sheet"/><p class="note">Contact sheet of the open-world screenshots.</p>';
    const list = detail.shots.slice(0, 12);
    if (list.length) inner += '<div class="shots" style="margin-top:12px">' + list.map((n) => '<img src="' + imgSrc(n) + '" alt="' + esc(n) + '" loading="lazy"/>').join('') + '</div>';
    shotHtml = '<h2>Screenshots</h2><div class="panel">' + inner + '</div>';
  }

  const passes = [];
  for (const [label, p] of [['Prologue', detail.prologue], ['Open world', detail.openworld], ['Open world, ray tracing lowest', detail.rtoff]]) {
    if (!p) continue;
    passes.push('<tr><td>' + esc(label) + '</td><td class="num">' + esc(p.avg_fps != null ? p.avg_fps : '—') + '</td><td class="num">' + esc(p.low1_fps != null ? p.low1_fps : '—') + '</td><td class="num">' + esc(p.p99_ms != null ? p.p99_ms : '—') + '</td><td class="num">' + esc(p.world_seconds != null ? p.world_seconds : '—') + '</td><td class="num">' + esc(p.freezes != null ? p.freezes : '—') + '</td><td>' + (p.crashed ? 'Crashed' : 'OK') + '</td></tr>');
  }
  const passesHtml = passes.length
    ? '<h2>Passes</h2><div class="panel" style="padding:0;overflow:hidden"><table><thead><tr><th>Pass</th><th class="num">Avg FPS</th><th class="num">1% low</th><th class="num">p99 ms</th><th class="num">World s</th><th class="num">Freezes</th><th>Result</th></tr></thead><tbody>' + passes.join('') + '</tbody></table></div>'
    : '';

  const mem = open.vram_peak_mb || open.ram_ws_peak_mb
    ? '<h2>Memory</h2><div class="panel"><table><tbody>' +
      '<tr><td>Video memory, peak</td><td class="num">' + esc(open.vram_peak_mb || '—') + ' MB</td></tr>' +
      '<tr><td>Video memory, average</td><td class="num">' + esc(open.vram_avg_mb || '—') + ' MB</td></tr>' +
      '<tr><td>Video memory budget</td><td class="num">' + esc(open.vram_total_mb || '—') + ' MB</td></tr>' +
      '<tr><td>Game RAM (working set), peak</td><td class="num">' + esc(open.ram_ws_peak_mb || '—') + ' MB</td></tr>' +
      '<tr><td>System commit, peak</td><td class="num">' + esc(open.system_commit_peak_mb || '—') + ' MB</td></tr>' +
      '</tbody></table></div>'
    : '';

  const frame = open.total_frames
    ? '<h2>Frame times</h2><div class="panel"><table><thead><tr><th>Frames</th><th class="num">Median</th><th class="num">p95</th><th class="num">p99</th><th class="num">Over 50 ms</th><th class="num">Over 100 ms</th><th class="num">Longest</th></tr></thead><tbody><tr><td>' + esc(open.total_frames) + '</td><td class="num">' + esc(open.median_ms) + ' ms</td><td class="num">' + esc(open.p95_ms) + ' ms</td><td class="num">' + esc(open.p99_ms) + ' ms</td><td class="num">' + esc(open.over50_ms) + '</td><td class="num">' + esc(open.over100_ms) + '</td><td class="num">' + esc(open.longest_ms) + ' ms</td></tr></tbody></table></div>'
    : '';

  return '<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>' +
    '<title>' + esc(title) + ' — sol help log</title><style>' + reportCss() + '</style></head><body><div class="wrap">' +
    '<div class="top"><div class="brand"><div class="mark">' + brandMarkSvg() + '</div><div><b>sol</b><small>BENCHMARK HELP LOG</small></div></div>' + statusChip + '</div>' +
    '<h1>' + esc(title) + '</h1><p class="sub">' + (detail.demo ? 'Preview data shown until the kit records its first result.' : 'Benchmark help log from the actiVIty bench kit.') + '</p>' +
    '<div class="meta">' + (dateText ? '<span><b>' + esc(dateText) + '</b></span>' : '') + (detail.runCode ? '<span>Run code <b>' + esc(detail.runCode) + '</b></span>' : '') + (open.ray_tracing ? '<span>Ray tracing <b>' + esc(open.ray_tracing) + '</b></span>' : '') + (open.console ? '<span>Console <b>' + esc(open.console) + '</b></span>' : '') + '</div>' +
    (avg != null
      ? '<div class="hero"><div><div class="lbl">OPEN WORLD · AVERAGE</div><div class="big">' + esc(avg) + '<small>fps</small></div></div><div class="side"><div><b>' + esc(low1 != null ? low1 : '—') + '</b>1% low, fps</div><div><b>' + esc(ft != null ? ft : '—') + '</b>average frame time, ms</div><div><b>' + esc(open.freezes != null ? open.freezes : '—') + '</b>freezes</div></div></div>'
      : '') +
    '<div class="cards">' + cardsHtml + '</div>' +
    '<div class="panel chartbox"><div class="cap"><b>Frame rate</b><span>Through the run</span></div>' + chart + '</div>' +
    passesHtml + frame + mem + fairHtml + shotHtml +
    '<p class="note" style="margin-top:26px">' + (detail.demo ? 'Preview help log. Run a benchmark on this PC to replace it with real results.' : 'Generated by sol ' + VERSION + ' from the kit\'s results folder.') + '</p>' +
    '</div></body></html>';
}

function demoDetail(run) {
  return {
    id: run.id,
    title: run.title,
    consoleLabel: '',
    started: run.timestamp,
    runCode: '',
    demo: true,
    series: run.series,
    openworld: {
      avg_fps: run.avgFps,
      low1_fps: run.low1Fps,
      freezes: run.freezes,
      crashed: false
    },
    shots: [],
    sheet: null
  };
}

function findDemoRun(id) {
  return demoRuns().find((r) => r.id === id) || null;
}

function exportReport(kit, runId) {
  let detail = null;
  if (runId.startsWith('demo-')) {
    const run = findDemoRun(runId);
    if (run) detail = demoDetail(run);
  } else if (kit && kit.valid) {
    detail = collectRunDetail(kit, runId);
    if (kit && fs.existsSync(path.join(kit.path, 'results', runId))) {
      detail.demo = false;
    }
  }
  if (!detail) return { ok: false, error: 'result_not_found' };
  const series = (() => {
    if (detail.series) return detail.series;
    const csv = path.join(kit.path, 'results', runId, 'openworld.frames.csv');
    const s = frameSeriesFromCsv(csv, 46);
    return s.length ? s : (detail.openworld && detail.openworld.avg_fps ? demoSeries(detail.openworld.avg_fps, 1.5) : []);
  })();
  detail.series = series;
  if (!detail.demo) {
    // embed the contact sheet so the exported file works on its own
    const candidates = ['sheet_openworld.png', 'sheet_prologue.png'];
    detail.shotData = [];
    for (const c of candidates) {
      const p = path.join(kit.path, 'results', runId, c);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size < 6 * 1024 * 1024) {
          detail.shotData.push({ name: c.replace(/^sheet_|\.png$/g, '') + ' contact sheet', src: 'data:image/png;base64,' + fs.readFileSync(p).toString('base64') });
          break;
        }
      } catch (e) { /* skip */ }
    }
    if (!detail.shotData.length) {
      let j = 0;
      for (const n of (detail.shots || []).slice(0, 4)) {
        const p = path.join(kit.path, 'results', runId, 'shots_openworld', n);
        try {
          const st = fs.statSync(p);
          if (st.isFile() && st.size < 4 * 1024 * 1024) {
            const mime = /\.png$/i.test(n) ? 'image/png' : /\.webp$/i.test(n) ? 'image/webp' : 'image/jpeg';
            detail.shotData.push({ name: n, src: 'data:' + mime + ';base64,' + fs.readFileSync(p).toString('base64') });
            j++;
          }
        } catch (e) { /* skip */ }
        if (j >= 4) break;
      }
    }
  }
  const folder = config.resultsFolder;
  fs.mkdirSync(folder, { recursive: true });
  const safe = runId.replace(/[^A-Za-z0-9._-]+/g, '_');
  const file = path.join(folder, safe + '-report.html');
  fs.writeFileSync(file, buildReportHtml(detail, { standalone: true }), 'utf8');
  return { ok: true, path: file };
}

/* ------------------------------------------------------------------ */
/* Bench job                                                           */
/* ------------------------------------------------------------------ */

let job = null;
let installJob = null;
let monitorTimer = null;
let processCheckBusy = false;
let lastLogFile = '';
let lastLogSize = -1;

function idleJob() {
  return {
    active: false,
    status: 'idle',
    id: null,
    code: '',
    startedAt: null,
    finishedAt: null,
    expected: [],
    done: [],
    progress: 0,
    stopRequested: false,
    elevated: false,
    childExited: false,
    exitCode: null,
    output: [],
    logFile: '',
    logTail: [],
    message: '',
    error: '',
    reportRunId: null,
    reportPath: '',
    exportError: '',
    benchRunning: false
  };
}

function publicJob() {
  if ((!job || !job.active) && installJob) return installJob;
  if (!job) return idleJob();
  return Object.assign({}, job, { logTail: job.logTail.slice(-40), output: job.output.slice(-40) });
}

function appendOutput(chunk, stream) {
  if (!job) return;
  job._buf = (job._buf || '') + chunk.toString('utf8');
  const parts = job._buf.split(/\r?\n/);
  job._buf = parts.pop();
  for (const raw of parts) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    job.output.push((stream === 'err' ? '! ' : '') + line);
    if (job.output.length > 120) job.output.shift();
    if (/Elevated window opened/i.test(line)) {
      job.elevated = true;
      if (job.status === 'starting') job.status = 'running';
    }
    if (/bench starts|bench finished|START |TEST DONE|QUEUE EMPTY/i.test(line) && job.status === 'starting') {
      job.status = 'running';
    }
    if (/^\s*STOP:/i.test(line) || /^\s*STOP file/i.test(line) || /Game not found/i.test(line)) {
      job.error = line.trim();
    }
  }
}

function benchExpected(kit) {
  const out = [];
  for (const e of kit.queueEntries) {
    out.push(e.id + '-ss');
    out.push(e.id + '-sx');
  }
  return out;
}

function refreshJobFiles() {
  if (!job) return;
  const kitRoot = job.kitRoot;
  const resultsDir = path.join(kitRoot, 'results');
  const done = new Set(listLines(readText(path.join(resultsDir, 'done.txt'))));
  job.done = job.expected.filter((n) => done.has(n));
  job.progress = job.expected.length ? Math.round((job.done.length / job.expected.length) * 100) : 0;

  let latest = null;
  let latestMtime = 0;
  try {
    for (const name of fs.readdirSync(resultsDir)) {
      if (!name.toLowerCase().endsWith('.log')) continue;
      const p = path.join(resultsDir, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; latest = p; }
      } catch (e) { /* skip */ }
    }
  } catch (e) { /* no results yet */ }
  if (latest) {
    try {
      const st = fs.statSync(latest);
      if (latest !== lastLogFile || st.size !== lastLogSize) {
        lastLogFile = latest;
        lastLogSize = st.size;
        const text = fs.readFileSync(latest, 'utf8');
        const lines = text.split(/\r?\n/).filter((l) => l.trim());
        job.logFile = path.basename(latest);
        job.logTail = lines.slice(-60);
      }
    } catch (e) { /* skip */ }
  }
}

function checkBenchProcess(cb) {
  if (processCheckBusy) return;
  processCheckBusy = true;
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'Start-Bench\\.ps1' } | ForEach-Object { $_.ProcessId }";
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
    processCheckBusy = false;
    if (err) { cb(null); return; }
    const pids = String(stdout || '').split(/\s+/).map((x) => parseInt(x, 10)).filter((n) => !isNaN(n));
    cb(pids);
  });
}

function finalizeJob(status, message) {
  if (!job) return;
  refreshJobFiles();
  job.active = false;
  job.status = status;
  job.finishedAt = new Date().toISOString();
  if (message) job.message = message;
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
  if (status === 'completed') {
    const newlyDone = job.done.filter((n) => !(job.baseDone || []).includes(n));
    const lastRun = newlyDone.length ? newlyDone[newlyDone.length - 1] : job.expected[0];
    job.reportRunId = lastRun || null;
    if (lastRun) {
      try {
        const kit = inspectKit(job.kitRoot);
        const exp = exportReport(kit, lastRun);
        if (exp.ok) job.reportPath = exp.path; else job.exportError = exp.error || 'export_failed';
      } catch (e) {
        job.exportError = e.message;
      }
    }
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'last-job.json'), JSON.stringify({
      status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, code: job.code,
      reportRunId: job.reportRunId, reportPath: job.reportPath, message: job.message
    }, null, 2));
  } catch (e) { /* ignore */ }
}

let processCheckAt = 0;

function monitorTick() {
  if (!job || !job.active) return;
  refreshJobFiles();

  const allDone = job.expected.length > 0 && job.done.length >= job.expected.length;
  if (allDone) {
    finalizeJob('completed');
    return;
  }

  if (!job.childExited) return;
  const now = Date.now();
  if (now - processCheckAt < 2800) {
    // between process checks, resolve the no-process case if we already know the bench is gone
    if (job._benchRunning === 0) evaluateExited();
    return;
  }
  if (processCheckBusy) return;
  processCheckAt = now;
  checkBenchProcess((pids) => {
    if (!job || !job.active || !job.childExited) return;
    if (pids === null) {
      if (job._benchRunning === undefined) job._benchRunning = -1;
      if (job._benchRunning === 0) evaluateExited();
      else if (Date.now() - (job._exitedAt || now) > 12000) evaluateExited();
      return;
    }
    job._benchRunning = pids.length;
    job.benchRunning = pids.length > 0;
    if (pids.length > 0) {
      job.sawBenchRunning = true;
    } else {
      evaluateExited();
    }
  });
}

function evaluateExited() {
  if (!job || !job.active) return;
  refreshJobFiles();
  const allDone = job.expected.length > 0 && job.done.length >= job.expected.length;
  if (allDone) { finalizeJob('completed'); return; }
  const elapsed = Date.now() - (job._exitedAt || Date.now());
  if (job.stopRequested) {
    finalizeJob('stopped', 'Benchmark stopped. Start again to continue where it left off.');
    return;
  }
  if (job.sawBenchRunning) {
    finalizeJob('stopped', 'The bench window closed before every run finished.');
    return;
  }
  if (job.elevated && !job.error) {
    if (elapsed < 9000) return; // give the elevated window a moment to appear
    finalizeJob('failed', 'The elevated bench window did not start. Accept the Windows prompt and try again.');
    return;
  }
  if (job.error) {
    finalizeJob('failed', job.error);
    return;
  }
  if (job.exitCode === 0) {
    finalizeJob('stopped', 'The bench stopped before every run finished.');
    return;
  }
  finalizeJob('failed', 'The kit stopped before finishing (exit code ' + job.exitCode + ').');
}

// The kit's Start-Bench.ps1 skips every run already listed in results\done.txt. When the whole
// queue is already done, a new bench needs a fresh results folder: move the old ones aside
// into old-results\<timestamp> exactly like the kit's own "start a new bench" option does.
function archiveOldResults(kitRoot) {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + '_' + p2(d.getHours()) + '-' + p2(d.getMinutes()) + '-' + p2(d.getSeconds());
  let target = path.join(kitRoot, 'old-results', stamp);
  let n = 2;
  while (fs.existsSync(target)) target = path.join(kitRoot, 'old-results', stamp + '_' + n++);
  let moved = 0;
  for (const name of ['results', 'zips', 'gamelogs']) {
    const src = path.join(kitRoot, name);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(target, { recursive: true });
    fs.renameSync(src, path.join(target, name));
    moved++;
  }
  return { path: moved ? target : '', moved };
}

function startRun(code) {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  if (!kit.queueEntries.length) return { error: 'queue_empty' };
  if (job && job.active) return { error: 'already_running' };
  if (!kit.gameExeFound) return { error: 'game_missing' };

  try { fs.rmSync(path.join(kit.path, 'STOP'), { force: true }); } catch (e) { /* ignore */ }

  const expected = benchExpected(kit);
  const doneBefore = listLines(readText(path.join(kit.path, 'results', 'done.txt')));
  if (doneBefore.length && expected.every((name) => doneBefore.includes(name))) {
    try {
      const archived = archiveOldResults(kit.path);
      if (archived.moved) console.log('  old results moved to ' + archived.path);
    } catch (e) {
      return { error: 'archive_failed', message: 'Could not move the old results aside: ' + e.message };
    }
  }

  const started = new Date().toISOString();
  job = Object.assign(idleJob(), {
    active: true,
    status: 'starting',
    id: Math.random().toString(36).slice(2, 10),
    code: code || '',
    startedAt: started,
    kitRoot: kit.path,
    expected,
    baseDone: listLines(readText(path.join(kit.path, 'results', 'done.txt'))),
    _exitedAt: null,
    sawBenchRunning: false
  });
  lastLogFile = '';
  lastLogSize = -1;
  processCheckAt = 0;

  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(kit.path, 'Start-Bench.ps1')];
  if (code) args.push('-Code', code);
  let child;
  try {
    child = spawn('powershell.exe', args, { cwd: kit.path, windowsHide: true });
  } catch (e) {
    job.active = false;
    job.status = 'failed';
    job.error = 'Could not start PowerShell: ' + e.message;
    return { error: 'spawn_failed', message: e.message };
  }
  job.pid = child.pid;
  child.stdout.on('data', (d) => appendOutput(d, 'out'));
  child.stderr.on('data', (d) => appendOutput(d, 'err'));
  child.on('error', (err) => {
    job.error = 'Could not start PowerShell: ' + err.message;
    finalizeJob('failed', job.error);
  });
  child.on('close', (exitCode) => {
    if (!job) return;
    if (job._buf && job._buf.trim()) {
      const rest = job._buf;
      job._buf = '';
      appendOutput(rest + '\n', 'out');
    }
    job.childExited = true;
    job.exitCode = exitCode;
    job._exitedAt = Date.now();
    refreshJobFiles();
    if (job.expected.length && job.done.length >= job.expected.length) {
      finalizeJob('completed');
    } else if (job.status === 'starting') {
      job.status = 'running';
    }
  });

  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = setInterval(monitorTick, 1200);
  return { ok: true, job: publicJob() };
}

function requestStop() {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  try {
    fs.writeFileSync(path.join(kit.path, 'STOP'), '', 'ascii');
  } catch (e) {
    return { error: 'stop_failed', message: e.message };
  }
  if (job && job.active) {
    job.stopRequested = true;
    if (job.status === 'running' || job.status === 'starting') job.status = 'stopping';
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Build actions                                                       */
/* ------------------------------------------------------------------ */

function buildFromInstalled(kit, id) {
  const info = (kit.installed || {})[id];
  if (!info) return null;
  return info;
}

function queueLineFor(kit, info) {
  const name = info.name;
  const launcherDir = info.launcher === 'auto' ? 'builds\\' + name : 'builds\\' + info.launcher;
  const play = launcherDir + '\\play.ps1';
  const proc = info.family === 'larp' ? name : path.basename(info.exe || 'victory.exe', '.exe');
  let prep = '';
  try {
    if (fs.existsSync(path.join(kit.path, 'builds', info.launcher === 'auto' ? name : info.launcher, 'prep.ps1'))) {
      prep = launcherDir + '\\prep.ps1';
    }
  } catch (e) { /* ignore */ }
  const rt = info.rayTracing || 'none';
  return [name, play, proc, prep, '1', '2400', info.dataEnv || 'BENCH_DATA_DIR', rt].join('|');
}

function addToQueue(kit, id) {
  const info = buildFromInstalled(kit, id);
  if (!info) return { error: 'not_installed' };
  const parsed = parseQueue(kit.queueText);
  if (parsed.entries.some((e) => e.id === id)) return { ok: true, already: true };
  const line = queueLineFor(kit, info);
  const text = kit.queueText;
  const needsNewline = text.length > 0 && !/\r?\n$/.test(text);
  fs.writeFileSync(path.join(kit.path, 'queue.txt'), text + (needsNewline ? '\r\n' : '') + line + '\r\n', 'ascii');
  return { ok: true, line };
}

function removeFromQueue(kit, id) {
  const text = kit.queueText;
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((raw) => {
    const l = raw.trim();
    if (!l || l.startsWith('#')) return true;
    return l.split('|')[0].trim() !== id;
  });
  let out = kept.join('\r\n');
  if (!/\r?\n$/.test(out)) out += '\r\n';
  fs.writeFileSync(path.join(kit.path, 'queue.txt'), out, 'ascii');
  return { ok: true };
}

// Downloads and compiles one build with the kit's own Setup (scripts\setup.ps1 -Builds <id>), then adds it
// to the kit's queue.txt. Setup runs non-interactively: it uses the game and work folder saved in config.ps1,
// downloads the source, compiles it, writes builds\<name>\play.ps1 and build-info\<name>.json, and keeps the
// builds that are already in queue.txt.
function ensureKitBuildsDir(kitRoot, buildsDir) {
  if (!buildsDir) return;
  const cfgPath = path.join(kitRoot, 'config.ps1');
  let text = readText(cfgPath);
  if (!text) return;
  const cur = text.match(/^\$BuildsDir\s*=\s*'((?:[^']|'')*)'/m);
  if (cur && cur[1]) return;
  const line = "$BuildsDir = '" + String(buildsDir).replace(/'/g, "''") + "'";
  const re = /^\$BuildsDir\s*=\s*'(?:[^']|'')*'/m;
  if (re.test(text)) text = text.replace(re, line);
  else text = text.replace(/\s*$/, '\n') + line + '\n';
  fs.writeFileSync(cfgPath, text, 'utf8');
}

function ensureCatalogForBuild(kit, rawId, rawUrl, rawName) {
  const id = String(rawId || '').trim();
  if (!id) return { error: 'missing_build_info' };
  const site = findActivitySite(id);
  const url = String((site && site.url) || rawUrl || '').trim();
  let entry = (kit.catalog || []).find((c) => c.id === id) || null;
  if (!entry && url) {
    const clean = normRepoUrl(url);
    entry = (kit.catalog || []).find((c) => normRepoUrl(c.url) === clean) || null;
  }
  if (entry) return { entry };
  if (!url) return { error: 'not_in_catalog' };
  let u;
  try { u = new URL(url); } catch (e) { return { error: 'invalid_url' }; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return { error: 'invalid_url' };
  const clean = normRepoUrl(url);
  const sameUrl = (kit.catalog || []).find((c) => normRepoUrl(c.url) === clean);
  if (sameUrl) return { entry: sameUrl };
  const name = String((site && site.name) || rawName || id).trim() || prettify(id);
  const cards = (site && site.cards) || '';
  const line = [id, name, url, '', cards, 'auto'].join('|');
  const catalogFile = path.join(kit.path, 'builds', 'catalog.txt');
  let text = readText(catalogFile);
  if (text.length && !/\r?\n$/.test(text)) text += '\r\n';
  fs.writeFileSync(catalogFile, text + line + '\r\n', 'ascii');
  const added = { id, name, url, version: '', cards, launcher: 'auto' };
  if (Array.isArray(kit.catalog)) kit.catalog.push(added);
  return { entry: added };
}

function startInstall(id, url, name) {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  if ((job && job.active) || (installJob && installJob.running)) return { error: 'already_running' };
  if (!id) return { error: 'missing_build_info' };
  const resolved = ensureCatalogForBuild(kit, id, url, name);
  if (resolved.error) return { error: resolved.error };
  id = resolved.entry.id;
  if (!String(name || '').trim()) name = resolved.entry.name || id;
  const setupScript = path.join(kit.path, 'scripts', 'setup.ps1');
  if (!fs.existsSync(setupScript)) return { error: 'setup_missing' };
  const j = {
    active: false,
    kind: 'install',
    running: true,
    status: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    log: ['Setting up ' + (name || id) + ' with the kit Setup (download and compile)...'],
    expected: [],
    done: [],
    progress: 0
  };
  installJob = j;
  ensureKitBuildsDir(kit.path, kit.buildsDir);
  const push = (line) => {
    const clean = String(line).replace(/\s+$/, '');
    if (!clean) return;
    j.log.push(clean);
    if (j.log.length > 300) j.log.shift();
  };
  let child;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript, '-Builds', id], { cwd: kit.path, windowsHide: true });
  } catch (e) {
    j.running = false; j.status = 'failed'; push('Failed to start Setup: ' + e.message);
    return { error: 'spawn_failed', message: e.message };
  }
  let buf = '';
  const onData = (d) => {
    buf += d.toString('utf8');
    const parts = buf.split(/\r?\n/);
    buf = parts.pop();
    parts.forEach(push);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => {
    j.running = false; j.status = 'failed'; j.exitCode = -1; j.endedAt = new Date().toISOString();
    push('Failed to start Setup: ' + err.message);
  });
  child.on('close', (code) => {
    if (buf.trim()) { push(buf); buf = ''; }
    j.exitCode = code;
    j.endedAt = new Date().toISOString();
    const freshKit = inspectKit(config.kitPath);
    const info = freshKit.installed && freshKit.installed[id];
    if (code === 0 && info) {
      const q = addToQueue(freshKit, id);
      if (q.error) push('Compiled, but could not add ' + id + ' to queue.txt: ' + q.error);
      else push('Added ' + id + ' to queue.txt.');
      j.running = false;
      j.status = 'completed';
      push('Done: ' + (name || id) + ' is compiled.');
    } else {
      j.running = false;
      j.status = 'failed';
      const last = j.log.length ? j.log[j.log.length - 1] : '';
      push('Failed (exit ' + code + '). ' + last);
    }
  });
  return { ok: true };
}

function importFromGithub(urlStr) {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  let u;
  try {
    u = new URL(String(urlStr || '').trim());
  } catch (e) {
    return { error: 'invalid_url' };
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return { error: 'invalid_url' };
  const clean = u.toString().replace(/\/+$/, '').replace(/\.git$/i, '');
  const existingByUrl = kit.catalog.find((c) => c.url.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase() === clean.toLowerCase());
  if (existingByUrl) return { error: 'exists', name: existingByUrl.name };
  const segRaw = decodeURIComponent(u.pathname.split('/').filter(Boolean).slice(-1)[0] || u.hostname);
  const seg = segRaw.replace(/\.git$/i, '');
  const baseId = slugify(seg);
  const ids = new Set(kit.catalog.map((c) => c.id));
  let id = baseId;
  let n = 2;
  while (ids.has(id)) id = baseId + '-' + n++;
  const display = prettify(seg);
  const line = [id, display, String(urlStr).trim(), '', '?', 'auto'].join('|');
  const catalogFile = path.join(kit.path, 'builds', 'catalog.txt');
  let text = readText(catalogFile);
  if (text.length && !/\r?\n$/.test(text)) text += '\r\n';
  fs.writeFileSync(catalogFile, text + line + '\r\n', 'ascii');
  return { ok: true, build: { id, name: display, url: String(urlStr).trim(), version: '' } };
}

function addLocalBuild(folder) {
  if (!folder || typeof folder !== 'string') return { error: 'invalid_path' };
  const resolved = path.resolve(folder.trim());
  try {
    if (!fs.statSync(resolved).isDirectory()) return { error: 'invalid_path' };
  } catch (e) {
    return { error: 'invalid_path' };
  }
  const lower = resolved.toLowerCase();
  if ((config.localBuilds || []).some((l) => path.resolve(l.path).toLowerCase() === lower)) return { error: 'exists' };
  const baseName = path.basename(resolved) || 'Local build';
  const baseId = 'local-' + slugify(baseName);
  const ids = new Set((config.localBuilds || []).map((l) => l.id));
  let id = baseId;
  let n = 2;
  while (ids.has(id)) id = baseId + '-' + n++;
  const entry = { id, name: prettify(baseName), path: resolved, added: new Date().toISOString() };
  config.localBuilds.push(entry);
  saveConfig();
  return { ok: true, build: entry };
}

function setKitGamePath(inputPath) {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  const raw = String(inputPath || '').trim().replace(/^"(.*)"$/, '$1');
  if (!raw) return { error: 'empty_path' };
  const resolved = path.resolve(raw);
  let st;
  try { st = fs.statSync(resolved); } catch (e) { return { error: 'not_found' }; }
  let exePath = '';
  if (st.isFile() && resolved.toLowerCase().endsWith('.exe')) {
    exePath = resolved;
  } else if (st.isDirectory()) {
    let entries = [];
    try { entries = fs.readdirSync(resolved); } catch (e) { return { error: 'unreadable' }; }
    const exes = entries.filter((f) => f.toLowerCase().endsWith('.exe'));
    const skip = /^(unins|crash|vc_redist|dxsetup|setup|helper|updater|redist)/i;
    const picked = exes.find((f) => /gta/i.test(f)) || exes.find((f) => !skip.test(f)) || exes[0];
    if (!picked) return { error: 'no_exe_in_folder' };
    exePath = path.join(resolved, picked);
  } else {
    return { error: 'not_game_path' };
  }
  const cfgPath = path.join(kit.path, 'config.ps1');
  const escaped = exePath.replace(/'/g, "''");
  let text = readText(cfgPath);
  const re = /^\$GameExe\s*=\s*'(?:[^']|'')*'/m;
  if (re.test(text)) {
    text = text.replace(re, "$GameExe = '" + escaped + "'");
  } else {
    text = (text ? text.replace(/\s*$/, '\n') : '') + "$GameExe = '" + escaped + "'\n";
  }
  writeText(cfgPath, text);
  return { ok: true, gameExe: exePath };
}

function openKitSetup() {
  const kit = inspectKit(config.kitPath);
  if (!kit.valid) return { error: 'kit_invalid' };
  const cmdFile = path.join(kit.path, '1 - Setup.cmd');
  if (!fs.existsSync(cmdFile)) return { error: 'setup_missing' };
  try {
    spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/c', '"' + cmdFile + '"'], {
      cwd: kit.path, detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true
    }).unref();
    return { ok: true };
  } catch (e) {
    return { error: 'spawn_failed', message: e.message };
  }
}

/* ------------------------------------------------------------------ */
/* Filesystem browser                                                  */
/* ------------------------------------------------------------------ */

function browseFs(target) {
  if (!target) {
    const roots = [];
    for (let c = 65; c <= 90; c++) {
      const drive = String.fromCharCode(c) + ':';
      try {
        if (fs.existsSync(drive + path.sep)) roots.push({ name: drive + path.sep, path: drive + path.sep });
      } catch (e) { /* skip */ }
    }
    return { path: '', parent: null, dirs: [], roots, home: os.homedir(), special: 'roots' };
  }
  const resolved = path.resolve(target);
  let st;
  try { st = fs.statSync(resolved); } catch (e) { return { error: 'not_found' }; }
  if (!st.isDirectory()) return { error: 'not_dir' };
  let dirs = [];
  try {
    dirs = fs.readdirSync(resolved, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .filter((d) => !d.name.startsWith('.') && !['$RECYCLE.BIN', 'System Volume Information', 'Config.Msi'].includes(d.name))
      .map((d) => ({ name: d.name, path: path.join(resolved, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  } catch (e) {
    return { error: 'denied', path: resolved };
  }
  const parsed = path.parse(resolved);
  const parent = parsed.dir && parsed.dir !== resolved ? parsed.dir : null;
  return { path: resolved, parent, dirs, roots: [], home: os.homedir(), special: 'dir' };
}

/* ------------------------------------------------------------------ */
/* App updates (GitHub)                                                */
/* ------------------------------------------------------------------ */

const APP_REPO = 'zein090447/sol-benchmark';
const APP_PAGE = 'https://github.com/' + APP_REPO;
let updateState = { installing: false, error: '', version: '' };

function cmpVersion(a, b) {
  const parts = (v) => String(v || '').replace(/^v/i, '').split(/[^0-9]+/).filter(Boolean).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function httpGetBuffer(url, opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || 15000;
  const left = o.redirects == null ? 5 : o.redirects;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('bad_url')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    let req;
    try {
      req = lib.get(u, { headers: Object.assign({ 'User-Agent': 'sol-benchmark' }, o.headers || {}), timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
          res.resume();
          resolve(httpGetBuffer(new URL(res.headers.location, u).toString(), Object.assign({}, o, { redirects: left - 1 })));
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
      req.on('error', reject);
    } catch (e) { reject(e); }
  });
}

function httpsGetBuffer(url, redirects) {
  const left = redirects == null ? 5 : redirects;
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': 'sol-benchmark', 'Accept': 'application/vnd.github+json' }, timeout: 30000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
          res.resume();
          resolve(httpsGetBuffer(new URL(res.headers.location, url).toString(), left - 1));
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
      req.on('error', reject);
    } catch (e) { reject(e); }
  });
}

async function fetchJson(url) {
  const buf = await httpsGetBuffer(url);
  return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
}

function isSeaExe() {
  try { return require('node:sea').isSea(); } catch (e) { return false; }
}

async function checkUpdate() {
  const cur = VERSION;
  const out = { current: cur, latest: '', available: false, url: '', name: '', size: 0, notes: '', error: '' };
  try {
    let rel = null;
    try { rel = await fetchJson('https://api.github.com/repos/' + APP_REPO + '/releases/latest'); } catch (e) { rel = null; }
    if (rel && rel.tag_name) {
      out.latest = String(rel.tag_name).replace(/^v/i, '');
      out.notes = String(rel.name || '');
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const names = isSeaExe() ? ['sol.exe', 'sol-tauri.exe'] : ['sol.exe', 'sol-tauri.exe'];
      let asset = null;
      for (const n of names) { asset = assets.find((a) => a.name === n); if (asset) break; }
      if (asset) { out.url = asset.browser_download_url; out.name = asset.name; out.size = asset.size || 0; }
    } else {
      const pkg = await fetchJson('https://raw.githubusercontent.com/' + APP_REPO + '/main/package.json');
      if (pkg && pkg.version) out.latest = String(pkg.version);
    }
  } catch (e) {
    out.error = e.message || 'check_failed';
  }
  out.available = !!out.latest && cmpVersion(out.latest, cur) > 0;
  return out;
}

async function installUpdate() {
  if (job && job.active) return { error: 'job_running' };
  if (updateState.installing) return { error: 'update_busy' };
  const chk = await checkUpdate();
  if (!chk.available) return { error: 'no_update', latest: chk.latest };
  updateState.installing = true;
  updateState.error = '';
  updateState.version = chk.latest;
  try {
    if (isSeaExe()) {
      if (!chk.url) throw new Error('No update file is published for this version yet.');
      const buf = await httpsGetBuffer(chk.url);
      if (buf.length < 200000) throw new Error('The update file is too small.');
      const tmp = path.join(os.tmpdir(), 'sol-update-' + Date.now() + '.exe');
      fs.writeFileSync(tmp, buf);
      const oldExe = process.execPath;
      const bat = path.join(os.tmpdir(), 'sol-apply-update-' + process.pid + '.cmd');
      const script = [
        '@echo off',
        'setlocal',
        'set "NEW=' + tmp + '"',
        'set "OLD=' + oldExe + '"',
        'set /a n=0',
        ':wait',
        'tasklist /FI "PID eq ' + process.pid + '" 2>nul | find "' + process.pid + '" >nul',
        'if errorlevel 1 goto gone',
        'set /a n+=1',
        'if %n% GEQ 120 goto gone',
        'timeout /t 1 /nobreak >nul',
        'goto wait',
        ':gone',
        'copy /Y "%NEW%" "%OLD%" >nul 2>&1',
        'if not errorlevel 1 goto copied',
        'timeout /t 2 /nobreak >nul',
        'copy /Y "%NEW%" "%OLD%" >nul 2>&1',
        ':copied',
        'start "" "%OLD%"',
        'del /Q "%NEW%" >nul 2>&1',
        'del /Q "%~f0" >nul 2>&1',
        ''
      ].join('\r\n');
      fs.writeFileSync(bat, script);
      const ch = spawn('cmd.exe', ['/C', 'start', '', '/min', 'cmd.exe', '/C', bat], { windowsHide: true, detached: true, stdio: 'ignore' });
      ch.unref();
      setTimeout(() => process.exit(0), 600);
      return { ok: true, latest: chk.latest };
    }

    // Running from source (node server.js): update the source files from main.
    const stamp = Date.now();
    const zip = path.join(os.tmpdir(), 'sol-src-' + stamp + '.zip');
    const buf = await httpsGetBuffer('https://github.com/' + APP_REPO + '/archive/refs/heads/main.zip');
    fs.writeFileSync(zip, buf);
    const work = path.join(os.tmpdir(), 'sol-src-' + stamp);
    const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'Expand-Archive -LiteralPath ' + psq(zip) + ' -DestinationPath ' + psq(work) + ' -Force'], { windowsHide: true }, (err) => err ? reject(err) : resolve());
    });
    const sub = fs.readdirSync(work).map((n) => path.join(work, n)).find((p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } });
    if (!sub) throw new Error('Could not open the update archive.');
    const copyTree = (src, dst) => {
      if (!fs.existsSync(src)) return;
      if (fs.statSync(src).isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const n of fs.readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n));
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    };
    for (const n of ['app', 'server.js', 'package.json', 'build-exe.mjs']) copyTree(path.join(sub, n), path.join(ROOT, n));
    const skip = new Set(['config.ps1', 'queue.txt', 'results', 'old-results', 'zips', 'downloads', 'logs', 'builds', 'updates']);
    const copyKit = (rel) => {
      const src = path.join(sub, 'kit', rel);
      const dst = path.join(ROOT, 'kit', rel);
      if (!fs.existsSync(src)) return;
      if (fs.statSync(src).isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const n of fs.readdirSync(src)) {
          const r2 = rel ? path.join(rel, n) : n;
          if (!rel && skip.has(n)) continue;
          copyKit(r2);
        }
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    };
    copyKit('');
    updateState.installing = false;
    setTimeout(() => {
      try { server.close(); } catch (e) { /* ignore */ }
      try {
        const ch = spawn(process.execPath, [path.join(ROOT, 'server.js')], { detached: true, stdio: 'ignore' });
        ch.unref();
      } catch (e) { /* ignore */ }
      setTimeout(() => process.exit(0), 500);
    }, 400);
    return { ok: true, latest: chk.latest, reloading: true };
  } catch (e) {
    updateState.installing = false;
    updateState.error = e.message || String(e);
    return { error: 'update_failed', message: updateState.error };
  }
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

function statePayload() {
  ensureActivityFresh();
  const kit = inspectKit(config.kitPath);
  const realRuns = loadResults(kit);
  const demo = false;
  const runs = realRuns;
  const builds = buildLibrary(kit);
  const kitLabel = kit.valid ? kitDisplayName(kit.path) : 'Not set';
  const activeKitLabel = kitLabel;
  const doneSet = new Set(listLines(readText(path.join(kit.path, 'results', 'done.txt'))));
  const allQueuedDone = kit.valid && kit.queueEntries.length > 0 &&
    kit.queueEntries.every((e) => doneSet.has(e.id + '-ss') && doneSet.has(e.id + '-sx'));
  return {
    version: VERSION,
    config: {
      kitPath: config.kitPath,
      theme: config.theme,
      accent: config.accent,
      language: config.language,
      resultsFolder: config.resultsFolder,
      notifications: config.notifications,
      openReport: config.openReport
    },
    kit: {
      path: kit.path,
      valid: kit.valid,
      hasStartBench: kit.hasStartBench,
      hasQueue: kit.hasQueue,
      hasCatalog: kit.hasCatalog,
      hasPresentMon: kit.hasPresentMon,
      hasSetup: kit.hasSetup,
      gameExe: kit.gameExe,
      gameExeFound: kit.gameExeFound,
      gameName: kit.gameName,
      buildsDir: kit.buildsDir,
      buildsDirFound: kit.buildsDirFound,
      queueText: kit.queueText,
      queueEntries: kit.queueEntries,
      queueErrors: kit.queueErrors,
      allQueuedDone,
      catalogCount: kit.catalog.length,
      installedCount: Object.keys(kit.installed || {}).length,
      activeKitLabel: kitLabel
    },
    builds,
    activity: activityMeta(),
    zips: listZips(kit),
    results: {
      source: demo ? 'demo' : 'kit',
      runs: runs.map((r) => ({
        id: r.id, demo: !!r.demo, buildId: r.buildId, build: r.build, title: r.title, variant: r.variant,
        timestamp: r.timestamp, avgFps: r.avgFps, low1Fps: r.low1Fps, frameTimeMs: r.frameTimeMs,
        freezes: r.freezes, status: r.status, runCode: r.runCode, series: r.series
      }))
    },
    job: publicJob(),
    update: { installing: updateState.installing, error: updateState.error, version: updateState.version }
  };
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendText(res, status, text, type) {
  res.writeHead(status, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(APP_DIR, rel));
  if (!file.startsWith(APP_DIR)) { sendText(res, 403, 'Forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA-ish fallback for unknown non-file routes
      sendText(res, 404, 'Not found');
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
}

function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method.toUpperCase();

  if (method === 'GET' && p === '/api/ping') { sendJson(res, 200, { ok: true, version: VERSION }); return true; }

  if (method === 'GET' && p === '/api/state') {
    sendJson(res, 200, statePayload());
    return true;
  }

  if (method === 'GET' && p === '/api/update/check') {
    checkUpdate().then((r) => sendJson(res, 200, r)).catch((e) => sendJson(res, 200, { current: VERSION, latest: '', available: false, error: e.message || 'check_failed' }));
    return true;
  }

  if (method === 'GET' && p === '/api/job') {
    if (job && job.active) refreshJobFiles();
    sendJson(res, 200, publicJob());
    return true;
  }

  if (method === 'GET' && p === '/api/fs') {
    sendJson(res, 200, browseFs(url.searchParams.get('path') || ''));
    return true;
  }

  if (method === 'GET' && p === '/api/shot') {
    const runId = url.searchParams.get('run') || '';
    const name = url.searchParams.get('name') || '';
    if (!/^[A-Za-z0-9._-]+$/.test(runId) || !/^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i.test(name)) {
      sendText(res, 400, 'Bad request'); return true;
    }
    const kit = inspectKit(config.kitPath);
    const base = path.join(kit.path, 'results', runId);
    const candidates = [path.join(base, name), path.join(base, 'shots_openworld', name), path.join(base, 'shots_prologue', name)];
    for (const c of candidates) {
      try {
        const st = fs.statSync(c);
        if (st.isFile() && c.startsWith(base)) {
          const type = MIME[path.extname(c).toLowerCase()] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
          fs.createReadStream(c).pipe(res);
          return true;
        }
      } catch (e) { /* next */ }
    }
    sendText(res, 404, 'Not found');
    return true;
  }

  if (method === 'GET' && p === '/api/zips/file') {
    const name = url.searchParams.get('name') || '';
    if (!/^[A-Za-z0-9._ -]+\.zip$/i.test(name) || name.includes('..') || path.basename(name) !== name) {
      sendText(res, 400, 'Bad request'); return true;
    }
    const kit = inspectKit(config.kitPath);
    if (!kit.valid) { sendText(res, 404, 'Not found'); return true; }
    const file = path.join(kit.path, 'zips', name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) throw new Error('not_file');
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"',
        'Content-Length': st.size,
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      sendText(res, 404, 'Not found');
    }
    return true;
  }

  if (method === 'POST') {
    readBody(req).then((body) => {
      try {
        handlePost(p, body, res);
      } catch (e) {
        sendJson(res, 500, { error: 'server_error', message: e.message });
      }
    }).catch((e) => {
      sendJson(res, 400, { error: e.message || 'bad_request' });
    });
    return true;
  }

  return false;
}

function handlePost(p, body, res) {
  if (p === '/api/config') {
    const allowed = ['theme', 'accent', 'language', 'resultsFolder', 'notifications', 'openReport', 'kitPath'];
    const patch = {};
    for (const k of allowed) if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
    if ('theme' in patch && !['light', 'dark', 'system'].includes(patch.theme)) return sendJson(res, 400, { error: 'bad_theme' });
    if ('accent' in patch && !/^#[0-9a-fA-F]{6}$/.test(String(patch.accent))) return sendJson(res, 400, { error: 'bad_accent' });
    if ('language' in patch && !['en', 'es', 'de', 'fr'].includes(patch.language)) return sendJson(res, 400, { error: 'bad_language' });
    if ('notifications' in patch) patch.notifications = !!patch.notifications;
    if ('openReport' in patch) patch.openReport = !!patch.openReport;
    if ('resultsFolder' in patch) {
      if (typeof patch.resultsFolder !== 'string' || !patch.resultsFolder.trim()) return sendJson(res, 400, { error: 'bad_folder' });
      patch.resultsFolder = patch.resultsFolder.trim();
    }
    if ('kitPath' in patch) {
      if (typeof patch.kitPath !== 'string' || !patch.kitPath.trim()) return sendJson(res, 400, { error: 'kit_invalid' });
      const kit = inspectKit(patch.kitPath);
      if (!kit.valid) return sendJson(res, 400, { error: 'kit_invalid', kit: { path: kit.path, hasStartBench: kit.hasStartBench, hasQueue: kit.hasQueue, hasCatalog: kit.hasCatalog } });
      patch.kitPath = kit.path;
      if (job && job.active && job.kitRoot !== kit.path) return sendJson(res, 409, { error: 'job_running' });
    }
    Object.assign(config, patch);
    saveConfig();
    return sendJson(res, 200, { ok: true, state: statePayload() });
  }

  if (p === '/api/queue') {
    const kit = inspectKit(config.kitPath);
    if (!kit.valid) return sendJson(res, 400, { error: 'kit_invalid' });
    const text = typeof body.text === 'string' ? body.text : '';
    const parsed = parseQueue(text);
    if (parsed.errors.length) return sendJson(res, 400, { error: 'invalid_queue', errors: parsed.errors });
    let out = text.replace(/\r?\n/g, '\r\n');
    if (out.length && !out.endsWith('\r\n')) out += '\r\n';
    fs.writeFileSync(path.join(kit.path, 'queue.txt'), out, 'ascii');
    return sendJson(res, 200, { ok: true, queueText: out, entries: parsed.entries, state: statePayload() });
  }

  if (p === '/api/run') {
    const code = String(body.code || '').trim().toUpperCase();
    if (code && !/^AV-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return sendJson(res, 400, { error: 'bad_code' });
    if (code === 'AV-XXXX-XXXX' || code === 'AV-7K3Q-9M2P') return sendJson(res, 400, { error: 'example_code' });
    const r = startRun(code);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, job: r.job });
  }

  if (p === '/api/stop') {
    const r = requestStop();
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, job: publicJob() });
  }

  if (p === '/api/kit/game') {
    const r = setKitGamePath(body.path);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, gameExe: r.gameExe, state: statePayload() });
  }
  if (p === '/api/builds/install') {
    const r = startInstall(String(body.id || '').trim(), String(body.url || '').trim(), String(body.name || body.id || '').trim());
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, job: publicJob() });
  }
  if (p === '/api/update/install') {
    installUpdate().then((r) => {
      if (r.error) sendJson(res, 400, r); else sendJson(res, 200, r);
    }).catch((e) => sendJson(res, 500, { error: 'update_failed', message: e.message }));
    return;
  }
  if (p === '/api/kit/setup') {
    const r = openKitSetup();
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/builds/import') {
    const r = importFromGithub(body.url);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, build: r.build, state: statePayload() });
  }

  if (p === '/api/builds/refresh') {
    ensureActivityFresh(true);
    return sendJson(res, 200, { ok: true, state: statePayload() });
  }

  if (p === '/api/builds/local') {
    const r = addLocalBuild(body.path);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, build: r.build, state: statePayload() });
  }

  if (p === '/api/builds/delete-local') {
    const id = String(body.id || '');
    const before = config.localBuilds.length;
    config.localBuilds = config.localBuilds.filter((l) => l.id !== id);
    if (config.localBuilds.length === before) return sendJson(res, 400, { error: 'not_found' });
    saveConfig();
    return sendJson(res, 200, { ok: true, state: statePayload() });
  }

  if (p === '/api/builds/queue') {
    const kit = inspectKit(config.kitPath);
    if (!kit.valid) return sendJson(res, 400, { error: 'kit_invalid' });
    const id = String(body.id || '');
    const action = body.action === 'remove' ? 'remove' : 'add';
    const r = action === 'remove' ? removeFromQueue(kit, id) : addToQueue(kit, id);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, result: r, state: statePayload() });
  }

  if (p === '/api/zips/open') {
    const kit = inspectKit(config.kitPath);
    if (!kit.valid) return sendJson(res, 400, { error: 'kit_invalid' });
    const dir = path.join(kit.path, 'zips');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
    const name = String(body.name || '').trim();
    let args = [dir];
    if (name) {
      if (!/^[A-Za-z0-9._ -]+\.zip$/i.test(name) || name.includes('..') || path.basename(name) !== name) {
        return sendJson(res, 400, { error: 'bad_name' });
      }
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'not_found' });
      args = ['/select,', file];
    }
    try {
      spawn('explorer.exe', args, { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { error: 'open_failed', message: e.message });
    }
  }

  if (p === '/api/report/export') {
    const kit = inspectKit(config.kitPath);
    const runId = String(body.run || '');
    if (!/^[A-Za-z0-9._-]+$/.test(runId)) return sendJson(res, 400, { error: 'bad_run' });
    const r = exportReport(kit, runId);
    if (!r.ok) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }

  return sendJson(res, 404, { error: 'not_found' });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + HOST + ':' + (server.address() ? server.address().port : BASE_PORT));
  } catch (e) {
    sendText(res, 400, 'Bad request');
    return;
  }
  const p = url.pathname;

  if (p.startsWith('/api/')) {
    let handled = false;
    try {
      handled = handleApi(req, res, url);
    } catch (e) {
      sendJson(res, 500, { error: 'server_error', message: e.message });
      handled = true;
    }
    if (!handled) sendJson(res, 404, { error: 'not_found' });
    return;
  }

  if (req.method === 'GET' && p.startsWith('/report/')) {
    const id = decodeURIComponent(p.slice('/report/'.length)).replace(/\/+$/, '');
    if (!/^[A-Za-z0-9._-]+$/.test(id)) { sendText(res, 400, 'Bad request'); return; }
    if (id.startsWith('demo-')) {
      const run = findDemoRun(id);
      if (!run) { sendText(res, 404, 'Help log not found'); return; }
      const detail = demoDetail(run);
      detail.series = run.series;
      sendText(res, 200, buildReportHtml(detail, { standalone: false }), 'text/html; charset=utf-8');
      return;
    }
    const kit = inspectKit(config.kitPath);
    if (!kit.valid || !fs.existsSync(path.join(kit.path, 'results', id))) { sendText(res, 404, 'Report not found'); return; }
    const detail = collectRunDetail(kit, id);
    const s = frameSeriesFromCsv(path.join(kit.path, 'results', id, 'openworld.frames.csv'), 46);
    detail.series = s.length ? s : (detail.openworld && detail.openworld.avg_fps ? demoSeries(detail.openworld.avg_fps, 1.4) : []);
    detail.demo = false;
    sendText(res, 200, buildReportHtml(detail, { standalone: false }), 'text/html; charset=utf-8');
    return;
  }

  if (req.method === 'GET') {
    serveStatic(req, res, p);
    return;
  }

  sendText(res, 405, 'Method not allowed');
});

function findChromiumBrowser() {
  if (process.platform !== 'win32') return '';
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const rels = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe']
  ];
  for (const rel of rels) {
    for (const base of roots) {
      const p = path.join(base, ...rel);
      try { if (fs.existsSync(p)) return p; } catch (e) { /* try next */ }
    }
  }
  return '';
}

// Opens sol in its own borderless app window (Chrome/Edge --app), so it looks and
// behaves like a desktop app; falls back to the default browser when neither is installed.
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const browser = findChromiumBrowser();
      if (browser) {
        spawn(browser, ['--app=' + url, '--window-size=1184,900', '--no-first-run'], { detached: true, stdio: 'ignore' }).unref();
        return;
      }
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) { /* ignore */ }
}

function listen(port, attemptsLeft) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      listen(port + 1, attemptsLeft - 1);
    } else {
      console.error('sol could not start:', err.message);
      process.exit(1);
    }
  });
  server.listen(port, HOST, () => {
    const url = 'http://' + HOST + ':' + port;
    console.log('');
    console.log('  sol ' + VERSION + ' — benchmark utility');
    console.log('  ' + url);
    console.log('  kit: ' + config.kitPath);
    console.log('  Press Ctrl+C to stop.');
    console.log('');
    if (!NO_OPEN) openBrowser(url);
  });
}

listen(BASE_PORT, 12);
