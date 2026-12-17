import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_POST_BYTES = 65_536;
export const MAX_UI_BODY_BYTES = 65_536;
export const MAX_UI_CLIENTS = 8;
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const RESERVED_WIN_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);
const CTRL_RE = /[\x00-\x1f]/;
const WIN_DEV_RE = /^(?:\\\\|\/\/)[?.](?:\\|\/)/;
const WIN_DRIVE_RE = /^[A-Za-z]:/;
const WIN_DRIVE_SEP_RE = /^[A-Za-z]:(?:\\|\/)/;
const SHORT_83_RE = /(?:^|[\\/])[^\\/]{1,6}~\d+(?:\.[^\\/]{0,3})?(?:$|[\\/])/;
const SAFE_LIT_RE = /^(?:true|false|null|undefined|none|\[redacted\])$/i;
const REDACT_HINT_RE = /(?:key|tok|sec|pass|pwd|auth|bear|bas|cook|eyJ|gh[pousr]_|github_pat_|sk-|AKIA|ASIA|xox|AIza|glpat-|pypi-|hf_|npm_|rk_|:\/\/|PRIVATE)/i;

type SecretRule = readonly [RegExp, string | ((m: string, p1: string, p2: string) => string)];
const SECRET_RULES: readonly SecretRule[] = [
  [/-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, "[REDACTED]"],
  [/\b((?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic|digest|token|apikey|aws4-hmac-sha256)\s+)([^\s'"`,;]+)/gi, "$1[REDACTED]"],
  [/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/g, "$1 [REDACTED]"],
  [/((?:^|[\r\n])\s*(?:set-)?cookie2?\s*:\s*)([^\r\n]+)/gi, "$1[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|[sr]k_(?:live|test)_[0-9A-Za-z]{16,}|(?:npm|hf)_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]"],
  [/([a-z][a-z0-9+.-]{1,12}:\/\/[^/\s:@'"]+:)(?!\[REDACTED\])([^/\s@'"]+)@/gi, "$1[REDACTED]@"],
  [/\b((?:[a-z0-9_-]*[_-])?(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|session[-_]?id)\s*[:=]\s*['"]?)([^\s'",;}{)\]]{6,})/gi,
    (m, p1, p2) => (SAFE_LIT_RE.test(p2) ? m : `${p1}[REDACTED]`)],
];

export type RedactFn = (text: string) => string;
export interface RedactOptions { extraPatterns?: ReadonlyArray<RegExp | string>; policyRedact?: RedactFn; }
export interface HeaderBag { host?: string | string[]; origin?: string | string[]; authorization?: string | string[]; "sec-fetch-site"?: string | string[]; [k: string]: string | string[] | undefined; }
export type NameValidation = { ok: true; name: string } | { ok: false; reason: string };
export type PostSizeCheck = { ok: true; bytes: number } | { ok: false; bytes: number; maxBytes: number };
export type UiAuthResult = { ok: true } | { ok: false; status: 401 | 403; reason: string };

export const UI_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
});

export function validateWorkerName(raw: unknown): NameValidation {
  if (typeof raw !== "string" || !WORKER_NAME_RE.test(raw)) return { ok: false, reason: "name must match /^[a-z0-9][a-z0-9_-]{0,23}$/" };
  if (raw === "all" || raw === "system" || raw === "coordinator" || raw.startsWith("coordinator-")) return { ok: false, reason: `reserved swarm name: ${raw}` };
  if (RESERVED_WIN_NAMES.has(raw)) return { ok: false, reason: `reserved Windows device name: ${raw}` };
  return { ok: true, name: raw };
}
export function isValidWorkerName(raw: unknown): boolean { return validateWorkerName(raw).ok; }
export function assertValidWorkerName(raw: unknown): string {
  const res = validateWorkerName(raw);
  if (!res.ok) throw new Error(res.reason);
  return res.name;
}

function hasUnsafeRawPath(raw: string, root: string): boolean {
  if (!raw || !root || CTRL_RE.test(raw) || CTRL_RE.test(root)) return true;
  if (WIN_DEV_RE.test(raw) || WIN_DEV_RE.test(root)) return true;
  return WIN_DRIVE_RE.test(raw) ? (!WIN_DRIVE_SEP_RE.test(raw) || raw.slice(2).includes(":")) : raw.includes(":");
}

function realpathNearest(target: string): string | null {
  let cur = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function resolveContained(candidate: string, root: string): { realRoot: string; realCand: string } | null {
  if (typeof candidate !== "string" || typeof root !== "string" || hasUnsafeRawPath(candidate, root)) return null;
  const isWin = process.platform === "win32";
  const norm = (s: string) => (isWin ? s.toLowerCase() : s);
  const absRoot = path.resolve(root);
  const absCand = path.resolve(absRoot, candidate);
  const prefix = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
  const suffix = path.isAbsolute(candidate)
    ? (norm(absCand).startsWith(norm(prefix)) ? absCand.slice(prefix.length) : (norm(absCand) === norm(absRoot) ? "" : candidate))
    : candidate;
  if (suffix && SHORT_83_RE.test(suffix)) return null;
  const realRoot = realpathNearest(absRoot);
  const realCand = realpathNearest(absCand);
  if (!realRoot || !realCand) return null;
  const rel = path.relative(norm(realRoot), norm(realCand));
  if (rel !== "" && (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) return null;
  return { realRoot, realCand };
}

export function resolveSafePath(candidate: string, root: string): string | null { return resolveContained(candidate, root)?.realCand ?? null; }
export function isInsideRealRoot(candidate: string, root: string): boolean { return resolveContained(candidate, root) !== null; }
export function normalizeRelPath(candidate: string, root: string): string | null {
  const pair = resolveContained(candidate, root);
  if (!pair) return null;
  const rel = path.relative(pair.realRoot, pair.realCand).split(path.sep).join("/");
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

export function isDisallowedMergePath(gitPath: string, mode?: string): boolean {
  if (mode === "120000" || mode === "160000") return true;
  const p = String(gitPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  return !p || p === ".git" || p.startsWith(".git/") || p === ".gitmodules" || p.includes("/.git/") || p.endsWith("/.git");
}

export function checkPostSize(text: string, maxBytes = MAX_POST_BYTES): PostSizeCheck {
  const bytes = Buffer.byteLength(String(text ?? ""), "utf8");
  return bytes <= maxBytes ? { ok: true, bytes } : { ok: false, bytes, maxBytes };
}

export function redactSecrets(text: string, options?: RedactOptions): string {
  let out = String(text ?? "");
  if (!out) return out;
  if (typeof options?.policyRedact === "function") {
    try { out = String(options.policyRedact(out)); } catch { /* fall through to built-in */ }
  }
  if (REDACT_HINT_RE.test(out)) {
    for (const [re, repl] of SECRET_RULES) {
      re.lastIndex = 0;
      out = typeof repl === "function" ? out.replace(re, repl) : out.replace(re, repl);
    }
  }
  for (const pat of options?.extraPatterns ?? []) {
    try {
      const re = pat instanceof RegExp ? new RegExp(pat.source, pat.flags.includes("g") ? pat.flags : `${pat.flags}g`) : new RegExp(pat, "g");
      out = out.replace(re, "[REDACTED]");
    } catch { /* ignore invalid user pattern */ }
  }
  return out;
}

const SWARM_FRAME_RE = /\[(\/?)SWARM(?=[\s|#\]])/gi;
export function framePeerMessage(sender: string, seq: number, body: string): string {
  const safeBody = String(body ?? "").replace(SWARM_FRAME_RE, "[$1SWARM-DATA");
  return `[SWARM FROM ${sender} #${seq}]\n${safeBody}`;
}
export function generateUiToken(): string { return crypto.randomBytes(32).toString("base64url"); }
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
export function isAllowedLoopbackHost(host: string | string[] | undefined, port: number): boolean {
  return typeof host === "string" && Number.isInteger(port) && port >= 1 && port <= 65_535 && host === `127.0.0.1:${port}`;
}
export function isAllowedLoopbackOrigin(origin: string | string[] | undefined, port: number): boolean {
  return origin === undefined || (typeof origin === "string" && Number.isInteger(port) && port >= 1 && port <= 65_535 && origin === `http://127.0.0.1:${port}`);
}
export function hasValidBearerToken(auth: string | string[] | undefined, expectedToken: string): boolean {
  return typeof auth === "string" && typeof expectedToken === "string" && expectedToken.length > 0 && auth.startsWith("Bearer ") && timingSafeEqualStr(auth.slice(7), expectedToken);
}
export function isAllowedFetchSite(site: string | string[] | undefined): boolean {
  return site === undefined || site === "same-origin" || site === "none";
}
export function verifyUiRequest(headers: HeaderBag, port: number, expectedToken: string, options?: { requireAuth?: boolean }): UiAuthResult {
  if (!isAllowedLoopbackHost(headers.host, port)) return { ok: false, status: 403, reason: "invalid host" };
  if (!isAllowedLoopbackOrigin(headers.origin, port)) return { ok: false, status: 403, reason: "invalid origin" };
  if (options?.requireAuth !== false) {
    if (!isAllowedFetchSite(headers["sec-fetch-site"])) return { ok: false, status: 403, reason: "invalid fetch site" };
    if (!hasValidBearerToken(headers.authorization, expectedToken)) return { ok: false, status: 401, reason: "unauthorized" };
  }
  return { ok: true };
}
