# 2026-12-01 PostgreSQL DBA Adventure — Phase 1

## Goal / acceptance criteria
- [x] Pure frontend, `index.html` deployable to GitHub Pages directly (no build, no dependencies)
- [x] Simulated Windows / Linux / psql terminals with persistent state (service, config, permissions, connections, logs)
- [x] Chapters 1–3 fully playable; ≥ 50 quests planned (37 playable + 59 planned)
- [x] NPC system, MSSQL bridge, risk confirmation, TEST/UAT/PROD, XP / levels / achievements, notes with Markdown export
- [x] Progress persists across reloads, with export / import / reset
- [x] Automated tests: command parsing, state changes, quest validation, dangerous operations, persistence

## Decisions
- Vue/Vite/xterm/Monaco/ECharts → **native ES modules + hand-written terminal/charts**. Reason: the user wants `index.html` usable as-is on GitHub Pages, with no build or CDN dependency.
- Simulation baseline: PostgreSQL 17.6, Ubuntu 24.04 (PGDG), Windows Server 2022 (EDB). Version paths are centralised in `js/engine/profiles.js`.

## Verification
- `npm test` → 27/27 pass
- Browser (agent-browser, 1440×900 and 390×844): all 14 views render with no runtime errors; quest 1-1 completes through the real UI with an S grade; the PROD red-risk dialog requires typing the hostname, and cancelling leaves the service running; no horizontal overflow at phone width

## Follow-ups (not done this phase)
- Chapter 5: per-session MVCC snapshots and lock waits (needs an executor redesign; transactions currently use a catalog copy)
- Chapter 4: CREATE INDEX (CONCURRENTLY), ALTER TABLE column changes, DDL lock assessment
- Chapter 7: EXPLAIN / planner simulation; Chapter 8: pg_dump / pg_basebackup / PITR
