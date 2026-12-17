"use strict";
const plugin = require("@opencode/plugin"), ui = require("@opencode/ui");
const RPC = "ultraswarm.v1", CLI = { client: "gui" };
const C = { ok: "status-success", w: "status-warning", e: "status-danger", i: "status-info", m: "text-muted", b: "text-base", s: "text-strong", a: "text-interactive" };
const PT = { billing_exhausted: "bill", rate_limited: "rl", network_offline: "net", restarted: "rst" };
const GL = { working: "\u25cf", paused: "\u25d0", waiting: "\u25cb" };
const TV = { info: "default", success: "success", warning: "default", error: "error" };
const UI_RE = /http:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s"')<>]*/;
const T = { size: 11, noWrap: true, shrink: false }, TF = { ...T, truncate: true, grow: 1, shrink: true, minW: 0 };
const ROW = { w: "full", gap: 4, align: "center", px: 4, py: 2, radius: 4, minW: 0 };
const CLK = { cursor: "pointer", hover: "surface-hover" };
const BOX = { key: "usw-box", w: "full", px: 8, py: 4, minW: 0 };
const CARD = { key: "usw-card", w: "full", gap: 2, pad: 6, radius: 6, fill: "surface-1", border: "border-weak", minW: 0 };
const has = (o, k) => Boolean(o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k));
const safe = (f) => { try { return f(); } catch (_e) { return undefined; } };
const tx = (s, c, x) => ui.text(String(s), x ? { ...T, color: c, ...x } : { ...T, color: c });
const tok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n > 0 ? n : 0));
const sm = (m) => String(m || "default").replace(/^.*\//, "").replace(/[-:](?:free|latest|preview)$/i, "").replace("deepseek-", "ds-").replace("claude-", "cl-").replace("gemini-", "gm-");
const rk = (w) => (w.state === "working" ? 0 : w.state === "paused" ? (w.pauseReason === "billing_exhausted" || w.pauseReason === "rate_limited" ? 1 : 2)
  : w.state === "waiting" ? (w.workspace === "worktree" && w.mergedAt ? 4 : 3) : w.state === "stopped" ? 5 : w.state === "killed" ? 6 : 7);
const sortW = (ws) => (Array.isArray(ws) ? ws.filter((w) => w && typeof w === "object").map((w, i) => [rk(w), i, w]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]) : []);
const evData = (ev, k) => { const p = ev && ev.data; return p && typeof p === "object" ? (p[k] == null && p.data && typeof p.data === "object" ? p.data : p) : null; };
const rpcOut = (r) => { const j = r && r.ok && r.json; return has(j, "output") ? [j.output] : has(j && j.data, "output") ? [j.data.output] : null; };
const cap = (c, k, max) => { if (!c.has(k) && c.size >= max) { const f = c.keys().next().value; if (f !== undefined) c.delete(f); } };

module.exports = plugin.defineWindow((ctx) => {
  const Srv = safe(() => ctx.GetService("Server")), Ses = safe(() => ctx.GetService("Sessions"));
  if (!Srv || !Ses) return;
  const Toast = safe(() => ctx.GetService("Toast")), Tabs = safe(() => ctx.GetService("Tabs")), Sys = safe(() => ctx.GetService("System"));
  const sig = ctx.CreateSignal(), snaps = new Map(), seen = new Set(), busy = new Set(), pings = new Set();
  let dead = false, byeSent = false, open = true, aSid = "", aDir = "", aSrv = "", pSid = "", gen = 0;
  const live = () => Boolean(Srv.IsLive && Srv.IsLive());
  const draw = () => { if (!dead && sig) safe(() => sig.Fire()); };
  const ro = (d, s, t) => ({ timeout: t || 10, ...(d ? { directory: d } : {}), ...(s ? { server: s } : {}) });

  const put = (k, v) => { cap(snaps, k, 64); snaps.set(k, v); };
  const setSnap = (sid, raw) => {
    const prev = snaps.get(sid), ok = raw && typeof raw === "object" && raw.swarm ? raw : null;
    put(sid, ok);
    if (ok) {
      if (ok.swarm.coordinatorSessionId) put(ok.swarm.coordinatorSessionId, ok);
      if (Array.isArray(ok.workers)) for (const w of ok.workers) if (w && w.sessionId) put(w.sessionId, ok);
    } else if (prev && prev.swarm && prev.swarm.id) {
      for (const e of snaps.entries()) if (e[1] && e[1].swarm && e[1].swarm.id === prev.swarm.id) snaps.set(e[0], null);
    }
    if (ok || prev) draw();
  };

  const ping = (d, s, force) => {
    if (dead || !live()) return;
    const k = (s || "") + "|" + (d || "");
    if (!force && pings.has(k)) return;
    cap(pings, k, 64); pings.add(k);
    safe(() => task.spawn(async () => {
      try { const r = await Srv.RpcAsync(RPC, "ping", CLI, ro(d, s)); if (!r || !r.ok) pings.delete(k); } catch (_e) { pings.delete(k); }
    }));
  };

  const load = (sid, d, s, force) => {
    if (dead || !sid || !live() || (!force && (seen.has(sid) || busy.has(sid)))) return;
    const g = gen; busy.add(sid);
    safe(() => task.spawn(async () => {
      try {
        const u = rpcOut(await Srv.RpcAsync(RPC, "snapshot", { sessionID: sid, client: "gui" }, ro(d, s)));
        if (dead || g !== gen || !u) return;
        cap(seen, sid, 128); seen.add(sid); setSnap(sid, u[0]);
      } catch (_e) {} finally { if (g === gen) busy.delete(sid); }
    }));
  };

  const resync = (d, s) => {
    if (dead) return;
    gen += 1; seen.clear(); busy.clear(); pings.clear();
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
    const hit = m.match(UI_RE);
    if (hit && hit[0]) {
      sp.actions = [{ label: "Open UI", openUrl: hit[0], variant: "primary" }];
      if (Sys && typeof Sys.CopyText === "function") sp.actions.push({ label: "Copy URL", variant: "secondary", run: () => safe(() => Sys.CopyText(hit[0])) });
    }
    safe(() => Toast.Show(sp));
  };

  const nav = (sid) => { if (sid && Tabs && typeof Tabs.Open === "function") safe(() => Tabs.Open(aSrv ? { sessionId: sid, server: aSrv } : { sessionId: sid })); };

  safe(() => Ses.RoutedChanged.Connect((s) => safe(() => attach(s))));
  if (Srv.Connected) safe(() => Srv.Connected.Connect((up) => {
    if (dead || !up) return;
    safe(() => { const r = Ses.Routed(); if (r && r.id) { aSid = r.id; aDir = r.directory || ""; aSrv = r.serverId || ""; } resync(aDir, aSrv); });
  }));
  safe(() => Srv.OnEvent("rpc." + RPC + ".").Connect((ev) => {
    if (dead || !ev || typeof ev.type !== "string") return;
    safe(() => {
      const d = typeof ev.directory === "string" ? ev.directory : aDir, s = typeof ev.serverId === "string" ? ev.serverId : aSrv;
      if (ev.type === "rpc." + RPC + ".changed") {
        const c = evData(ev, "sessionID");
        if (!c || c.sessionID === "*") resync(d, s);
        else if (typeof c.sessionID === "string" && c.sessionID) {
          if (has(c, "snapshot")) { cap(seen, c.sessionID, 128); seen.add(c.sessionID); setSnap(c.sessionID, c.snapshot); }
          else load(c.sessionID, d, s, true);
        }
      } else if (ev.type === "rpc." + RPC + ".toast") {
        const t = evData(ev, "message");
        if (t && typeof t.message === "string" && t.message) { notify(t); ping(d, s, true); }
      }
    });
  }));
  safe(() => Srv.OnEvent("global.disposed").Connect(() => { seen.clear(); pings.clear(); }));
  safe(() => ctx.Disposing.Connect((reason) => {
    if (dead) return;
    dead = true; seen.clear(); busy.clear(); pings.clear();
    if (!byeSent && reason !== "reload" && live()) {
      byeSent = true;
      safe(() => task.spawn(async () => { try { await Srv.RpcAsync(RPC, "bye", CLI, ro(aDir, aSrv, 3)); } catch (_e) {} }));
    }
  }));
  safe(() => { const r = Ses.Routed(); if (r && r.id) attach(r); else ping("", "", false); });

  ctx.AddSlot({
    id: "swarm", at: "sidebar.section", order: 20,
    render: (view, props) => {
      try {
        const r = safe(() => Ses.Routed()), sid = (props && props.sessionId) || (r && r.id) || aSid;
        const dir = (props && props.directory) || (r && r.directory) || aDir;
        if (sid && sid !== aSid && sid !== pSid) { pSid = sid; safe(() => task.defer(() => attach({ id: sid, directory: dir, serverId: (r && r.serverId) || aSrv }))); }
        return view.Memo("usw-sidebar", sig.Version() + ":" + sid + ":" + (view && view.dark ? 1 : 0), () => {
          const sn = sid ? snaps.get(sid) : null, sw = sn && sn.swarm;
          if (!sw || (sw.status !== "active" && sw.status !== "paused")) return null;
          const ws = sortW(sn.workers), wk = ws.filter((w) => w.state === "working").length, ps = ws.filter((w) => w.state === "paused").length;
          const isP = sw.status === "paused", bill = ws.some((w) => w.state === "paused" && w.pauseReason === "billing_exhausted");
          const sp = isP && PT[sw.pauseReason] ? " " + PT[sw.pauseReason] : "";
          const sc = isP ? (sw.pauseReason === "billing_exhausted" ? C.e : C.w) : C.ok;
          const hdr = [tx(open ? "\u25be" : "\u25b8", C.m), tx("Swarm", C.s, { size: 12, weight: "semibold" }), ui.text((isP ? "\u25d0 " : "\u25cf ") + sw.status + sp, { ...TF, color: sc })];
          if (!open && ps > 0) hdr.push(tx("!" + ps, bill ? C.e : C.w, { tabular: true }));
          if (!open && sn.unmerged > 0) hdr.push(tx(sn.unmerged + "u", C.w, { tabular: true }));
          hdr.push(tx("#" + (sn.head || 0) + " \u00b7 " + wk + "/" + ws.length, C.m, { tabular: true }));
          const body = [ui.row({ ...ROW, ...CLK, key: "usw-hdr", onPress: () => { open = !open; draw(); } }, hdr)];
          if (open) {
            const csid = sw.coordinatorSessionId || "";
            if (csid && sid !== csid) {
              const sk = [tx("\u2190 coord", C.a)];
              if (sw.title) sk.push(ui.text("\u00b7 " + sw.title, { ...TF, color: C.m }));
              body.push(ui.row({ ...ROW, ...CLK, key: "usw-coord", onPress: () => nav(csid) }, sk));
            }
            const mins = sw.createdAt ? Math.max(0, Math.round((Date.now() - sw.createdAt) / 60000)) : 0;
            const pct = Math.max(0, sw.maxMinutes > 0 ? (mins / sw.maxMinutes) * 100 : 0, sw.maxTokens > 0 ? ((sw.tokensUsed || 0) / sw.maxTokens) * 100 : 0);
            const meta = mins + "/" + (sw.maxMinutes || 0) + "m \u00b7 " + tok(sw.tokensUsed) + (sn.unmerged > 0 ? " \u00b7 " + sn.unmerged + "u" : "") + (sn.barriers > 0 ? " \u00b7 " + sn.barriers + "b" : "");
            body.push(tx(meta, pct >= 100 ? C.e : pct >= 80 ? C.w : C.m, { key: "usw-meta", px: 4, tabular: true, truncate: true, shrink: true, minW: 0 }));
            if (Array.isArray(sn.barrierTargets) && sn.barrierTargets.length) {
              body.push(tx("wait: " + sn.barrierTargets.slice(0, 6).map((t) => "@" + t).join(", "), C.i, { key: "usw-bar", px: 4, truncate: true, shrink: true, minW: 0 }));
            }
            ws.forEach((w, i) => {
              const st = w.state || "stopped", cur = Boolean(w.sessionId && sid === w.sessionId), mg = w.workspace === "worktree" && Boolean(w.mergedAt);
              const gc = st === "working" ? C.ok : st === "waiting" ? C.i : st === "paused" ? (w.pauseReason === "billing_exhausted" ? C.e : C.w) : st === "killed" ? C.e : C.m;
              const tag = (st === "paused" && PT[w.pauseReason] ? PT[w.pauseReason] + " " : "") + (w.turnsUsed || 0) + "t " + (mg ? "wt\u2713" : w.workspace === "worktree" ? "wt" : "inh");
              const rp = w.sessionId && !cur ? { ...ROW, ...CLK, key: "usw-w-" + i, selected: false, onPress: () => nav(w.sessionId) } : { ...ROW, key: "usw-w-" + i, selected: cur };
              body.push(ui.row(rp, [
                tx(GL[st] || "\u00d7", gc),
                tx("@" + (w.name || "?"), cur ? C.a : st === "stopped" || st === "killed" ? C.m : C.b, { weight: cur ? "semibold" : "regular" }),
                ui.text(sm(w.model), { ...TF, color: C.m }),
                tx(tag, mg ? C.ok : C.m, { size: 10, mono: true, tabular: true }),
              ]));
            });
          }
          return ui.col(BOX, [ui.col(CARD, body)]);
        });
      } catch (_e) { return null; }
    },
  });
});
