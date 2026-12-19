"use strict";
const plugin = require("@opencode/plugin"), ui = require("@opencode/ui");
const RPC = "ultraswarm.v1", CAP = 128, PING_MS = 240000;
const C = Object.freeze({ ok: "status-success", w: "status-warning", e: "status-danger", i: "status-info", m: "text-muted", b: "text-base", s: "text-strong", a: "text-interactive" });
const PT = Object.freeze({ billing_exhausted: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst", budget: "bud", max_turns: "turn", interrupted: "int", halted: "halt", stalled: "stl", coordinator_failed: "err" });
const isErr = (r) => r === "billing_exhausted" || r === "halted" || r === "coordinator_failed";
const GL = Object.freeze({ working: "\u25cf", paused: "\u25d0", waiting: "\u25cb" });
const TV = Object.freeze({ info: "default", success: "success", warning: "default", error: "error" });
const UI_RE = /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]{32,}$/;
const T = Object.freeze({ size: 11, noWrap: true, shrink: false });
const TF = Object.freeze({ size: 11, noWrap: true, truncate: true, grow: 1, shrink: true, minW: 0 });
const TN = Object.freeze({ size: 11, noWrap: true, truncate: true, shrink: true, minW: 0 });
const TM = Object.freeze({ size: 10, noWrap: true, shrink: false, mono: true, tabular: true });
const ROW = Object.freeze({ w: "full", h: 24, gap: 6, align: "center", px: 8, radius: 4, minW: 0 });
const META = Object.freeze({ key: "usw-meta", w: "full", gap: 6, align: "center", px: 8, py: 2, minW: 0 });
const GAUGE = Object.freeze({ gap: 0, align: "center", shrink: false });
const CLK = Object.freeze({ cursor: "pointer", hover: "surface-hover" });
const BOX = Object.freeze({ key: "usw-box", w: "full", gap: 2, py: 4, minW: 0 });
const LIST = Object.freeze({ key: "usw-list", w: "full", maxH: 216, scrollY: true, gap: 1, minW: 0 });
const has = (o, k) => Boolean(o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k));
const safe = (f) => { try { return f(); } catch (_e) { return undefined; } };
const tx = (s, c, x) => ui.text(String(s), x ? { ...T, color: c, ...x } : { ...T, color: c });
const tok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n > 0 ? n : 0));
const sm = (m) => String(m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-");
const isSet = (w) => w.state === "stopped" || w.state === "killed" || (w.state === "waiting" && w.workspace === "worktree" && Boolean(w.mergedAt));
const rk = (w) => (w.state === "working" ? 0 : w.state === "paused" ? (w.pauseReason === "billing_exhausted" || w.pauseReason === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === "worktree" ? (w.mergedAt ? 5 : 3) : 4) : w.state === "stopped" ? 6 : w.state === "killed" ? 7 : 8);
const sortW = (ws) => (Array.isArray(ws) ? ws.filter((w) => w && typeof w === "object").map((w, i) => [rk(w), i, w]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]) : []);
const evData = (ev, k) => { const p = ev && ev.data; return p && typeof p === "object" ? (p[k] == null && p.data && typeof p.data === "object" ? p.data : p) : null; };
const rpcOut = (r) => { const j = r && r.ok && r.json; return has(j, "output") ? [j.output] : has(j && j.data, "output") ? [j.data.output] : null; };
const extractUiUrl = (m) => {
  for (const part of String(m).split(/\s+/)) {
    if (!UI_RE.test(part)) continue;
    const slash = part.indexOf("/", 17), port = slash > 17 ? Number(part.slice(17, slash)) : 0;
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return part;
  }
  return null;
};
const fmtBar = (list) => {
  const clean = list.map((t) => String(t || "").replace(/^@/, "")).filter(Boolean);
  if (!clean.length) return "";
  return clean.length > 3 ? clean.slice(0, 3).join(", ") + " +" + (clean.length - 3) : clean.join(", ");
};

module.exports = plugin.defineWindow((ctx) => {
  const Srv = safe(() => ctx.GetService("Server")), Ses = safe(() => ctx.GetService("Sessions"));
  if (!Srv || !Ses) return;
  const Toast = safe(() => ctx.GetService("Toast")), Tabs = safe(() => ctx.GetService("Tabs"));
  const Sys = safe(() => ctx.GetService("System")), App = safe(() => ctx.GetService("App"));
  const CID = "gui-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const CLI = Object.freeze({ client: "gui", clientId: CID });
  const sig = ctx.CreateSignal(), snaps = new Map(), seen = new Set(), busy = new Set(), pingAt = new Map();
  let dead = false, byeSent = false, open = true, showSet = false, postOpen = false;
  let aSid = "", aDir = "", aSrv = "", pSid = "", gen = 0, kaTimer = null, kaTask = null;
  const live = () => Boolean(Srv && typeof Srv.IsLive === "function" && Srv.IsLive());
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
  const put = (k, v, pin) => {
    if (!k) return;
    if (snaps.has(k)) snaps.delete(k);
    else if (snaps.size >= CAP) {
      for (const ek of snaps.keys()) { if (ek !== aSid && ek !== pin) { snaps.delete(ek); seen.delete(ek); break; } }
      if (snaps.size >= CAP) { const f = snaps.keys().next().value; if (f !== undefined) { snaps.delete(f); seen.delete(f); } }
    }
    snaps.set(k, v);
  };
  const setSnap = (sid, raw) => {
    const prev = snaps.get(sid), ok = raw && typeof raw === "object" && raw.swarm ? raw : null;
    const csid = ok && ok.swarm.coordinatorSessionId ? ok.swarm.coordinatorSessionId : "";
    if (ok) {
      if (Array.isArray(ok.workers)) for (const w of ok.workers) if (w && w.sessionId) put(w.sessionId, ok, csid);
      put(sid, ok, csid);
      if (csid) put(csid, ok, csid);
    } else {
      put(sid, null, "");
      if (prev && prev.swarm && prev.swarm.id) {
        for (const e of snaps.entries()) if (e[1] && e[1].swarm && e[1].swarm.id === prev.swarm.id) snaps.set(e[0], null);
      }
    }
    if (aSid && snaps.has(aSid)) { const av = snaps.get(aSid); snaps.delete(aSid); snaps.set(aSid, av); }
    if (ok || prev) draw();
  };

  const ping = (d, s, force) => {
    if (dead || !safe(live)) return;
    const k = (s || "") + "|" + (d || ""), now = Date.now(), prev = pingAt.get(k) || 0;
    if (!force && now - prev < PING_MS) return;
    if (pingAt.has(k)) pingAt.delete(k);
    else if (pingAt.size >= 64) { const f = pingAt.keys().next().value; if (f !== undefined) pingAt.delete(f); }
    pingAt.set(k, now);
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

  const resync = (d, s) => {
    if (dead) return;
    gen += 1; seen.clear(); busy.clear(); pingAt.clear();
    const dd = d || aDir, ss = s || aSrv;
    ping(dd, ss, true); if (aSid) load(aSid, dd, ss, true); draw();
  };

  const attach = (s) => {
    if (dead) return;
    pSid = "";
    const sid = s && s.id || "", d = s && s.directory || "", sv = s && s.serverId || "";
    const same = sid === aSid && d === aDir && sv === aSrv;
    aSid = sid; aDir = d; aSrv = sv;
    if (sid) { ping(d, sv, false); load(sid, d, sv, false); }
    if (!same) draw();
  };

  const notify = (t) => {
    if (!Toast || typeof Toast.Show !== "function" || typeof t.message !== "string" || !t.message) return;
    const m = t.message, bt = typeof t.title === "string" && t.title ? t.title : "Swarm";
    const sp = { title: t.variant === "warning" && bt === "Swarm" ? "Swarm (warning)" : bt, description: m, variant: TV[t.variant] || "default" };
    if (/\n|#token=/.test(m)) sp.duration = 12;
    const url = extractUiUrl(m);
    if (url) {
      sp.actions = [{ label: "Open UI", openUrl: url, variant: "primary" }];
      if (Sys && typeof Sys.CopyText === "function") sp.actions.push({ label: "Copy URL", variant: "secondary", run: () => safe(() => Sys.CopyText(url)) });
    }
    safe(() => Toast.Show(sp));
  };

  const nav = (sid) => { if (sid && Tabs && typeof Tabs.Open === "function") safe(() => Tabs.Open(aSrv ? { sessionId: sid, server: aSrv } : { sessionId: sid })); };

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
        }
      } else if (ev.type === "rpc." + RPC + ".toast") {
        const t = evData(ev, "message");
        if (t && typeof t.message === "string" && t.message) { notify(t); ping(d, s, true); }
      }
    });
  }));
  safe(() => Srv.OnEvent("global.disposed", { server: "*" }).Connect(() => { seen.clear(); pingAt.clear(); }));
  safe(() => ctx.Disposing.Connect((reason) => safe(() => {
    if (dead) return;
    dead = true; seen.clear(); busy.clear(); pingAt.clear();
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

  ctx.AddSlot({
    id: "swarm", at: "sidebar.section", order: 20,
    render: (view, props) => {
      try {
        const r = safe(() => Ses.Routed()), sid = (props && props.sessionId) || (r && r.id) || aSid;
        const dir = (props && props.directory) || (r && r.directory) || aDir;
        if (sid && sid !== aSid && sid !== pSid) { pSid = sid; safe(() => task.defer(() => attach({ id: sid, directory: dir, serverId: (r && r.serverId) || aSrv }))); }
        return view.Memo("usw-sidebar", sig.Version() + ":" + sid + ":" + (view && view.dark ? 1 : 0), () => {
          const sn = sid ? snaps.get(sid) : null, sw = sn && sn.swarm;
          const isPost = Boolean(sw && sw.status === "stopped" && (sn.postStop || sn.unmerged > 0));
          if (!sw || (sw.status !== "active" && sw.status !== "paused" && !isPost)) return null;
          const ws = sortW(sn.workers), isOpen = isPost ? postOpen : open;
          const body = [];
          if (isPost) {
            const mgAll = ws.filter((w) => w.workspace === "worktree" && Boolean(w.mergedAt)).length;
            const pCnt = "#" + (sn.head || 0) + " \u00b7 " + (mgAll > 0 ? mgAll + "wt\u2713" : ws.length + "w");
            body.push(ui.row({ ...ROW, ...CLK, key: "usw-hdr", onPress: () => { postOpen = !postOpen; draw(); } }, [
              tx("\u2713", sn.unmerged > 0 ? C.w : C.ok),
              tx("Swarm", C.s, { size: 12, weight: "semibold" }),
              ui.text(sn.unmerged > 0 ? "done \u00b7 " + sn.unmerged + "u" : "done", { ...TF, color: sn.unmerged > 0 ? C.w : C.m }),
              tx(pCnt, C.m, { tabular: true }),
            ]));
          } else {
            const wk = ws.filter((w) => w.state === "working").length, ps = ws.filter((w) => w.state === "paused").length;
            const isP = sw.status === "paused", bill = isErr(sw.pauseReason) || ws.some((w) => w.state === "paused" && isErr(w.pauseReason));
            const sp = isP && PT[sw.pauseReason] ? " " + PT[sw.pauseReason] : "";
            const sc = isP ? (isErr(sw.pauseReason) ? C.e : C.w) : C.ok;
            const hdr = [tx(isOpen ? "\u25be" : "\u25b8", C.m), tx("Swarm", C.s, { size: 12, weight: "semibold" }), ui.text((isP ? "\u25d0 " : "\u25cf ") + sw.status + sp, { ...TF, color: sc })];
            if (!isOpen && ps > 0) hdr.push(tx("!" + ps, bill ? C.e : C.w, { tabular: true }));
            if (!isOpen && sn.unmerged > 0) hdr.push(tx(sn.unmerged + "u", C.w, { tabular: true }));
            hdr.push(tx("#" + (sn.head || 0) + " \u00b7 " + wk + "/" + ws.length, C.m, { tabular: true }));
            body.push(ui.row({ ...ROW, ...CLK, key: "usw-hdr", onPress: () => { open = !open; draw(); } }, hdr));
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
            const fill = pct <= 0 ? 0 : Math.min(4, Math.ceil(Math.min(100, pct) / 25));
            const gCol = pct >= 100 ? C.e : pct >= 80 ? C.w : C.i;
            const gKids = [];
            if (fill > 0) gKids.push(tx("\u2501".repeat(fill), gCol, TM));
            if (fill < 4) gKids.push(tx("\u2500".repeat(4 - fill), C.m, TM));
            const mKids = [ui.row(GAUGE, gKids), ui.text(mins + "/" + (sw.maxMinutes || 0) + "m \u00b7 " + tok(sw.tokensUsed), { ...TF, color: pct >= 100 ? C.e : pct >= 80 ? C.w : C.m, tabular: true })];
            if (sn.unmerged > 0) mKids.push(tx(sn.unmerged + "u", C.w, { tabular: true }));
            if (sn.barriers > 0) mKids.push(tx(sn.barriers + "b", C.i, { tabular: true }));
            body.push(ui.row(META, mKids));
            const barTxt = Array.isArray(sn.barrierTargets) && sn.barrierTargets.length ? fmtBar(sn.barrierTargets) : "";
            if (barTxt) body.push(tx("wait: " + barTxt, C.i, { key: "usw-bar", px: 8, truncate: true, shrink: true, minW: 0 }));
            const liveW = [], setW = [];
            for (const w of ws) {
              const cur = Boolean(w.sessionId && sid === w.sessionId);
              if (isSet(w) && !cur) setW.push(w);
              else liveW.push(w);
            }
            const canFold = ws.length > 6 && setW.length >= 2, vis = canFold && !showSet ? liveW : ws;
            const wRows = vis.map((w, i) => {
              const st = w.state || "stopped", cur = Boolean(w.sessionId && sid === w.sessionId), deadW = st === "stopped" || st === "killed";
              const mg = w.workspace === "worktree" && Boolean(w.mergedAt), pErr = isErr(w.pauseReason);
              const gc = st === "working" ? C.ok : st === "waiting" ? C.m : st === "paused" ? (pErr ? C.e : C.w) : C.m;
              const wp = st === "paused" && PT[w.pauseReason] ? PT[w.pauseReason] : "";
              const turns = (w.turns != null ? w.turns : (w.turnsUsed || 0)) + (st === "working" ? 1 : 0);
              const tail = mg ? "wt\u2713" : w.workspace === "worktree" ? "wt " : "  \u00b7";
              const nm = String(w.name || "?").replace(/^@/, "");
              const rp = w.sessionId && !cur ? { ...ROW, ...CLK, key: "usw-w-" + i, selected: false, onPress: () => nav(w.sessionId) } : { ...ROW, key: "usw-w-" + i, selected: cur };
              const kids = [
                tx(GL[st] || "\u00d7", gc),
                ui.text(nm, { ...TN, color: cur ? C.a : deadW ? C.m : C.b, weight: cur ? "semibold" : "regular" }),
                ui.text(sm(w.model), { ...TF, color: C.m }),
              ];
              if (wp) kids.push(tx(wp, pErr ? C.e : C.w, TM));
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
});
