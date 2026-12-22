# Changelog

All notable changes to `opencode-ultraswarm` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-20

### Added

- **Acyclic `8`-module `src/runtime/*` architecture:** decomposed `src/runtime.ts` into a thin facade plus `src/runtime/{types,db,failover,context,spawner,scheduler,merge,watchdog}.ts` (`0` circular imports, `8/8` independent Node/Bun ESM imports). Updated recursive `walkTsFiles` in `scripts/build.mjs` and bumped caps to `dist/index.js <= 256 KB` (`262,144 B`) and `coreNonWs <= 393,216 B` (keeping `dist/tui.js <= 12 KB` and `--minify-identifiers` off).
- **SQLite `SCHEMA_VERSION = 6` (`src/store.ts`, `src/runtime/db.ts`):** added `swarms.post_compact`, `workers.role_label`, and `workers.queue_json` (`queue_json` redacted, no `permissions`, `<= 64 KB`, prototype-key/path-jail validated, and excluded from public reads via `WORKER_SELECT_COLS`). Pre-migration `v5 -> v6` runs `PRAGMA wal_checkpoint(TRUNCATE)` with a `100ms` retry and fails closed (`DB_MIGRATE_ERR`) if busy before writing `0600` `.bak.v5`; idle `v6` reopens remain `0`-write.
- **Batched OpenCode Desktop & TUI `0.6.0` minor (`gui/plugin.toml`, `gui/init.js`, `src/tui.ts`):** surfaced sanitized `roleLabel` on Desktop Roster Line 2, worker-tab `teleBar`, and `[Diff]` headers (plus TUI `queued` rows `mA0 >= 5` and wide `W >= 44`); updated `Refresh` to reload both `snapshot` and `board`; labeled `teleBar` `wk/tot w`; switched paused pill icons to `"outline-hexagonal-warning"`; dropped `+1t` on `working` workers for honest `0t`; gated Desktop/TUI nav (and TUI hover) on `ses*` IDs; raised incident `splitSize` `320 -> 360`; and rendered `"Server is read-only; controls disabled."` on `!Srv.CanWrite()`.

### Fixed

- **Harness, restart & watchdog reliability (`src/runtime/*`, `src/charter.ts`, `src/tools.ts`, `src/index.ts`):**
  - Co-resident `onRetry` deny-wins ordering, shared attempt budget (`Math.max(rc + 1, ev.attempt)`, `RETRY_CONFLICT` on `delay > 5s`), and HTTP `200` stream `ECONNRESET` single-worker isolation.
  - `isParkedTurn(sid)` wired into `swarm({ action: "status" })` and `board_read({ status: true })` (appends `{ parked: true, hint }` at `0` schema bytes).
  - Transactional `rollbackWorker()` in `workers[]` Pass-2 rollback (cleanup-verified `BEGIN IMMEDIATE` `DELETE`, zero salvage/`"killed"` posts, enabling same-slug retries on try 1).
  - `packDelta(..., 600)` UTF-8-safe ordering (`Header -> Post-compaction -> Recovered -> Barriers -> Unmerged -> Roster`) with persistent `post_compact` surviving restarts and consumed only when included.
  - Single-row `queue_json` rehydration on `qp` miss (`switchModel` syncs `queue_json`, `stopSwarm` clears it; corrupt specs fail closed to `paused:restarted`).
  - Peek-then-delete `streamReset` after `sendSessionText` succeeds, `stage2ResetAt`/`stage2Gen` `<45s` `INTERRUPT_TIMEOUT` fallback absorbing delayed `I1`s, `5s` zombie guard scoped to `ultraswarmInternal`/`pendingAutoResume < 30s`, and negative `PLAYBOOK.md` cache with `resetPlaybookCache()`.
- **Redactor accuracy & safety (`src/security.ts`):** fixed `[REDACTED]]` double-bracket bug via exact `SL` boundary matching (handling `[REDACTED]sk_live_...` and `[REDACTED_FAKE]` as single `[REDACTED]`), and exempted colon-only, unquoted, case-sensitive TS primitive/union/generic type annotations in diff redaction while still redacting quoted, assigned, and secret-prefixed tokens (`< 25 ms` on `60 KB` diff).

## [0.5.3] - 2026-12-20

### Changed

- **Shared `node:*` builtins & helper dedup (`src/security.ts` + callers):** consolidated shared `node:*` imports (`30 -> 8`) and exported `GIT_RO_ENV`, `realpathNative`, `renameRetry` (`Atomics.wait`), and `sliceUtf8` across `board`, `worktree`, `config`, `store`, `charter`, `registry`, `runtime`, and `index`, bringing `dist/index.js` to `~191.6 KB` (`192 KB` cap, `299 B` headroom; `gui/` byte-identical at `0.5.1`).
- **Honest `0t` TUI turn display (`src/tui.ts`):** removed the `+1` offset on `working` workers so `0`-step/stuck workers accurately show `0t` (`dist/tui.js` `~11.8 KB` / `12 KB` cap).

### Fixed

- **3-stage self-healing watchdog & `5s` zombie guard (`src/runtime.ts`, `src/index.ts`):** Stage 1 sends a `resume: false` steer nudge (`nudge_count = 1`); Stage 2 (`min(d0, 90s)`) executes a silent active socket reset (`si` marker, `state = "waiting", dirty = 1`, `wait_since` advanced so Turn-1 briefs are never re-sent, wakes with `"stream reset; continue or post [blocker]"` even on empty unread boards, barrier/`depends_on` preserved, `0` `barrier_broken`); Stage 3 (`min(d0, 90s)`) pauses fail-closed (`paused:stalled` + salvage). `nudge_count = 0` now resets only on real progress (`step.ended`, `execute.after -> noteActivity` while `working`, or revival) instead of `execution.started`, and `execution.started` rejects delayed zombie starts outside `<5s` after `interrupted`/`stalled`.
- **Eliminated `queued:` click HTTP `400` spam (`src/index.ts`, `src/tui.ts`):** `mR` strips `queued:` sentinel IDs to `""` (fixing both TUI and OpenCode Desktop with `0` `gui/` edits), and `src/tui.ts` gates `onMouseUp` navigation on `sessionId.startsWith("ses")`.
- **Shard bounds & prototype-pollution hardening (`src/index.ts`, `src/tools.ts`):** validates integer `n` in `1..64` and `tasks.length <= 64` before `exS` shard expansion (blocking `n: 250000` / non-int / `tasks > 64` DoS in `O(1)`), and enforces `Object.hasOwn` plus explicit `__proto__`/`constructor`/`prototype` rejection in `vI` and `normA` (top-level and inside `workers[]`).

## [0.5.2] - 2026-12-20 — Swarm Director

### Added

- **Externalized plain-English charters (`docs/PLAYBOOK.md`, `src/charter.ts`, `0 B` bundle cost):** added `## director-charter`, `## worker-charter`, and `## turn0` sections loaded lazily and cached via `import.meta.url` (with inline `CC`/`WC` fallback, verbatim `CAH`, and `<=8000c`/`<=3200c` loader caps).
- **Turn-0 repo snapshot & `## turn0` scoping (`src/index.ts`, `src/commands.ts`):** Turn-1 activation appends a compact 1-line `Repo:` snapshot (`git`, `branch`, `dirty`, `default_ws`, `top[<=12]`) plus `## turn0` below verbatim `CAH` in the user prompt (never in `event.system`, preserving KV-cache prefix and `0` `setup()` cost).
- **Specialist `roleLabel` (`src/types.ts`, `src/runtime.ts`, `src/commands.ts`, `src/rpc.ts`):** optional `roleLabel` (with `role`/`role_label` synonym normalization) rendered in worker brief headers, `Mode: read-only (${roleLabel})`, and `/swarm status` while keeping `SCHEMA_VERSION = 5` and locking `metadata.ultraswarm.role` to `"worker"|"coordinator"`.
- **Atomic `workers[]` wave spawning & zero-plumbing ergos (`src/tools.ts`, `src/index.ts`, `src/runtime.ts`):** one-call `swarm({ action: "add", workers })` DAG launch with 1-pass validation, base+shard topo-sort, serialized same-file `depends_on` support, and rollback; auto `workspace` default (`inherit` for `read_only`/lease-less/non-git, `worktree` for git writers); `read_only` `shard_leases`; `<30c` non-`read_only` non-`tasks[]` writer stub floor; `wait_for: "all"` (with `waiting_on`); `merge({ name: "all" } | { all: true })` default `"squash"` fail-closed 2-pass topo-order; `kill({ name: "all" } | { all: true })`; and non-git `-r feature|bugfix` `inherit` auto-fallback (without mutating `BUILTIN_RECIPES`).
- **Build-injected version `PV` (`scripts/build.mjs`, `src/registry.ts`):** injects `__USW_VER__` via Bun two-arg `--define` so `/swarm doctor` always matches `package.json` (`0.5.2`).

### Changed

- **Bundle caps & frozen `gui/`:** raised `MAX_INDEX_BYTES` to `196,608` (`192 KB`; `dist/index.js` `~192 KB`, `dist/tui.js` `~11.8 KB` / `12 KB` cap, built on CI; exact bytes vary slightly by platform) and `MAX_SRC_NON_WS_BYTES` to `262,144` (`256 KB`). Kept `gui/plugin.toml` and `gui/init.js` byte-identical at `0.5.1` to preserve OpenCode Desktop `plugin_trust` with zero re-approval popups.
- **Tool schema & self-healing hints (`src/tools.ts`, `src/runtime.ts`, `src/index.ts`):** canonical `roleLabel` with pre-validation synonym normalization (keeping `additionalProperties: false`), `a.name || a.agent` fallback on `kill`/`merge`/`model`, `@`/lowercase slug normalization, `queued:` returned on `add`, and crisp next-step error/barrier hints.
- **Responsive narrow TUI polishes (`src/tui.ts`):** `onSizeChange` reads numeric `e?.width`, narrow `W=26` headers prefer `◐ int` over `◐ p…`, and budget rows strip trailing ` ·` before `…`.

### Fixed

- **Park, spin-breaker & failover edge cases (`src/runtime.ts`, `src/charter.ts`, `src/registry.ts`):** added worker 3-strike `swarm_wait` spin-breaker parity, immediate `parked: true` nudge on same-turn `board_read`/`status`, `dl(cw, id); cPk(id)` on mid-turn unpark, `read_only` Wave-2 verifier unblock for satisfied `depends_on` upstream write leases, mixed-queued `wait_for: "all"` `after_seq` fix, `|parked` delta tag, `Post-compaction:` ahead of `Roster:`, `canInjectDelta` gating (no consumed `cm`/`rec` on skipped non-user tails), `#629` `R4`/`R6` deferred-switch failover + `dl(si)` in `ps()`, filtered `*_OK` entries (e.g. `SALVAGE_OK`) out of `last_errors`, and removed duplicate `execution.succeeded` `onTurnEnd`.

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

[0.6.0]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.5.3...v0.6.0
[0.5.3]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Biexy/opencode-ultraswarm/compare/v0.3.0...v0.5.0
[0.3.0]: https://github.com/Biexy/opencode-ultraswarm/releases/tag/v0.3.0
