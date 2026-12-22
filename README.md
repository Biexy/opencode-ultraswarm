# opencode-ultraswarm

[![CI](https://github.com/Biexy/opencode-ultraswarm/actions/workflows/ci.yml/badge.svg)](https://github.com/Biexy/opencode-ultraswarm/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Biexy/opencode-ultraswarm?label=release)](https://github.com/Biexy/opencode-ultraswarm/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Biexy/opencode-ultraswarm)](LICENSE)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)

Zero-dependency multi-agent swarm plugin (`v0.6.0`) for OpenCode v2 (`>=2.5.0`) and OpenCode Desktop (`v1.1.1+`).

Shared SQLite message board, `32/128` DAG ready-queue, Swarm Director wave spawning, one-command `--recipe` presets, atomic file leases, opt-in git worktrees with NTFS junction linking, self-healing failover & salvage, a responsive `37`-col TUI sidebar, and a native right-pane OpenCode Desktop Swarm Board. No background server, no open ports, no runtime dependencies.

![OpenCode Desktop Swarm Board (dark)](assets/desktop-board-dark.png)

<details><summary>OpenCode Desktop Swarm Board (light)</summary>

![OpenCode Desktop Swarm Board (light)](assets/desktop-board-light.png)

</details>

![OpenCode TUI sidebar (dark and light)](assets/tui-sidebar.png)

## Install

### Inside OpenCode (1 line, no npm required)

Paste into any OpenCode session:

```text
Add "https://github.com/Biexy/opencode-ultraswarm/releases/download/v0.6.0/opencode-ultraswarm-0.6.0.tgz" to the "plugins" array in my opencode.json without removing existing entries.
```

OpenCode `2.5+` extracts the release tarball with `ignoreScripts: true` and live-loads `exports["./server"]` (`dist/index.js`) and `exports["./tui"]` (`dist/tui.js`) with zero restarts and zero `cli.json` or `tui.json` edits. Verify the archive against `SHA256SUMS.txt` on the GitHub Release page.

### CLI *(once published to npm)*

```bash
opencode plugin add opencode-ultraswarm
```

### Manual `opencode.json`

```json
{
  "plugins": [
    "https://github.com/Biexy/opencode-ultraswarm/releases/download/v0.6.0/opencode-ultraswarm-0.6.0.tgz"
  ]
}
```

Remove any legacy `opencode-swarm` entry. Run `/swarm help` to confirm the plugin loaded.

> **OpenCode Desktop (`v1.1.1+`):** Click **Enable** on the **Enable plugin "UltraSwarm"?** prompt on first launch or GUI upgrade (or later via **Settings → Plugins → UltraSwarm → Enable**). This grants `server-write` for local `ultraswarm.v1` RPC controls (`0` open ports, `0` external network). `v0.6.0` batches the Desktop/TUI minor (`gui/` bumped `0.5.1` -> `0.6.0`), so existing Desktop users approve once; server/TUI-only patches keep `gui/` byte-identical.

> Avoid `github:Biexy/opencode-ultraswarm`: because `package.json` defines `scripts.build`, `pacote` skips building `dist/`. Use a pinned release `.tgz` or npm.

### From Source

Requires Bun `1.4+` to bundle (`dist/` is gitignored) and Node `>=22.13` or Bun `1.4+` at runtime:

```bash
git clone https://github.com/Biexy/opencode-ultraswarm.git
cd opencode-ultraswarm
npm run build
npm test
```

Point `"plugins"` at the built directory via `file:///path/to/opencode-ultraswarm` (forward slashes on Windows, e.g. `file:///C:/path/to/opencode-ultraswarm`).

## Three Native Surfaces

- **OpenCode Desktop right-pane Swarm Board (`gui/plugin.toml`, `contract = "1.15"`):**
  - Registers natively via `ctx.AddPanel` (`408px`, beside Review / Terminal / Open file) with auto-open on active swarms, a left-sidebar `[Board]` trigger, session-header and composer status pills, a `session.panel` menu item, and `/swarm-board`.
  - Uses native `@opencode/ui` theme tokens (`0` custom hex): 2-line telemetry header (`wk/tot w`, `roleLabel` on worker tabs, `Pause`/`Resume`, `Land N`, `Refresh` updating both snapshot and board), incident & barrier strip (`splitSize: 360`, `+Extend`, `Switch All…` on quota pauses), collapsible zero-narrator `Plan` strip, kind/worker/search filter bar, virtualized `500`-post board feed with humanized `barrier_broken` events and inline `[Expand]` spool RPC, and a `38%` bottom pane with `Roster` (`roleLabel` on Line 2, `Switch All…`, `Diff` via `ui.code` with specialty/model header, `Land`, `Model…` on all live workers, `Respawn`, `ses*`-gated jump `↗`, `>8` settled fold) and `Leases` tabs. Honest `0t` turns, `"outline-hexagonal-warning"` paused pill icon, and `"Server is read-only; controls disabled."` on `!Srv.CanWrite()`.
  - Per-window `clientId` with `4m` keepalive and `App.HostWindowCount() <= 1` `bye` guard so closing one Desktop window never drops others.
- **Responsive `37`-col TUI sidebar (`dist/tui.js`, `~11.9 KB` / `<= 12 KB` cap):**
  - Borderless `sidebar.content` slot (`0` height when idle, `0` SQLite handles; `24–48` cols, default `37`, reactive `onSizeChange` width) with WCAG AA dark and light contrast (`#1D5FD6` light accent, `>=5.1:1`), `4s` status toasts, `4`-cell hairline budget gauge, `plan` progress (`2/3✓`), queued count (`q`), `roleLabel` on `queued` rows (`mA0 >= 5`) and wide `W >= 44`, honest `0t` turn display (no working-state `+1`), `ses*`-only click and hover guard (no `queued:` HTTP `400` clicks), semantic pause tags (`bill`/`halt` red, `rl`/`net`/`rst`/`bud`/`turn`/`int`/`stl` amber), `3ch` right rail (`wt ` / `wt✓` / `  ·`), narrow `W=26` polish (`◐ int` / trimmed `·` budget clip), `>6` settled-worker fold, post-stop unmerged retention, and `128`-entry LRU pinning.
- **Zero-LLM CLI:** Every inspection and operator command runs imperatively with `0` LLM turns when a TUI or Desktop client is attached (compact `<=120`-char synthetic fallback when headless).

```text
▾ Swarm ● active     2/3✓ #42 · 2/9
  ← coord · Auth middleware
  ━━── 12/45m · 148k · 2u · 1b · 3q
  wait: api, parser +1
  ● api      cl-sonnet-4-5   4t wt 
  ◐ probe    gm-2.5-pro bill 5t   ·
  ○ tui      ds-v4.1-flash   2t wt✓
  ◌ verify   cl-haiku-4-5    0t   ·
  ▸ +5 settled (3 wt✓ · 2 end)
```

## `32/128` DAG Ready-Queue & Recipes

- **Scale ceilings (`SCHEMA_VERSION = 6`):** `max_concurrent` defaults to `8` (`1..32` active sessions), `max_total` defaults to `64` (`1..128` workers), `tasks[]` / `n` / `wait_for[]` up to `64`, `leases[]` up to `128`.
- **Topological `depends_on` & `queued` state:** Workers with unmet `depends_on` prerequisites or beyond `max_concurrent` persist in `state = "queued"` with zero upfront host sessions or worktrees. `pumpScheduler` drains in priority order `coordinator > dirty waiting > queued FIFO` with a `200ms` launch stagger and full `max_concurrent` honoring up to `32` concurrent workers.
- **Zero-narrator `plan`:** Declare threads via `swarm({ action: "plan", goal?, threads })`; status (`○` pending, `●` active, `!` blocked, `◐` unmerged, `✓` done) derives automatically on both TUI and Desktop at `0` narrator tokens.
- **One-command `--recipe` (`-r`) presets:**

| Preset | Topology (`depends_on` DAG) |
|---|---|
| `feature` | `arch` (read-only) -> `impl` (worktree, `.`) -> `verify` (read-only) |
| `review` | `correctness` (read-only) + `security` (read-only) -> `synth` (read-only) |
| `redteam` | `recon` (read-only) -> `exploit` (read-only) -> `harden` (read-only) |
| `bugfix` | `repro` (read-only) -> `fix` (worktree, `.`) -> `check` (read-only) |

Custom repo recipes load from `.opencode/swarms/<name>.json` (`<= 16 KB`, `1..32` workers, `name`/`description`/`title?`/`workers[]` with `name`, `brief`, `workspace?`, `leases?`, `dependsOn?`, `readOnly?`, `role?`, `roleLabel?`, `tier?`, `model?`). Self-referential or unknown dependencies fail fast before spawning; non-git directories auto-fall back `feature`/`bugfix` worktree steps to `workspace: "inherit"`.

## Self-Healing Failover, Checkpoints & Worktrees

- **Failover & offline recovery:** `session.retry` hops across `fallback_models` on `402`/billing, `429`/`502`–`504`/`520`–`524`, and quota errors with circuit-breaker TTLs. Transport/DNS/EOF drops pause as `network_offline` without poisoning breakers; a `$0` unref'd `HEAD` probe (`5s -> 15s -> 30s`) shifts swarm, lease, and barrier clocks across downtime or sleep and auto-resumes when reachable. A 3-stage self-healing watchdog escalates stuck workers (`resume: false` steer -> silent socket reset preserving barriers -> `360s` `paused:stalled` + salvage), resetting `nudge_count` only on real progress (`step.ended`, `execute.after`, revival) with a `5s` zombie guard.
- **Dirty-worktree salvage:** Before discarding a dirty worktree (`kill --force`, `session.deleted`, stall pause, orphan sweep), `salvageWorktree` commits tracked and untracked changes via a temporary `GIT_INDEX_FILE` onto `refs/ultraswarm/ckpt/<swarmId>/wip-<worker>-salvage` without mutating the worker index. Replace dead workers cleanly with `/swarm respawn <name>` or `base_ref`/`adopt`.
- **Hardened merge gate & NTFS junctions:** `mergeWorktree` requires a clean base (even in `check`), runs `merge-tree --write-tree` plus 2-dot `diff-tree -r --raw -z` (blocking unleased paths, symlinks `120000`, submodules `160000`, and `.git*`), and lands via `commit-tree` + `merge --ff-only` (never `reset --hard`). Opt-in `worktree_link_paths` links up to `16` git-ignored directories (e.g. `node_modules`, `.venv`) via NTFS junctions on Windows or symlinks on POSIX and unlinks them safely before removal.
- **SQLite `v6` & checkpoints:** Zero-write reopen on idle `v6` DBs, fail-closed `wal_checkpoint(TRUNCATE)` retry before `0600` `.bak.v5` migration backup, persisted `post_compact`/`role_label`/`queue_json` (`queue_json` excluded from public selects via `WORKER_SELECT_COLS`), `PRAGMA quick_check(1)` corruption quarantine, and kernel Named-Pipe/UDS locks (`0ms` crash release). Checkpoints pin base `HEAD` at `refs/ultraswarm/ckpt/<swarmId>/<id>` (capped at `16`/swarm with `protectId`), save fail-closed `pre_merge` and `pre_restore` snapshots, and guard restore against dirty trees, active workers, lease conflicts, and untracked collisions.

## CLI Commands (`/swarm`)

| Command | Action |
|---|---|
| `/swarm [-r\|--recipe <name>] [--] <task>` | Start a swarm (optional built-in or `.opencode/swarms/<name>.json` recipe; `--` escapes subcommand words) |
| `/swarm status` | Roster (incl. `roleLabel`), worker states, leases, open barriers, head seq, and budget |
| `/swarm board [N] [--worker <w>] [--since <seq>]` | Print humanized board posts (`N` `1..100`, default `20`; `-w` alias for `--worker`) |
| `/swarm diff <worker> [--salvage]` | Print git diff for a worker branch or its salvage ref (`64 KB` cap) |
| `/swarm merge <name\|--all> [--ff\|--squash\|--check]` | Inspect (`--check`) or land one or all unmerged worktrees in fail-closed topo-order (`--squash` default) |
| `/swarm respawn <name> [--model <model>]` | Spawn `<name>-N` adopting a dead worker's branch, salvage ref, and leases |
| `/swarm kill <name\|all> [--force]` | Kill worker(s), release leases, and remove worktrees (`--force` salvages dirty trees) |
| `/swarm pause [name]` | Pause the swarm or a single worker |
| `/swarm resume [name] [--extend]` | Resume paused/stopped workers (`--extend` lifts budget/turn caps and clears breakers) |
| `/swarm steer <name> <msg>` | Post an operator `@<name>` message (respects manual pauses) |
| `/swarm model [name\|all\|@prefix] <model> [--force]` | Switch coordinator, worker, `@prefix` pool, or `all` live workers (tier or `provider/id[:variant]`); defers `working` workers safely to turn end unless `--force`, and auto-revives quota-paused workers/swarms |
| `/swarm models` | List available host models, configured tiers, and tripped failover breaker TTLs |
| `/swarm checkpoint [save [label] \| list \| restore <id> [--force]]` | Save, list (default), or restore a checkpoint (alias `ckpt`) |
| `/swarm doctor [--prune]` | Zero-PII health report (SQLite, locks, worktrees, breakers, counters); `--prune` cleans orphans |
| `/swarm report [--json]` | Write a `0600` zero-PII diagnostic report file and print text or JSON |
| `/swarm stop [--force]` | Stop swarm, clean merged worktrees, and list kept unmerged ones (`--force` drops all) |
| `/swarm help` | Print command summary |

## Tools (`4`, `codemode: false`)

Solo sessions hide all 4 tools and add `0` system tokens until `/swarm <task>` activates. Active coordinators and workers load static KV-cache-safe plain-English charters from `docs/PLAYBOOK.md` (`## director-charter` / `## worker-charter`, inline fallback if missing, `0 B` bundle cost), with a KV-neutral Turn-0 repo snapshot + `## turn0` scoping note below the verbatim activation hint in the Turn-1 user prompt. Ephemeral deltas (`metadata.ultraswarmEphemeral`, stripped on compaction) show `|parked` when parked, place `Post-compaction:` ahead of `Roster:`, and return `""` with `0` SQL reads during parked turns.

- **`swarm`** *(coordinator-only)*: `title`, `status`, `add` (`workers[]` atomic DAG wave spawn or single `name`+`brief`, `roleLabel`, `tasks[]`/`n`, `shard_leases` incl. `read_only`, `depends_on`, `leases`/`read_leases`, auto `workspace` default — `inherit` for readers/lease-less/non-git, `worktree` for git writers, `<30c` writer stub floor, `base_ref`/`adopt`, `model`/`tier`/`variant`/`agent`, `dry_run`), `kill` (`name`/`all: true`), `model`, `models`, `merge` (`name`/`all: true`, default `"squash"`, fail-closed 2-pass topo-order), `plan`, `guide` (`topic?`), `stop`.
- **`board_post`**: post `text` (`<= 4 KB` inline, larger atomically spooled with SHA-256 up to `64 KB`; secret-redacted pre-SQLite), `kind: "post" | "done" | "blocker"`, `reply_to`.
- **`board_read`**: read posts (`since`, `seqs`, `limit`, `kind`, `from`, `summary`, `full`, `status`), `16 KB` cap per call (returns immediate `parked: true` nudge if already parked in-turn).
- **`swarm_wait`**: non-blocking park (`since`, `mentions_only`, `wait_for: "all" | string[]` up to `64`); returns `{ parked: true, waiting_on? }` at `0` tokens when waiting, with 3-strike spin-breaker parity for both coordinators and workers.

For Wave-0/1/2 orchestration, barrier discipline, approval boards, recovery, and custom recipe authoring, see [docs/PLAYBOOK.md](docs/PLAYBOOK.md) (packed in the release tarball for lazy `swarm({ action: "guide", topic? })` reads at `0 B` bundle cost).

## Key Properties

- **Zero runtime or dev dependencies:** Uses `bun:sqlite` (fallback `node:sqlite` on Node `>=22.13`), `node:net`, `node:fs`, `node:crypto`, and `node:child_process`.
- **Lean native bundle (`8`-file tarball):** `dist/index.js` (`~242 KB` / `<= 256 KB` cap, acyclic `8`-module `src/runtime/*`, `node:*` imports deduped `30 -> 8`, `--minify-identifiers` off), `dist/tui.js` (`~11.9 KB` / `<= 12 KB` cap), built on CI (exact bytes vary slightly by platform), and `gui/` (`exports["./gui-experimental"]`, `gui/plugin.toml` + `gui/init.js`).
- **Standalone & companion-safe:** Registers `0` named agents, `0` skills, and `0` file-edit tools; uses linked-sibling worker sessions and exposes `Symbol.for("opencode.ultraswarm.registry")` plus `Symbol.for("opencode.swarm.policy")` hooks (`isHalted`, `redact`, `canSpawn`, `onSpawn`).

## Co-resident Plugins

- **`oh-my-opencode-slim`:** `onRetry` applies deny-wins on `network_offline` and `transient_rate_limit` (while `hard_billing` still hops to healthy fallbacks when OpenCode defaults `retry: false`), shares a single attempt budget (`Math.max(rc + 1, ev.attempt)` with `RETRY_CONFLICT` diagnostics when `delay > 5s`), and isolates HTTP `200` stream `ECONNRESET` drops to the affected worker without pausing the swarm.
- **Policy/leash plugins (`Symbol.for("opencode.swarm.policy")`):** Locks `metadata.ultraswarm.role` strictly to `"worker" | "coordinator"` (`roleLabel` never overwrites it), exposes `isCoordinatorParked()` via `Symbol.for("opencode.ultraswarm.registry")`, skips standalone ephemeral messages in `upsertEphemeralDelta()`, and keeps `onRetry`/redaction hooks cleanly composed.

## Configuration

Optional `ultraswarm.json` in the first user config dir (`OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`), overlaid by `<repo>/.opencode/ultraswarm.json` (`12` keys; `data_dir` is global-only and repo budgets clamp via `Math.min`):

```json
{
  "data_dir": "~/.local/share/opencode-ultraswarm",
  "max_concurrent": 8,
  "max_total": 64,
  "max_turns_per_worker": 25,
  "default_workspace": "inherit",
  "lease_ttl_ms": 600000,
  "stall_nudge_ms": 180000,
  "worktree_link_paths": [],
  "budget": { "max_minutes": 45, "max_tokens": 2000000 },
  "tiers": {},
  "fallback_models": [],
  "redact_patterns": []
}
```
