# PostgreSQL DBA Adventure

A PostgreSQL DBA training game for engineers moving from MSSQL. You get tasks from NPCs, type real commands into simulated Windows PowerShell, Linux Bash and psql terminals, and are scored on what you did and how safely you did it.

> ⚠️ Everything runs in a **browser-based simulator**. It does not touch your computer, any real shell, or any real database.

## Deploying (GitHub Pages, frontend only)

- No build step, no dependencies. `index.html` is the entry point, and everything is native ES modules.
- GitHub repo → Settings → Pages → Source: `Deploy from a branch`, Branch: `main` / `(root)`.
- Running locally: ES modules can't load over `file://`, so use any static server:
  ```
  python -m http.server 8080     # or: npx http-server -p 8080
  ```
  Then open http://localhost:8080

## Testing

```
npm test        # Node 20+ built-in test runner, no packages to install
```

Covers: command parsing, permissions, service state changes, reload vs restart, pg_hba authentication, risk classification, quest validation and scoring, save / export / import / reset, and incidents.

## Architecture

```
index.html
css/style.css                  Catppuccin Mocha theme
js/engine/                     Simulation engine (pure logic, no DOM, testable in Node)
  profiles.js                  OS / PostgreSQL version paths (PG 17 baseline; add 18 here later)
  world.js                     Six servers (TEST/UAT/PROD × Linux/Windows): service, config, connections, AP apps, logs
  fs.js                        Virtual filesystem (Linux POSIX permissions, case-insensitive Windows paths)
  auth.js                      pg_hba.conf / pg_ident.conf parsing and matching
  params.js                    GUC catalog (context, units, validation)
  sql/                         SQL lexer / parser / executor (catalog, privileges, system views)
  psql.js                      psql client (meta-commands, prompts, connection errors)
  shell/linux.js, windows.js   Ubuntu 24.04 Bash and Windows Server PowerShell
  risk.js                      Command risk levels (green / blue / yellow / red)
  index.js                     Engine / TermSession entry points
js/game/
  quest-engine.js              Objective checks (semantic events + world state) and scoring
  game.js                      XP, levels, achievements, notes, failure log, persistence
  content/                     NPCs, MSSQL bridge, chapters 1–3 quests, daily challenges, incidents, cheat sheet
js/ui/                         Views (dashboard, map, workbench, dual view, monitoring, explorer, architecture diagram…)
tests/                         node:test
```

### Design principles
- **Quests are validated by semantic events, not keyword matching**: the engine emits events like `service.stopped`, `sql{stmt, relations, grant…}` and `fs.chmod` after actually executing a command. Quests check those events together with live world state (service running, role privileges, AP connectivity).
- **Unsupported commands are never faked**: they print `[模擬器] 尚未支援…` and change nothing.
- **Persistent state**: progress and the full state of all six servers live in localStorage, with JSON export / import / reset.

## Scope

| Area | Status |
|---|---|
| Chapters 1–3 (37 quests, 2 bosses) | Fully playable |
| Daily challenges (6), random incidents (3) | Playable |
| Chapters 4–11 (59 planned quests) | Shown as 開發中 (in development) |

Known simplifications: MVCC isolation and lock waits between concurrent sessions (chapter 5); large tables only store sample rows; the pgAdmin GUI isn't simulated (Database Explorer stands in for it).
