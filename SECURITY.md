# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.5.x` | Yes |
| `< 0.5.0` | No |

## Reporting a Vulnerability

Do **not** open a public issue for security vulnerabilities.

Report vulnerabilities privately using [GitHub Security Advisories](https://github.com/Biexy/opencode-ultraswarm/security/advisories/new). Include:

- Affected version and commit/tag
- Environment (OpenCode CLI/Desktop version, Node or Bun version, OS)
- Minimal reproduction steps and expected vs actual behavior

You can expect an acknowledgment via the advisory thread as soon as the report is reviewed. Please allow time for a fix and release tarball before public disclosure.

## Security Boundaries

- **Zero runtime dependencies and zero open ports:** `opencode-ultraswarm` ships no background HTTP server and listens on no TCP ports; active swarms use kernel-scoped Named-Pipe (Windows) or Unix-domain socket (POSIX) instance locks.
- **Pre-SQLite secret redaction:** Board posts are redacted via built-in patterns, user-configured `redact_patterns`, and optional companion `POLICY_SYMBOL.redact` hooks before persisting to SQLite or spool files (`0600` on POSIX, ACL-restricted on Windows).
- **Fail-closed merge and lease gates:** `tool.hook("execute.before")` canonicalizes write targets and fails closed when no target path can be verified; `worktree` merges re-verify every changed path via 2-dot `git diff-tree`, blocking unleased edits, symlinks, submodules, and `.git*` modifications.
- **Path jails and repo isolation:** Custom recipes are jailed strictly inside `<repo>/.opencode/swarms/` with symlink/junction rejection; untrusted repo `.opencode/ultraswarm.json` files cannot override global `data_dir` and budget caps clamp via `Math.min` against global limits.
- **No external shell bypass guarantee:** Shell-execution tools bypass file-edit tool hooks; treat worker briefs and `worktree` isolation boundaries accordingly.
