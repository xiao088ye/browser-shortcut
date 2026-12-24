// Read-only public directory snapshot synchronization.
// Only this scheduled worker writes snapshots. A draft never becomes visible until every reachable folder was read.

export const KEYS = Object.freeze({ snapshot: 'current:v1', work: 'work:v1' });
export const RUN_BUDGET_MS = 8_000;
export const MAX_FOLDERS_PER_RUN = 24;
export const MAX_UPSTREAM_CALLS_PER_RUN = 40;
export const UPSTREAM_ATTEMPT_MS = 5_000;
export const MAX_DRAFT_AGE_MS = 30 * 60_000;
const PAGE_SIZE = 50;
const MAX_PAGES = 1000;
const FID_PATTERN = /^(0|[A-Za-z0-9_-]{1,128})$/;
const GENERATION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DIRECTORY_ID = '077c32899484';
const RESOURCE_ORIGIN = atob('aHR0cHM6Ly9wYW4ucXVhcmsuY24=');
const API_BASE = atob('aHR0cHM6Ly9kcml2ZS5xdWFyay5jbi8xL2Nsb3VkZHJpdmU=');
const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  'Origin': RESOURCE_ORIGIN,
  'Referer': RESOURCE_ORIGIN + '/',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Content-Type': 'application/json',
};

export class SyncFailure extends Error {
  constructor(kind, detail = null) { super(kind); this.kind = kind; this.detail = detail; }
}
class BudgetReached extends Error {}

function isRecord(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function isDate(value) { return typeof value === 'string' && !isNaN(Date.parse(value)); }
function isFid(value) { return typeof value === 'string' && FID_PATTERN.test(value); }

export function validItem(item) {
  if (!isRecord(item) || typeof item.name !== 'string' || !item.name) return false;
  if (item.kind === 'folder') return isFid(item.fid);
  return item.kind === 'file' && (item.size === null || (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0));
}

export function validateSnapshot(snapshot) {
  if (!isRecord(snapshot) || snapshot.format !== 3 || !GENERATION_PATTERN.test(snapshot.generation || '') || !isDate(snapshot.capturedAt) || !isRecord(snapshot.directories)) return false;
  const entries = Object.entries(snapshot.directories);
  if (!entries.length || entries.length > 10_000 || !Object.prototype.hasOwnProperty.call(snapshot.directories, '0')) return false;
  for (const [fid, listing] of entries) {
    if (!isFid(fid) || !isRecord(listing) || !isDate(listing.fetchedAt) || !Array.isArray(listing.items) || !listing.items.every(validItem)) return false;
  }
  for (const [, listing] of entries) {
    for (const item of listing.items) if (item.kind === 'folder' && !Object.prototype.hasOwnProperty.call(snapshot.directories, item.fid)) return false;
  }
  return true;
}

function normalizeItems(rawList) {
  if (!Array.isArray(rawList)) throw new SyncFailure('restart');
  return rawList.map((entry) => {
    if (!entry || typeof entry.file_name !== 'string' || !entry.file_name) throw new SyncFailure('restart');
    const folder = Boolean(entry.dir);
    if (folder && !isFid(entry.fid)) throw new SyncFailure('restart');
    const size = !folder && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : null;
    return { name: entry.file_name, kind: folder ? 'folder' : 'file', size, fid: folder ? entry.fid : null };
  });
}

async function callUpstream(path, init, run, fetchImpl) {
  if (run.calls >= MAX_UPSTREAM_CALLS_PER_RUN) throw new BudgetReached();
  const remaining = run.deadline - Date.now();
  if (remaining <= 0) throw new BudgetReached();
  run.calls += 1;
  let response;
  try {
    response = await fetchImpl(API_BASE + path, {
      ...init,
      headers: UPSTREAM_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.min(UPSTREAM_ATTEMPT_MS, remaining)),
    });
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    if (timedOut && run.deadline - Date.now() <= 300) throw new BudgetReached();
    throw new SyncFailure(timedOut ? 'timeout' : 'network');
  }
  if (!response.ok) {
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new SyncFailure(transient ? 'transient' : 'restart', response.status);
  }
  let payload;
  try { payload = await response.json(); } catch (_) { throw new SyncFailure('restart'); }
  if (!isRecord(payload)) throw new SyncFailure('restart');
  if (payload.code !== 0) throw new SyncFailure('api', Number.isFinite(payload.code) ? payload.code : -1);
  return payload;
}

async function getToken(credentials, run, fetchImpl) {
  if (credentials.value) return credentials.value;
  const payload = await callUpstream('/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=&ver=2', {
    method: 'POST',
    body: JSON.stringify({ pwd_id: DIRECTORY_ID, passcode: '', support_visit_limit_private_share: true }),
  }, run, fetchImpl);
  const token = payload.data && payload.data.stoken;
  if (typeof token !== 'string' || !token) throw new SyncFailure('restart');
  credentials.value = token;
  return token;
}

async function fetchPage(stoken, fid, page, run, fetchImpl) {
  const params = new URLSearchParams({
    pwd_id: DIRECTORY_ID, stoken, pdir_fid: fid, force: '0', _page: String(page), _size: String(PAGE_SIZE),
    _fetch_total: '1', _sort: 'file_type:asc,file_name:asc', ver: '2', fetch_share_full_path: '1', fetch_banner: '1',
  });
  const payload = await callUpstream('/share/sharepage/detail?pr=ucpro&fr=pc&uc_param_str=&ver=2&' + params, { method: 'GET' }, run, fetchImpl);
  const data = payload.data;
  if (!data || !Array.isArray(data.list)) throw new SyncFailure('restart');
  return data;
}

async function readFolder(fid, credentials, run, fetchImpl) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const stoken = await getToken(credentials, run, fetchImpl);
      const items = [];
      let page = 1;
      while (true) {
        const data = await fetchPage(stoken, fid, page, run, fetchImpl);
        items.push(...normalizeItems(data.list));
        if (data.list.length < PAGE_SIZE || data.has_more === false) break;
        page += 1;
        if (page > MAX_PAGES) throw new SyncFailure('restart');
      }
      return items;
    } catch (error) {
      if (error instanceof BudgetReached) throw error;
      if (error instanceof SyncFailure && error.kind === 'api' && attempt === 0 && Date.now() < run.deadline) {
        credentials.value = null;
        continue;
      }
      throw error;
    }
  }
  throw new SyncFailure('api');
}

function newDraft(clock, failures = 0, nextAttemptAt = null) {
  const stamp = new Date(clock()).toISOString();
  return { schema: 1, startedAt: stamp, updatedAt: stamp, nextAttemptAt, failures, queue: ['0'], seen: ['0'], directories: {} };
}

function validDraft(value) {
  if (!isRecord(value) || value.schema !== 1 || !isDate(value.startedAt) || !isDate(value.updatedAt) || !isRecord(value.directories)) return false;
  if (!Array.isArray(value.queue) || !Array.isArray(value.seen) || !value.queue.length || !value.queue.every(isFid) || !value.seen.every(isFid)) return false;
  if (!Number.isInteger(value.failures) || value.failures < 0) return false;
  if (value.nextAttemptAt !== null && !isDate(value.nextAttemptAt)) return false;
  return Object.entries(value.directories).every(([fid, listing]) => isFid(fid) && isRecord(listing) && isDate(listing.fetchedAt) && Array.isArray(listing.items) && listing.items.every(validItem));
}

function retryDelay(failures) {
  const waits = [60_000, 120_000, 240_000, 480_000, 900_000];
  return waits[Math.min(Math.max(failures, 1), waits.length) - 1];
}

async function readWork(kv) {
  try { return await kv.get(KEYS.work, 'json'); } catch (_) { return null; }
}

export async function syncOnce(env, options = {}) {
  const kv = env && env.DIRECTORY_STATE;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') throw new Error('DIRECTORY_STATE KV binding is missing');
  const clock = options.clock || Date.now;
  const fetchImpl = options.fetch || globalThis.fetch.bind(globalThis);
  const uuid = options.uuid || (() => crypto.randomUUID());
  const stored = await readWork(kv);
  let work;
  if (validDraft(stored) && clock() - Date.parse(stored.startedAt) < MAX_DRAFT_AGE_MS) {
    work = stored;
  } else {
    if (stored) await kv.put(KEYS.work, JSON.stringify(newDraft(clock)));
    work = newDraft(clock);
  }
  if (work.nextAttemptAt && Date.parse(work.nextAttemptAt) > clock()) return { status: 'backoff', failures: work.failures, processed: 0 };
  const run = { deadline: Date.now() + RUN_BUDGET_MS, calls: 0, folders: 0, failures: 0, attempted: new Set() };
  const credentials = { value: null };
  while (work.queue.length && !run.attempted.has(work.queue[0]) && run.folders < MAX_FOLDERS_PER_RUN && run.calls < MAX_UPSTREAM_CALLS_PER_RUN && Date.now() < run.deadline) {
    const fid = work.queue[0];
    run.attempted.add(fid);
    try {
      const items = await readFolder(fid, credentials, run, fetchImpl);
      work.directories[fid] = { fetchedAt: new Date(clock()).toISOString(), items };
      work.queue.shift();
      work.failures = 0;
      work.nextAttemptAt = null;
      run.folders += 1;
      for (const item of items) {
        if (item.kind === 'folder' && !work.seen.includes(item.fid)) { work.seen.push(item.fid); work.queue.push(item.fid); }
      }
    } catch (error) {
      if (error instanceof BudgetReached) break;
      const failure = error instanceof SyncFailure ? error : new SyncFailure('network');
      if (failure.kind === 'restart') {
        const failures = work.failures + 1;
        work = newDraft(clock, failures, new Date(clock() + retryDelay(failures)).toISOString());
        await kv.put(KEYS.work, JSON.stringify(work));
        return { status: 'restarted', reason: failure.kind, processed: run.folders };
      }
      // A slow or transient single folder must not stall every other folder in the batch.
      // Retry it on a later run; only back off when this whole run made no progress.
      run.failures += 1;
      work.queue.push(work.queue.shift());
      continue;
    }
  }
  if (!work.queue.length) {
    const snapshot = { format: 3, generation: 'g' + clock().toString(36) + '-' + String(uuid()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16), capturedAt: new Date(clock()).toISOString(), directories: work.directories };
    if (!validateSnapshot(snapshot)) {
      const failures = work.failures + 1;
      const reset = newDraft(clock, failures, new Date(clock() + retryDelay(failures)).toISOString());
      await kv.put(KEYS.work, JSON.stringify(reset));
      return { status: 'restarted', reason: 'invalid_draft', processed: run.folders };
    }
    await kv.put(KEYS.snapshot, JSON.stringify(snapshot));
    try { if (typeof kv.delete === 'function') await kv.delete(KEYS.work); } catch (_) {}
    return { status: 'published', generation: snapshot.generation, capturedAt: snapshot.capturedAt, directories: Object.keys(snapshot.directories).length, processed: run.folders };
  }
  work.updatedAt = new Date(clock()).toISOString();
  if (run.folders > 0) {
    work.failures = 0;
    work.nextAttemptAt = null;
  } else if (run.failures > 0) {
    work.failures += 1;
    work.nextAttemptAt = new Date(clock() + retryDelay(work.failures)).toISOString();
    await kv.put(KEYS.work, JSON.stringify(work));
    return { status: 'backoff', reason: 'transient', processed: 0 };
  }
  await kv.put(KEYS.work, JSON.stringify(work));
  return { status: 'paused', processed: run.folders, remaining: work.queue.length, deferred: run.failures };
}
