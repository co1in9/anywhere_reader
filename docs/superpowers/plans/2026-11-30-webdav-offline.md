# WebDAV Offline Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Detect WebDAV availability at launch and offer manual recovery.

**Architecture:** A connection state controller guards both progress uploads and full sync in App.vue. Both views show the shared connection state.

**Tech Stack:** Vue, Bun, Vite.

**Spec:** `docs/superpowers/specs/2026-11-30-webdav-offline-design.md`

## Constraints and review focus

No polling or online-event retry. Keep local progress and preferences intact. Check missing config, pending checks, repeat clicks, failed retries, and stale responses after settings changes.

## Task: Connection state and app integration

- [x] Add `tests/webdav-connection.test.js` coverage for unconfigured, checking, failed/manual recovery, duplicate recovery, and replaced configuration.
- [x] Run `bun test tests/webdav-connection.test.js`; expect missing controller.
- [x] Implement `createWebDAVConnection(state, testConnection)` in `src/reader/webdav-connection.js` with `configure(config)` and `recover()`, returning whether a current probe succeeded.
- [x] Gate sync in `src/App.vue` on `connection.status === 'online'`, and surface recovery in `LibraryView.vue` and `ReaderView.vue`.
- [x] Run `bun test`, `bun run build`, and `git diff --check` before committing.

Review ruling: Disable saving WebDAV settings during an active sync so no old-server sync overlaps a configuration change. The user can save as soon as that sync ends.
