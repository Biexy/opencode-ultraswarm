import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { LeaseRecord, MessageRecord, SwarmRecord, UiBarrier, UiHandle, WorkerDiffStat, WorkerRecord } from "./types.ts";
import { MAX_UI_BODY_BYTES, MAX_UI_CLIENTS, UI_SECURITY_HEADERS, generateUiToken, verifyUiRequest, type HeaderBag } from "./security.ts";
import { UI_ASSETS } from "./ui-assets.ts";

export const DEFAULT_UI_IDLE_TTL_MS = 15 * 60_000;
const TEXT = "text/plain; charset=utf-8";

export interface UiStats { headSeq: number; tokens: number; turns: number; elapsedMs: number; budgetPct: number; costUsd: number; maxTokens: number; maxMinutes: number; maxCostUsd: number | null; }
export interface UiSnapshotInput {
  swarm: SwarmRecord | null; workers: readonly WorkerRecord[]; leases: readonly LeaseRecord[];
  messages: readonly MessageRecord[]; headSeq?: number; now?: number;
  barriers?: readonly UiBarrier[]; unmerged?: number; diffStats?: Readonly<Record<string, WorkerDiffStat>>;
}
export interface UiSnapshot extends Omit<UiSnapshotInput, "now" | "headSeq"> { stats: UiStats; }
export interface UiOptions {
  getSnapshot: () => UiSnapshot | UiSnapshotInput | Promise<UiSnapshot | UiSnapshotInput>;
  idleTtlMs?: number; maxClients?: number; maxBodyBytes?: number; keepaliveMs?: number; token?: string; onIdleStop?: () => void;
}
export interface UiStatus { running: boolean; url: string | null; port: number | null; clients: number; }
export interface UiController { start: () => Promise<UiHandle>; stop: () => Promise<void>; publish: (event: string, data: unknown) => void; status: () => UiStatus; getHandle: () => UiHandle | null; }

export function buildUiSnapshot(input: UiSnapshotInput): UiSnapshot {
  const sw = input.swarm, now = input.now ?? Date.now();
  const maxMsgSeq = input.messages.reduce((acc, m) => Math.max(acc, Number(m.seq) || 0), 0);
  const headSeq = Math.max(Number(input.headSeq) || 0, maxMsgSeq);
  const elapsedMs = sw ? Math.max(0, (sw.status === "stopped" ? sw.updatedAt : now) - sw.createdAt) : 0;
  const pct = (u: number, m: number | null) => (m && m > 0 ? (u / m) * 100 : 0);
  return {
    swarm: sw, workers: input.workers, leases: input.leases, messages: input.messages.slice(-500),
    stats: {
      headSeq, tokens: sw?.tokensUsed ?? 0, turns: sw?.turnsUsed ?? 0, elapsedMs,
      budgetPct: sw ? Math.round(Math.max(pct(sw.tokensUsed, sw.maxTokens), pct(elapsedMs, sw.maxMinutes * 60_000), pct(sw.costUsd, sw.maxCostUsd))) : 0,
      costUsd: sw?.costUsd ?? 0, maxTokens: sw?.maxTokens ?? 0, maxMinutes: sw?.maxMinutes ?? 0, maxCostUsd: sw?.maxCostUsd ?? null,
    },
    ...(input.barriers !== undefined ? { barriers: [...input.barriers] } : {}),
    ...(input.unmerged !== undefined ? { unmerged: input.unmerged } : {}),
    ...(input.diffStats !== undefined ? { diffStats: input.diffStats } : {}),
  };
}

function send(res: ServerResponse, status: number, type: string, body: string, extra?: Record<string, string>, onDone?: () => void): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...UI_SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(Buffer.byteLength(body, "utf8")), ...extra });
  res.end(body, onDone);
}

function formatSse(event: string, data: unknown): string {
  const ev = String(event || "message").replace(/[^a-zA-Z0-9._-]/g, "_") || "message";
  const seq = data && typeof data === "object" && Number.isInteger((data as { seq?: unknown }).seq) ? (data as { seq: number }).seq : 0;
  return `${seq > 0 ? `id: ${seq}\n` : ""}event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function createUiController(options: UiOptions): UiController {
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_UI_IDLE_TTL_MS, maxClients = Math.max(1, options.maxClients ?? MAX_UI_CLIENTS);
  const maxBodyBytes = Math.max(1, options.maxBodyBytes ?? MAX_UI_BODY_BYTES), keepaliveMs = Math.max(1_000, options.keepaliveMs ?? 25_000);
  const clients = new Set<ServerResponse>();
  let server: Server | null = null, handle: UiHandle | null = null, starting: Promise<UiHandle> | null = null, closing: Promise<void> | null = null;
  let port = 0, token = "", idleTimer: ReturnType<typeof setTimeout> | null = null, pingTimer: ReturnType<typeof setInterval> | null = null, snapTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (idle: boolean, ping: boolean) => { if (idle && idleTimer) { clearTimeout(idleTimer); idleTimer = null; } if (ping && pingTimer) { clearInterval(pingTimer); pingTimer = null; } if (ping && snapTimer) { clearTimeout(snapTimer); snapTimer = null; } };
  const armIdle = () => {
    clearTimers(true, false);
    if (!server || clients.size > 0 || idleTtlMs <= 0) return;
    idleTimer = setTimeout(() => { idleTimer = null; if (clients.size === 0 && server) void stop().then(() => { try { options.onIdleStop?.(); } catch {} }); }, idleTtlMs);
    idleTimer.unref?.();
  };
  const drop = (res: ServerResponse) => { if (clients.delete(res) && clients.size === 0) { clearTimers(false, true); armIdle(); } };
  const write = (res: ServerResponse, frame: string) => { if (res.writableEnded || res.destroyed) return drop(res); try { res.write(frame); } catch { drop(res); res.destroy(); } };
  const readSnap = async (): Promise<UiSnapshot> => { const raw = await options.getSnapshot(); return "stats" in raw ? raw : buildUiSnapshot(raw); };
  const pushAll = (ev: string, data: unknown) => { const f = formatSse(ev, data); for (const r of [...clients]) write(r, f); };
  const publish = (event: string, data: unknown) => {
    if (!server || clients.size === 0) return;
    pushAll(event, data);
    if (!snapTimer && /^(?:roster|budget|swarm|lease)\.updated$/.test(event)) {
      snapTimer = setTimeout(() => { snapTimer = null; if (server && clients.size > 0) void readSnap().then((sn) => { if (server && clients.size > 0) pushAll("snapshot", sn); }).catch(() => {}); }, 30);
      snapTimer.unref?.();
    }
  };

  const onRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const hdrs = req.headers as HeaderBag, clRaw = req.headers["content-length"];
    if (clRaw !== undefined) {
      const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw);
      if (!Number.isFinite(cl) || cl < 0) return send(res, 400, TEXT, "invalid content-length");
      if (cl > maxBodyBytes) return send(res, 413, TEXT, "payload too large", { Connection: "close" }, () => { try { req.destroy(); } catch {} });
    }
    let rx = 0; req.on("data", (c: Buffer | string) => { rx += typeof c === "string" ? Buffer.byteLength(c, "utf8") : c.byteLength; if (rx <= maxBodyBytes) return; if (!res.headersSent) send(res, 413, TEXT, "payload too large", { Connection: "close" }, () => { try { req.destroy(); } catch {} }); else { drop(res); res.destroy(); req.destroy(); } });
    const base = verifyUiRequest(hdrs, port, token, { requireAuth: false });
    if (!base.ok) return send(res, base.status ?? 403, TEXT, base.reason ?? "forbidden");
    if (req.method !== "GET") return send(res, 405, TEXT, "method not allowed", { Allow: "GET" });
    let pathname = "/";
    try { const u = new URL(req.url || "/", "http://127.0.0.1"); if (u.searchParams.has("token")) return send(res, 400, TEXT, "pass token via #token= fragment"); pathname = u.pathname; } catch { return send(res, 400, TEXT, "invalid url"); }
    const asset = UI_ASSETS[pathname];
    if (asset) return send(res, 200, asset.type, asset.body);
    if (pathname !== "/events") return send(res, 404, TEXT, "not found");
    const auth = verifyUiRequest(hdrs, port, token, { requireAuth: true });
    if (!auth.ok) return send(res, auth.status ?? 401, TEXT, auth.reason ?? "unauthorized");
    if (clients.size >= maxClients) return send(res, 503, TEXT, "max clients reached");
    let snap: UiSnapshot; try { snap = await readSnap(); } catch { return send(res, 500, TEXT, "snapshot unavailable"); }
    if (!server || res.headersSent || res.writableEnded || res.destroyed || (req.destroyed && !req.complete) || res.socket?.destroyed) return;
    if (clients.size >= maxClients) return send(res, 503, TEXT, "max clients reached");
    req.socket?.setTimeout?.(0); req.socket?.setNoDelay?.(true);
    res.writeHead(200, { ...UI_SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    clients.add(res); clearTimers(true, false);
    if (!pingTimer) { pingTimer = setInterval(() => { for (const r of [...clients]) write(r, ": keepalive\n\n"); }, keepaliveMs); pingTimer.unref?.(); }
    const onClose = () => drop(res);
    req.on("close", () => { if (!req.complete) onClose(); });
    req.on("aborted", onClose); res.on("close", onClose); res.on("error", onClose); req.socket?.once?.("close", onClose);
    write(res, formatSse("snapshot", snap));
  };

  const stop = async (): Promise<void> => {
    if (closing) return closing;
    if (starting) { try { await starting; } catch {} }
    const srv = server; clearTimers(true, true);
    for (const r of [...clients]) { clients.delete(r); try { r.destroy(); } catch {} }
    server = null; handle = null; port = 0; token = "";
    if (!srv) return;
    closing = new Promise<void>((resolve) => { try { srv.close(() => resolve()); srv.closeIdleConnections?.(); srv.closeAllConnections?.(); } catch { resolve(); } }).finally(() => { closing = null; });
    return closing;
  };
  const start = async (): Promise<UiHandle> => {
    if (handle && server) return handle;
    if (starting) return starting;
    if (closing) await closing;
    starting = new Promise<UiHandle>((resolve, reject) => {
      const srv = http.createServer((req, res) => { void onRequest(req, res).catch(() => send(res, 500, TEXT, "internal error")); });
      srv.requestTimeout = 0; srv.keepAliveTimeout = 5_000; srv.headersTimeout = 10_000;
      const onErr = (err: Error) => { srv.off("error", onErr); try { srv.close(); } catch {} reject(err); };
      srv.once("error", onErr);
      srv.listen(0, "127.0.0.1", () => {
        srv.off("error", onErr);
        const addr = srv.address();
        if (!addr || typeof addr === "string") { srv.close(); return reject(new Error("failed to bind loopback ui")); }
        server = srv; port = addr.port; token = options.token || generateUiToken();
        handle = { url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(token)}`, port, close: stop, publish };
        armIdle(); resolve(handle);
      });
    }).finally(() => { starting = null; });
    return starting;
  };
  return { start, stop, publish, status: () => ({ running: Boolean(server && handle), url: handle?.url ?? null, port: server ? port : null, clients: clients.size }), getHandle: () => handle };
}
