// Read-only directory service for one fixed resource-sharing directory.
// Listings are read on every non-concurrent request; only short-lived access tokens and shared in-flight reads stay in one isolate.

const DIRECTORY_ID = '077c32899484';
const RESOURCE_ORIGIN = atob('aHR0cHM6Ly9wYW4ucXVhcmsuY24=');
const API_BASE = atob('aHR0cHM6Ly9kcml2ZS5xdWFyay5jbi8xL2Nsb3VkZHJpdmU=');
const PAGE_SIZE = 50;
const MAX_PAGES = 1000;
const TOKEN_TTL_MS = 60_000;
const UPSTREAM_ATTEMPT_MS = 5_000;
const REQUEST_BUDGET_MS = 10_000;
const SNAPSHOT_KEY = 'current:v1';
const SNAPSHOT_SCHEMA = 3;
const GENERATION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FID_PATTERN = /^(0|[A-Za-z0-9_-]{1,128})$/;
const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  'Origin': RESOURCE_ORIGIN,
  'Referer': RESOURCE_ORIGIN + '/',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Content-Type': 'application/json',
};

let tokenCache = null; // { value, expiresAt } — per isolate, never cached or returned to clients.
const inflight = new Map();

class UpstreamError extends Error {
  constructor(kind, apiCode = null) {
    super(kind);
    this.kind = kind; // network | timeout | http | api | shape
    this.apiCode = apiCode;
  }
}

function publicError(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}

function describeError(error) {
  if (!(error instanceof UpstreamError)) return publicError(500, 'INTERNAL_ERROR', '目录服务暂时不可用，请稍后重试。');
  if (error.kind === 'timeout') return publicError(504, 'UPSTREAM_TIMEOUT', '读取目录超时，请稍后重试。');
  if (error.kind === 'http' && (error.apiCode === 429 || error.apiCode >= 500)) {
    return publicError(503, 'UPSTREAM_BUSY', '目录服务正忙，请稍后重试。');
  }
  return publicError(502, 'UPSTREAM_UNAVAILABLE', '暂时无法读取目录，请稍后重试。');
}

async function callUpstream(path, init, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new UpstreamError('timeout');
  let response;
  try {
    response = await fetch(API_BASE + path, {
      ...init,
      headers: UPSTREAM_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.min(UPSTREAM_ATTEMPT_MS, remaining)),
    });
  } catch (error) {
    const timeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new UpstreamError(timeout ? 'timeout' : 'network');
  }
  if (!response.ok) throw new UpstreamError('http', response.status);
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    const timeout = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new UpstreamError(timeout ? 'timeout' : 'shape');
  }
  if (!payload || typeof payload !== 'object') throw new UpstreamError('shape');
  if (payload.code !== 0) throw new UpstreamError('api', Number.isFinite(payload.code) ? payload.code : -1);
  return payload;
}

async function fetchToken(deadline) {
  const payload = await callUpstream('/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=&ver=2', {
    method: 'POST',
    body: JSON.stringify({ pwd_id: DIRECTORY_ID, passcode: '', support_visit_limit_private_share: true }),
  }, deadline);
  const token = payload.data && payload.data.stoken;
  if (typeof token !== 'string' || !token) throw new UpstreamError('shape');
  return token;
}

async function getToken(forceRefresh, deadline) {
  const now = Date.now();
  if (!forceRefresh && tokenCache && tokenCache.expiresAt > now) return tokenCache.value;
  const value = await fetchToken(deadline);
  tokenCache = { value, expiresAt: Date.now() + TOKEN_TTL_MS };
  return value;
}

function invalidateToken(token) {
  if (tokenCache && tokenCache.value === token) tokenCache = null;
}

async function fetchPage(stoken, fid, page, deadline) {
  const params = new URLSearchParams({
    pwd_id: DIRECTORY_ID,
    stoken,
    pdir_fid: fid,
    force: '0',
    _page: String(page),
    _size: String(PAGE_SIZE),
    _fetch_total: '1',
    _sort: 'file_type:asc,file_name:asc',
    ver: '2',
    fetch_share_full_path: '1',
    fetch_banner: '1',
  });
  const payload = await callUpstream('/share/sharepage/detail?pr=ucpro&fr=pc&uc_param_str=&ver=2&' + params, { method: 'GET' }, deadline);
  const data = payload.data;
  if (!data || !Array.isArray(data.list)) throw new UpstreamError('shape');
  return data;
}

function normalizeItems(rawList) {
  return rawList.map((entry) => {
    if (!entry || typeof entry.file_name !== 'string' || !entry.file_name) throw new UpstreamError('shape');
    const isFolder = Boolean(entry.dir);
    if (isFolder && (typeof entry.fid !== 'string' || !FID_PATTERN.test(entry.fid))) throw new UpstreamError('shape');
    const size = !isFolder && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : null;
    return { name: entry.file_name, kind: isFolder ? 'folder' : 'file', size, fid: isFolder ? entry.fid : null };
  });
}

async function readFolder(fid, deadline) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stoken = await getToken(attempt > 0, deadline);
    const items = [];
    let page = 1;
    try {
      while (true) {
        const data = await fetchPage(stoken, fid, page, deadline);
        items.push(...normalizeItems(data.list));
        if (data.list.length < PAGE_SIZE || data.has_more === false) break;
        page += 1;
        if (page > MAX_PAGES) throw new UpstreamError('shape');
      }
      return items;
    } catch (error) {
      // A rejected visitor token is worth one fresh-token attempt within the same time budget.
      if (error instanceof UpstreamError && error.kind === 'api' && attempt === 0 && Date.now() < deadline) {
        invalidateToken(stoken);
        continue;
      }
      throw error;
    }
  }
  throw new UpstreamError('api', -1);
}

// Only readers already in flight at the same moment share a promise. Once settled it is discarded.
// There is deliberately no directory cache or fallback to an earlier successful read.
function getDirectory(fid, deadline) {
  const running = inflight.get(fid);
  if (running) return running;
  let pending;
  pending = readFolder(fid, deadline)
    .then((items) => ({ fetchedAt: new Date().toISOString(), items }))
    .finally(() => { if (inflight.get(fid) === pending) inflight.delete(fid); });
  inflight.set(fid, pending);
  return pending;
}

function responseHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

function isSnapshotRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validSnapshotItem(item) {
  if (!isSnapshotRecord(item) || typeof item.name !== 'string' || !item.name) return false;
  if (item.kind === 'folder') return typeof item.fid === 'string' && FID_PATTERN.test(item.fid);
  return item.kind === 'file' && (item.size === null || (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0));
}

function validSnapshot(snapshot) {
  if (!isSnapshotRecord(snapshot) || snapshot.format !== SNAPSHOT_SCHEMA || !GENERATION_PATTERN.test(snapshot.generation || '') || typeof snapshot.capturedAt !== 'string' || isNaN(Date.parse(snapshot.capturedAt)) || !isSnapshotRecord(snapshot.directories)) return false;
  const entries = Object.entries(snapshot.directories);
  if (!entries.length || entries.length > 10_000 || !Object.prototype.hasOwnProperty.call(snapshot.directories, '0')) return false;
  for (const [fid, listing] of entries) {
    if (!FID_PATTERN.test(fid) || !isSnapshotRecord(listing) || typeof listing.fetchedAt !== 'string' || isNaN(Date.parse(listing.fetchedAt)) || !Array.isArray(listing.items) || !listing.items.every(validSnapshotItem)) return false;
  }
  for (const [, listing] of entries) {
    for (const item of listing.items) {
      if (item.kind === 'folder' && !Object.prototype.hasOwnProperty.call(snapshot.directories, item.fid)) return false;
    }
  }
  return true;
}

async function snapshotResponse(request, env) {
  let snapshot = null;
  try {
    const store = env && env.DIRECTORY_STATE;
    if (store && typeof store.get === 'function') snapshot = await store.get(SNAPSHOT_KEY, 'json');
  } catch (_) { snapshot = null; }
  if (!validSnapshot(snapshot)) return json(publicError(503, 'SNAPSHOT_UNAVAILABLE', '目录快照暂时不可用，请稍后重试。').body, 503);
  const etag = '"' + snapshot.generation + '"';
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=120',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'ETag, X-Snapshot-Generation',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'ETag': etag,
    'X-Snapshot-Generation': snapshot.generation,
  };
  const validators = (request.headers.get('If-None-Match') || '').split(',').map((value) => value.trim());
  if (validators.some((value) => value === '*' || value === etag || value === 'W/' + etag)) return new Response(null, { status: 304, headers });
  return new Response(JSON.stringify(snapshot), { status: 200, headers });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: responseHeaders() });
}

async function directoryResponse(fid, deadline) {
  const result = await getDirectory(fid, deadline);
  return json({ format: 1, folderId: fid, fetchedAt: result.fetchedAt, items: result.items });
}

async function homeResponse(deadline) {
  const root = await getDirectory('0', deadline);
  const items = root.items;
  if (items.length === 1 && items[0].kind === 'folder') {
    const outer = items[0];
    const child = await getDirectory(outer.fid, deadline);
    return json({
      format: 2,
      folderId: outer.fid,
      path: [{ fid: '0', name: '全部文件' }, { fid: outer.fid, name: outer.name }],
      fetchedAt: child.fetchedAt,
      items: child.items,
    });
  }
  return json({
    format: 2,
    folderId: '0',
    path: [{ fid: '0', name: '全部文件' }],
    fetchedAt: root.fetchedAt,
    items,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: responseHeaders() });
    if (request.method !== 'GET') return json(publicError(405, 'METHOD_NOT_ALLOWED', '仅支持只读请求。').body, 405);
    const url = new URL(request.url);
    if (url.pathname === '/api/snapshot') return snapshotResponse(request, env);
    const home = url.pathname === '/api/home';
    if (!home && url.pathname !== '/api/list') return json(publicError(404, 'NOT_FOUND', '没有这个接口。').body, 404);
    const deadline = Date.now() + REQUEST_BUDGET_MS;
    try {
      if (home) return await homeResponse(deadline);
      const rawFids = url.searchParams.getAll('fid');
      const rawFid = rawFids.length ? rawFids[0] : null;
      const fid = rawFid === null || rawFid === '' ? '0' : rawFid;
      if (rawFids.length > 1 || !FID_PATTERN.test(fid)) return json(publicError(400, 'INVALID_FOLDER', '请求的目录编号无效。').body, 400);
      return await directoryResponse(fid, deadline);
    } catch (error) {
      const result = describeError(error);
      return json(result.body, result.status);
    }
  },
};

// Test hooks only: reset isolate state between cases with deterministic credentials.
export const __test = {
  reset() { tokenCache = null; inflight.clear(); },
  setToken(value, ttl = TOKEN_TTL_MS) { tokenCache = { value, expiresAt: Date.now() + ttl }; },
  constants: { UPSTREAM_ATTEMPT_MS, REQUEST_BUDGET_MS, TOKEN_TTL_MS },
};
