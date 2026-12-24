# Browser directory viewer

`open.html` is a dependency-free directory viewer that runs directly in a modern browser from a local file or any static host. Its styles, markup, and scripts are bundled into one file. Directory data is not embedded in the page: both the primary listing and the faster shared snapshot are fetched over the network from the configured read-only metadata service.

## Open the viewer

1. Clone or download this repository and extract it if needed.
2. Open `open.html` in Edge, Chrome, Firefox, Safari, or another modern browser.
3. Alternatively, from the repository root in PowerShell:

   ```powershell
   Start-Process -FilePath ".\open.html"
   ```

A `file://` address works. There is no package installation, build step, local server, or browser extension to install. An internet connection and JavaScript are required.

## Request and rendering flow

- Each open or reload starts two read-only requests in parallel: the live metadata endpoint (`/api/home`, followed by `/api/list?fid=…` for other directories) and the shared snapshot endpoint (`/api/snapshot`).
- If local data is already known in the current page session, that whole table is painted immediately while a fresh request runs in the background. Session data is held only in memory and is lost on reload.
- Otherwise, a loading state is shown until the first valid source arrives. A valid shared snapshot can paint without waiting for the slower live endpoint.
- Whichever valid source arrives first paints its whole table. A valid live response always replaces the entire listing, including when a shared snapshot arrived first. A late-arriving snapshot never overwrites a live result or a newer session result. Snapshot and live rows are never mixed.
- Every valid live result for a directory is remembered for the current page session. Returning to such a directory paints that latest result immediately and refreshes it in the background. A successful response replaces the whole table, path, and remembered entry atomically.
- The live request is attempted once more after a failure, with bounded timeouts. If both attempts fail, an already-painted snapshot or session table stays on screen without a loading overlay or redirect.
- Only when neither source can provide the requested directory does the page clear its rows and navigate in the same tab to the configured entry destination. If that destination is unavailable, the browser shows its own network error.
- A shared snapshot is a last complete public copy, not a guarantee of strict real-time freshness. It can lag behind the live directory and remains available if the live service is temporarily unavailable. Offline use is not supported.

## Links

- Ordinary directories are browsed locally and their contents are refreshed from the live endpoint.
- File rows open the configured destination at the file’s containing directory in a new tab. Access to a file is handled by that destination.
- Routing exceptions are based on technical folder identifiers, not display names. One configured directory opens its parent destination so adjacent files remain visible; every immediate child folder of another configured parent opens its own destination in a new tab. New children added under that parent use the same rule without editing a name allowlist.

## Shared snapshot and source layout

| Path | Purpose |
| --- | --- |
| `open.html` | Self-contained viewer: layout, styles, snapshot/live orchestration, session memory, rendering and routing |
| `pages-site/_worker.js` | Read-only Pages Function: live endpoints, validated snapshot endpoint with ETag/304, CORS and cache headers |
| `sync-worker/sync-core.js` | Snapshot builder: bounded incremental reads, resumable draft, atomic publish and backoff |
| `sync-worker/index.js` | Scheduled entry point for the builder; it exposes no public management route |
| `sync-worker/wrangler.toml` | Sync Worker deployment and cron configuration |
| `wrangler.toml` | Pages deployment configuration, including the shared KV binding |
| `README.md` / `AGENTS.md` | Project and automated-assistant notes |

The Page Function reads completed public snapshots from the `DIRECTORY_STATE` KV namespace. The separate scheduled Worker is the only writer. It runs every two minutes with a soft budget of about eight seconds per invocation, at most 24 folders and 40 upstream calls per run. Progress is persisted in a draft key. Only after every reachable directory has been read is a complete new generation written atomically to the published key and the draft removed.

Transient upstream failures keep the last complete published snapshot in service and never turn a partial crawl into a new generation. A failed folder is deferred to the end of the queue while the rest of that batch continues, and progress is saved. Backoff applies when a whole run makes no progress; a batch that completed some folders can resume on the next scheduled run. Invalid state is discarded safely. The snapshot endpoint validates the full directory graph before serving it and never proxies arbitrary addresses or returns upstream credentials. The published snapshot is public metadata; it is not access-controlled and does not contain private account data.

Deployment from the repository root (Cloudflare credentials and a KV namespace bound as `DIRECTORY_STATE` are required):

```powershell
npx wrangler deploy --config sync-worker/wrangler.toml
npx wrangler pages deploy pages-site --project-name=live-directory-reader --branch=main
```

After a fresh deployment, allow the scheduled runs to finish before a complete snapshot is available. Until then the viewer can still use the live endpoint.
