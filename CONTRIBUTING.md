# Contributing

Thanks for checking out `opencode-ultraswarm`! Bug reports, UX fixes, custom recipes, and cross-platform improvements are all welcome.

## Prerequisites

- **Bun `1.4+`** (used to bundle `src/` into `dist/`)
- **Node `>=22.13`** or **Bun `1.4+`** (runtime and tests)
- **Git** (worktree and merge tests)

Zero `npm install` needed — this repo has `0` runtime and `0` dev dependencies.

## Local Setup

```bash
git clone https://github.com/Biexy/opencode-ultraswarm.git
cd opencode-ultraswarm
npm run build
npm test
bun test tests/
```

To try your local build in OpenCode, add it to the `"plugins"` array in `opencode.json` using a `file://` URL (forward slashes on Windows):

```json
{
  "plugins": [
    "file:///path/to/opencode-ultraswarm"
  ]
}
```

## Good Things to Help With

- Desktop Swarm Board & TUI sidebar polish (`gui/init.js`, `src/tui.ts`)
- Built-in or example `--recipe` workflows
- macOS / Linux / Windows edge cases (worktrees, junctions, terminal widths)
- Docs, tests, and real-world bug reports

## Before Opening a PR

- Run `npm run build` and `node scripts/build.mjs --check`
- Keep `dist/index.js <= 256 KB` and `dist/tui.js <= 12 KB`
- Keep files LF-only (`\n`) with no BOM and zero external dependencies
- Make sure both `npm test` and `bun test tests/` pass
