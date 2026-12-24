# Browser directory viewer

`open.html` is a dependency-free directory viewer that runs directly in a modern browser from a local file or any static host. Its styles, markup, and scripts are bundled into one file. Directory data is not embedded in the page. The viewer reads one completed public snapshot from the configured read-only metadata service; a scheduled worker builds that snapshot in the background.

## Open the viewer

1. Clone or download this repository and extract it if needed.
2. Open `open.html` in Edge, Chrome, Firefox, Safari, or another modern browser.
3. Alternatively, from the repository root in PowerShell:

   ```powershell
   Start-Process -FilePath ".\open.html"
   ```

A `file://` address works. There is no package installation, build step, local server, or browser extension to install. An internet connection and JavaScript are required.

## Request and rendering flow

- Each open or reload sends one read-only request: `GET /api/snapshot`. The page does not call live directory endpoints, does not contact the upstream source, and does not poll.
- A cold open shows a loading state until a valid complete snapshot arrives. The whole initial table and breadcrumb path are then rendered together. Invalid, empty, timed-out, or unavailable snapshots do not render partial rows.
- After the snapshot is loaded, entering an ordinary folder, going back, and selecting a breadcrumb read directly from the same in-memory snapshot. These actions make no network request and show no loading state.
- A page session stays on the snapshot generation it loaded. A newer generation is requested only when the user reopens or reloads the page. The snapshot request uses `cache: no-cache`, allowing the browser and edge cache to revalidate rather than forcing a fresh upstream read.
- If the single snapshot request fails or exceeds its 12-second timeout, the viewer clears its rows and navigates in the same tab to the configured entry destination. If that destination is unavailable, the browser shows its own network error. There is no embedded listing or offline mode.
- The snapshot is a complete published copy, not a guarantee of strict real-time freshness. Its visible age includes the background synchronization time and any edge-cache lifetime described below.

## Links

- Ordinary folders are browsed locally from the loaded snapshot.
- File rows open the configured destination at the file's containing directory in a new tab. Access to a file is handled by that destination.
- Routing exceptions are based on technical folder identifiers, not display names. One configured directory opens its parent destination so adjacent files remain visible; every immediate child folder of another configured parent opens its own destination in a new tab. New children added under that parent use the same rule without editing a name allowlist.

## Snapshot service and source layout

| Path | Purpose |
| --- | --- |
| `open.html` | Self-contained viewer: layout, styles, single snapshot request, in-memory browsing, rendering and routing |
| `pages-site/_worker.js` | Read-only Pages Function: validated snapshot endpoint with ETag/304, CORS and cache headers; older live endpoints remain for compatibility |
| `sync-worker/sync-core.js` | Snapshot builder: bounded incremental reads, resumable draft, atomic publish and backoff |
| `sync-worker/index.js` | Scheduled entry point for the builder; it exposes no public management route |
| `sync-worker/wrangler.toml` | Sync Worker deployment and cron configuration |
| `wrangler.toml` | Pages deployment configuration, including the shared KV binding |
| `README.md` / `AGENTS.md` | Project and automated-assistant notes |

The Page Function reads completed public snapshots from the `DIRECTORY_STATE` KV namespace. The scheduled Worker is the only writer. It runs every two minutes with a soft budget of about eight seconds per invocation, at most 24 folders and 40 upstream calls per run. Progress is saved to a draft key. A full sweep can therefore span several scheduled runs. Only after all reachable directories have been read is a complete new generation written atomically to the published key and the draft removed. While a draft is being built, users still receive the previous complete generation.

Transient upstream failures keep the last complete published snapshot in service and never turn a partial crawl into a new generation. A failed folder is deferred to the end of the queue while the rest of that batch continues. Backoff applies when a whole run makes no progress; a batch that completed some folders can resume on the next run. Invalid state is discarded safely. The snapshot endpoint validates the directory graph before serving it and never proxies arbitrary addresses or returns upstream credentials. The published snapshot is public metadata; it does not contain private account data.

The snapshot response is eligible for edge caching with `s-maxage=30` and `stale-while-revalidate=120` and supports conditional requests. A newly published generation can therefore take a short additional time to become visible to every visitor. Updating the snapshot does not push a new table into pages that are already open.

Deployment from the repository root (Cloudflare credentials and a KV namespace bound as `DIRECTORY_STATE` are required):

```powershell
npx wrangler deploy --config sync-worker/wrangler.toml
npx wrangler pages deploy pages-site --project-name=live-directory-reader --branch=main
```

After a fresh deployment, allow the scheduled runs to finish before a complete snapshot is available. Without a valid published snapshot, the viewer cannot display a listing and falls back to the configured destination.
