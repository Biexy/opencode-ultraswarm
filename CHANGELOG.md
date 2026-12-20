# Changelog

All notable changes to `opencode-ultraswarm` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.1] - 2026-12-20

### Fixed

- **Enforced coordinator direct-write guard (`src/index.ts`, `src/charter.ts`):** active coordinators calling file-edit tools via `execute.before` now fail closed (`coordinator cannot edit directly; spawn workers via swarm add (workspace:"inherit" if no git)`), while solo and stopped sessions remain unaffected. Tightened `COORDINATOR_CHARTER` and `WORKER_CHARTER` to forbid shell/script write bypasses (`bash`/`cat`/`python`) even on tiny or non-git tasks, mandate `depends_on` on synthesis/verify waves, and clarify `parked:true` / `STOP_TURN_NOW` / `unread=0` idle semantics.
- **Prevented self-interrupt swarm cascade (`src/runtime.ts`):** strike-3 `swarm_wait` spin-breaker interrupts now set a `15s` self-interrupt marker (`si`) before calling `session.interrupt(coord)` so `session.execution.interrupted` drains pending coordinator wakeups instead of pausing the whole swarm and firing `barrier_broken: interrupted` (guarded on active non-exhausted swarms; external Ctrl+C interrupts still pause as `interrupted`).
- **Fixed misleading `Pass since=N.` hint on `wait_for` parks (`src/runtime.ts`):** barrier waits (`wait_for`) no longer emit `Pass since=...`, and `parked: true` responses always return `"Parked; end turn (0 tools)."` for both coordinators and workers.
- **Silenced mid-turn parked deltas (`src/runtime.ts`, `src/charter.ts`):** `buildContextDelta()` returns `""` while a coordinator is parked (hoisted ahead of SQLite reads) or a waiting worker is still in-flight post-`swarm_wait`, and `upsertEphemeralDelta()` skips standalone `metadata.bigboyEphemeral` messages and `tool_result`/`bigboyEphemeral`-only turns to prevent fake mid-turn wakeups.
- **Closed failover & wakeup race conditions (`src/runtime.ts`):** cleared stale coordinator spin counters on wakeup (`wk()`), prevented `pM` + `w.dirty` double-wake from re-poisoning `dirty=1`, guarded `drC` wakeups against tripped provider circuit breakers, and preserved unmentioned `[blocker]` wakeups across spin re-parks (`c.m = false`).
- **Responsive narrow TUI sidebar (`src/tui.ts`, `dist/tui.js` `11,717 / 12,288 B`):** dynamically resolves sidebar width (`24–48` cols, default `37`), keeps right rails (`#N · wk/tot`, `int 0t ·`) pinned with `flexShrink: 0`, and truncates middle status/model text cleanly with zero clipping across `26–37` cols.

### Changed

- Bumped `gui/plugin.toml` and `package.json` to `0.5.1` (`dist/index.js` `183,236 B / 183,300 B` cap), and documented the one-time OpenCode Desktop `Settings → Plugins → UltraSwarm → Enable` approval step in `README.md`.

## [0.5.0] - 2026-12-19

### Added

- **Native OpenCode Desktop right-pane Swarm Board** (`gui/plugin.toml`, `contract = "1.15"`): registered via `ctx.AddPanel` (`408px`, beside Review / Terminal / Open file) with auto-open on active swarms, left-sidebar `[Board]` trigger, session-header and composer status pills, `session.panel` menu entry, and `/swarm-board` command. Built with `@opencode/ui` theme tokens (`0` custom hex), 2-line telemetry header, incident/barrier strip (`+Extend`, `Switch All…`), collapsible zero-narrator `Plan` strip, labeled text filter and `Roster` / `Leases` tabs, virtualized `500`-post timeline with humanized `barrier_broken` events and inline `[Expand]` spool RPC, and native `ui.code` diff drawers.
- **`32/128` DAG ready-queue and declarative recipes:** raised defaults/ceilings to `max_concurrent: 8` (`1..32`) and `max_total: 64` (`1..128`), added `depends_on` topological queuing (`state = "queued"` with zero upfront sessions or worktrees), `200ms` launch stagger, zero-narrator `swarm({ action: "plan" })`, lazy `docs/PLAYBOOK.md` `swarm({ action: "guide", topic? })` slicing, and one-command `/swarm --recipe` (`-r`) presets (`feature`, `review`, `redteam`, `bugfix`) plus custom `.opencode/swarms/<name>.json` recipes (`<= 16 KB`, `1..32` workers).
- **Tier 1B smooth fleet model switching (`/swarm model [name|all|@prefix] <model> [--force]`):** unified coordinator/worker/`@prefix`/bulk `all` switching with safe turn-end deferral for `working` workers (`(N deferred)`), queued variant/fallback reset, preservation of non-quota pause reasons, automatic unpause/revival for quota-paused swarms/workers, and Desktop `[Model…]` on all live workers plus `[Switch All…]`.
- **SQLite `v5`, checkpoints, and NTFS junctions:** `SCHEMA_VERSION = 5` with `.bak.v4` migration backup, `0`-write reopen on idle DBs, `idx_workers_sched` scheduler index, `DY_RE` caching for sharded queries, `worktree_link_paths` NTFS junction (Windows) / symlink (POSIX) linking for up to `16` ignored directories, non-mutating `salvageWorktree` WIP refs, and `/swarm respawn`.
- **New zero-LLM CLI commands & RPCs:** `/swarm board [N] [--worker <w>] [--since <seq>]`, `/swarm diff <worker> [--salvage]`, `/swarm respawn <name> [--model <model>]`, `/swarm doctor --prune`, `/swarm report [--json]` (`0600`), and `ultraswarm.v1.{board,diff,spool,control,doctor}` RPCs.
- **Cross-platform CI matrix:** `6/6` GitHub Actions matrix across Windows, macOS, and Linux (`Node 22.18.0` and `24`, running both Node and Bun test suites, strict `tsc --noEmit`, and `8`-file tarball verification).

### Changed

- **`37`-col TUI sidebar (`dist/tui.js`, `11,077 B / 12,288 B`):** added `◌` queued glyph, `q` queued count, `plan` progress (`2/3✓`), `>6` settled-worker fold, post-stop unmerged retention, `3ch` right rail, and WCAG AA dark/light contrast (`#1D5FD6` / `#945800` / `#C53B53`).
- **Lean bundle & packaging:** `dist/index.js` (`183,144 B / 183,300 B` cap, `--minify-identifiers` off), exact `8`-file release tarball including `docs/PLAYBOOK.md`, `0` runtime/dev dependencies.

### Fixed

- **Security & data safety:** blocked untrusted repo `.opencode/ultraswarm.json` `data_dir` overrides, replaced `in` key checks with `Object.hasOwn`, jailed custom recipes strictly to `.opencode/swarms/` with symlink/cycle/reserved-name rejection, fixed cross-session RPC fallbacks and blank `control("kill")` targets, guarded `doctor --prune` across repos and on DB open errors while preserving `wip-*-salvage` refs, added `isCaseInsensitiveFs`-gated `:(icase)` `ls-files` checks for staged dirs on Windows and case-insensitive macOS APFS, rejected Win32 verbatim/drive paths on POSIX, fixed Node `22.18` `sqlite3_bind_text` NUL sentinel truncation (`\x01scoped`), and respected mutated `HOME` in Bun on POSIX.
- **Scale & reliability:** eliminated `pumpScheduler` N+1 SQL reads (`1,155 -> 4`), lifted single-provider launch throttling to honor `max_concurrent`, refreshed active leases between queued launches, triggered immediate launch-failure DAG cascades, capped `@all` wakes at `max_concurrent`, added queued-only deadlock detection, and preserved literal `$$`/`$&` in recipe `{{task}}` substitutions.

### Removed

- Dropped standalone loopback Web UI (`node:http`, `./ui.js`, `dist/ui.js`, `/swarm ui`, and `ui_idle_ttl_ms` config output). Legacy `ui_idle_ttl_ms` keys remain silently ignored for config compatibility.

## [0.3.0] - 2026-12-17

### Added

- Zero-dependency OpenCode v2 multi-agent swarm plugin with shared SQLite message board, non-blocking `@mention` wakeups, atomic file-ownership leases, opt-in git worktree isolation, hardened merge gate, `37`-col TUI sidebar, and `/swarm` operator commands.

[0.5.1]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.3.0...v0.5.0
[0.3.0]: https://github.com/Biexy/opencode-ultraswarm/releases/tag/v0.3.0
