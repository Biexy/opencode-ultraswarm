import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SRC_DIR = path.join(ROOT, "src")
const UI_SRC_DIR = path.join(ROOT, "scripts", "ui-src")
const UI_ASSETS_FILE = path.join(SRC_DIR, "ui-assets.ts")
const GUI_INIT_FILE = path.join(ROOT, "gui", "init.js")
const DIST_DIR = path.join(ROOT, "dist")
const OUT_INDEX = path.join(DIST_DIR, "index.js")
const OUT_UI = path.join(DIST_DIR, "ui.js")
const OUT_TUI = path.join(DIST_DIR, "tui.js")

const MAX_INDEX_BYTES = 183_300
const TARGET_V041_INDEX_BYTES = 168_000
const MAX_UI_BYTES = 24_576
const MAX_UI_LEGACY_BYTES = 26_624
const MAX_TUI_BYTES = 12_288
const MAX_SRC_NON_WS_BYTES = 232_500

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

function listTsFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => path.join(dir, e.name))
    .sort()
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

function hasUiSrc() {
  return (
    fs.existsSync(path.join(UI_SRC_DIR, "index.html")) &&
    fs.existsSync(path.join(UI_SRC_DIR, "app.css")) &&
    fs.existsSync(path.join(UI_SRC_DIR, "app.js"))
  )
}

function trimHtml(raw) {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s+</g, "><")
    .replace(/\s*\n\s*/g, " ")
    .trim()
}

function compileUiAssetsSource() {
  const htmlPath = path.join(UI_SRC_DIR, "index.html")
  const cssPath = path.join(UI_SRC_DIR, "app.css")
  const jsPath = path.join(UI_SRC_DIR, "app.js")
  for (const p of [htmlPath, cssPath, jsPath]) {
    assertLfOnly(fs.readFileSync(p), path.relative(ROOT, p))
  }
  const html = trimHtml(fs.readFileSync(htmlPath, "utf8"))
  const css = runBun(["build", cssPath, "--minify"], "ui-src app.css").replace(/\r\n?/g, "\n").trim()
  const js = runBun(["build", jsPath, "--target=browser", "--format=iife", "--minify"], "ui-src app.js")
    .replace(/\r\n?/g, "\n")
    .trim()
  const lines = [
    "// Generated from scripts/ui-src/{index.html,app.css,app.js} by scripts/build.mjs",
    `export const UI_HTML = ${JSON.stringify(html)};`,
    `export const UI_CSS = ${JSON.stringify(css)};`,
    `export const UI_JS = ${JSON.stringify(js)};`,
    'export const UI_ASSETS: Record<string, { type: string; body: string }> = { "/": { type: "text/html; charset=utf-8", body: UI_HTML }, "/app.css": { type: "text/css; charset=utf-8", body: UI_CSS }, "/app.js": { type: "text/javascript; charset=utf-8", body: UI_JS } };',
    'export const UI_ASSETS_BYTES = /* @__PURE__ */ (() => Object.values(UI_ASSETS).reduce((n, a) => n + Buffer.byteLength(a.body, "utf8"), 0))();',
    "",
  ]
  return lines.join("\n")
}

function syncUiAssets(verifyOnly) {
  if (!hasUiSrc()) return false
  const generated = compileUiAssetsSource()
  if (verifyOnly) {
    if (!fs.existsSync(UI_ASSETS_FILE)) {
      throw new Error("src/ui-assets.ts is missing; run npm run build to generate it from scripts/ui-src/")
    }
    const current = fs.readFileSync(UI_ASSETS_FILE, "utf8")
    if (current !== generated) {
      throw new Error("src/ui-assets.ts drifted from scripts/ui-src/; run npm run build")
    }
    console.log(`check: src/ui-assets.ts matches scripts/ui-src/ (${Buffer.byteLength(generated, "utf8")} bytes) OK`)
    return true
  }
  const prev = fs.existsSync(UI_ASSETS_FILE) ? fs.readFileSync(UI_ASSETS_FILE, "utf8") : null
  if (prev !== generated) {
    fs.writeFileSync(UI_ASSETS_FILE, generated, "utf8")
  }
  console.log(`build: src/ui-assets.ts (${Buffer.byteLength(generated, "utf8")} bytes from scripts/ui-src/) OK`)
  return true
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

function checkSrcHygiene(files) {
  let coreNonWs = 0
  for (const file of files) {
    const rel = path.relative(ROOT, file)
    const raw = fs.readFileSync(file)
    assertLfOnly(raw, rel)
    if (path.basename(file) !== "ui-assets.ts") {
      coreNonWs += Buffer.byteLength(raw.toString("utf8").replace(/\s+/g, ""), "utf8")
    }
  }
  if (coreNonWs > MAX_SRC_NON_WS_BYTES) {
    throw new Error(`core src/*.ts non-ws ${coreNonWs}B exceeds ${MAX_SRC_NON_WS_BYTES}B budget`)
  }
  return coreNonWs
}

function runCheck() {
  syncUiAssets(true)
  checkGuiInit()
  const files = listTsFiles(SRC_DIR)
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
      "--external=./ui.js",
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
  const externalized = buf.toString("utf8").includes("./ui.js")
  const note = externalized
    ? `v0.4.1 target <= ${TARGET_V041_INDEX_BYTES}B, ./ui.js externalized${buf.length > TARGET_V041_INDEX_BYTES ? " (OVER TARGET)" : ""}`
    : `v0.4.1 target <= ${TARGET_V041_INDEX_BYTES}B once ./ui.js dynamic import lands`
  console.log(`build: dist/index.js (${buf.length} bytes / ${MAX_INDEX_BYTES} hard cap; ${note}) OK`)
}

function buildUi() {
  fs.mkdirSync(DIST_DIR, { recursive: true })
  runBun(
    [
      "build",
      path.join(SRC_DIR, "ui.ts"),
      "--outfile",
      OUT_UI,
      "--target=node",
      "--format=esm",
      "--minify-whitespace",
      "--minify-syntax",
      "--external=bun:sqlite",
      "--external=node:sqlite",
      "--external=node:*",
    ],
    "dist/ui.js",
  )
  const buf = fs.readFileSync(OUT_UI)
  assertNoBom(buf, "dist/ui.js")
  const cap = hasUiSrc() ? MAX_UI_BYTES : MAX_UI_LEGACY_BYTES
  if (buf.length === 0 || buf.length > cap) {
    throw new Error(`dist/ui.js exceeds budget: ${buf.length} > ${cap} bytes`)
  }
  const suffix = hasUiSrc() ? `${MAX_UI_BYTES} budget` : `${MAX_UI_BYTES} target; legacy ui-assets cap ${MAX_UI_LEGACY_BYTES}`
  console.log(`build: dist/ui.js (${buf.length} bytes / ${suffix}) OK`)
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
  syncUiAssets(false)
  buildIndex()
  buildUi()
  buildTui()
}

if (checkOnly) runCheck()
else runBuild()
