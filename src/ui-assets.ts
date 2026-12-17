export const UI_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>UltraSwarm</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head><body>
<header class="bar"><div class="brand"><span id="dot" class="dot"></span><strong id="title">UltraSwarm</strong><span id="status" class="tag">idle</span><span class="ro">READ-ONLY</span></div><div class="metrics"><div><span>HEAD</span><b id="m-head">#0</b></div><div><span>TOKENS</span><b id="m-tok">0</b></div><div><span>TURNS</span><b id="m-trn">0</b></div><div><span>ELAPSED</span><b id="m-el">0s</b></div><div><span>BUDGET</span><b id="m-bud">0%</b><progress id="bp" value="0"></progress></div></div></header>
<div id="banner" class="banner hidden"><span id="b-msg"></span><form id="auth-form" class="auth hidden" autocomplete="off"><input id="tok-in" type="password" placeholder="Paste bearer token" autocomplete="off" spellcheck="false"><button type="submit">Connect</button></form></div>
<main class="grid"><section class="pane"><div class="ph"><h2>Board <span id="b-cnt" class="mut">0</span></h2><div class="ctrls"><div id="kinds" class="kinds"></div><input id="q" type="search" placeholder="Filter..." autocomplete="off"></div></div><div id="feed" class="list"></div></section><aside class="side"><section class="pane"><div class="ph"><h2>Roster <span id="w-cnt" class="mut">0</span></h2></div><div id="roster" class="list"></div></section><section class="pane"><div class="ph"><h2>Leases <span id="l-cnt" class="mut">0</span></h2></div><div id="leases" class="list"></div></section></aside></main></body></html>
`;

export const UI_CSS = `:root{--bg:#0d1117;--fg:#e6edf3;--mut:#8b949e;--card:#161b22;--bd:#30363d;--acc:#58a6ff;--ok:#3fb950;--warn:#d29922;--err:#f85149;--sys:#a371f7;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
@media(prefers-color-scheme:light){:root{--bg:#f6f8fa;--fg:#1f2328;--mut:#59636e;--card:#fff;--bd:#d0d7de;--acc:#0969da;--ok:#1a7f37;--warn:#9a6700;--err:#cf222e;--sys:#8250df}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:13px/1.45 var(--sans)}body{display:flex;flex-direction:column;overflow:hidden}
.bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:8px 14px;background:var(--card);border-bottom:1px solid var(--bd)}.brand{display:flex;align-items:center;gap:8px;min-width:0}.brand strong{font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34vw}.dot{width:8px;height:8px;border-radius:50%;background:var(--mut);flex:none}.dot.on{background:var(--ok)}.dot.wait{background:var(--warn)}.dot.bad{background:var(--err)}.ro{font:600 10px/1 var(--mono);color:var(--mut);border:1px solid var(--bd);border-radius:99px;padding:2px 6px}
.tag{font:600 11px/1.2 var(--mono);border-radius:99px;padding:2px 7px;background:var(--bd);color:var(--fg);text-transform:lowercase}.t-active,.t-working,.t-running,.t-done{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok)}.t-waiting,.t-paused,.t-brief,.t-read{background:color-mix(in srgb,var(--warn) 18%,transparent);color:var(--warn)}.t-blocker,.t-failed,.t-killed,.t-error,.t-write{background:color-mix(in srgb,var(--err) 18%,transparent);color:var(--err)}.t-system,.t-stopped{background:color-mix(in srgb,var(--sys) 18%,transparent);color:var(--sys)}.t-post,.t-merged{background:color-mix(in srgb,var(--acc) 16%,transparent);color:var(--acc)}
.metrics{display:flex;gap:14px;font-family:var(--mono)}.metrics div{display:flex;flex-direction:column;align-items:flex-end}.metrics span{font-size:10px;color:var(--mut)}.metrics .warn{--c:var(--warn)}.metrics .bad{--c:var(--err)}.metrics b{font-size:12px;color:var(--c)}#bp{width:42px;height:3px;accent-color:var(--c,var(--acc))}.banner{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:6px 14px;background:color-mix(in srgb,var(--warn) 15%,var(--card));border-bottom:1px solid var(--bd);font-size:12px}.banner.err{background:color-mix(in srgb,var(--err) 15%,var(--card))}.hidden{display:none!important}.auth{display:flex;gap:6px}
input,button{background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:6px;padding:3px 8px;font:12px var(--sans)}button{cursor:pointer}button:hover{border-color:var(--acc)}button.on{background:var(--acc);color:#fff;border-color:var(--acc)}.grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:10px;padding:10px}@media(max-width:860px){.grid{grid-template-columns:1fr;grid-template-rows:1fr 220px}}.side{display:grid;grid-template-rows:1fr 1fr;gap:10px;min-height:0}
.pane{display:flex;flex-direction:column;min-height:0;background:var(--card);border:1px solid var(--bd);border-radius:8px;overflow:hidden}.ph{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;padding:6px 10px;border-bottom:1px solid var(--bd)}.ph h2{margin:0;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}.mut{color:var(--mut);font-weight:400}.ctrls{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.kinds{display:flex;gap:3px}.kinds button{padding:1px 6px;font:11px var(--mono)}
.list{flex:1;min-height:0;overflow:auto;padding:8px;display:flex;flex-direction:column;gap:6px}.msg,.row{padding:6px 9px;border:1px solid var(--bd);border-radius:6px;background:var(--bg)}.mh,.rs{display:flex;flex-wrap:wrap;font:11px var(--mono);color:var(--mut)}.mh{gap:6px;align-items:center;margin-bottom:4px}.mh b{color:var(--fg)}.mb{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.4 var(--mono)}.row{display:flex;flex-direction:column;gap:2px}.rt{display:flex;justify-content:space-between;gap:6px;align-items:center;font:12px var(--mono)}.rs{gap:2px 8px;overflow-wrap:anywhere}.rs span{white-space:nowrap}.empty{color:var(--mut);font:12px var(--mono);padding:12px;text-align:center}
`;

export const UI_JS = `(() => {
"use strict";
const $ = (id) => document.getElementById(id), el = (t, c, x) => { const n = document.createElement(t); if (c) n.className = c; if (x != null) n.textContent = String(x); return n; };
const TAGS = new Set(["active","running","working","waiting","paused","stopped","killed","done","merged","failed","error","brief","post","blocker","system","read","write"]);
const tag=(v,c)=>{const k=String(v||"idle").toLowerCase(),t=c||k;return el("span","tag"+(TAGS.has(t)?" t-"+t:""),k);};
const num = (n) => Number(n || 0).toLocaleString("en-US");
const dur = (ms) => { const s = Math.max(0, Math.floor((ms || 0) / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? h + "h" + m + "m" : m ? m + "m" + (s % 60) + "s" : s + "s"; };
const hms = (ts) => { if (!ts) return ""; const d = new Date(ts); return Number.isNaN(d.getTime()) ? String(ts) : d.toTimeString().slice(0, 8); };
const S = { swarm: null, swarmId: null, workers: [], leases: [], messages: [], stats: null, syncedAt: 0, kind: "all", q: "", head: 0 };
let token="",ac=null,retryMs=1e3,timer=null,tk;
const conn=(cls,msg,err,auth)=>{$("dot").className="dot "+cls;$("b-msg").textContent=msg||"";$("banner").className="banner"+(err?" err":"")+(msg?"":" hidden");$("auth-form").className="auth"+(auth?"":" hidden");if(cls!=="on")tk=clearInterval(tk);};
const renderHdr = () => {
  const sw = S.swarm, st = S.stats || {}, status = String((sw && sw.status) || "idle").toLowerCase(), se = $("status"), be = $("m-bud");
  $("title").textContent = (sw && (sw.title || sw.id)) || "UltraSwarm (no active swarm)";
  se.className = "tag" + (TAGS.has(status) ? " t-" + status : ""); se.textContent = status;
  $("m-head").textContent = "#" + Math.max(Number(st.headSeq ?? st.head_seq ?? 0) || 0, S.head); $("m-tok").textContent = num(st.tokens ?? (sw && sw.tokensUsed)); $("m-trn").textContent = num(st.turns ?? (sw && sw.turnsUsed));
  const a=status==="active"&&S.syncedAt;$("m-el").textContent=dur(Number(st.elapsedMs??st.elapsed_ms??0)+(a?Date.now()-S.syncedAt:0));tk=a?tk||setInterval(renderHdr,1e3):clearInterval(tk);
  const pct=Math.max(0,Math.round(Number(st.budgetPct??st.budget_pct??0))),bp=$("bp");be.textContent=pct+"%";be.className=bp.className=pct>=100?"bad":pct>=80?"warn":"";bp.value=Math.min(1,pct/100);
};
const renderBoard = () => {
  const feed = $("feed"), atBot = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40, ql = S.q.trim().toLowerCase(), frag = document.createDocumentFragment(); let shown = 0;
  for (const m of S.messages) {
    const k = String(m.kind || "post").toLowerCase(); if (S.kind !== "all" && k !== S.kind) continue;
    const body = String(m.body ?? m.text ?? ""), from = String(m.sender ?? m.from ?? m.agent ?? "?");
    if (ql && !(body.toLowerCase().includes(ql) || from.toLowerCase().includes(ql) || ("#" + m.seq).includes(ql))) continue;
    const card = el("article", "msg"), hdr = el("div", "mh"), rep = m.replyTo ?? m.reply_to;
    hdr.append(el("span", "", "#" + (m.seq ?? "?")), el("b", "", from), tag(k), el("span", "", hms(m.ts)));
    if (rep != null) hdr.append(el("span", "", "->#" + rep)); if (m.spoolPath || m.spool_path || m.artifact) hdr.append(el("span", "", "[spooled]"));
    card.append(hdr, el("pre", "mb", body)); frag.append(card); shown++;
  }
  feed.replaceChildren(shown ? frag : el("div", "empty", "No matching messages")); $("b-cnt").textContent = shown === S.messages.length ? String(shown) : shown + "/" + S.messages.length;
  if (atBot) feed.scrollTop = feed.scrollHeight;
};
const renderSide = () => {
  const rf = document.createDocumentFragment(), lf = document.createDocumentFragment();
  for (const w of S.workers) {
    const row = el("div", "row"), top = el("div", "rt"), tr = w.turnsUsed ?? w.turns, mc = w.mergedCommit ?? w.merged_commit;
    const rm=el("div","rs");for(const x of[w.agent,w.model?.replace(/^.*\\//,""),w.workspace,tr!=null?tr+"t":"",mc?String(mc).slice(0,7):""])if(x)rm.append(el("span","",x));
    const badges = el("span", "kinds");
    if (w.mergedAt ?? w.merged_at) badges.append(tag("merged"));
    const pr=w.pauseReason;if(w.state==="paused"&&pr)badges.append(tag(pr,{billing_exhausted:"error",network_offline:"paused",restarted:"paused"}[pr]));badges.append(tag(w.state||"stopped"));
    top.append(el("b","",w.name||"?"),badges);row.append(top);if(rm.firstChild)row.append(rm);rf.append(row);
  }
  $("roster").replaceChildren(S.workers.length ? rf : el("div", "empty", "No workers")); $("w-cnt").textContent = String(S.workers.length);
  for (const x of S.leases) {
    const row = el("div", "row"), top = el("div", "rt"), exp = x.expiresAt ?? x.expires_at;
    top.append(el("b", "", x.worker ?? x.owner ?? "?"), tag(x.mode || "write"));
    row.append(top, el("div", "rs", String(x.path || x.prefix || "?") + (exp ? " exp " + hms(exp) : ""))); lf.append(row);
  }
  $("leases").replaceChildren(S.leases.length ? lf : el("div", "empty", "No active leases")); $("l-cnt").textContent = String(S.leases.length);
};
const apply = (ev, d) => {
  if (!d || typeof d !== "object") return;
  if (ev === "message" || ev === "board.post") { const seq = Number(d.seq || 0); if (seq && S.messages.some((m) => m.seq === seq)) return; S.messages.push(d); if (S.messages.length > 500) S.messages.splice(0, S.messages.length - 500); if (seq > S.head) S.head = seq; renderHdr(); renderBoard(); return; }
  if (ev === "swarm.updated" && !("swarm" in d) && d.id) { S.swarm = Object.assign({}, S.swarm, d); renderHdr(); return; }
  if ("swarm" in d) { const nid = (d.swarm && d.swarm.id) || null; if (nid !== S.swarmId) { S.swarmId = nid; S.head = 0; } S.swarm = d.swarm; }
  if (Array.isArray(d.workers)) S.workers = d.workers; if (Array.isArray(d.leases)) S.leases = d.leases;
  if (Array.isArray(d.messages)) { S.messages = d.messages.slice(-500); S.head = S.messages.reduce((a, m) => Math.max(a, Number(m.seq || 0)), 0); }
  if (d.stats && typeof d.stats === "object") { S.stats = d.stats; S.syncedAt = Date.now(); S.head = Math.max(S.head, Number(d.stats.headSeq ?? d.stats.head_seq ?? 0) || 0); }
  renderHdr(); renderBoard(); renderSide();
};
async function connect() {
  if (ac) ac.abort(); if (!token) { conn("wait", "Missing token. Open the URL printed by /swarm ui.", false, true); return; }
  ac = new AbortController(); conn("wait", "Connecting...", false, false);
  try {
    const h = { Authorization: "Bearer " + token, Accept: "text/event-stream" }; if (S.head) h["Last-Event-ID"] = String(S.head);
    const res = await fetch("/events", { headers: h, cache: "no-store", signal: ac.signal });
    if (res.status === 401 || res.status === 403) { token = ""; conn("bad", "Unauthorized (" + res.status + "). Re-run /swarm ui.", true, true); return; }
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
    retryMs = 1000; conn("on", "", false, false);
    const rd = res.body.getReader(), dec = new TextDecoder("utf-8"); let buf = "";
    while (true) {
      const { value, done } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\\r\\n/g, "\\n");
      let i; while ((i = buf.indexOf("\\n\\n")) >= 0) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2); let ev = "message"; const dl = [];
        for (const ln of raw.split("\\n")) { if (!ln || ln[0] === ":") continue; if (ln.startsWith("event:")) ev = ln.slice(6).trim(); else if (ln.startsWith("data:")) dl.push(ln.slice(5).replace(/^ /, "")); }
        if (dl.length) { try { apply(ev, JSON.parse(dl.join("\\n"))); } catch {} }
      }
    }
    throw new Error("Stream closed");
  } catch (e) {
    if (ac && ac.signal.aborted) return;
    const w = retryMs; retryMs = Math.min(15000, retryMs * 2);
    conn("wait", "Disconnected (" + ((e && e.message) || "err") + "). Retry in " + Math.round(w / 1000) + "s...", false, false);
    clearTimeout(timer); timer = setTimeout(connect, w);
  }
}
const hm = location.hash.match(/(?:^|[#&])token=([^&]+)/); if (hm) { try { token = decodeURIComponent(hm[1]).trim(); } catch { token = hm[1].trim(); } history.replaceState(null, "", location.pathname + location.search); }
for (const k of ["all","brief","post","done","blocker","system"]) { const b = el("button", k === "all" ? "on" : "", k); b.addEventListener("click", () => { S.kind = k; for (const c of $("kinds").children) c.className = c.textContent === k ? "on" : ""; renderBoard(); }); $("kinds").append(b); }
$("q").addEventListener("input", (e) => { S.q = e.target.value || ""; renderBoard(); }); $("auth-form").addEventListener("submit", (e) => { e.preventDefault(); token = $("tok-in").value.trim(); $("tok-in").value = ""; connect(); });
renderHdr(); renderBoard(); renderSide(); connect();
})();
`;

export const UI_ASSETS: Record<string, { type: string; body: string }> = { "/": { type: "text/html; charset=utf-8", body: UI_HTML }, "/app.css": { type: "text/css; charset=utf-8", body: UI_CSS }, "/app.js": { type: "text/javascript; charset=utf-8", body: UI_JS } };
export const UI_ASSETS_BYTES = /* @__PURE__ */ (() => Object.values(UI_ASSETS).reduce((n, a) => n + Buffer.byteLength(a.body, "utf8"), 0))();
