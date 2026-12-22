import { execFile, execFileSync, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

type S = string; type N = number; type B = boolean
export const MAX_POST_BYTES = 65536
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/

const RW = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/, CT = /[\x00-\x1f]/, VB = /^\\\\\?\\[A-Za-z]:\\/, UN = /^(?:\\\\|\/\/)/
const S83 = /(?:^|[\\/])[^\\/]{1,6}~\d+(?:\.[^\\/]{0,3})?(?:$|[\\/])/, SL = /^(?:true|false|null|undefined|none|\[REDACTED\])$/i
const RH = /(?:key|tok|sec|pass|pwd|auth|bear|bas|cook|eyJ|gh[pousr]_|github_pat_|sk-|sk_|AKIA|ASIA|xox|AIza|glpat-|pypi-|hf_|npm_|rk_|sess|:\/\/|PRIVATE)/i
const SF = /\[(\s*\/?\s*)SWARM(?=[\s:|#\]_]|-(?!DATA\b))/gi, R = "[REDACTED]", isS = (v: unknown): v is S => typeof v === "string"

export type RedactFn = (t: S) => S
export interface RedactOptions { extraPatterns?: readonly (RegExp | S)[]; policyRedact?: RedactFn }
export type NameValidation = { ok: true; name: S } | { ok: false; reason: S }
export type PostSizeCheck = { ok: true; bytes: N } | { ok: false; bytes: N; maxBytes: N }

const vW = (r: unknown): NameValidation =>
  !isS(r) || !WORKER_NAME_RE.test(r) ? { ok: false, reason: "invalid name" }
  : /^(?:all|system|coordinator(?:-|$))/.test(r) ? { ok: false, reason: `reserved: ${r}` }
  : RW.test(r) ? { ok: false, reason: `reserved win: ${r}` } : { ok: true, name: r }
const isValidWorkerName = (r: unknown) => vW(r).ok
const assertValidWorkerName = (r: unknown) => { const v = vW(r); if (!v.ok) throw new Error(v.reason); return v.name }
const uw = (s: S) => (VB.test(s) ? s.slice(4) : s), iU = (s: S) => !s || CT.test(s) || UN.test(uw(s))
const cfC = /* @__PURE__ */ new Map<S, B>(), aclM = /* @__PURE__ */ new Set<S>(), pl = () => process.platform, ev = (c: Map<S, B> | Set<S>) => { if (c.size >= 64) c.delete(c.keys().next().value!) }
let wSid: S | null | undefined
const cI = (rt: S): B => {
  const P = path, F = fs, a = P.resolve(uw(rt)), h = cfC.get(a); if (h !== undefined) return h
  let f = pl() === "win32" || pl() === "darwin", c = a
  while (!F.existsSync(c)) { const p = P.dirname(c); if (p === c) break; c = p }
  try {
    let pr = /[a-z]/i.test(P.basename(c)) && P.dirname(c) !== c ? c : ""
    if (!pr) for (const e of F.readdirSync(c)) if (/[a-z]/i.test(e)) { pr = P.join(c, e); break }
    if (pr) {
      const fl = P.basename(pr).replace(/[a-z]/i, (x) => (x < "a" ? x.toLowerCase() : x.toUpperCase()))
      try { const s1 = F.statSync(pr, { bigint: true }), s2 = F.statSync(P.join(P.dirname(pr), fl), { bigint: true }); f = s1.dev === s2.dev && s1.ino === s2.ino } catch { f = false }
    }
  } catch {}
  ev(cfC); cfC.set(a, f); return f
}
const hardenWinDir = (d: S): B => {
  if (pl() !== "win32") return false
  const P = path, a = P.resolve(uw(d)), k = a.toLowerCase()
  for (let c = k; ;) { if (aclM.has(c)) return true; const p = P.dirname(c); if (p === c) break; c = p }
  if (!fs.existsSync(a)) return false
  if (wSid === undefined) try {
    const m = /\b(S-1-\d+(?:-\d+)+)\b/.exec(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 3e3 })); wSid = m ? `*${m[1]}` : null
  } catch { wSid = null }
  try {
    const gs = ["*S-1-5-18", "*S-1-5-32-544", "*S-1-3-4", ...(wSid ? [wSid] : [])].flatMap((s) => ["/grant:r", `${s}:(OI)(CI)F`])
    execFileSync("icacls", [a, "/inheritance:r", ...gs], { windowsHide: true, stdio: "ignore", timeout: 5e3 }); ev(aclM); aclM.add(k); return true
  } catch { return false }
}
const badP = (r: S, b: S) => { if (iU(r) || iU(b) || (pl() !== "win32" && (VB.test(r) || /^[A-Za-z]:[\\/]/.test(r)))) return true; const u = uw(r); return u.includes(":") && !/^[A-Za-z]:[\\/][^:]*$/.test(u) }
const GIT_RO_ENV = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0" } as const
const realpathNative = (p: S) => (fs.realpathSync.native ?? fs.realpathSync)(p)
const sliceUtf8 = (t: S, m: N) => {
  if (m <= 0) return ""
  const b = Buffer.from(t); if (b.length <= m) return t
  let e = m; while (e > 0 && (b[e] & 0xc0) === 0x80) e--; return b.subarray(0, e).toString()
}
const renameRetry = (a: S, b: S, rt = true) => {
  const w = rt && pl() === "win32" ? [15, 45, 120] : []
  for (let i = 0; ; i++) try { fs.renameSync(a, b); return } catch (e: any) {
    if (i >= w.length || !/^E(?:PERM|BUSY|ACCES)$/.test(e?.code)) throw e
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, w[i])
  }
}
const rpN = (tgt: S) => {
  const P = path, F = fs, t: S[] = [], w = pl() === "win32", m = pl() === "darwin"
  for (let c = P.resolve(tgt); ;) try {
    let r = uw(realpathNative(c)); if (UN.test(r)) return null
    const rv = t.reverse().map((s) => (m ? s.normalize("NFC") : s))
    if (w && rv.some((s) => /[. ]$/.test(s) || RW.test(s.split(".", 1)[0].toLowerCase()))) return null
    return { p: (m && (r = r.normalize("NFC")), rv.length ? P.join(r, ...rv) : r), t: rv }
  } catch {
    if (F.lstatSync(c, { throwIfNoEntry: false })?.isSymbolicLink()) return null
    const p = P.dirname(c); if (p === c) return null; t.push(P.basename(c)); c = p
  }
}
const resC = (cand: S, rt: S) => {
  if (!isS(cand) || !isS(rt) || badP(cand, rt)) return null
  const P = path, aR = P.resolve(uw(rt)), rR = rpN(aR), rC = rpN(P.resolve(aR, uw(cand))); if (!rR || !rC) return null
  const f = cI(rR.p), nm = (s: S) => (f ? s.toLowerCase() : s), rc = P.relative(nm(rR.p), nm(rC.p))
  if (rc && (rc === ".." || rc.startsWith(`..${P.sep}`) || P.isAbsolute(rc))) return null
  const rel = f ? rc : P.relative(rR.p, rC.p); return (rel && S83.test(rel)) || rC.t.some((s) => S83.test(s)) ? null : { rc: rC.p, rel: rel.split(P.sep).join("/") }
}
const resolveSafePath = (c: S, r: S) => resC(c, r)?.rc ?? null, isInsideRealRoot = (c: S, r: S) => !!resC(c, r), normalizeRelPath = (c: S, r: S) => resC(c, r)?.rel ?? null
const isDisallowedMergePath = (gp: S, m?: S) =>
  m === "120000" || m === "160000" || !gp || /(?:^|\/)\.git(?:modules)?(?:\/|$)/.test(String(gp).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase())
const checkPostSize = (t: S, maxBytes = 65536): PostSizeCheck => { const bytes = Buffer.byteLength(String(t ?? "")); return bytes <= maxBytes ? { ok: true, bytes } : { ok: false, bytes, maxBytes } }
const TP = "(?:string|number|boolean|unknown|never|any|void|null|undefined|object|bigint|symbol|RegExp|Uint8Array|Buffer)(?:\\[\\])?"
const TS_P = new RegExp(`^${TP}$`), TS_U = new RegExp(`^${TP}(?:\\s*\\|\\s*${TP})*[;,]?$`)
const TS_W = /^(?:Record|Promise|Partial|Required|Readonly|Array|Map|Set|Pick|Omit)$/, TS_ID = /^[A-Z][A-Za-z0-9_]{0,31}(?:\[\])?$/
const TS_SP = /(?:eyJ|gh[pousr]_|github_pat_|sk[-_]|AKIA|ASIA|xox[baprs]-|AIza|glpat-|pypi-|hf_|npm_|rk_|Bearer|Basic|-----BEGIN|:\/\/)/i
const okTsG = (s: S, dp = 0): B => {
  if (dp > 3 || s.length > 128) return false
  const t = s.trim(); if (!t || TS_SP.test(t)) return false
  if (TS_P.test(t) || TS_ID.test(t)) return true
  const ps: S[] = []; let d = 0, st = 0
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (c === "<") d++
    else if (c === ">") { if (--d < 0) return false }
    else if (d === 0 && (c === "," || c === "|" || c === "&")) { ps.push(t.slice(st, i)); st = i + 1 }
  }
  if (d !== 0) return false
  if (ps.length) { ps.push(t.slice(st)); return ps.every((p) => okTsG(p, dp + 1)) }
  const lt = t.indexOf("<")
  return lt > 0 && t.endsWith(">") && TS_W.test(t.slice(0, lt)) && okTsG(t.slice(lt + 1, -1), dp + 1)
}
const isTsType = (a: S, b: S, off: N, src: S) => {
  if (!a.trimEnd().endsWith(":") || /['"]/.test(a)) return false
  if (b.includes("<")) return okTsG(b)
  const tail = src.slice(off + a.length, off + a.length + b.length + 2)
  const ext = b.endsWith("[") && tail.startsWith(`${b}]`) && (tail.length === b.length + 1 || /[\s;,)}|&]/.test(tail[b.length + 1]))
  return TS_U.test(ext ? `${b}]` : b)
}
let sr: [RegExp, any][] | undefined
const redactSecrets = (t: S, o?: RedactOptions): S => {
  let out = String(t ?? ""); if (!out) return out
  if (typeof o?.policyRedact === "function") try { out = String(o.policyRedact(out)) } catch {}
  if (RH.test(out)) {
    sr ??= [
      [/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, R],
      [/\b((?:proxy-)?authorization['"]?\s*[:=]\s*['"]?(?:bearer|basic|digest|token|apikey|aws4-hmac-sha256)\s+)([^\s'"`,;]+)/gi, `$1${R}`],
      [/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/g, `$1 ${R}`],
      [/((?:^|[\r\n])\s*(?:set-)?cookie2?\s*:\s*)([^\r\n]+)/gi, `$1${R}`],
      [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}\b/g, R],
      [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-(?:ant-|proj-)?[\w-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, R],
      [/\b(?:AIza[\w-]{30,}|[sr]k_(?:live|test)_[0-9A-Za-z]{16,}|(?:sk|npm|hf)_[A-Za-z0-9]{20,}|(?:glpat|pypi)-[\w-]{20,})\b/g, R],
      [/([a-z][a-z0-9+.-]{1,12}:\/\/[^/\s:@'"]+:)(?!\[REDACTED\])([^/\s@'"]+)@/gi, `$1${R}@`],
      [
        new RegExp(
          "\\b([\\w-]{0,24}(?:token|secret|pass(?:word|wd)|pwd|(?:api|access|private)[-_]?key|session[-_]?id)['\"]?\\s*[:=]\\s*['\"]?)" +
          "((?:\\[REDACTED\\](?=[\\s'\",;}{)]|\\]+(?=[\\s'\",;}{)]|$)|$)|\\[REDACTED[^\\s'\",;}{)]*|[A-Za-z_]\\w*<[^>\\r\\n]{1,128}>+[^\\s'\",;}{)\\]]*|[^\\s'\",;}{)\\]]{6,}))",
          "gi",
        ),
        (m: S, a: S, b: S, off: N, src: S) => (SL.test(b) || isTsType(a, b, off, src) ? m : `${a}${R}`),
      ],
    ]
    for (const [re, rp] of sr) out = out.replace(re, rp)
  }
  for (const p of o?.extraPatterns ?? []) try { out = out.replace(p instanceof RegExp ? new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`) : new RegExp(p, "g"), R) } catch {}
  return out
}
const framePeerMessage = (s: S, n: N, b: S) => `[SWARM FROM ${s} #${n}]\n${String(b ?? "").replace(SF, "[$1SWARM-DATA")}`
export {
  fs, path, crypto, os, execFile, execFileSync, spawn, GIT_RO_ENV, realpathNative, renameRetry, sliceUtf8,
  vW as validateWorkerName, isValidWorkerName, assertValidWorkerName, uw as unwrapWinVerbatim, iU as isUncOrDevicePath,
  cI as isCaseInsensitiveFs, hardenWinDir, resolveSafePath, isInsideRealRoot, normalizeRelPath, isDisallowedMergePath,
  checkPostSize, redactSecrets, framePeerMessage,
}
