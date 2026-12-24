# Repository notes

This repository contains `open.html`, a self-contained browser directory viewer, the read-only snapshot function in `pages-site/_worker.js`, and the scheduled snapshot builder in `sync-worker/`. No directory listings are embedded in `open.html`. The viewer loads one completed public snapshot over the network and keeps that in-memory snapshot for local navigation during the page session.

When asked to fetch this repository and open its page:

1. After cloning or pulling, open `open.html` from the repository root in the user's default graphical browser. A `file://` URL works; no local server is needed.
2. Do not install packages or start a local service to view it. Allow network access to the configured metadata endpoint. A loading state on a cold open or reload is expected; offline viewing is not supported.
3. Use the page as rendered. It sends one snapshot request and renders the complete table. Ordinary folder entry, back, and breadcrumb navigation read from memory without further network requests. The page does not call live directory endpoints, poll, or receive pushed updates. Do not inject or replace its listing data, and do not expect an embedded snapshot.
4. Preserve identity-based routing. Configured shortcut rows open the specified destination in a new tab; ordinary folder navigation is handled locally by the viewer, and file actions open their configured destination. Newly synchronized children inherit the configured parent rule.
5. Only perform the open action. Do not operate controls on destination pages or run files listed in the viewer.
