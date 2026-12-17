import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SRC_DIR = path.join(ROOT, "src")
const OUT_FILE = path.join(ROOT, "dist", "index.js")
// v0.4.0 (#296/#300/#304/#307): 182,614 B measured (+8,614 B vs 174,000 cap; +686 B headroom; +9,300 B cap delta)
// Includes #token= redaction + ui-url.txt, tui/gui client liveness, worktree diffStats/barriers snapshot, & web cockpit UI.
const MAX_BUNDLE_BYTES = 183_300
const checkOnly = process.argv.includes("--check")

function listTsFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => path.join(dir, e.name))
    .sort()
}

function runCheck() {
  const tsc = spawnSync(process.platform === "win32" ? "tsc.cmd" : "tsc", ["--noEmit", "-p", path.join(ROOT, "tsconfig.json")], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  })
  if (!tsc.error) {
    if (tsc.status !== 0) {
      process.stderr.write((tsc.stdout || "") + (tsc.stderr || ""))
      process.exit(tsc.status || 1)
    }
    console.log("typecheck: tsc --noEmit OK")
    return
  }
  const files = listTsFiles(SRC_DIR)
  for (const file of files) {
    const raw = fs.readFileSync(file)
    if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
      throw new Error(`UTF-8 BOM found in ${path.relative(ROOT, file)}`)
    }
    const stripped = stripTypeScriptTypes(raw.toString("utf8"), { mode: "strip", sourceUrl: file })
    const res = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: stripped,
      encoding: "utf8",
    })
    if (res.status !== 0) {
      throw new Error(`Syntax error in ${path.relative(ROOT, file)}:\n${res.stderr}`)
    }
  }
  console.log(`typecheck: stripped+checked ${files.length} src/*.ts files OK (tsc not installed)`)
}

function runBuild() {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
  const args = [
    "build",
    path.join(SRC_DIR, "index.ts"),
    "--outfile",
    OUT_FILE,
    "--target=node",
    "--format=esm",
    "--minify-whitespace",
    "--minify-syntax",
    "--external=bun:sqlite",
    "--external=node:sqlite",
    "--external=node:*",
  ]
  const res = spawnSync(process.platform === "win32" ? "bun.exe" : "bun", args, {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  })
  if (res.error) throw new Error(`bun is required to build dist/index.js: ${res.error.message}`)
  if (res.status !== 0) {
    process.stderr.write((res.stdout || "") + (res.stderr || ""))
    process.exit(res.status || 1)
  }
  const buf = fs.readFileSync(OUT_FILE)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error("dist/index.js contains UTF-8 BOM")
  }
  if (buf.length > MAX_BUNDLE_BYTES) {
    throw new Error(`dist/index.js exceeds budget: ${buf.length} > ${MAX_BUNDLE_BYTES} bytes`)
  }
  console.log(`build: dist/index.js (${buf.length} bytes / ${MAX_BUNDLE_BYTES} budget) OK`)
}

if (checkOnly) runCheck()
else runBuild()
