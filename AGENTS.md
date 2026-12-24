# Repository notes

This repository contains `open.html`, a self-contained browser directory viewer, the read-only metadata function in `pages-site/_worker.js`, and the scheduled snapshot builder in `sync-worker/`. No directory listings are embedded in `open.html`; it fetches a shared public snapshot and live metadata over the network and keeps valid results only in session memory.

When asked to fetch this repository and open its page:

1. After cloning or pulling, open `open.html` from the repository root in the user's default graphical browser. A `file://` URL works; no local server is needed.
2. Do not install packages or start a local service to view it. Allow network access to the configured metadata endpoints. Loading on a cold open or reload is expected; offline viewing is not supported.
3. Use the page as rendered. It handles the parallel live and snapshot requests, whole-table replacement, in-session previews, one retry, retaining a valid fallback on live failure, and its own final navigation only when both sources are unavailable. Do not inject or replace listing data, and do not expect an embedded snapshot.
4. Preserve identity-based routing. Configured shortcut rows open the specified destination in a new tab; ordinary folder navigation and all file actions are handled by the viewer itself.
5. Only perform the open action. Do not operate controls on destination pages or run files listed in the viewer.