# Offline Reading Progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reopen a book at its last displayed page after leaving the reader offline.

**Architecture:** Keep the existing relocation saves. Add a synchronous checkpoint that reads the live epub.js location before shelf exit, when the document becomes hidden, and on `pagehide`; restoration and WebDAV merge remain unchanged.

**Tech Stack:** Vue, epub.js, localStorage, Bun, Chromium.

**Spec:** [离线阅读退出时保存进度](../specs/2026-12-05-offline-reading-progress-design.md)

## Global Constraints

- No dependence on WebDAV, storage format change, or new runtime dependency.
- Checkpoint the displayed page, not a pending navigation target. Do not replace a valid record with an absent location.

## Review Focus

- A page has rendered but the queued relocation callback has not run: all three exit paths checkpoint the live CFI.
- A book is still loading or rendering failed: the existing progress remains unchanged.
- Background and pagehide occur in succession: an unchanged position does not advance the sync timestamp.
- A reader has closed: an exit event on the shelf cannot write a stale position.
- Reopening after exit restores the stored CFI, not just the percentage.
- Sync updates storage while the reader stays on the same page: exit preserves the newer synced position.
- An iframe has been laid out but not revealed: exit preserves the last saved visible page.

### Task 1: Checkpoint live reading position at exit

**Files:** Modify `src/components/ReaderView.vue` and `src/App.vue`. Add browser coverage under `tests/` using the existing `tests/browser.html` fixture.

**Interfaces:** ReaderView exposes synchronous `checkpointProgress(): void`. App invokes it before clearing the current book or attempting a cloud flush, on document hidden, and on window pagehide.

- [x] Add browser regression coverage. Open the sample EPUB, block epub.js's deferred relocation callback, confirm the view moved, and verify the saved CFI is unchanged until triggering the exit path. Assert the saved CFI changes and reopening restores the same displayed page. Cover hidden, pagehide, and return to shelf, plus unchanged timestamps on duplicate checkpoints, preservation during load, and no stale save after closing.
- [x] Run the regression on the existing code. Confirm the book has moved, but the saved CFI remains the previous CFI after the exit event.
- [x] Implement `checkpointProgress(): void` using `rendition.currentLocation()` and the existing `saveProgress` path. Skip loading or invalid views, and skip a write if the stored CFI and percentage already match. Register and clean up the app-level event handler.
- [x] Re-run `node tests/browser-reading-progress.mjs http://127.0.0.1:4177` (with Vite running on port 4177), `npm exec --yes --package=bun -- bun test`, `npm run build`, and `git diff --check`.
- [x] Verify the browser regression fails without the guards for unchanged reader state and hidden frames, and passes with them.
