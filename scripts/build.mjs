import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SRC_DIR = path.join(ROOT, "src")
const GUI_INIT_FILE = path.join(ROOT, "gui", "init.js")
const PLAYBOOK_FILE = path.join(ROOT, "docs", "PLAYBOOK.md")
const DIST_DIR = path.join(ROOT, "dist")
const OUT_INDEX = path.join(DIST_DIR, "index.js")
const OUT_TUI = path.join(DIST_DIR, "tui.js")

const MAX_INDEX_BYTES = 262_144
const TARGET_V050_INDEX_BYTES = 180_000
const MAX_TUI_BYTES = 12_288
const MAX_SRC_NON_WS_BYTES = 393_216

const BUN_BIN = process.platform === "win32" ? "bun.exe" : "bun"
const TSC_BIN = process.platform === "win32" ? "tsc.cmd" : "tsc"
const checkOnly = process.argv.includes("--check")
const tuiOnly = process.argv.includes("--tui-only")

function assertNoBom(buf, label) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`UTF-8 BOM found in ${label}`)
  }
}

function assertLfOnly(buf, label) {
  assertNoBom(buf, label)
  if (buf.includes(0x0d)) {
    throw new Error(`CRLF found in ${label}`)
  }
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walkTsFiles(full, out)
    else if (e.isFile() && e.name.endsWith(".ts")) out.push(full)
  }
  return out.sort()
}

function runBun(args, label) {
  const res = spawnSync(BUN_BIN, args, {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
    windowsHide: true,
  })
  if (res.error) throw new Error(`bun is required for ${label}: ${res.error.message}`)
  if (res.status !== 0) {
    process.stderr.write((res.stdout || "") + (res.stderr || ""))
    process.exit(res.status || 1)
  }
  return res.stdout || ""
}

function checkGuiInit() {
  if (!fs.existsSync(GUI_INIT_FILE)) return
  assertLfOnly(fs.readFileSync(GUI_INIT_FILE), "gui/init.js")
  const res = spawnSync(process.execPath, ["--check", GUI_INIT_FILE], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
    windowsHide: true,
  })
  if (res.status !== 0) {
    throw new Error(`Syntax error in gui/init.js:\n${res.stderr || res.stdout}`)
  }
  console.log("check: gui/init.js syntax OK")
}

function checkPlaybook() {
  if (!fs.existsSync(PLAYBOOK_FILE)) {
    throw new Error("docs/PLAYBOOK.md is missing")
  }
  const buf = fs.readFileSync(PLAYBOOK_FILE)
  assertLfOnly(buf, "docs/PLAYBOOK.md")
  if (buf.toString("utf8").trim().length === 0) {
    throw new Error("docs/PLAYBOOK.md is empty")
  }
  console.log(`check: docs/PLAYBOOK.md (${buf.length} bytes, LF-only, 0 BOM) OK`)
}

function checkSrcHygiene(files) {
  let coreNonWs = 0
  for (const file of files) {
    const rel = path.relative(ROOT, file)
    const raw = fs.readFileSync(file)
    assertLfOnly(raw, rel)
    coreNonWs += Buffer.byteLength(raw.toString("utf8").replace(/\s+/g, ""), "utf8")
  }
  if (coreNonWs > MAX_SRC_NON_WS_BYTES) {
    throw new Error(`core src/**/*.ts non-ws ${coreNonWs}B exceeds ${MAX_SRC_NON_WS_BYTES}B budget`)
  }
  return coreNonWs
}

function runCheck() {
  checkGuiInit()
  checkPlaybook()
  const files = walkTsFiles(SRC_DIR)
  const coreNonWs = checkSrcHygiene(files)
  const tsc = spawnSync(TSC_BIN, ["--noEmit", "-p", path.join(ROOT, "tsconfig.json")], {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
    windowsHide: true,
  })
  if (!tsc.error) {
    if (tsc.status !== 0) {
      process.stderr.write((tsc.stdout || "") + (tsc.stderr || ""))
      process.exit(tsc.status || 1)
    }
    console.log(`typecheck: tsc --noEmit OK (core nonWs=${coreNonWs}B / ${MAX_SRC_NON_WS_BYTES}B)`)
    return
  }
  const stripped = files.map((file) => {
    const text = fs.readFileSync(file, "utf8")
    return { rel: path.relative(ROOT, file), code: stripTypeScriptTypes(text, { mode: "strip", sourceUrl: file }) }
  })
  const bunCheck = spawnSync(
    BUN_BIN,
    [
      "-e",
      "const items=JSON.parse(await Bun.stdin.text());const tr=new Bun.Transpiler({loader:'js'});for(const it of items){try{tr.transformSync(it.code)}catch(e){console.error(it.rel+': '+(e?.message||e));process.exit(1)}}",
    ],
    { cwd: ROOT, input: JSON.stringify(stripped), stdio: "pipe", encoding: "utf8", windowsHide: true },
  )
  if (!bunCheck.error) {
    if (bunCheck.status !== 0) {
      throw new Error(`Syntax error in src/*.ts:\n${bunCheck.stderr || bunCheck.stdout}`)
    }
    console.log(`typecheck: stripped+checked ${files.length} src/*.ts via Bun.Transpiler OK (core nonWs=${coreNonWs}B / ${MAX_SRC_NON_WS_BYTES}B)`)
    return
  }
  for (const item of stripped) {
    const res = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: item.code,
      encoding: "utf8",
      windowsHide: true,
    })
    if (res.status !== 0) {
      throw new Error(`Syntax error in ${item.rel}:\n${res.stderr}`)
    }
  }
  console.log(`typecheck: stripped+checked ${files.length} src/*.ts files OK (tsc not installed; core nonWs=${coreNonWs}B / ${MAX_SRC_NON_WS_BYTES}B)`)
}

function buildIndex() {
  fs.mkdirSync(DIST_DIR, { recursive: true })
  const pkgVer = String(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version || "")
  if (!pkgVer) throw new Error("package.json version is missing")
  runBun(
    [
      "build",
      path.join(SRC_DIR, "index.ts"),
      "--outfile",
      OUT_INDEX,
      "--target=node",
      "--format=esm",
      "--minify-whitespace",
      "--minify-syntax",
      "--define",
      `__USW_VER__=${JSON.stringify(pkgVer)}`,
      "--external=bun:sqlite",
      "--external=node:sqlite",
      "--external=node:*",
    ],
    "dist/index.js",
  )
  const buf = fs.readFileSync(OUT_INDEX)
  assertNoBom(buf, "dist/index.js")
  if (buf.length > MAX_INDEX_BYTES) {
    throw new Error(`dist/index.js exceeds budget: ${buf.length} > ${MAX_INDEX_BYTES} bytes`)
  }
  const txt = buf.toString("utf8")
  if (txt.includes("node:http")) throw new Error("dist/index.js must not import or reference node:http")
  if (txt.includes("./ui.js")) throw new Error("dist/index.js must not reference ./ui.js")
  if (txt.includes("__USW_VER__")) throw new Error("dist/index.js must not contain unresolved __USW_VER__")
  const note = `v0.6.0 cap 256 KB; ref target <= 180,000 B${buf.length > TARGET_V050_INDEX_BYTES ? " (over ref)" : ""}`
  console.log(`build: dist/index.js (${buf.length} bytes / ${MAX_INDEX_BYTES} hard cap; ${note}; 0 node:http, 0 ./ui.js) OK`)
}

function buildTui() {
  fs.mkdirSync(DIST_DIR, { recursive: true })
  runBun(
    [
      "build",
      path.join(SRC_DIR, "tui.ts"),
      "--outfile",
      OUT_TUI,
      "--target=node",
      "--format=esm",
      "--minify-whitespace",
      "--minify-syntax",
      "--external=@opentui/core",
      "--external=@opentui/solid",
      "--external=solid-js",
    ],
    "dist/tui.js",
  )
  const raw = fs.readFileSync(OUT_TUI, "utf8").replace(/\r\n?/g, "\n").replace(/\bfrom(["'])/g, "from $1")
  fs.writeFileSync(OUT_TUI, raw, "utf8")
  const buf = fs.readFileSync(OUT_TUI)
  assertNoBom(buf, "dist/tui.js")
  if (buf.length === 0 || buf.length > MAX_TUI_BYTES) {
    throw new Error(`dist/tui.js exceeds budget: ${buf.length} > ${MAX_TUI_BYTES} bytes`)
  }
  console.log(`build: dist/tui.js (${buf.length} bytes / ${MAX_TUI_BYTES} budget) OK`)
}

function runBuild() {
  if (tuiOnly) {
    buildTui()
    return
  }
  buildIndex()
  buildTui()
}

if (checkOnly) runCheck()
else runBuild()
