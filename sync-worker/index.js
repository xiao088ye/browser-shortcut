import { syncOnce } from './sync-core.js';

// Cron is the only writer of published snapshots. No HTTP administration endpoint is exposed.
export default {
  async scheduled(controller, env, ctx) {
    const task = syncOnce(env).then((result) => {
      console.log(JSON.stringify({ event: 'snapshot_sync', ...result }));
      return result;
    }).catch((error) => {
      console.error(JSON.stringify({ event: 'snapshot_sync_failed', message: error && error.message ? error.message : String(error) }));
      throw error;
    });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    await task;
  },
  async fetch() {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  },
};
