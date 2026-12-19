import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { UiController, UiHandle, UiOptions, UiSnapshot, UiSnapshotInput, UiStats, UiStatus } from "./types.ts";
import { MAX_UI_BODY_BYTES, MAX_UI_CLIENTS, UI_SECURITY_HEADERS, generateUiToken, verifyUiRequest, type HeaderBag } from "./security.ts";
import { UI_ASSETS } from "./ui-assets.ts";

export type { UiController, UiHandle, UiOptions, UiSnapshot, UiSnapshotInput, UiStats, UiStatus };

export const DEFAULT_UI_IDLE_TTL_MS = 9e5;
const T = "text/plain", H = "127.0.0.1", M = Math, mx = M.max, ii = Number.isInteger, iA = Array.isArray, bl = Buffer.byteLength;
const iO = (v: unknown) => !!v && typeof v === "object";
const OPT = "barriers,unmerged,diffStats,clockPaused,postStop,endedAt,endedReason,settledCount,salvageRef,baseRef".split(",");

export function buildUiSnapshot(i: UiSnapshotInput): UiSnapshot {
  const { swarm: w, workers, leases, messages } = i, s = w?.status;
  let q = +i.headSeq || 0;
  for (const m of messages) if (+m.seq > q) q = +m.seq;
  const e = !w ? 0 : s === "stopped" ? i.endedAt ?? w.endedAt ?? w.updatedAt : s === "paused" ? w.pausedAt ?? w.updatedAt : i.now ?? Date.now();
  const a = w ? mx(0, e - w.createdAt) : 0, p = (u: number, m: number | null) => (m! > 0 ? (u * 100) / m! : 0);
  const t = w?.tokensUsed ?? 0, m = w?.maxTokens ?? 0, n = w?.maxMinutes ?? 0, c = w?.costUsd ?? 0, d = w?.maxCostUsd ?? null;
  const o: UiSnapshot = {
    swarm: w, workers, leases, messages: messages.slice(-500),
    stats: {
      headSeq: q, tokens: t, turns: w?.turnsUsed ?? 0, elapsedMs: a,
      budgetPct: w ? M.round(mx(p(t, m), p(a, n * 6e4), p(c, d))) : 0,
      costUsd: c, maxTokens: m, maxMinutes: n, maxCostUsd: d,
    },
  };
  if (i.clockPaused ?? w?.clockPaused ?? (w && s !== "active")) o.stats.clockPaused = true;
  for (const k of OPT) {
    const v = (i as unknown as Record<string, unknown>)[k];
    if (v !== undefined) (o as unknown as Record<string, unknown>)[k] = k[0] === "b" && iA(v) ? [...v] : v;
  }
  return o;
}

const nt = (f: () => void) => { try { f(); } catch {} }, ds = (x: { destroy: () => void }) => nt(() => x.destroy());
const uR = <T>(t: T) => ((t as { unref?: () => void })?.unref?.(), t);
const dd = (r: ServerResponse, h?: boolean) => (h && r.headersSent) || r.writableEnded || r.destroyed;
const wh = (r: ServerResponse, s: number, t: string, x?: Record<string, string>) => r.writeHead(s, { ...UI_SECURITY_HEADERS, "Content-Type": t, ...x });
const tx = (r: ServerResponse, s: number, b = "" + s, t = T, x?: Record<string, string>, c?: () => void) => {
  if (!dd(r, true)) wh(r, s, t, { "Content-Length": "" + bl(b), ...x }).end(b, c);
};
const sse = (v: string, d: unknown) => {
  const e = ("" + (v || "")).replace(/[^\w.-]/g, "_") || "message", q = iO(d) ? (d as { seq?: number }).seq : 0;
  return (ii(q) && q! > 0 ? "id: " + q + "\n" : "") + "event: " + e + "\ndata: " + JSON.stringify(d) + "\n\n";
};
const hk = (q: IncomingMessage, r: ServerResponse, f: () => void) => {
  const c = () => !q.complete && f();
  const a = (m: "on" | "off") => { q[m]("close", c); q[m]("aborted", f); q[m]("error", f); r[m]("close", f); r[m]("error", f); };
  a("on"); return () => a("off");
};

export function createUiController(o: UiOptions): UiController {
  const I = o.idleTtlMs ?? 9e5, C = mx(1, o.maxClients ?? MAX_UI_CLIENTS);
  const B = mx(1, o.maxBodyBytes ?? MAX_UI_BODY_BYTES), K = mx(1e3, o.keepaliveMs ?? 25e3);
  const S = new Set<ServerResponse>(), Q = new Set<string[]>(), N = () => S.size + Q.size;
  let V: Server | undefined, D: UiHandle | undefined, P: Promise<UiHandle> | undefined, E: Promise<void> | undefined;
  let A = 0, U = "", j: any, k: any, m: any, G = 0, L = 0, W = "", Z = 0;

  const X = (a?: boolean) => { clearTimeout(j); j = 0; if (a) { clearInterval(k); clearTimeout(m); k = m = 0; } };
  const Y = () => { X(); if (V && !N() && I > 0) j = uR(setTimeout(() => { j = 0; if (!N() && V) void x().then(() => nt(() => o.onIdleStop?.())); }, I)); };
  const R = (r: ServerResponse) => { if (S.delete(r) && !N()) { X(true); Y(); } };
  const F = (r: ServerResponse) => { R(r); ds(r); };
  const J = (r: ServerResponse, f: string) => {
    if (dd(r)) return R(r);
    if (r.writableLength > 1048576) {
      nt(() => (globalThis as Record<symbol, { recordDiag?: (c: string, o: string) => void }>)[Symbol.for("opencode.ultraswarm.registry")]?.recordDiag?.("SSE_BP_DROP", "sse"));
      return F(r);
    }
    try { r.write(f); } catch { F(r); }
  };
  const O = async () => {
    const g = ++G, w = await o.getSnapshot(), n = "stats" in w ? w : buildUiSnapshot(w), d = n.swarm?.id ?? "", t = n.stats;
    if (d !== W) { W = d; Z = 0; }
    if ((Z = mx(Z, t.headSeq)) > t.headSeq) n.stats = { ...t, headSeq: Z };
    return { n, g };
  };
  const u = (e: string, d: unknown) => { const f = sse(e, d); for (const r of S) J(r, f); for (const q of Q) if (q.length < 512) q.push(f); };
  const b = (e: string, d: unknown) => {
    if (/^(board\.post|message)$/.test(e) && iO(d)) {
      const q = +(d as { seq?: unknown }).seq, s = (d as { swarmId?: unknown }).swarmId;
      if (ii(q) && q > Z && (!s || !W || s === W)) Z = q;
    }
    if (!V || !N()) return;
    u(e, d);
    if (!m && /^(roster|budget|swarm|lease)\.updated$/.test(e)) {
      m = uR(setTimeout(() => { m = 0; if (V && N()) void O().then(({ n, g }) => { if (V && N() && g >= L) { L = g; u("snapshot", { ...n, gen: g }); } }).catch(() => {}); }, 30));
    }
  };

  const h = async (q: IncomingMessage, r: ServerResponse) => {
    const e = q.headers as HeaderBag, c = e["content-length"], v = (a: boolean) => verifyUiRequest(e, A, U, { requireAuth: a });
    const g = () => tx(r, 413, "413", T, { Connection: "close" }, () => ds(q));
    if (c != null) { const l = +(iA(c) ? c[0] : c); if (!isFinite(l) || l < 0) return tx(r, 400); if (l > B) return g(); }
    let n = 0; q.on("error", () => ds(r));
    q.on("data", (d: Buffer | string) => { if ((n += bl(d)) > B) r.headersSent ? (F(r), ds(q)) : g(); });
    const d = v(false), rs = d.reason;
    if (!d.ok) return tx(r, d.status ?? 403, rs === "invalid host" && /^(localhost|\[?::1\]?)(:\d+)?$/i.test("" + e.host) ? `invalid host: use http://${H}:${A}/` : rs ?? "403");
    if (q.method !== "GET") return tx(r, 405, "405", T, { Allow: "GET" });
    let p = "/";
    try { const l = new URL(q.url || "/", "http://" + H); if (l.searchParams.has("token")) return tx(r, 400, "use #token="); p = l.pathname; } catch { return tx(r, 400); }
    const a = UI_ASSETS[p];
    if (a) return tx(r, 200, a.body, a.type);
    if (p !== "/events") return tx(r, 404);
    const z = v(true);
    if (!z.ok) return tx(r, z.status ?? 401, z.reason ?? "401");
    if (N() >= C) return tx(r, 503);
    const f: string[] = []; let w = false, s: { n: UiSnapshot; g: number } | undefined;
    Q.add(f); X();
    const _ = hk(q, r, () => { w = true; Q.delete(f); Y(); });
    try { s = await O(); } catch { tx(r, 500); } finally { Q.delete(f); _(); }
    if (!s || w || !V || dd(r, true) || (!q.complete && q.destroyed)) return Y();
    const i = q.socket; i?.setTimeout(0); i?.setKeepAlive(true, 3e4);
    wh(r, 200, "text/event-stream", { Connection: "keep-alive", "X-Accel-Buffering": "no" });
    S.add(r); X();
    if (!k) k = uR(setInterval(() => { for (const l of S) J(l, ": keepalive\n\n"); }, K));
    const $ = () => R(r);
    hk(q, r, $); i?.once("close", $);
    L = mx(L, s.g);
    J(r, sse("snapshot", { ...s.n, gen: s.g }));
    for (const l of f) { if (!S.has(r)) break; J(r, l); }
  };

  const x = async (): Promise<void> => {
    if (E) return E;
    if (P) try { await P; } catch {}
    const s = V; X(true); Q.clear();
    for (const r of S) ds(r);
    S.clear(); V = D = undefined; A = G = L = Z = 0; U = W = "";
    if (s) return (E = new Promise<void>((r) => { try { s.close(() => r()); s.closeAllConnections?.(); } catch { r(); } }).finally(() => { E = undefined; }));
  };
  const y = async (): Promise<UiHandle> => {
    if (D && V) return D;
    if (P) return P;
    if (E) await E;
    return (P = (async () => {
      for (let i = 0; ; i++) {
        try {
          V = await new Promise<Server>((a, c) => {
            const z = http.createServer((q, r) => { void h(q, r).catch(() => tx(r, 500)); });
            z.requestTimeout = 15e3;
            const e = (v: Error) => { nt(() => z.close()); c(v); };
            z.once("error", e); z.listen({ host: H, port: 0, exclusive: true }, () => { z.off("error", e); a(z); });
          });
          break;
        } catch (e) { if (i > 1 || !/^E(ACCES|ADDRINUSE)$/.test((e as NodeJS.ErrnoException)?.code || "")) throw e; }
      }
      const a = V.address();
      if (!a || typeof a === "string") { nt(() => V!.close()); V = undefined; throw new Error("bind"); }
      A = a.port; U = o.token || generateUiToken();
      D = { url: `http://${H}:${A}/#token=${encodeURIComponent(U)}`, port: A, close: x, publish: b };
      Y(); return D;
    })().finally(() => { P = undefined; }));
  };
  return { start: y, stop: x, publish: b, status: () => ({ running: !!(V && D), url: D?.url ?? null, port: V ? A : null, clients: S.size }), getHandle: () => D ?? null };
}
