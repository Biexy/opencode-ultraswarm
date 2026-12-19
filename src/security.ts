import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

type S = string; type N = number; type B = boolean; type HV = S | S[] | undefined
export const MAX_POST_BYTES = 65536, MAX_UI_BODY_BYTES = 65536, MAX_UI_CLIENTS = 8
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/

const RW = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/, CT = /[\x00-\x1f]/, VB = /^\\\\\?\\[A-Za-z]:\\/, UN = /^(?:\\\\|\/\/)/
const S83 = /(?:^|[\\/])[^\\/]{1,6}~\d+(?:\.[^\\/]{0,3})?(?:$|[\\/])/, SL = /^(?:true|false|null|undefined|none|\[redacted\])$/i
const RH = /(?:key|tok|sec|pass|pwd|auth|bear|bas|cook|eyJ|gh[pousr]_|github_pat_|sk-|sk_|AKIA|ASIA|xox|AIza|glpat-|pypi-|hf_|npm_|rk_|sess|:\/\/|PRIVATE)/i
const SF = /\[(\s*\/?\s*)SWARM(?=[\s:|#\]_]|-(?!DATA\b))/gi, R = "[REDACTED]", isS = (v: unknown): v is S => typeof v === "string"

export type RedactFn = (t: S) => S
export interface RedactOptions { extraPatterns?: readonly (RegExp | S)[]; policyRedact?: RedactFn }
export interface HeaderBag { host?: HV; origin?: HV; authorization?: HV; "sec-fetch-site"?: HV; [k: S]: HV }
export type NameValidation = { ok: true; name: S } | { ok: false; reason: S }
export type PostSizeCheck = { ok: true; bytes: N } | { ok: false; bytes: N; maxBytes: N }
export type UiAuthResult = { ok: true } | { ok: false; status: 401 | 403; reason: S }

export const UI_SECURITY_HEADERS: Readonly<Record<S, S>> = /* @__PURE__ */ Object.freeze({
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
})

function vW(r: unknown): NameValidation {
  if (!isS(r) || !WORKER_NAME_RE.test(r)) return { ok: false, reason: "invalid name" }
  if (/^(?:all|system|coordinator(?:-|$))/.test(r)) return { ok: false, reason: `reserved: ${r}` }
  return RW.test(r) ? { ok: false, reason: `reserved win: ${r}` } : { ok: true, name: r }
}
export const isValidWorkerName = (r: unknown) => vW(r).ok
export const assertValidWorkerName = (r: unknown) => { const v = vW(r); if (!v.ok) throw new Error(v.reason); return v.name }
const uw = (s: S) => (VB.test(s) ? s.slice(4) : s)
const iU = (s: S) => !s || CT.test(s) || UN.test(uw(s))

const cfC = /* @__PURE__ */ new Map<S, B>(), aclM = /* @__PURE__ */ new Set<S>(), pl = () => process.platform
const ev = (c: Map<S, B> | Set<S>) => { if (c.size >= 64) c.delete(c.keys().next().value!) }
let wSid: S | null | undefined
function cI(rt: S): B {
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
export function hardenWinDir(d: S): B {
  if (pl() !== "win32") return false
  const P = path, a = P.resolve(uw(d)), k = a.toLowerCase()
  for (let c = k; ;) { if (aclM.has(c)) return true; const p = P.dirname(c); if (p === c) break; c = p }
  if (!fs.existsSync(a)) return false
  if (wSid === undefined) {
    try { const m = /\b(S-1-\d+(?:-\d+)+)\b/.exec(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 3e3 })); wSid = m ? `*${m[1]}` : null }
    catch { wSid = null }
  }
  try {
    const gs = ["*S-1-5-18", "*S-1-5-32-544", "*S-1-3-4", ...(wSid ? [wSid] : [])].flatMap((s) => ["/grant:r", `${s}:(OI)(CI)F`])
    execFileSync("icacls", [a, "/inheritance:r", ...gs], { windowsHide: true, stdio: "ignore", timeout: 5e3 })
    ev(aclM); aclM.add(k); return true
  } catch { return false }
}

const badP = (r: S, b: S) => {
  if (iU(r) || iU(b)) return true
  const u = uw(r); return u.includes(":") && !/^[A-Za-z]:[\\/][^:]*$/.test(u)
}
function rpN(tgt: S) {
  const P = path, F = fs, rp = F.realpathSync.native ?? F.realpathSync, t: S[] = [], w = pl() === "win32", m = pl() === "darwin"
  for (let c = P.resolve(tgt); ;) {
    try {
      let r = uw(rp(c)); if (UN.test(r)) return null
      const rv = t.reverse().map((s) => (m ? s.normalize("NFC") : s))
      if (w && rv.some((s) => /[. ]$/.test(s) || RW.test(s.split(".", 1)[0].toLowerCase()))) return null
      if (m) r = r.normalize("NFC")
      return { p: rv.length ? P.join(r, ...rv) : r, t: rv }
    } catch {
      if (F.lstatSync(c, { throwIfNoEntry: false })?.isSymbolicLink()) return null
      const p = P.dirname(c); if (p === c) return null; t.push(P.basename(c)); c = p
    }
  }
}
function resC(cand: S, rt: S) {
  if (!isS(cand) || !isS(rt) || badP(cand, rt)) return null
  const P = path, aR = P.resolve(uw(rt)), rR = rpN(aR), rC = rpN(P.resolve(aR, uw(cand)))
  if (!rR || !rC) return null
  const f = cI(rR.p), nm = (s: S) => (f ? s.toLowerCase() : s), rc = P.relative(nm(rR.p), nm(rC.p))
  if (rc && (rc === ".." || rc.startsWith(`..${P.sep}`) || P.isAbsolute(rc))) return null
  const rel = f ? rc : P.relative(rR.p, rC.p)
  if ((rel && S83.test(rel)) || rC.t.some((s) => S83.test(s))) return null
  return { rc: rC.p, rel: rel.split(P.sep).join("/") }
}

export const resolveSafePath = (c: S, r: S) => resC(c, r)?.rc ?? null
export const isInsideRealRoot = (c: S, r: S) => resC(c, r) !== null
export const normalizeRelPath = (c: S, r: S) => resC(c, r)?.rel ?? null
export const isDisallowedMergePath = (gp: S, m?: S) =>
  m === "120000" || m === "160000" || !gp || /(?:^|\/)\.git(?:modules)?(?:\/|$)/.test(String(gp).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase())
export function checkPostSize(t: S, maxBytes = 65536): PostSizeCheck {
  const bytes = Buffer.byteLength(String(t ?? "")); return bytes <= maxBytes ? { ok: true, bytes } : { ok: false, bytes, maxBytes }
}
let sr: [RegExp, any][] | undefined
export function redactSecrets(t: S, o?: RedactOptions): S {
  let out = String(t ?? ""); if (!out) return out
  if (typeof o?.policyRedact === "function") try { out = String(o.policyRedact(out)) } catch {}
  if (RH.test(out)) {
    sr ??= [
      [/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, R],
      [/\b((?:authorization|proxy-authorization)['"]?\s*[:=]\s*['"]?(?:bearer|basic|digest|token|apikey|aws4-hmac-sha256)\s+)([^\s'"`,;]+)/gi, `$1${R}`],
      [/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/g, `$1 ${R}`],
      [/((?:^|[\r\n])\s*(?:set-)?cookie2?\s*:\s*)([^\r\n]+)/gi, `$1${R}`],
      [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}\b/g, R],
      [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-(?:ant-|proj-)?[\w-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, R],
      [/\b(?:AIza[\w-]{30,}|[sr]k_(?:live|test)_[0-9A-Za-z]{16,}|(?:sk|npm|hf)_[A-Za-z0-9]{20,}|(?:glpat|pypi)-[\w-]{20,})\b/g, R],
      [/([a-z][a-z0-9+.-]{1,12}:\/\/[^/\s:@'"]+:)(?!\[REDACTED\])([^/\s@'"]+)@/gi, `$1${R}@`],
      [/\b([\w-]{0,24}(?:token|secret|pass(?:word|wd)|pwd|(?:api|access|private)[-_]?key|client[-_]?secret|session[-_]?id)['"]?\s*[:=]\s*['"]?)([^\s'",;}{)\]]{6,})/gi, (m: S, a: S, b: S) => (SL.test(b) ? m : `${a}${R}`)],
    ]
    for (const [re, rp] of sr) out = out.replace(re, rp)
  }
  for (const p of o?.extraPatterns ?? []) try { out = out.replace(p instanceof RegExp ? new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`) : new RegExp(p, "g"), R) } catch {}
  return out
}
export const framePeerMessage = (s: S, n: N, b: S) => `[SWARM FROM ${s} #${n}]\n${String(b ?? "").replace(SF, "[$1SWARM-DATA")}`
export const generateUiToken = () => crypto.randomBytes(32).toString("base64url")
function tEq(a: S, b: S): B {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""))
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}
const okP = (p: N) => Number.isInteger(p) && p >= 1 && p <= 65535
const okH = (h: HV, p: N) => okP(p) && h === `127.0.0.1:${p}`
const okO = (o: HV, p: N) => o === undefined || (okP(p) && o === `http://127.0.0.1:${p}`)
const okB = (a: HV, e: S) => isS(a) && isS(e) && e.length > 0 && a.startsWith("Bearer ") && tEq(a.slice(7), e)
const okF = (s: HV) => s === undefined || s === "same-origin" || s === "none"
export function verifyUiRequest(h: HeaderBag, p: N, tok: S, o?: { requireAuth?: B }): UiAuthResult {
  const f = (status: 401 | 403, reason: S): UiAuthResult => ({ ok: false, status, reason })
  if (!okH(h.host, p)) return f(403, "invalid host")
  if (!okO(h.origin, p)) return f(403, "invalid origin")
  if (o?.requireAuth !== false) {
    if (!okF(h["sec-fetch-site"])) return f(403, "invalid fetch site")
    if (!okB(h.authorization, tok)) return f(401, "unauthorized")
  }
  return { ok: true }
}
export {
  vW as validateWorkerName, uw as unwrapWinVerbatim, iU as isUncOrDevicePath, cI as isCaseInsensitiveFs,
  tEq as timingSafeEqualStr, okH as isAllowedLoopbackHost, okO as isAllowedLoopbackOrigin, okB as hasValidBearerToken, okF as isAllowedFetchSite,
}
