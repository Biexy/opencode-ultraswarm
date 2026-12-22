"use strict";
const plugin = require("@opencode/plugin"), ui = require("@opencode/ui");
const RPC = "ultraswarm.v1", CAP = 128, PING_MS = 240000;
const C = Object.freeze({ ok: "status-success", w: "status-warning", e: "status-danger", i: "status-info", m: "text-muted", b: "text-base", s: "text-strong", a: "text-interactive" });
const PT = Object.freeze({ billing_exhausted: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst", budget: "bud", max_turns: "turn", interrupted: "int", halted: "halt", stalled: "stl", coordinator_failed: "err" });
const PR_H = Object.freeze({ billing_exhausted: "quota exhausted", rate_limited: "rate limited", network_offline: "network offline", restarted: "restarted", budget: "budget limit", max_turns: "max turns", interrupted: "interrupted", halted: "halted", stalled: "stalled", coordinator_failed: "coordinator error", manual: "paused manually" });
const isErr = (r) => r === "billing_exhausted" || r === "halted" || r === "coordinator_failed";
const isSes = (id) => String(id || "").startsWith("ses");
const cleanLine = (v, n) => { const s = String(v || "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "\u2026" : s; };
const cleanRole = (v) => cleanLine(v, 28);
const slugKey = (v) => String(v || "x").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "x";
const fmtAge = (ts) => { if (!ts) return ""; const s = Math.max(0, Math.floor((Date.now() - ts) / 1000)); return s >= 3600 ? Math.floor(s / 3600) + "h" + Math.floor((s % 3600) / 60) + "m" : s >= 60 ? Math.floor(s / 60) + "m" + (s % 60) + "s" : s + "s"; };
const getPerm = (w, sesSvc) => {
  if (w && w.pendingPrompt && typeof w.pendingPrompt === "object") {
    const k = w.pendingPrompt.kind === "ask" ? "ask" : "perm";
    return { kind: k, action: cleanLine(w.pendingPrompt.action || k, 20), summary: cleanLine(w.pendingPrompt.summary || "", 64), since: w.pendingPrompt.since || 0 };
  }
  if (sesSvc && isSes(w && w.sessionId) && typeof sesSvc.Get === "function") {
    const st = safe(() => { const r = sesSvc.Get(w.sessionId); return r && r.status; });
    if (st === "waiting-permission" || st === "waiting-question") {
      const k = st === "waiting-question" ? "ask" : "perm";
      return { kind: k, action: k, summary: "Waiting in worker tab", since: 0 };
    }
  }
  return null;
};
const GL = Object.freeze({ working: "\u25cf", paused: "\u25d0", waiting: "\u25cb", queued: "\u25cc" });
const TH_GL = Object.freeze({ pending: "\u25cb", active: "\u25cf", blocked: "!", unmerged: "\u25d0", done: "\u2713" });
const TV = Object.freeze({ info: "default", success: "success", warning: "default", error: "error" });
const T = Object.freeze({ size: 11, noWrap: true, shrink: false });
const TF = Object.freeze({ size: 11, noWrap: true, truncate: true, grow: 1, shrink: true, minW: 0 });
const TM = Object.freeze({ size: 10, noWrap: true, shrink: false, mono: true, tabular: true });
const ROW = Object.freeze({ w: "full", h: 24, gap: 6, align: "center", px: 8, radius: 4, minW: 0 });
const PROW = Object.freeze({ w: "full", gap: 6, align: "center", px: 10, py: 4, minW: 0 });
const META = Object.freeze({ key: "usw-meta", w: "full", gap: 6, align: "center", px: 8, py: 2, minW: 0 });
const GAUGE = Object.freeze({ gap: 0, align: "center", shrink: false });
const CLK = Object.freeze({ cursor: "pointer", hover: "surface-hover" });
const BOX = Object.freeze({ key: "usw-box", w: "full", gap: 2, py: 4, minW: 0 });
const LIST = Object.freeze({ key: "usw-list", w: "full", maxH: 216, scrollY: true, gap: 1, minW: 0 });
const B_BOT = Object.freeze([0, 0, 1, 0]);
const KIND_ITEMS = Object.freeze([
  { id: "all", icon: "comment", label: "All" },
  { id: "brief", icon: "status", label: "Brief" },
  { id: "done", icon: "complete", label: "Done" },
  { id: "blocker", icon: "outline-hexagonal-warning", label: "Blocker" },
]);
const has = (o, k) => Boolean(o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k));
const safe = (f) => { try { return f(); } catch (_e) { return undefined; } };
const tx = (s, c, x) => ui.text(String(s), x ? { ...T, color: c, ...x } : { ...T, color: c });
const tok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n > 0 ? n : 0));
const sm = (m) => String(m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-");
const isSet = (w) => w.state === "stopped" || w.state === "killed" || (w.state === "waiting" && w.workspace === "worktree" && Boolean(w.mergedAt));
const rk = (w, sesSvc) => (getPerm(w, sesSvc) ? -1 : w.state === "working" ? 0 : w.state === "paused" ? (w.pauseReason === "billing_exhausted" || w.pauseReason === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === "worktree" ? (w.mergedAt ? 6 : 3) : 4)
  : w.state === "queued" ? 5 : w.state === "stopped" ? 7 : w.state === "killed" ? 8 : 9);
const sortW = (ws, sesSvc) => (Array.isArray(ws) ? ws.filter((w) => w && typeof w === "object").map((w, i) => [rk(w, sesSvc), i, w]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]) : []);
const evData = (ev, k) => { const p = ev && ev.data; return p && typeof p === "object" ? (p[k] == null && p.data && typeof p.data === "object" ? p.data : p) : null; };
const rpcOut = (r) => { const j = r && r.ok && r.json; return has(j, "output") ? [j.output] : has(j && j.data, "output") ? [j.data.output] : null; };
const fmtClock = (ts) => { if (!ts) return ""; const d = new Date(ts); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0"); };
const segVal = (ev) => (typeof ev === "string" ? ev : (ev && typeof ev.value === "string" ? ev.value : ev && typeof ev.id === "string" ? ev.id : ""));
const fmtBar = (list) => {
  const clean = list.map((t) => String(t || "").replace(/^@/, "")).filter(Boolean);
  if (!clean.length) return "";
  return clean.length > 3 ? clean.slice(0, 3).join(", ") + " +" + (clean.length - 3) : clean.join(", ");
};
const humanReason = (r) => PR_H[r] || String(r || "").replace(/_/g, " ");
const splitLeadJson = (s) => {
  if (s[0] !== "{") return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return [s.slice(0, i + 1), s.slice(i + 1).trim()];
    }
  }
  return null;
};
const cleanCopy = (s) => String(s || "")
  .replace(/merge_worker\(([^,)]+),\s*mode=["']([^"']+)["']\)\s*failed:\s*/i, "Merge failed $1 ($2): ")
  .replace(/(?:Run\s+)?\/swarm\s+model\s+(?:[\w-]+\s+)?<p\/id>(?:\s*&&\s*\/swarm\s+resume)?/gi, "Use /swarm models, then switch model and resume")
  .replace(/\b(billing_exhausted|rate_limited|network_offline|max_turns|coordinator_failed)\b/g, (m) => humanReason(m));
const humanizeBody = (raw, expanded) => {
  const s = String(raw || "").trim();
  if (!s) return { head: "", sub: "", tone: C.b, hasMore: false };
  const b0 = s.replace(/^(?:(?:@[\w-]+|\[[\w-]+\])\s+)+/, "");
  const split = splitLeadJson(b0);
  if (split) {
    const obj = safe(() => JSON.parse(split[0]));
    const trail = split[1] ? cleanCopy(split[1]) : "";
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      if (obj.barrier_broken) {
        const r = humanReason(obj.reason || "failed");
        const mdl = obj.model ? " (" + sm(obj.model) + ")" : "";
        const bid = obj.barrier ? " \u00b7 " + obj.barrier : "";
        const bits = [];
        if (Array.isArray(obj.failed) && obj.failed.length) bits.push("failed: " + obj.failed.join(", "));
        if (Array.isArray(obj.pending) && obj.pending.length) bits.push("pending: " + obj.pending.join(", "));
        if (Array.isArray(obj.done) && obj.done.length) bits.push("done: " + obj.done.join(", "));
        if (obj.salvage && typeof obj.salvage === "object") {
          const sv = Object.keys(obj.salvage).map((k) => { const v = obj.salvage[k]; return k + "=" + (v && typeof v === "object" && v.refName ? v.refName : String(v)); });
          if (sv.length) bits.push("salvage: " + sv.join(", "));
        } else if (obj.salvageRef) bits.push("salvage: " + obj.salvageRef);
        if (trail) bits.push(trail);
        return { head: "! Barrier broken \u00b7 " + r + mdl + bid, sub: bits.join(" \u00b7 "), tone: C.e, hasMore: false };
      }
      if (obj.barrier_met) {
        const targets = Array.isArray(obj.done) ? obj.done.join(", ") : "";
        const bits = targets ? ["done: " + targets] : [];
        if (trail) bits.push(trail);
        return { head: "\u2713 Barrier met" + (obj.barrier ? " \u00b7 " + obj.barrier : ""), sub: bits.join(" \u00b7 "), tone: C.ok, hasMore: false };
      }
      const keys = Object.keys(obj);
      const pairs = keys.slice(0, expanded ? 12 : 5).map((k) => k.replace(/_/g, " ") + ": " + (Array.isArray(obj[k]) ? obj[k].join(",") : String(obj[k])));
      return { head: pairs.join(" \u00b7 "), sub: trail, tone: C.m, hasMore: keys.length > 5 };
    }
  }
  const clean = cleanCopy(s);
  const lines = clean.split("\n"), rest = lines.slice(1).join(" ").trim();
  const hasMore = lines.length > 3 || lines[0].length > 180 || rest.length > 180;
  if (expanded) return { head: clean, sub: "", tone: C.b, hasMore };
  const head = lines[0].length > 180 ? lines[0].slice(0, 179) + "\u2026" : lines[0];
  return { head, sub: rest.length > 180 ? rest.slice(0, 179) + "\u2026" : rest, tone: C.b, hasMore };
};
const mkFrame = (props, kids) => (typeof ui.frame === "function" ? ui.frame(props, kids) : ui.col(props, kids));
const mkBtn = (label, onPress, opts) => {
  const o = opts || {};
  if (typeof ui.button === "function") return ui.button({ text: label, label, size: "small", variant: o.variant || "ghost", icon: o.icon, shrink: false, onPress, key: o.key });
  return ui.row({ ...CLK, key: o.key, px: 4, py: 2, radius: 4, align: "center", shrink: false, onPress }, [tx(label, o.color || C.b, { size: 10 })]);
};
const mkIconBtn = (icon, label, onPress, opts) => {
  const o = opts || {};
  if (typeof ui.iconButton === "function") return ui.iconButton({ key: o.key, icon, label, size: "small", variant: o.variant || "ghost", shrink: false, onPress });
  return mkBtn(o.fallback || label, onPress, { key: o.key, variant: o.variant, color: o.color });
};
const mkPill = (spec) => {
  if (typeof ui.pill === "function") return ui.pill(spec);
  const col = spec.tone === "danger" ? C.e : spec.tone === "warning" ? C.w : spec.tone === "success" ? C.ok : C.a;
  return ui.row({ ...CLK, key: spec.key, px: 6, py: 2, radius: 4, align: "center", onPress: spec.onPress }, [tx(spec.text, col, { size: 11 })]);
};
const mkSeg = (spec) => ui.row({ key: spec.key, gap: 2, align: "center", shrink: false }, spec.items.map((it) => {
  const active = it.id === spec.value;
  return mkBtn(it.label, () => spec.onChange(it.id), {
    key: spec.key + "-" + it.id,
    variant: active ? "secondary" : "ghost",
    color: active ? C.s : C.m,
  });
}));
const mkCode = (text, key, full) => {
  const s = String(text || "");
  if (typeof ui.code === "function") {
    const node = safe(() => ui.code({ key, content: s, language: "diff", wrap: true, lineNumbers: true, maxLines: full ? 120 : 32 }));
    if (node) return node;
  }
  return ui.text(s, { key, size: 10, mono: true, wrap: true, color: C.b, minW: 0 });
};
const mkGauge = (pct) => {
  const fill = pct <= 0 ? 0 : Math.min(4, Math.ceil(Math.min(100, pct) / 25));
  const gCol = pct >= 100 ? C.e : pct >= 80 ? C.w : C.i;
  const kids = [];
  if (fill > 0) kids.push(tx("\u2501".repeat(fill), gCol, TM));
  if (fill < 4) kids.push(tx("\u2500".repeat(4 - fill), C.m, TM));
  return ui.row(GAUGE, kids);
};
const capPut = (map, k, v, max) => {
  if (map.has(k)) map.delete(k);
  else if (map.size >= max) { const f = map.keys().next().value; if (f !== undefined) map.delete(f); }
  map.set(k, v);
};

module.exports = plugin.defineWindow((ctx) => {
  const Srv = safe(() => ctx.GetService("Server")), Ses = safe(() => ctx.GetService("Sessions"));
  if (!Srv || !Ses) return;
  const Toast = safe(() => ctx.GetService("Toast")), Tabs = safe(() => ctx.GetService("Tabs"));
  const Sys = safe(() => ctx.GetService("System")), App = safe(() => ctx.GetService("App"));
  const Layout = safe(() => ctx.GetService("Layout")), Dialog = safe(() => ctx.GetService("Dialog"));
  const Models = safe(() => ctx.GetService("Models")), Store = safe(() => ctx.GetService("Store"));
  const uiStore = safe(() => (Store && typeof Store.Value === "function" ? Store.Value("ui", { dismissed: {} }) : null));
  const CID = "gui-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const CLI = Object.freeze({ client: "gui", clientId: CID });
  const sig = ctx.CreateSignal(), snaps = new Map(), boards = new Map(), seen = new Set(), busy = new Set(), bBusy = new Set(), pingAt = new Map();
  const autoOpened = new Set(), dismissedIds = new Set(), expPosts = new Set(), spools = new Map(), spoolBusy = new Set(), spoolErr = new Map();
  const openDiffs = new Set(), fullDiffs = new Set(), diffsCache = new Map(), diffBusy = new Set();
  let dead = false, byeSent = false, open = true, showSet = false, pShowSet = false, postOpen = false, planOpen = true;
  let aSid = "", aDir = "", aSrv = "", pSid = "", gen = 0, kaTimer = null, kaTask = null, splitSize = 280, splitTouched = false, sideSized = false;
  let panelMounted = false, panelOpen = false, lastSwId = "", kFilt = "all", wFilt = "", qText = "", bTab = "roster", bVer = 0, jumpIdx = -1;
  let feedSig = "", rowVerMap = new Map(), lastFeedSeq = 0, atBottom = true, newBelow = 0;

  safe(() => {
    const raw = uiStore ? (typeof uiStore.Get === "function" ? uiStore.Get() : typeof uiStore.get === "function" ? uiStore.get() : uiStore.value) : null;
    const dm = raw && typeof raw === "object" && raw.dismissed && typeof raw.dismissed === "object" ? raw.dismissed : null;
    if (dm) for (const k of Object.keys(dm)) if (dm[k]) dismissedIds.add(k);
  });
  const saveDismissed = () => {
    const obj = {};
    let n = 0;
    for (const k of dismissedIds) { obj[k] = 1; if (++n >= 32) break; }
    const val = { dismissed: obj };
    safe(() => {
      if (!uiStore) return;
      if (typeof uiStore.Set === "function") uiStore.Set(val);
      else if (typeof uiStore.set === "function") uiStore.set(val);
      else uiStore.value = val;
    });
  };
  const clearEphemeralCaches = () => {
    expPosts.clear(); spools.clear(); spoolBusy.clear(); spoolErr.clear(); rowVerMap.clear();
    openDiffs.clear(); fullDiffs.clear(); diffsCache.clear(); diffBusy.clear();
    feedSig = ""; lastFeedSeq = 0; atBottom = true; newBelow = 0;
  };
  const bumpRowVer = (seq) => { if (seq != null) rowVerMap.set(seq, (rowVerMap.get(seq) || 0) + 1); };
  const sizeSideOnce = () => {
    if (sideSized || !Layout) return;
    sideSized = true;
    const vw = safe(() => {
      if (typeof App?.WindowWidth === "function") return App.WindowWidth();
      if (typeof Layout.ViewportWidth === "function") return Layout.ViewportWidth();
      return 0;
    });
    const target = typeof vw === "number" && vw >= 640 ? Math.max(340, Math.min(420, Math.round(vw * 0.30))) : 380;
    if (typeof Layout.ResizeSide === "function") safe(() => Layout.ResizeSide(target));
    if (typeof Layout.SetPanelCompact === "function") safe(() => Layout.SetPanelCompact("board", true));
  };

  const qEd = safe(() => (typeof ctx.CreateEditor === "function" ? ctx.CreateEditor("") : null));
  const readEd = () => {
    if (!qEd) return qText;
    const v = safe(() => (typeof qEd.Value === "function" ? qEd.Value() : typeof qEd.Text === "function" ? qEd.Text() : typeof qEd.value === "string" ? qEd.value : qText));
    return typeof v === "string" ? v : qText;
  };
  if (qEd && qEd.Changed && typeof qEd.Changed.Connect === "function") safe(() => qEd.Changed.Connect(() => { qText = readEd(); bVer += 1; draw(); }));
  const live = () => Boolean(Srv && typeof Srv.IsLive === "function" && Srv.IsLive());
  const canWrite = () => !(Srv && typeof Srv.CanWrite === "function" && safe(() => Srv.CanWrite()) === false);
  const draw = () => { if (!dead && sig) safe(() => sig.Fire()); };
  const ro = (d, s, t) => ({ timeout: t || 10, ...(d ? { directory: d } : {}), ...(s ? { server: s } : {}) });

  const touchSeen = (k) => {
    if (!k) return;
    if (seen.has(k)) seen.delete(k);
    else if (seen.size >= CAP) {
      for (const ek of seen) { if (ek !== aSid) { seen.delete(ek); break; } }
      if (seen.size >= CAP) { const f = seen.values().next().value; if (f !== undefined) seen.delete(f); }
    }
    seen.add(k);
  };
  const putMap = (map, k, v, pin, dropSet) => {
    if (!k) return;
    if (map.has(k)) map.delete(k);
    else if (map.size >= CAP) {
      for (const ek of map.keys()) { if (ek !== aSid && ek !== pin) { map.delete(ek); if (dropSet) dropSet.delete(ek); break; } }
      if (map.size >= CAP) { const f = map.keys().next().value; if (f !== undefined) { map.delete(f); if (dropSet) dropSet.delete(f); } }
    }
    map.set(k, v);
  };

  const ping = (d, s, force) => {
    if (dead || !safe(live)) return;
    const k = (s || "") + "|" + (d || ""), now = Date.now(), prev = pingAt.get(k) || 0;
    if (!force && now - prev < PING_MS) return;
    capPut(pingAt, k, now, 64);
    safe(() => task.spawn(async () => {
      try { const r = await Srv.RpcAsync(RPC, "ping", CLI, ro(d, s)); if (!r || !r.ok) pingAt.delete(k); } catch (_e) { pingAt.delete(k); }
    }));
  };

  const load = (sid, d, s, force) => {
    if (dead || !sid || !safe(live) || (!force && (seen.has(sid) || busy.has(sid)))) return;
    const g = gen; busy.add(sid);
    safe(() => task.spawn(async () => {
      try {
        const u = rpcOut(await Srv.RpcAsync(RPC, "snapshot", { sessionID: sid, client: "gui", clientId: CID }, ro(d, s)));
        if (dead || g !== gen || !u) return;
        touchSeen(sid); setSnap(sid, u[0]);
      } catch (_e) {} finally { if (g === gen) busy.delete(sid); }
    }));
  };

  const loadBoard = (sid, d, s, force) => {
    if (dead || !sid || !safe(live) || (!force && (boards.has(sid) || bBusy.has(sid)))) return;
    const g = gen; bBusy.add(sid);
    safe(() => task.spawn(async () => {
      try {
        const u = rpcOut(await Srv.RpcAsync(RPC, "board", { sessionID: sid, client: "gui", clientId: CID }, ro(d, s)));
        if (dead || g !== gen || !u) return;
        setBoard(sid, u[0]);
      } catch (_e) {} finally { if (g === gen) bBusy.delete(sid); }
    }));
  };

  const loadSpool = (sid, seq) => {
    if (dead || !sid || !seq || !safe(live) || spoolBusy.has(seq)) return;
    const g = gen; spoolBusy.add(seq); spoolErr.delete(seq); draw();
    safe(() => task.spawn(async () => {
      try {
        const u = rpcOut(await Srv.RpcAsync(RPC, "spool", { sessionID: sid, seq, client: "gui", clientId: CID }, ro(aDir, aSrv, 15)));
        const res = u && u[0] && typeof u[0] === "object" ? u[0] : null;
        if (dead || g !== gen) return;
        if (res && res.ok) capPut(spools, seq, { body: String(res.body || ""), truncated: Boolean(res.truncated) }, 32);
        else capPut(spoolErr, seq, String((res && res.error) || "Failed to load spooled post"), 32);
      } catch (_e) {
        if (!dead && g === gen) capPut(spoolErr, seq, "Failed to load spooled post", 32);
      } finally {
        if (g === gen) spoolBusy.delete(seq);
        bumpRowVer(seq); draw();
      }
    }));
  };

  const loadDiff = (sid, worker, salvage) => {
    if (dead || !sid || !worker || !safe(live) || diffBusy.has(worker)) return;
    const g = gen; diffBusy.add(worker); draw();
    safe(() => task.spawn(async () => {
      try {
        const payload = { sessionID: sid, worker, client: "gui", clientId: CID, ...(salvage ? { salvage: true } : {}) };
        const u = rpcOut(await Srv.RpcAsync(RPC, "diff", payload, ro(aDir, aSrv, 20)));
        const res = u && u[0] && typeof u[0] === "object" ? u[0] : null;
        if (dead || g !== gen) return;
        if (res && res.ok) capPut(diffsCache, worker, { ok: true, diff: String(res.diff || ""), truncated: Boolean(res.truncated) }, 16);
        else capPut(diffsCache, worker, { ok: false, error: String((res && res.error) || "No diff available") }, 16);
      } catch (_e) {
        if (!dead && g === gen) capPut(diffsCache, worker, { ok: false, error: "Diff request failed" }, 16);
      } finally {
        if (g === gen) diffBusy.delete(worker);
        draw();
      }
    }));
  };

  const openPanel = (sid) => {
    const id = sid || aSid;
    const sn = id ? snaps.get(id) : null, swId = sn && sn.swarm && sn.swarm.id ? sn.swarm.id : lastSwId;
    if (swId) { dismissedIds.delete(swId); saveDismissed(); }
    const wasOpen = panelOpen;
    panelOpen = true;
    if (Layout && typeof Layout.OpenPanel === "function") {
      safe(() => Layout.OpenPanel("board", id ? { sessionId: id, mode: "open" } : { mode: "open" }));
    } else if (!wasOpen && Layout && typeof Layout.TogglePanel === "function") {
      safe(() => Layout.TogglePanel("board", id ? { sessionId: id } : undefined));
    }
    sizeSideOnce();
    if (id) loadBoard(id, aDir, aSrv, true);
  };

  const togglePanel = (sid) => {
    const id = sid || aSid;
    const sn = id ? snaps.get(id) : null, swId = sn && sn.swarm && sn.swarm.id ? sn.swarm.id : lastSwId;
    panelOpen = !panelOpen;
    if (swId) {
      if (panelOpen) dismissedIds.delete(swId);
      else dismissedIds.add(swId);
      saveDismissed();
    }
    if (Layout && typeof Layout.TogglePanel === "function") {
      safe(() => Layout.TogglePanel("board", id ? { sessionId: id } : undefined));
    }
    if (id && panelOpen) loadBoard(id, aDir, aSrv, true);
  };

  const setSnap = (sid, raw) => {
    const prev = snaps.get(sid), ok = raw && typeof raw === "object" && raw.swarm ? raw : null;
    const csid = ok && ok.swarm.coordinatorSessionId ? ok.swarm.coordinatorSessionId : "";
    if (ok) {
      if (ok.swarm.id && ok.swarm.id !== lastSwId) { lastSwId = ok.swarm.id; clearEphemeralCaches(); }
      if (Array.isArray(ok.workers)) for (const w of ok.workers) if (w && w.sessionId) putMap(snaps, w.sessionId, ok, csid, seen);
      putMap(snaps, sid, ok, csid, seen);
      if (csid) putMap(snaps, csid, ok, csid, seen);
      if (ok.swarm.status === "active" && ok.swarm.id && !autoOpened.has(ok.swarm.id) && !dismissedIds.has(ok.swarm.id) && Layout && (typeof Layout.OpenPanel === "function" || typeof Layout.TogglePanel === "function")) {
        if (autoOpened.size >= 64) { const f = autoOpened.values().next().value; if (f !== undefined) autoOpened.delete(f); }
        autoOpened.add(ok.swarm.id);
        openPanel(csid || sid);
      }
    } else {
      putMap(snaps, sid, null, "", seen);
      if (prev && prev.swarm && prev.swarm.id) {
        for (const e of snaps.entries()) if (e[1] && e[1].swarm && e[1].swarm.id === prev.swarm.id) snaps.set(e[0], null);
      }
    }
    if (aSid && snaps.has(aSid)) { const av = snaps.get(aSid); snaps.delete(aSid); snaps.set(aSid, av); }
    if (ok || prev) draw();
  };
  const setBoard = (sid, raw) => {
    const ok = raw && typeof raw === "object" && raw.swarm ? raw : null;
    const csid = ok && ok.swarm.coordinatorSessionId ? ok.swarm.coordinatorSessionId : "";
    if (ok) {
      if (ok.swarm.id && ok.swarm.id !== lastSwId) { lastSwId = ok.swarm.id; clearEphemeralCaches(); }
      if (Array.isArray(ok.workers)) for (const w of ok.workers) if (w && w.sessionId) putMap(boards, w.sessionId, ok, csid);
      putMap(boards, sid, ok, csid);
      if (csid) putMap(boards, csid, ok, csid);
      const msgs = Array.isArray(ok.messages) ? ok.messages : [];
      const lastM = msgs.length ? msgs[msgs.length - 1] : null;
      const headS = ok.stats && ok.stats.headSeq != null ? ok.stats.headSeq : (lastM ? lastM.seq : 0);
      const sigStr = msgs.length + ":" + headS + ":" + (lastM ? String(lastM.body || "").length : 0);
      if (sigStr !== feedSig) {
        if (lastFeedSeq > 0 && headS > lastFeedSeq && !atBottom) newBelow += Math.max(1, headS - lastFeedSeq);
        lastFeedSeq = headS;
        feedSig = sigStr;
        bVer += 1;
      }
    } else {
      putMap(boards, sid, null, "");
      if (feedSig !== "") { feedSig = ""; bVer += 1; }
    }
    draw();
  };

  const runControl = (sid, action, extra, confirmSpec) => {
    if (dead || !sid || !safe(live)) return;
    if (!canWrite()) {
      if (Toast && typeof Toast.Show === "function") safe(() => Toast.Show({ title: "Swarm", description: "Server is read-only; controls disabled.", variant: "default" }));
      return;
    }
    safe(() => task.spawn(async () => {
      try {
        if (confirmSpec && Dialog && typeof Dialog.ConfirmAsync === "function") {
          const ok = await Dialog.ConfirmAsync(confirmSpec);
          if (!ok) return;
        }
        const payload = { sessionID: sid, action, client: "gui", clientId: CID, ...(extra || {}) };
        const u = rpcOut(await Srv.RpcAsync(RPC, "control", payload, ro(aDir, aSrv, 30)));
        const res = u && u[0] && typeof u[0] === "object" ? u[0] : null;
        if (res && Toast && typeof Toast.Show === "function") {
          const defN = res.data && typeof res.data.deferred === "number" ? res.data.deferred : 0;
          const desc = defN > 0 ? "Switched (" + defN + " deferred to turn end)" : String(res.message || (res.ok ? "Done" : "Failed"));
          safe(() => Toast.Show({ title: "Swarm", description: desc, variant: res.ok ? "success" : "error" }));
        }
        if (action === "merge" || action === "merge_all" || action === "respawn" || action === "kill" || action === "stop") {
          diffsCache.clear();
        }
        load(sid, aDir, aSrv, true);
        if (panelMounted || boards.has(sid)) loadBoard(sid, aDir, aSrv, true);
      } catch (_e) {}
    }));
  };

  const pickModel = (sid, workerName) => {
    if (dead || !sid || !Dialog || typeof Dialog.SelectAsync !== "function") return;
    safe(() => task.spawn(async () => {
      try {
        const raw = Models && typeof Models.List === "function" ? await Models.List() : [];
        const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.models) ? raw.models : [];
        const options = arr.map((m) => {
          if (typeof m === "string") return { value: m, label: m };
          const pid = m && (m.providerId || m.providerID), mid = m && (m.modelId || m.id);
          const val = pid && mid ? pid + "/" + mid : (m && (m.value || mid || m.name));
          if (!val) return null;
          const opt = { value: String(val), label: String((m && (m.name || m.label)) || val) };
          if (pid) opt.description = String(pid);
          return opt;
        }).filter(Boolean).slice(0, 64);
        if (!options.length) {
          if (Toast && typeof Toast.Show === "function") safe(() => Toast.Show({ title: "Swarm", description: "No models available.", variant: "default" }));
          return;
        }
        const title = workerName === "all" ? "Switch model for all live workers" : "Switch model for " + workerName;
        const chosen = await Dialog.SelectAsync({ title, options });
        const val = typeof chosen === "string" ? chosen : (chosen && (chosen.value || chosen.id));
        if (val) runControl(sid, "model", { target: workerName, model: String(val) });
      } catch (_e) {}
    }));
  };

  const resync = (d, s) => {
    if (dead) return;
    gen += 1; seen.clear(); busy.clear(); bBusy.clear(); pingAt.clear(); diffsCache.clear(); diffBusy.clear(); spoolBusy.clear();
    const dd = d || aDir, ss = s || aSrv;
    ping(dd, ss, true);
    if (aSid) {
      load(aSid, dd, ss, true);
      if (panelMounted || boards.has(aSid)) loadBoard(aSid, dd, ss, true);
    }
    draw();
  };

  const attach = (s) => {
    if (dead) return;
    pSid = "";
    const sid = s && s.id || "", d = s && s.directory || "", sv = s && s.serverId || "";
    const same = sid === aSid && d === aDir && sv === aSrv;
    aSid = sid; aDir = d; aSrv = sv;
    if (sid) {
      ping(d, sv, false);
      load(sid, d, sv, false);
      if (panelMounted) loadBoard(sid, d, sv, false);
    }
    if (!same) draw();
  };

  const notify = (t) => {
    if (!Toast || typeof Toast.Show !== "function" || typeof t.message !== "string" || !t.message) return;
    const m = t.message, bt = typeof t.title === "string" && t.title ? t.title : "Swarm";
    const sp = { title: t.variant === "warning" && bt === "Swarm" ? "Swarm (warning)" : bt, description: m, variant: TV[t.variant] || "default" };
    if (/\n/.test(m)) sp.duration = 10;
    if (Layout && (typeof Layout.OpenPanel === "function" || typeof Layout.TogglePanel === "function")) {
      const targetSid = (typeof t.sessionID === "string" && t.sessionID) || aSid;
      sp.actions = [{ label: "Open Board", variant: "primary", run: () => openPanel(targetSid) }];
    }
    safe(() => Toast.Show(sp));
  };

  const nav = (sid) => { if (sid && Tabs && typeof Tabs.Open === "function") safe(() => Tabs.Open(aSrv ? { sessionId: sid, server: aSrv } : { sessionId: sid })); };
  const copyTxt = (s) => { if (s && Sys && typeof Sys.CopyText === "function") safe(() => Sys.CopyText(String(s))); };

  const startKeepalive = () => {
    if (typeof setInterval === "function") {
      kaTimer = setInterval(() => { if (!dead) ping(aDir, aSrv, false); }, PING_MS);
      if (kaTimer && typeof kaTimer.unref === "function") kaTimer.unref();
    } else if (typeof task !== "undefined" && typeof task.delay === "function") {
      const tick = () => { if (dead) return; ping(aDir, aSrv, false); kaTask = safe(() => task.delay(240, tick)); };
      kaTask = safe(() => task.delay(240, tick));
    } else if (typeof task !== "undefined" && typeof task.wait === "function") {
      safe(() => task.spawn(async () => {
        while (!dead) {
          const w = task.wait(240);
          if (!w || typeof w.then !== "function") break;
          await w;
          if (!dead) ping(aDir, aSrv, false);
        }
      }));
    }
  };

  safe(() => Ses.RoutedChanged.Connect((s) => safe(() => attach(s))));
  if (Srv.Connected) safe(() => Srv.Connected.Connect((up) => {
    if (dead || !up) return;
    safe(() => { const r = Ses.Routed(); if (r && r.id) { aSid = r.id; aDir = r.directory || ""; aSrv = r.serverId || ""; } resync(aDir, aSrv); });
  }));
  safe(() => Srv.OnEvent("rpc." + RPC + ".", { server: "*" }).Connect((ev) => {
    if (dead || !ev || typeof ev.type !== "string") return;
    safe(() => {
      const d = typeof ev.directory === "string" ? ev.directory : aDir, s = typeof ev.serverId === "string" ? ev.serverId : aSrv;
      if (ev.type === "rpc." + RPC + ".changed") {
        ping(d, s, false);
        const c = evData(ev, "sessionID");
        if (!c || c.sessionID === "*") resync(d, s);
        else if (typeof c.sessionID === "string" && c.sessionID) {
          if (has(c, "snapshot")) { touchSeen(c.sessionID); setSnap(c.sessionID, c.snapshot); }
          else load(c.sessionID, d, s, true);
          if (panelMounted || boards.has(c.sessionID)) loadBoard(c.sessionID, d, s, true);
        }
      } else if (ev.type === "rpc." + RPC + ".toast") {
        const t = evData(ev, "message");
        if (t && typeof t.message === "string" && t.message) { notify(t); ping(d, s, true); }
      }
    });
  }));
  safe(() => Srv.OnEvent("global.disposed", { server: "*" }).Connect(() => { seen.clear(); boards.clear(); pingAt.clear(); clearEphemeralCaches(); }));
  safe(() => ctx.Disposing.Connect((reason) => safe(() => {
    if (dead) return;
    dead = true; seen.clear(); busy.clear(); bBusy.clear(); boards.clear(); pingAt.clear(); clearEphemeralCaches();
    if (kaTimer != null && typeof clearInterval === "function") { clearInterval(kaTimer); kaTimer = null; }
    if (kaTask != null && typeof task !== "undefined" && typeof task.cancel === "function") { safe(() => task.cancel(kaTask)); kaTask = null; }
    const wc = safe(() => (App && typeof App.HostWindowCount === "function" ? App.HostWindowCount() : 1));
    const lastWin = typeof wc !== "number" || wc <= 1;
    const allowBye = reason === "quit" || reason === "disable" || lastWin;
    if (!byeSent && reason !== "reload" && allowBye && safe(live)) {
      byeSent = true;
      safe(() => task.spawn(async () => { try { await Srv.RpcAsync(RPC, "bye", CLI, ro(aDir, aSrv, 3)); } catch (_e) {} }));
    }
  })));
  safe(() => { const r = Ses.Routed(); if (r && r.id) attach(r); else ping("", "", true); });
  startKeepalive();

  const resolveSid = (props) => {
    const r = safe(() => Ses.Routed()), sid = (props && props.sessionId) || (r && r.id) || aSid;
    const dir = (props && props.directory) || (r && r.directory) || aDir;
    if (sid && sid !== aSid && sid !== pSid) { pSid = sid; safe(() => task.defer(() => attach({ id: sid, directory: dir, serverId: (r && r.serverId) || aSrv }))); }
    return sid;
  };
  const visibleSnap = (sid) => {
    const sn = sid ? snaps.get(sid) : null, sw = sn && sn.swarm;
    const isPost = Boolean(sw && sw.status === "stopped" && (sn.postStop || sn.unmerged > 0));
    return sw && (sw.status === "active" || sw.status === "paused" || isPost) ? { sn, sw, isPost } : null;
  };

  // 1. Left-Sidebar Slot (cardless flush rows + 1-click [Board] trigger)
  ctx.AddSlot({
    id: "swarm", at: "sidebar.section", order: 20,
    render: (view, props) => {
      try {
        const sid = resolveSid(props);
        return view.Memo("usw-sidebar", sig.Version() + ":" + sid + ":" + (view && view.dark ? 1 : 0), () => {
          const vs = visibleSnap(sid);
          if (!vs) return null;
          const { sn, sw, isPost } = vs, ws = sortW(sn.workers, Ses), isOpen = isPost ? postOpen : open;
          const permWs = ws.filter((w) => getPerm(w, Ses)), permN = permWs.length;
          const permLbl = permN > 0 ? permN + (permWs.some((w) => getPerm(w, Ses).kind === "ask") && !permWs.some((w) => getPerm(w, Ses).kind === "perm") ? " ask" : " perm") : "";
          const pT = sn.planTotal || 0, pD = sn.planDone || 0, body = [];
          const boardBtn = mkBtn("Board", () => openPanel(sid), { key: "usw-sb-board", color: C.a });
          if (isPost) {
            const mgAll = ws.filter((w) => w.workspace === "worktree" && Boolean(w.mergedAt)).length;
            const pCnt = "#" + (sn.head || 0) + " \u00b7 " + (mgAll > 0 ? mgAll + "wt\u2713" : ws.length + "w");
            const pLeft = [
              tx("\u2713", sn.unmerged > 0 ? C.w : C.ok),
              tx("Swarm", C.s, { size: 12, weight: "semibold" }),
              ui.text(sn.unmerged > 0 ? "done \u00b7 " + sn.unmerged + "u" : "done", { ...TF, color: sn.unmerged > 0 ? C.w : C.m }),
            ];
            if (pT > 0) pLeft.push(tx(pD + "/" + pT + "\u2713", pD >= pT ? C.ok : C.m, { tabular: true }));
            pLeft.push(tx(pCnt, C.m, { tabular: true }));
            body.push(ui.row({ ...ROW, key: "usw-hdr" }, [
              ui.row({ ...CLK, key: "usw-hdr-tog", grow: 1, shrink: true, gap: 6, align: "center", minW: 0, onPress: () => { postOpen = !postOpen; draw(); } }, pLeft),
              boardBtn,
            ]));
          } else {
            const wk = ws.filter((w) => w.state === "working").length, ps = ws.filter((w) => w.state === "paused").length;
            const isP = sw.status === "paused", bill = isErr(sw.pauseReason) || ws.some((w) => w.state === "paused" && isErr(w.pauseReason));
            const sp = isP && PT[sw.pauseReason] ? " " + PT[sw.pauseReason] : "";
            const sc = isP ? (isErr(sw.pauseReason) ? C.e : C.w) : C.ok;
            const tight = !isOpen || permN > 0 || ps > 0 || sn.unmerged > 0;
            const stTxt = tight ? (isP ? "\u25d0" : "\u25cf") : ((isP ? "\u25d0 " : "\u25cf ") + sw.status + sp);
            const left = [tx(isOpen ? "\u25be" : "\u25b8", C.m), tx("Swarm", C.s, { size: 12, weight: "semibold" }), ui.text(stTxt, { ...(tight ? T : TF), color: sc })];
            if (permN > 0) left.push(tx(permLbl, C.w, { tabular: true }));
            if (!isOpen && ps > 0) left.push(tx("!" + ps, bill ? C.e : C.w, { tabular: true }));
            if (!isOpen && sn.unmerged > 0) left.push(tx(sn.unmerged + "u", C.w, { tabular: true }));
            if (pT > 0 && !tight) left.push(tx(pD + "/" + pT + "\u2713", pD >= pT ? C.ok : C.m, { tabular: true }));
            left.push(tx("#" + (sn.head || 0) + " \u00b7 " + wk + "/" + ws.length, C.m, { ...TF, tabular: true }));
            body.push(ui.row({ ...ROW, key: "usw-hdr" }, [
              ui.row({ ...CLK, key: "usw-hdr-tog", grow: 1, shrink: true, gap: 6, align: "center", minW: 0, onPress: () => { open = !open; draw(); } }, left),
              boardBtn,
            ]));
          }
          if (isOpen) {
            const csid = sw.coordinatorSessionId || "";
            if (csid && sid !== csid) {
              const sk = [tx("\u2190 coord", C.a)];
              if (sw.title) sk.push(ui.text("\u00b7 " + sw.title, { ...TF, color: C.m }));
              body.push(ui.row({ ...ROW, ...CLK, key: "usw-coord", onPress: () => nav(csid) }, sk));
            }
            const refTs = sn.clockPaused || sw.status !== "active" ? (sw.pausedAt || sw.endedAt || sn.endedAt || Date.now()) : Date.now();
            const mins = sw.createdAt ? Math.max(0, Math.round((refTs - sw.createdAt) / 60000)) : 0;
            const pct = Math.max(0, sn.budgetPct || 0, sw.maxMinutes > 0 ? (mins / sw.maxMinutes) * 100 : 0, sw.maxTokens > 0 ? ((sw.tokensUsed || 0) / sw.maxTokens) * 100 : 0);
            const qN = sn.queuedCount != null ? sn.queuedCount : ws.filter((w) => w.state === "queued").length;
            const mKids = [mkGauge(pct), ui.text(mins + "/" + (sw.maxMinutes || 0) + "m \u00b7 " + tok(sw.tokensUsed), { ...TF, color: pct >= 100 ? C.e : pct >= 80 ? C.w : C.m, tabular: true })];
            if (sn.unmerged > 0) mKids.push(tx(sn.unmerged + "u", C.w, { tabular: true }));
            if (sn.barriers > 0) mKids.push(tx(sn.barriers + "b", C.i, { tabular: true }));
            if (qN > 0) mKids.push(tx(qN + "q", C.m, { tabular: true }));
            body.push(ui.row(META, mKids));
            const barTxt = Array.isArray(sn.barrierTargets) && sn.barrierTargets.length ? fmtBar(sn.barrierTargets) : "";
            if (barTxt) body.push(tx("wait: " + barTxt, C.i, { key: "usw-bar", px: 8, truncate: true, shrink: true, minW: 0 }));
            const liveW = [], setW = [];
            for (const w of ws) {
              const cur = Boolean(w.sessionId && sid === w.sessionId);
              if (isSet(w) && !cur && !getPerm(w, Ses)) setW.push(w);
              else liveW.push(w);
            }
            const canFold = ws.length > 6 && setW.length >= 2, vis = canFold && !showSet ? liveW : ws;
            const wRows = vis.map((w) => {
              const st = w.state || "stopped", cur = Boolean(w.sessionId && sid === w.sessionId), deadW = st === "stopped" || st === "killed";
              const mg = w.workspace === "worktree" && Boolean(w.mergedAt), pErr = isErr(w.pauseReason), pm = getPerm(w, Ses);
              const gc = pm ? C.w : st === "working" ? C.ok : st === "paused" ? (pErr ? C.e : C.w) : C.m;
              const wp = pm ? pm.kind : (st === "paused" && PT[w.pauseReason] ? PT[w.pauseReason] : "");
              const turns = w.turns != null ? w.turns : (w.turnsUsed || 0);
              const tail = mg ? "wt\u2713" : w.workspace === "worktree" ? "wt " : "  \u00b7";
              const nm = String(w.name || "?").replace(/^@/, ""), sk = slugKey(nm);
              const rp = isSes(w.sessionId) && !cur ? { ...ROW, ...CLK, key: "usw-w-" + sk, selected: false, onPress: () => nav(w.sessionId) } : { ...ROW, key: "usw-w-" + sk, selected: cur };
              const kids = [
                tx(pm ? "\u25d0" : (GL[st] || "\u00d7"), gc),
                ui.text(nm, { ...T, truncate: true, shrink: true, minW: 0, color: cur ? C.a : deadW ? C.m : C.b, weight: cur ? "semibold" : "regular" }),
                ui.text(sm(w.model), { ...TF, color: C.m }),
              ];
              if (wp) kids.push(tx(wp, pm ? C.w : pErr ? C.e : C.w, TM));
              kids.push(tx(turns + "t", C.m, TM), tx(tail, mg ? C.ok : C.m, TM));
              return ui.row(rp, kids);
            });
            if (canFold) {
              const mgN = setW.filter((w) => w.workspace === "worktree" && Boolean(w.mergedAt)).length, endN = setW.length - mgN;
              const det = mgN && endN ? " (" + mgN + " wt\u2713 \u00b7 " + endN + " end)" : mgN ? " (" + mgN + " wt\u2713)" : "";
              const lbl = (showSet ? "\u25be +" : "\u25b8 +") + setW.length + " settled" + (showSet ? "" : det);
              wRows.push(ui.row({ ...ROW, ...CLK, key: "usw-fold", onPress: () => { showSet = !showSet; draw(); } }, [ui.text(lbl, { ...TF, color: C.m })]));
            }
            body.push(ui.col(LIST, wRows));
          }
          return ui.col(BOX, body);
        });
      } catch (_e) { return null; }
    },
  });

  // 2. Session Header Status Pill (toggles native right-pane Board cockpit)
  ctx.AddSlot({
    id: "swarm-header", at: "session.header", order: 20,
    render: (view, props) => {
      try {
        const sid = resolveSid(props);
        return view.Memo("usw-hdr-pill", sig.Version() + ":" + sid + ":" + (props && props.compact ? 1 : 0), () => {
          const vs = visibleSnap(sid);
          if (!vs) return null;
          const { sn, sw, isPost } = vs, ws = sortW(sn.workers, Ses);
          const wk = ws.filter((w) => w.state === "working").length, isP = sw.status === "paused";
          const permN = ws.filter((w) => getPerm(w, Ses)).length;
          const pT = sn.planTotal || 0, pD = sn.planDone || 0;
          const label = props && props.compact
            ? (permN > 0 ? permN + "p \u00b7 " : "") + wk + "/" + ws.length
            : "Swarm \u00b7 " + (permN > 0 ? permN + " perm \u00b7 " : "") + (isPost ? (sn.unmerged > 0 ? sn.unmerged + "u" : "done") : wk + "/" + ws.length + "w") + (pT > 0 ? " \u00b7 " + pD + "/" + pT + "\u2713" : "") + " \u00b7 #" + (sn.head || 0);
          return mkPill({
            key: "usw-hpill",
            text: label,
            icon: permN > 0 || isP ? "outline-hexagonal-warning" : isPost ? "complete" : "status",
            tone: permN > 0 ? "warning" : isP ? (isErr(sw.pauseReason) ? "danger" : "warning") : isPost && sn.unmerged > 0 ? "warning" : "success",
            onPress: () => togglePanel(sid),
          });
        });
      } catch (_e) { return null; }
    },
  });

  // 3. Composer Pill (shows ONLY when paused or unmerged > 0)
  if (typeof ctx.AddComposerPill === "function") {
    safe(() => ctx.AddComposerPill({
      id: "swarm", order: 20,
      show: (props) => {
        try {
          const sid = resolveSid(props);
          const vs = visibleSnap(sid);
          if (!vs) return null;
          const { sn, sw } = vs, isP = sw.status === "paused", ws = sortW(sn.workers, Ses);
          const permW = ws.find((w) => getPerm(w, Ses)), perm = permW ? getPerm(permW, Ses) : null;
          if (!perm && !isP && !(sn.unmerged > 0)) return null;
          if (perm) {
            return {
              label: "Needs approval \u00b7 " + String(permW.name || "?").replace(/^@/, ""),
              icon: "outline-hexagonal-warning",
              tone: "warning",
              title: "Worker waiting for approval",
              rows: [
                { label: "Tool", value: perm.action + (perm.summary ? ": " + perm.summary : "") },
                ...(perm.since ? [{ label: "Waiting", value: fmtAge(perm.since) }] : []),
              ],
            };
          }
          return {
            label: isP ? "Swarm paused" + (PT[sw.pauseReason] ? " \u00b7 " + PT[sw.pauseReason] : "") : "Swarm \u00b7 " + sn.unmerged + " unmerged",
            icon: "outline-hexagonal-warning",
            tone: isP && isErr(sw.pauseReason) ? "danger" : "warning",
            title: isP ? "Swarm paused" : "Unmerged worktrees",
            rows: [
              { label: "Status", value: sw.status + (PT[sw.pauseReason] ? " (" + PT[sw.pauseReason] + ")" : "") },
              { label: "Unmerged", value: String(sn.unmerged || 0) },
            ],
          };
        } catch (_e) { return null; }
      },
      run: (props) => openPanel(resolveSid(props)),
    }));
  }

  // 4. Native OpenCode Desktop Right-Pane Board Cockpit (beside Review | Terminal | Open file)
  if (typeof ctx.AddPanel === "function") {
    safe(() => ctx.AddPanel({
      id: "board", title: "Swarm", icon: "status", order: 25, width: 380,
      mobile: { title: "Swarm", order: 45, kind: "tab", icon: "status" },
      onClose: (props) => {
        panelOpen = false;
        panelMounted = false;
        const cSid = (props && props.sessionId) || aSid;
        const sn = cSid ? snaps.get(cSid) : null, swId = sn && sn.swarm && sn.swarm.id ? sn.swarm.id : lastSwId;
        if (swId) { dismissedIds.add(swId); saveDismissed(); }
      },
      render: (view, props) => {
        try {
          panelMounted = true;
          panelOpen = true;
          sizeSideOnce();
          const pH = props && typeof props.height === "number" && props.height > 0 ? props.height : 680;
          const autoSplit = Math.max(180, Math.min(340, Math.round(pH * 0.48)));
          const maxSplit = Math.max(180, pH - 180);
          const curSplit = splitTouched ? Math.max(140, Math.min(maxSplit, splitSize)) : autoSplit;
          const sid = resolveSid(props);
          if (sid && !boards.has(sid) && !bBusy.has(sid)) safe(() => task.defer(() => loadBoard(sid, aDir, aSrv, false)));
          return view.Memo("usw-panel", sig.Version() + ":" + bVer + ":" + curSplit + ":" + newBelow + ":" + sid + ":" + kFilt + ":" + wFilt + ":" + bTab + ":" + (pShowSet ? 1 : 0) + ":" + (planOpen ? 1 : 0), () => {
            const bd = sid ? boards.get(sid) : null, sn = sid ? snaps.get(sid) : null;
            const sw = (bd && bd.swarm) || (sn && sn.swarm);
            if (!sw) {
              return ui.col({ key: "usw-empty", w: "full", h: "full", pad: 16, gap: 6, fill: "bg-base" }, [
                tx("No active swarm", C.s, { size: 12, weight: "semibold" }),
                tx("Run /swarm <task> to start a coordinated swarm.", C.m),
              ]);
            }
            const ws = sortW((bd && bd.workers) || (sn && sn.workers) || [], Ses);
            const stObj = (bd && bd.stats) || {};
            const head = stObj.headSeq != null ? stObj.headSeq : (sn && sn.head) || 0;
            const wk = ws.filter((w) => w.state === "working").length;
            const qN = (bd && bd.queuedCount != null ? bd.queuedCount : sn && sn.queuedCount != null ? sn.queuedCount : ws.filter((w) => w.state === "queued").length);
            const unm = (bd && bd.unmerged != null ? bd.unmerged : sn && sn.unmerged != null ? sn.unmerged : 0);
            const isP = sw.status === "paused", isStop = sw.status === "stopped";
            const refTs = (stObj.clockPaused || (sn && sn.clockPaused) || sw.status !== "active") ? (sw.pausedAt || sw.endedAt || (sn && sn.endedAt) || Date.now()) : Date.now();
            const mins = stObj.elapsedMs != null ? Math.round(stObj.elapsedMs / 60000) : (sw.createdAt ? Math.max(0, Math.round((refTs - sw.createdAt) / 60000)) : 0);
            const pct = Math.max(0, stObj.budgetPct || (sn && sn.budgetPct) || 0);
            const planView = (bd && Array.isArray(bd.planView) && bd.planView) || (sn && Array.isArray(sn.planView) && sn.planView) || [];
            const pDone = planView.length ? planView.filter((t) => t.status === "done").length : ((sn && sn.planDone) || 0);
            const pTot = planView.length || (sn && sn.planTotal) || 0;

            // 4a. 2-Line Flush Telemetry Header (fits 408px with zero crush)
            const topBtns = [];
            if (isP) {
              topBtns.push(mkBtn("Resume", () => runControl(sid, "resume"), { key: "usw-act-res", variant: "secondary", color: C.ok }));
            } else if (!isStop) {
              topBtns.push(mkBtn("Pause", () => runControl(sid, "pause"), { key: "usw-act-pau", color: C.w }));
            }
            if (unm > 0) {
              topBtns.push(mkBtn("Land " + unm, () => runControl(sid, "merge_all", null, { title: "Land all worktrees", body: "Squash-merge " + unm + " unmerged worker worktree(s) into base?", confirmLabel: "Land all", cancelLabel: "Cancel" }), { key: "usw-act-land", variant: "secondary", color: C.w }));
            }
            topBtns.push(mkIconBtn("refresh", "Refresh", () => { load(sid, aDir, aSrv, true); loadBoard(sid, aDir, aSrv, true); }, { key: "usw-act-ref", color: C.m, fallback: "\u21bb" }));
            const curW = ws.find((w) => w.sessionId && sid === w.sessionId), curRole = curW ? cleanRole(curW.roleLabel) : "";
            const teleKids = [
              ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
                tx(isP ? "\u25d0" : isStop ? "\u2713" : "\u25cf", isP ? (isErr(sw.pauseReason) ? C.e : C.w) : isStop ? C.m : C.ok),
                ui.text(sw.title || "Swarm", { ...TF, color: C.s, size: 12, weight: "semibold" }),
                ...topBtns,
              ]),
              ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
                mkGauge(pct),
                ui.text(Math.round(pct) + "% \u00b7 " + tok(stObj.tokens != null ? stObj.tokens : sw.tokensUsed) + " \u00b7 " + mins + "/" + (sw.maxMinutes || 0) + "m", { ...TF, color: pct >= 100 ? C.e : pct >= 80 ? C.w : C.m, mono: true, tabular: true }),
                qN > 0 ? tx(qN + "q", C.m, TM) : null,
                pTot > 0 ? tx(pDone + "/" + pTot + "\u2713", pDone >= pTot ? C.ok : C.m, TM) : null,
                tx("#" + head + " \u00b7 " + wk + "/" + ws.length + "w", C.m, TM),
              ].filter(Boolean)),
            ];
            if (curRole) teleKids.push(ui.text(String(curW.name || "?").replace(/^@/, "") + " \u00b7 " + curRole, { size: 10, color: C.m, noWrap: true, truncate: true, shrink: true, minW: 0 }));
            if (!canWrite()) teleKids.push(ui.text("Server is read-only; controls disabled.", { size: 10, color: C.w, noWrap: true, truncate: true, shrink: true, minW: 0 }));
            const teleBar = mkFrame({ key: "usw-p-top", w: "full", fill: "surface-1", border: "border-weak", borderSides: B_BOT, px: 10, py: 6, gap: 3, minW: 0 }, teleKids);

            // 4b. Incident / Needs-Approval / Barrier Strip
            const bars = (bd && Array.isArray(bd.barriers) ? bd.barriers : []);
            const barTgt = bars.length ? bars.flatMap((b) => Array.isArray(b.targets) ? b.targets : []) : (sn && Array.isArray(sn.barrierTargets) ? sn.barrierTargets : []);
            const permW = ws.find((w) => getPerm(w, Ses)), perm = permW ? getPerm(permW, Ses) : null;
            let incBar = null;
            if (isP || perm || barTgt.length) {
              const incRows = [];
              if (isP) {
                const incKids = [
                  tx("!", isErr(sw.pauseReason) ? C.e : C.w, TM),
                  ui.text("Paused: " + humanReason(sw.pauseReason || "manual"), { ...TF, color: isErr(sw.pauseReason) ? C.e : C.w }),
                ];
                if (sw.pauseReason === "billing_exhausted" || sw.pauseReason === "rate_limited" || sw.pauseReason === "coordinator_failed") {
                  incKids.push(mkBtn("Switch All\u2026", () => pickModel(sid, "all"), { key: "usw-inc-swall", color: C.w }));
                }
                incKids.push(mkBtn("+Extend", () => runControl(sid, "resume", { extend: true }), { key: "usw-act-ext", color: C.a }));
                incRows.push(ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, incKids));
              }
              if (perm) {
                const age = perm.since ? " \u00b7 " + fmtAge(perm.since) : "";
                const pKids = [
                  tx("!", C.w, TM),
                  ui.text("Needs approval: " + String(permW.name || "?").replace(/^@/, "") + " \u00b7 " + perm.action + (perm.summary ? ": " + perm.summary : "") + age, { ...TF, color: C.w }),
                ];
                if (isSes(permW.sessionId)) pKids.push(mkBtn("Open tab", () => nav(permW.sessionId), { key: "usw-inc-open", color: C.a }));
                incRows.push(ui.row({ key: "usw-inc-perm", w: "full", gap: 6, align: "center", minW: 0 }, pKids));
              } else if (!isP && barTgt.length) {
                incRows.push(ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
                  tx("\u25cb", C.w, TM),
                  ui.text("wait: " + fmtBar(barTgt), { ...TF, color: C.w }),
                ]));
              }
              incBar = mkFrame({ key: "usw-p-inc", w: "full", fill: "surface-1", border: "border-weak", borderSides: B_BOT, px: 10, py: 4, gap: 2, minW: 0 }, incRows);
            }

            // 4c. Zero-Narrator Plan Strip (when planView is populated)
            let planBar = null;
            if (planView.length) {
              const pKids = [
                ui.row({ ...CLK, key: "usw-plan-h", w: "full", gap: 6, align: "center", onPress: () => { planOpen = !planOpen; draw(); } }, [
                  tx(planOpen ? "\u25be" : "\u25b8", C.m),
                  tx("Plan", C.s, { size: 11, weight: "semibold" }),
                  tx(pDone + "/" + planView.length + "\u2713", pDone >= planView.length ? C.ok : C.m, TM),
                ]),
              ];
              if (planOpen) {
                planView.forEach((th, idx) => {
                  const st = th.status || "pending";
                  const tc = st === "done" ? C.ok : st === "blocked" ? C.e : st === "unmerged" ? C.w : st === "active" ? C.i : C.m;
                  pKids.push(ui.row({ key: "usw-pt-" + idx, w: "full", gap: 6, align: "center", pl: 12, minW: 0 }, [
                    tx(TH_GL[st] || "\u25cb", tc, TM),
                    ui.text(th.title || th.id, { ...TF, color: C.b }),
                    tx((th.done || 0) + "/" + (th.total || 0), tc, TM),
                    Array.isArray(th.workers) && th.workers.length ? tx(th.workers.slice(0, 3).join(", "), C.m, TM) : null,
                  ].filter(Boolean)));
                });
              }
              planBar = mkFrame({ key: "usw-p-plan", w: "full", fill: "surface-1", border: "border-weak", borderSides: B_BOT, px: 10, py: 4, gap: 2, minW: 0 }, pKids);
            }

            // 4d. Filter Toolbar (wrapping so ui.field never crushes below 120px at 408px)
            const curQ = readEd().trim().toLowerCase();
            const fKids = [
              mkSeg({ key: "usw-kseg", items: KIND_ITEMS, value: kFilt, onChange: (ev) => { const v = segVal(ev); if (v) { kFilt = v; bVer += 1; draw(); } } }),
            ];
            if (typeof ui.field === "function" && qEd) {
              fKids.push(ui.field({ key: "usw-q", editor: qEd, icon: "magnifying-glass", placeholder: "Filter worker, #seq...", clearable: true, variant: "filter", grow: 1, minW: 120 }));
            }
            if (wFilt) {
              const wfLabel = (wFilt.length > 16 ? wFilt.slice(0, 15) + "\u2026" : wFilt) + " \u00d7";
              fKids.push(mkBtn(wfLabel, () => { wFilt = ""; bVer += 1; draw(); }, { key: "usw-wclr", color: C.a }));
            }
            const filtBar = mkFrame({ key: "usw-p-filt", w: "full", fill: "bg-base", border: "border-weak", borderSides: B_BOT, px: 10, py: 6, minW: 0 }, [
              ui.row({ w: "full", gap: 6, align: "center", wrap: true, minW: 0 }, fKids),
            ]);

            // 4e. Board Timeline (ui.virtualList, inline Expand + spool RPC)
            const rawMsgs = (bd && Array.isArray(bd.messages)) ? bd.messages : [];
            const fMsgs = rawMsgs.filter((m) => {
              if (!m) return false;
              if (kFilt !== "all" && m.kind !== kFilt) return false;
              if (wFilt && String(m.sender || "").toLowerCase() !== wFilt) return false;
              if (curQ) {
                const hay = ("#" + m.seq + " " + (m.sender || "") + " " + (m.kind || "") + " " + (m.body || "")).toLowerCase();
                if (!hay.includes(curQ)) return false;
              }
              return true;
            });
            const renderMsg = (idx) => {
              const m = fMsgs[idx];
              if (!m) return null;
              const snd = String(m.sender || "?"), k = String(m.kind || "post"), showKind = snd.toLowerCase() !== k.toLowerCase();
              const kCol = k === "blocker" ? C.e : k === "done" ? C.ok : C.m;
              const isExp = expPosts.has(m.seq), spEntry = spools.get(m.seq), spLoading = spoolBusy.has(m.seq), spFail = spoolErr.get(m.seq);
              const rawBody = isExp && spEntry ? spEntry.body : (m.body || "");
              const hb = humanizeBody(rawBody, isExp);
              const hdrKids = [
                tx("#" + m.seq, C.m, TM),
                ui.row({ ...CLK, key: "usw-ms-" + m.seq, px: 2, radius: 3, onPress: () => { const lo = snd.toLowerCase(); wFilt = wFilt === lo ? "" : lo; bVer += 1; draw(); } }, [
                  tx(snd, wFilt === snd.toLowerCase() ? C.a : C.s, { size: 11, weight: "semibold" }),
                ]),
              ];
              if (showKind) hdrKids.push(tx(k, kCol, TM));
              if (m.replyTo) {
                hdrKids.push(mkBtn("\u21b3 #" + m.replyTo, () => {
                  const ti = fMsgs.findIndex((x) => x && x.seq === m.replyTo);
                  if (ti >= 0) { jumpIdx = ti; bVer += 1; draw(); }
                }, { key: "usw-rep-" + m.seq, color: C.m }));
              }
              hdrKids.push(ui.text("", { ...TF }));
              hdrKids.push(tx(fmtClock(m.ts), C.m, TM));
              hdrKids.push(mkBtn("Copy", () => copyTxt("#" + m.seq + " " + snd + ": " + rawBody), { key: "usw-cp-" + m.seq, icon: "copy", color: C.m }));
              const rows = [ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, hdrKids)];
              if (hb.head) rows.push(ui.text(hb.head, { size: 11, color: hb.tone, wrap: true, minW: 0 }));
              if (hb.sub) rows.push(ui.text(hb.sub, { size: 10, color: C.m, mono: true, wrap: true, minW: 0 }));
              if (isExp && spEntry && spEntry.truncated) rows.push(tx("(truncated at 64 KB)", C.m, TM));
              if (isExp && spFail) rows.push(tx(spFail, C.e, TM));
              if (m.spoolPath || hb.hasMore) {
                const lbl = isExp ? "Collapse" : (spLoading ? "Loading\u2026" : "Expand");
                rows.push(ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
                  mkBtn(lbl, () => {
                    if (isExp) { expPosts.delete(m.seq); bumpRowVer(m.seq); draw(); return; }
                    expPosts.add(m.seq);
                    if (m.spoolPath && !spEntry) loadSpool(sid, m.seq);
                    else { bumpRowVer(m.seq); draw(); }
                  }, { key: "usw-exp-" + m.seq, color: C.a }),
                ]));
              }
              return mkFrame({ key: "usw-m-" + m.seq, w: "full", fill: "bg-base", border: "border-weak", borderSides: B_BOT, px: 10, py: 6, gap: 2, minW: 0 }, rows);
            };
            const fbStart = Math.max(0, fMsgs.length - 80);
            const rowVers = fMsgs.map((m) => (m ? (rowVerMap.get(m.seq) || 0) : 0));
            const feedNode = !fMsgs.length
              ? ui.col({ key: "usw-nofeed", w: "full", pad: 12, fill: "bg-base" }, [tx(bd ? "No matching board posts." : "Loading board\u2026", C.m)])
              : (typeof ui.virtualList === "function"
                ? ui.virtualList({
                  key: "usw-vlist", w: "full", h: "full", minH: 0, count: fMsgs.length, estimatedRowHeight: 54,
                  version: bVer, scrollY: true,
                  rowKey: (idx) => String(fMsgs[idx] ? fMsgs[idx].seq : idx),
                  rowVersions: rowVers,
                  onScroll: (ev) => {
                    if (!ev || typeof ev !== "object") return;
                    const near = (typeof ev.fy === "number" && ev.fy >= 0.96) || (typeof ev.maxY === "number" && typeof ev.y === "number" && (ev.maxY - ev.y) < 32);
                    if (near !== atBottom) { atBottom = near; if (near && newBelow > 0) { newBelow = 0; draw(); } }
                  },
                  ...(jumpIdx >= 0 ? { scrollToIndex: jumpIdx } : atBottom && fMsgs.length > 0 && newBelow === 0 ? { scrollToIndex: fMsgs.length - 1 } : {}),
                  renderRow: renderMsg,
                })
                : ui.col({ key: "usw-vlist", w: "full", grow: 1, minH: 0, scrollY: true, minW: 0 }, fMsgs.slice(fbStart).map((_m, i) => renderMsg(fbStart + i))));
            jumpIdx = -1;
            const topKids = [filtBar, feedNode];
            if (newBelow > 0 && !atBottom) {
              topKids.push(ui.row({ key: "usw-new-bar", w: "full", px: 10, py: 3, align: "center", fill: "surface-1" }, [
                mkBtn("\u2193 " + newBelow + " new", () => { atBottom = true; newBelow = 0; jumpIdx = fMsgs.length - 1; draw(); }, { key: "usw-jump-new", color: C.a }),
              ]));
            }
            const topPane = ui.col({ key: "usw-pane-top", w: "full", h: "full", minH: 0, fill: "bg-base", minW: 0 }, topKids);

            // 4f. Bottom Pane: 2-Line Roster (+ ui.code Diff Drawer) | Leases & Barriers
            const leases = (bd && Array.isArray(bd.leases)) ? bd.leases : [];
            const diffs = (bd && bd.diffStats && typeof bd.diffStats === "object") ? bd.diffStats : {};
            const tabItems = [
              { id: "roster", icon: "active", label: "Roster (" + ws.length + ")" },
              { id: "leases", icon: "status", label: "Leases (" + leases.length + ")" },
            ];
            const hasLive = ws.some((w) => w.state !== "stopped" && w.state !== "killed");
            const bhKids = [mkSeg({ key: "usw-bseg", items: tabItems, value: bTab, onChange: (ev) => { const v = segVal(ev); if (v) { bTab = v; draw(); } } })];
            if (bTab === "roster" && !isStop && hasLive) {
              bhKids.push(ui.text("", { ...TF }), mkBtn("Switch All\u2026", () => pickModel(sid, "all"), { key: "usw-bh-swall", color: C.a }));
            }
            const botHdr = mkFrame({ key: "usw-bhdr", w: "full", fill: "surface-1", border: "border-weak", borderSides: B_BOT, px: 10, py: 4, minW: 0 }, [
              ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, bhKids),
            ]);
            const botRows = [];
            if (bTab === "roster") {
              const liveW = [], setW = [];
              for (const w of ws) (isSet(w) && !w.salvageRef && !getPerm(w, Ses) ? setW : liveW).push(w);
              const canFold = ws.length > 8 && setW.length >= 2, vis = canFold && !pShowSet ? liveW : ws;
              vis.forEach((w) => {
                const st = w.state || "stopped", deadW = st === "stopped" || st === "killed";
                const mg = w.workspace === "worktree" && Boolean(w.mergedAt), pErr = isErr(w.pauseReason), pm = getPerm(w, Ses);
                const gc = pm ? C.w : st === "working" ? C.ok : st === "paused" ? (pErr ? C.e : C.w) : C.m;
                const wp = pm ? pm.kind : (st === "paused" && PT[w.pauseReason] ? PT[w.pauseReason] : "");
                const nm = String(w.name || "?").replace(/^@/, ""), sk = slugKey(nm), rawRole = String(w.roleLabel || "").trim(), rLbl = cleanRole(rawRole);
                const turns = w.turns != null ? w.turns : (w.turnsUsed || 0);
                const df = diffs[nm], unmWt = w.workspace === "worktree" && !mg && st !== "killed";
                const hasDiff = w.workspace === "worktree" || Boolean(w.salvageRef);
                const diffOpen = openDiffs.has(nm), isFullDiff = fullDiffs.has(nm);
                const line1 = [
                  tx(pm ? "\u25d0" : (GL[st] || "\u00d7"), gc),
                  ui.text(nm, { ...TF, color: deadW ? C.m : C.s, weight: "semibold" }),
                ];
                if (wp) line1.push(tx(wp, pm ? C.w : pErr ? C.e : C.w, TM));
                if (pm && pm.since) line1.push(tx(fmtAge(pm.since), C.w, TM));
                else if (w.retryInfo && w.retryInfo.attempt > 0) line1.push(tx("r" + w.retryInfo.attempt, C.w, TM));
                else if ((w.nudgeCount || 0) > 0 && st === "working") line1.push(tx("s" + w.nudgeCount, C.w, TM));
                line1.push(tx(turns + "t", C.m, TM));
                if (df && (df.ins || df.del)) {
                  line1.push(tx("+" + (df.ins || 0), C.ok, TM), tx("-" + (df.del || 0), C.e, TM));
                } else {
                  line1.push(tx(mg ? "wt\u2713" : w.workspace === "worktree" ? "wt " : "  \u00b7", mg ? C.ok : C.m, TM));
                }
                const qTag = st === "queued" ? (w.queuedReason ? " \u00b7 " + cleanLine(w.queuedReason, 18) : (Array.isArray(w.deps) && w.deps.length ? " \u00b7 dep:" + w.deps.slice(0, 2).join(",") : "")) : "";
                const meta = pm ? (pm.action + (pm.summary ? ": " + pm.summary : "")) : ((rLbl ? rLbl + " \u00b7 " : "") + sm(w.model) + qTag);
                const line2 = [ui.text(meta, { ...TF, color: pm ? C.w : C.m })];
                if (hasDiff) {
                  line2.push(mkBtn(diffOpen ? "Hide diff" : "Diff", () => {
                    if (openDiffs.has(nm)) { openDiffs.delete(nm); draw(); return; }
                    openDiffs.add(nm);
                    const cached = diffsCache.get(nm);
                    if (!cached || !cached.ok) loadDiff(sid, nm, Boolean(w.salvageRef && (deadW || !w.worktreePath)));
                    else draw();
                  }, { key: "usw-df-" + sk, color: diffOpen ? C.a : C.m }));
                }
                if (unmWt) {
                  line2.push(mkBtn("Land", () => runControl(sid, "merge", { target: nm }, { title: "Land " + nm, body: "Squash-merge worktree for " + nm + "?", confirmLabel: "Land", cancelLabel: "Cancel" }), { key: "usw-lnd-" + sk, color: C.w }));
                }
                if (!deadW) {
                  line2.push(mkBtn("Model\u2026", () => pickModel(sid, nm), { key: "usw-mdl-" + sk, color: C.m }));
                }
                if (deadW || w.salvageRef) {
                  line2.push(mkBtn("Respawn", () => runControl(sid, "respawn", { target: nm }, { title: "Respawn " + nm, body: "Spawn replacement adopting saved worktree/leases from " + nm + "?", confirmLabel: "Respawn", cancelLabel: "Cancel" }), { key: "usw-rsp-" + sk, color: C.a }));
                }
                if (isSes(w.sessionId)) line2.push(mkIconBtn("arrow-up-right", "Open tab", () => nav(w.sessionId), { key: "usw-tab-" + sk, color: C.m, fallback: "\u2197" }));
                const cardKids = [
                  ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, line1),
                  ui.row({ w: "full", gap: 6, align: "center", pl: 14, minW: 0 }, line2),
                ];
                if (diffOpen) {
                  const dc = diffsCache.get(nm);
                  if (diffBusy.has(nm) && !dc) cardKids.push(tx("Loading diff\u2026", C.m, { px: 14, size: 10, mono: true }));
                  else if (dc && !dc.ok) cardKids.push(tx(dc.error || "No diff available", C.e, { px: 14, size: 10, mono: true }));
                  else if (dc && dc.ok) {
                    if (rawRole.length > 28) cardKids.push(ui.text(rawRole + " \u00b7 " + sm(w.model), { size: 10, color: C.m, px: 14, noWrap: true, truncate: true, shrink: true, minW: 0 }));
                    const dLines = String(dc.diff || "").split("\n").length;
                    const dBox = [mkCode(dc.diff || "(empty diff)", "usw-code-" + sk, isFullDiff)];
                    if (dLines > 32) {
                      dBox.push(mkBtn(isFullDiff ? "Compact" : "Full diff (" + dLines + "L)", () => {
                        if (fullDiffs.has(nm)) fullDiffs.delete(nm); else fullDiffs.add(nm);
                        draw();
                      }, { key: "usw-dfull-" + sk, color: C.a }));
                    }
                    if (dc.truncated) dBox.push(tx("(diff truncated at 64 KB)", C.m, TM));
                    cardKids.push(ui.col({ key: "usw-dbox-" + sk, w: "full", pl: 14, pr: 4, py: 2, gap: 2, minW: 0 }, dBox));
                  }
                }
                botRows.push(mkFrame({ key: "usw-pr-" + sk, w: "full", border: "border-weak", borderSides: B_BOT, px: 10, py: 4, gap: 2, minW: 0 }, cardKids));
              });
              if (canFold) {
                const mgN = setW.filter((w) => w.workspace === "worktree" && Boolean(w.mergedAt)).length;
                const lbl = (pShowSet ? "\u25be +" : "\u25b8 +") + setW.length + " settled" + (pShowSet || !mgN ? "" : " (" + mgN + " wt\u2713)");
                botRows.push(ui.row({ ...PROW, ...CLK, key: "usw-pfold", onPress: () => { pShowSet = !pShowSet; draw(); } }, [ui.text(lbl, { ...TF, color: C.m })]));
              }
            } else {
              bars.forEach((b, idx) => {
                botRows.push(mkFrame({ key: "usw-pb-" + idx, w: "full", border: "border-weak", borderSides: B_BOT, minW: 0 }, [
                  ui.row(PROW, [
                    tx("wait", C.w, TM),
                    ui.text((b.waiter || "coord") + " \u2192 " + fmtBar(b.targets || []), { ...TF, color: C.b }),
                    tx(">#" + (b.sinceSeq || 0), C.m, TM),
                  ]),
                ]));
              });
              leases.forEach((l, idx) => {
                botRows.push(mkFrame({ key: "usw-pl-" + idx, w: "full", border: "border-weak", borderSides: B_BOT, minW: 0 }, [
                  ui.row(PROW, [
                    tx(l.mode === "read" ? "[R]" : "[W]", C.m, TM),
                    ui.text(String(l.path || ""), { ...TF, color: C.b, mono: true }),
                    tx(String(l.worker || ""), C.m, TM),
                  ]),
                ]));
              });
              if (!botRows.length) botRows.push(ui.row(PROW, [tx("No active leases or barriers.", C.m)]));
            }
            const botPane = ui.col({ key: "usw-pane-bot", w: "full", h: "full", minH: 0, fill: "surface-1", minW: 0 }, [
              botHdr,
              ui.col({ key: "usw-blist", w: "full", grow: 1, minH: 0, scrollY: true, minW: 0 }, botRows),
            ]);
            const split = typeof ui.splitPane === "function"
              ? ui.splitPane({
                key: "usw-split", w: "full", h: "full", grow: 1, minH: 0, dir: "vertical", size: curSplit, minSize: 140, maxSize: maxSplit,
                onResize: (ev) => {
                  const next = typeof ev === "number" ? ev : (ev && typeof ev.size === "number" ? ev.size : ev && typeof ev.value === "number" ? ev.value : 0);
                  if (next >= 140 && next <= maxSplit && Math.abs(next - curSplit) >= 4) { splitTouched = true; splitSize = next; draw(); }
                },
              }, [topPane, botPane])
              : ui.col({ key: "usw-split", w: "full", grow: 1, minH: 0, minW: 0 }, [topPane, botPane]);
            return ui.col({ key: "usw-panel-root", w: "full", h: "full", fill: "bg-base", minW: 0 }, [teleBar, incBar, planBar, split].filter(Boolean));
          });
        } catch (_e) { return null; }
      },
    }));
  }

  // 5. Session Panel Menu Item + /swarm-board Command
  if (typeof ctx.AddMenuItem === "function") {
    safe(() => ctx.AddMenuItem({ menu: "session.panel", id: "board", title: "Swarm", icon: "status", order: 25, run: () => togglePanel(aSid) }));
  }
  if (typeof ctx.AddCommand === "function") {
    safe(() => ctx.AddCommand({ id: "board", title: "Toggle Swarm Board", section: "session", slash: { name: "swarm-board" }, run: () => togglePanel(aSid) }));
  }
});
