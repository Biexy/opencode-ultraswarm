# opencode-ultraswarm

[![CI](https://github.com/Biexy/opencode-ultraswarm/actions/workflows/ci.yml/badge.svg)](https://github.com/Biexy/opencode-ultraswarm/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Biexy/opencode-ultraswarm?label=release)](https://github.com/Biexy/opencode-ultraswarm/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Biexy/opencode-ultraswarm)](LICENSE)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)

A zero-dependency multi-agent swarm plugin (`v0.6.0`) for OpenCode v2 (`>=2.5.0`) and OpenCode Desktop (`v1.1.1+`).

It lets one coordinator spin up parallel worker agents that collaborate over a shared SQLite board, optionally isolate edits in git worktrees, avoid stepping on each other with file leases, and show up live in both the TUI sidebar and an OpenCode Desktop right-pane Board. No background server, no open ports, and no runtime dependencies.

![OpenCode Desktop Swarm Board (dark)](assets/desktop-board-dark.png)

<details><summary>OpenCode Desktop Swarm Board (light)</summary>

![OpenCode Desktop Swarm Board (light)](assets/desktop-board-light.png)

</details>

![OpenCode TUI sidebar (dark and light)](assets/tui-sidebar.png)

## Install

### Release Tarball (no build required)

Download and extract the `v0.6.0` release archive (checksums in `SHA256SUMS.txt` on the GitHub Release page):

**macOS / Linux:**

```bash
mkdir -p ~/.local/share/opencode-ultraswarm-plugin && curl -fsSL https://github.com/Biexy/opencode-ultraswarm/releases/download/v0.6.0/opencode-ultraswarm-0.6.0.tgz | tar -xz --strip-components=1 -C ~/.local/share/opencode-ultraswarm-plugin
```

**Windows (PowerShell):**

```powershell
$d = "$HOME\.local\share\opencode-ultraswarm-plugin"; mkdir -Force $d | Out-Null; curl.exe -fsSL https://github.com/Biexy/opencode-ultraswarm/releases/download/v0.6.0/opencode-ultraswarm-0.6.0.tgz -o "$d\pkg.tgz"; tar -xzf "$d\pkg.tgz" --strip-components=1 -C $d; rm "$d\pkg.tgz"
```

Then add the extracted folder to `"plugins"` in your `opencode.json` using a `file:///` URL (or ask OpenCode to add it for you):

```json
{
  "plugins": [
    "file:///path/to/opencode-ultraswarm-plugin"
  ]
}
```

Replace `/path/to/...` with your absolute path to `~/.local/share/opencode-ultraswarm-plugin` (use forward slashes on Windows, e.g. `file:///D:/tools/opencode-ultraswarm-plugin`). Remove any older `opencode-swarm` entry, then run `/swarm help` to confirm it loaded.

### CLI *(once published to npm)*

```bash
opencode plugin add opencode-ultraswarm
```

> **OpenCode Desktop (`v1.1.1+`):** Click **Enable** when prompted for **UltraSwarm** on first launch or GUI upgrade (or under **Settings → Plugins → UltraSwarm**). This grants local `server-write` access for the Swarm Board controls (no open ports, no external network).

> **Note:** OpenCode `v2.6.1` does not load raw `https://...tgz` URLs directly from `"plugins"` or `opencode plugin add`, and `github:Biexy/opencode-ultraswarm` skips building `dist/`. Use the extracted release tarball above or build from source.

## Quick Start (30 seconds)

Run any of these directly in OpenCode chat:

```text
/swarm refactor the auth middleware and update its tests
/swarm -r review check my latest changes for bugs and security issues
/swarm status
/swarm merge --all
/swarm stop
```

Solo sessions don't load any swarm tools or system prompt tokens until you actually start a swarm with `/swarm <task>`.

## What You Get

- **Three native views:**
  - **OpenCode Desktop Board (`gui/`):** Right-pane Swarm Board with auto-sizing, proportional roster/feed split, live diff viewer, virtualized message feed, and clear **Needs approval** alerts when a worker is waiting on a permission prompt.
  - **TUI Sidebar (`dist/tui.js`):** Compact `37`-col sidebar showing active/queued/paused workers, budget bar, plan progress, approval badges (`!1p`), and click-to-jump tabs.
  - **Zero-LLM CLI (`/swarm`):** Inspect status, board, diffs, checkpoints, merge branches, switch models, pause, resume, or run `/swarm doctor` with zero extra LLM turns.
- **Built-in `--recipe` (`-r`) workflows:**
  - `feature`: `arch` → `impl` (worktree) → `verify`
  - `review`: `correctness` + `security` → `synth`
  - `redteam`: `recon` → `exploit` → `harden`
  - `bugfix`: `repro` → `fix` (worktree) → `check`
  - Custom repo recipes can be dropped in `.opencode/swarms/<name>.json`.
- **Safe parallel edits:** Atomic file leases keep writers from colliding; git worktree workers are checked and merged cleanly (with dirty-worktree salvage and pre-merge checkpoints so nothing gets lost).
- **Resilient failover & approval handling:** Automatic model fallback on quota/rate-limit errors, offline recovery probe, 3-stage stall watchdog, and automatic watchdog pause whenever a worker is waiting on user approval or input.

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

## CLI Commands (`/swarm`)

| Command | Action |
|---|---|
| `/swarm [-r\|--recipe <name>] [--] <task>` | Start a swarm (optional built-in or `.opencode/swarms/<name>.json` recipe) |
| `/swarm status` | Roster, worker states, approvals needed, leases, barriers, and budget |
| `/swarm board [N] [--worker <w>] [--since <seq>]` | Print recent board posts (`N` `1..100`, default `20`; `-w` alias) |
| `/swarm diff <worker> [--salvage]` | Print git diff for a worker branch or salvage ref (`64 KB` cap) |
| `/swarm merge <name\|--all> [--ff\|--squash\|--check]` | Dry-run (`--check`) or merge one or all unmerged worktrees (`--squash` default) |
| `/swarm respawn <name> [--model <model>]` | Replace a dead worker adopting its branch, salvage ref, and leases |
| `/swarm kill <name\|all> [--force]` | Kill worker(s) and remove worktrees (`--force` salvages dirty trees) |
| `/swarm pause [name]` / `/swarm resume [name] [--extend]` | Pause or resume the swarm or a single worker |
| `/swarm steer <name> <msg>` | Send a direct operator message to a worker |
| `/swarm model [name\|all\|@prefix] <model> [--force]` | Switch coordinator, worker, `@prefix` pool, or all live workers |
| `/swarm models` | List available models, configured tiers, and active breaker TTLs |
| `/swarm checkpoint [save [label] \| list \| restore <id> [--force]]` | Save, list, or restore a checkpoint (alias `ckpt`) |
| `/swarm doctor [--prune]` | Zero-PII health check; `--prune` cleans orphan worktrees/locks |
| `/swarm report [--json]` | Write a `0600` zero-PII diagnostic report file |
| `/swarm stop [--force]` | Stop swarm and clean merged worktrees (`--force` drops all) |
| `/swarm help` | Print command summary |

## Configuration

Optional `ultraswarm.json` in your OpenCode config dir (`OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`), optionally overlaid by `<repo>/.opencode/ultraswarm.json`:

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

`data_dir` is global-only; repo budgets clamp via `Math.min`.

## Tools (`4`, `codemode: false`)

- **`swarm`** *(coordinator-only)*: `title`, `status`, `add` (single or `workers[]` DAG wave, `roleLabel`, `depends_on`, `leases`, `read_only`, `dry_run`, `adopt`), `kill`, `model`, `models`, `merge`, `plan`, `guide`, `stop`.
- **`board_post`**: post `text` (`<= 4 KB` inline, spooled up to `64 KB`, secret-redacted), `kind: "post" | "done" | "blocker"`, `reply_to`.
- **`board_read`**: read posts (`since`, `seqs`, `limit`, `kind`, `from`, `summary`, `full`, `status`), `16 KB` cap per call.
- **`swarm_wait`**: non-blocking park (`since`, `mentions_only`, `wait_for: "all" | string[]`); returns `{ parked: true }` at `0` tokens while waiting.

For detailed orchestration patterns and custom recipes, see [docs/PLAYBOOK.md](docs/PLAYBOOK.md).

<details><summary>Under the hood &amp; technical details</summary>

### Bundle & Runtime
- **Zero runtime or dev dependencies:** Uses `bun:sqlite` (fallback `node:sqlite` on Node `>=22.13`), `node:net`, `node:fs`, `node:crypto`, and `node:child_process`.
- **Lean `8`-file tarball:** `dist/index.js` (`<= 256 KB` cap, acyclic `8`-module `src/runtime/*`), `dist/tui.js` (`<= 12 KB` cap), `gui/` (`exports["./gui-experimental"]`, `contract = "1.15"`), `docs/PLAYBOOK.md`, `README.md`, `package.json`, `LICENSE`.
- **Standalone & companion-safe:** Registers `0` named agents, `0` skills, and `0` file-edit tools. Exposes `Symbol.for("opencode.ultraswarm.registry")` and `Symbol.for("opencode.swarm.policy")` (`isHalted`, `redact`, `canSpawn`, `onSpawn`) so co-resident plugins stay isolated and composable.

### Desktop, TUI & Scale Details
- **Desktop Board (`gui/init.js`):** Native `@opencode/ui` tokens (`0` custom hex), one-shot compact cold-open right panel sizing (`340–420px`), height-proportional `splitSize` with `grow: 1, minH: 0`, `rowKey`/`rowVersions`/signature-gated `ui.virtualList` with `atBottom` auto-scroll + `↓ N new` jump button, sanitized worker-slug keys, wrapped `ui.code` diff drawer (`32` lines + `[Full diff]`/`[Compact]` toggle to `120`), and per-window `clientId` with `4m` keepalive.
- **TUI Sidebar (`src/tui.ts`):** `24–48` cols (default `37`), reactive `onSizeChange`, WCAG AA dark/light contrast, `!1p` approval header badge, `pendingPrompt` pinned first (`rk = -1`, `◐`/`perm`/`ask`), live-row fold above `10` active/queued workers, `>6` settled-worker fold, `ses*`-only click/hover guard, and `128`-entry LRU pinning.
- **DAG Ready-Queue (`SCHEMA_VERSION = 6`):** `max_concurrent` `1..32`, `max_total` `1..128`, `tasks[]`/`n`/`wait_for[]` up to `64`, `leases[]` up to `128`. `pumpScheduler` drains `coordinator > dirty waiting > queued FIFO` with a `200ms` launch stagger.

### Failover, Worktrees, Storage & Coexistence
- **Failover & Watchdog:** `session.retry` hops across `fallback_models` on `402`/billing, `429`/`502`–`504`/`520`–`524`, and quota errors with breaker TTLs. Transport drops pause as `network_offline` with an unref'd `HEAD` probe (`5s → 15s → 30s`) that shifts clocks across downtime. The 3-stage watchdog escalates stuck workers (`steer → socket reset → paused:stalled + salvage`) and pauses automatically while `permission.asked` or `form.created` prompts are open.
- **Worktrees & Merge Gate:** Clean-base preflight, `merge-tree --write-tree` + 2-dot `diff-tree -r --raw -z` (blocks unleased paths, symlinks `120000`, submodules `160000`, and `.git*`), `commit-tree` + `merge --ff-only`, optional `worktree_link_paths` NTFS junctions/symlinks (up to `16` git-ignored dirs), and `GIT_INDEX_FILE` dirty-worktree salvage onto `refs/ultraswarm/ckpt/<swarmId>/wip-<worker>-salvage`.
- **SQLite `v6` & Locks:** Zero-write reopen on idle `v6` DBs, fail-closed `wal_checkpoint(TRUNCATE)` retry before `0600` `.bak.v5` backup, `WORKER_SELECT_COLS` excluding `queue_json`, `PRAGMA quick_check(1)` quarantine, kernel Named-Pipe/UDS locks, and base `HEAD` checkpoints (`16`/swarm with `protectId`).
- **Co-resident Plugins:** `onRetry` applies deny-wins on `network_offline`/`transient_rate_limit` while still allowing `hard_billing` failover hops, isolates HTTP `200` SSE `ECONNRESET` drops to the affected worker, locks `metadata.ultraswarm.role` strictly to `"worker" | "coordinator"`, and skips standalone ephemeral messages in `upsertEphemeralDelta()`.

</details>

## Build From Source & Contributing

Requires Bun `1.4+` to bundle (`dist/` is gitignored) and Node `>=22.13` or Bun `1.4+` at runtime:

```bash
git clone https://github.com/Biexy/opencode-ultraswarm.git
cd opencode-ultraswarm
npm run build
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) if you want to test changes locally or open a PR — feedback, bug reports, recipes, and UI/UX improvements are very welcome.

## License

[MIT](LICENSE)
