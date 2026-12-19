const D = document, g = (i) => D.getElementById(i), A = Array.isArray, lo = (s) => (s || "").toLowerCase(), isO = (v) => v && typeof v === "object" && !A(v), M = Math, NL = "\n";
const [SW, DOT, WT, WA, PA, ST, KL, BL, BI, TC, PR, RP, IN, LN, SL, SP, JN] =
  "/swarm | · |worktree|waiting|paused|stopped|killed|blocker|billing_exhausted|textContent|pauseReason|replace|includes|length|slice|split|join".split("|");
const el = (t, c, ...k) => { const n = D.createElement(t || "span"); c && (n.className = c); k.map((x) => x && n.append(x)); return n; };
const dv = (c, ...k) => el("div", c, ...k), sp = (c, ...k) => el(0, c, ...k);
const ev = (n, f, t) => (t === 0 && (n.tabIndex = 0), n.addEventListener(t || "click", f), n), bt = (c, l, f) => ev(el("button", c, l), f);
const tg = (n, c, f) => n.classList.toggle(c, !!f), tx = (i, v) => (g(i)[TC] = v), cl = (i, v) => (g(i).className = v), rc = (i, ...k) => g(i).replaceChildren(...k.filter(Boolean));
const ls = (i, a, e) => rc(i, ...(a[LN] ? a : [dv("u Z", e)])), elT = (c, s, t, tl) => { const n = el(t, c, s); return (n.title = tl || s), n; }, sa = (n, k, v) => n?.setAttribute(k, v);
const cb = (c, l) => bt("y", "Copy " + (l || c), ({ target: t }) => navigator.clipboard?.writeText(c)?.then(() => { const p = t[TC]; p !== "Copied" && ((t[TC] = "Copied"), setTimeout(() => (t[TC] = p), 1e3)); }, () => {}));

const rH = (r, m) => {
  const k = lo(r)[RP]("_per_worker", ""), u = k[RP](/_/g, " ");
  return m ? { bil: "quota", rat: "429", net: "net", res: "rst", max: "turns", bud: "bud", int: "int", hal: "halt", coo: "err" }[k[SL](0, 3)] || u
    : k[IN]("billing") ? "quota exhausted" : k[IN]("rate_limit") ? "rate limited" : u;
};
const pC = (s, r) => (s === PA ? (/^(billing|coordinator|halt)/.test(r) ? "e" : "w") : ""), pS = (s, r) => (s === PA && r ? PA + DOT + rH(r, 1) : s);
const fC = (a, b) => (a !== b ? a + "/" + b : b), fTm = (t) => (t ? ("" + new Date(t))[SL](16, 24) : "");
const isM = (w) => w.workspace === WT && !!w.mergedAt, isU = (w) => w.workspace === WT && !w.mergedAt && w.state !== KL, isS = (w) => w.state === ST || w.state === KL || (w.state === WA && isM(w));
const exT = (s) => { const t = ("" + (s || "")).trim(), m = t.match(/(^|[#&])token=([^&#\s]+)/); try { return m ? decodeURIComponent(m[2]).trim() : t; } catch { return m[2]; } };

const de = D.documentElement, F0 = g("f"), Q0 = g("q"), nv = [...g("v").children], oD = new Set();
const setTh = (x, sv) => { de.dataset.theme = x; sa(g("cs"), "content", x); if (sv) try { localStorage["us-theme"] = x; } catch {} };
{ let t = ""; try { t = localStorage["us-theme"] || ""; } catch {} setTh(t || (globalThis.matchMedia?.("(prefers-color-scheme:light)")?.matches ? "light" : "dark")); }

let mm = new Map(), ng = 0, sh = 0, sw, sid, ws = [], lea = [], bs = [], uN = 0, dfs = {}, sto, ckP = 0, pSt = 0, sAt = 0, mSq = 0, lGn = 0, uSet = new Set();
let kF = "all", qT = "", wF = "", uF = 0, sOp = 0, tok = "", ab, rMs = 1e3, rTm, cTm, cSt = "w", cEr = "", cFt = 0, cAu = 0;

const uC0 = () => { const c = fC(sh, mm.size); tx("o", c); nv[0][TC] = "Board" + DOT + c; };
const setV = (v) => (cl("n", "v" + v), nv.map((b) => tg(b, "on", lo(b[TC][0]) === v)));
const rBan = () => {
  if (cEr) return tx("m", cEr), cl("b", cFt ? "X" : ""), rc("bx"), tg(g("a"), "h", !cAu);
  tg(g("a"), "h", 1);
  const w0 = sw || {}, st = lo(w0.status), pr = w0[PR] || "", rs = SW + "resume", bd = pr === "budget";
  let m = "", cs = [], sv = 0;
  if (st === ST || pSt) uN && ((m = "Stopped — " + uN + " unmerged"), (cs = [SW + "merge --all"]));
  else {
    for (const [r, t] of [["network_offline", "Offline — frozen"], [BI, "Quota exhausted"], ["rate_limited", "Rate limited"], ["restarted", "Restart paused"]]) {
      const w = ws.filter((x) => x.state === PA && x[PR] === r).map((x) => "@" + x.name);
      if (w[LN] || (st === PA && pr === r)) { sv = r === BI; m = t + (w[LN] ? " (" + w[JN](", ") + ")" : ""); cs = sv ? [SW + "models", rs] : [rs]; break; }
    }
    if (!m && st === PA) (sv = /fail|halt/.test(pr)), (m = bd ? "Budget reached" : "Paused" + (pr ? " (" + rH(pr) + ")" : "")), (cs = [rs + (bd ? " --extend" : "")]);
  }
  tx("m", m); cl("b", (sv ? "X " : "") + (m ? "" : "h")); rc("bx", ...cs.map((c) => cb(c)));
};

const rHead = () => {
  const s = sto || {}, w = sw || {}, st = lo(w.status || "idle"), pr = w[PR] || "", Mb = g("M"), bf = g("bf");
  tx("t", w.title || w.id || "UltraSwarm");
  tx("s", "· " + pS(st, pr));
  cl("s", st === "active" ? "ok" : pC(st, pr));
  tg(Mb, "h", !uN); uN && (Mb[TC] = uN + " unm"); tg(Mb, "on", uF);
  tg(g("zb"), "h", !bs[LN]); bs[LN] && tx("zb", bs[LN] + " bar");
  const tk = +(s.tokens ?? w.tokensUsed) || 0, lv = cSt === "ok" && !ckP && !s.clockPaused && st === "active" && sAt;
  tx("m-head", "#" + M.max(s.headSeq | 0, mSq));
  tx("K", tk >= 1e6 ? (tk / 1e6).toFixed(1) + "M" : tk >= 1e3 ? M.round(tk / 1e3) + "k" : tk);
  const sec = M.max(0, ((s.elapsedMs || 0) + (lv ? Date.now() - sAt : 0)) / 1e3 | 0), mn = sec / 60 | 0, mm0 = s.maxMinutes || w.maxMinutes;
  tx("e", mm0 > 0 ? (mn || sec + "s") + "/" + mm0 + "m" : mn ? mn + "m" + (sec % 60) + "s" : sec + "s");
  cTm = lv ? cTm || setInterval(rHead, 1e3) : clearInterval(cTm);
  const p = M.max(0, M.round(+s.budgetPct || 0)), c0 = p >= 100 ? "e" : p >= 80 ? "w" : "";
  sa(bf, "width", "" + M.min(36, M.round(p * .36))); sa(bf, "class", "fl " + (c0 || "ac"));
  tx("g", p + "%"); cl("g", c0);
};

const togW = (n) => n && n !== "all" && ((wF = wF === n ? "" : n), rAll());
const rst = () => ((kF = "all"), (qT = ""), (Q0.value = ""), (wF = ""), (uF = 0), rAll());

const hum = (s, k) => (k ? s[RP](/^(?:@\S+\s+)?\[(?:done|blocker)\]\s*/i, "") || s : s)
  [RP](/merge_worker\(\s*([\w-]+)(?:,\s*mode=["']([^"']+)["'])?\s*\)\s*(failed:)?\s*/gi, (_, w, m, f) => "Merge" + (f ? " failed" : "") + " @" + w + (m ? " (" + m + ")" : "") + (f ? ": " : " "))
  [RP](/\b\w*(?:billing|rate_limit|network_offline|max_turns|coordinator_)\w*\b/gi, (t) => (t[IN]("_") ? rH(t) : t))
  [RP](/(?:Run )?\/swarm model [^\n]*<[^>]+>[^\n]*/gi, "Run /swarm models, then /swarm resume.");

const hit = (m) => {
  const k = lo(m.kind || "post"), q = lo(qT.trim()); if (kF !== "all" && k !== kF) return 0;
  const b = "" + (m.body ?? ""), w = m.sender || "?", ms = A(m.mentions) ? m.mentions : [];
  return (!wF || w === wF || ms[IN](wF) || b[IN]("@" + wF)) && (!uF || uSet.has(w) || ms.some((x) => uSet.has(x))) && (!q || lo("#" + m.seq + " " + w + " " + b)[IN](q));
};

const mkR = (m) => {
  const k = lo(m.kind || "post"), bl = k === BL, dn = k === "done", sq = +m.seq, raw = "" + (m.body ?? ""), rt = m.replyTo, sn = m.sender || "?", par = rt != null && mm.get(+rt);
  const jm = raw.trim().match(/^(?:@\S+\s+)?(?:\[\w+\]\s+)?(\{[\s\S]*\})$/);
  let x = 0, bd, cmd = "";
  if (jm) try { x = JSON.parse(jm[1]); isO(x) || (x = 0); } catch {}
  if (x) {
    if (x.barrier_broken || x.barrier_met) {
      const br = x.barrier_broken, rs = x.reason, mp = x.model || x.provider;
      const dp = [["failed", "e"], ["done", "ok"], ["pending", "f2"]].flatMap(([z, c]) => (A(x[z]) && x[z][LN] ? [DOT, z + ": ", sp(c, x[z][JN](", "))] : []))[SL](1);
      bd = dv("fc", dv(0, el("b", br ? "e" : "ok", br ? "! Barrier broken" : "Barrier met"), rs && DOT + rH(rs), mp && " (" + mp + ")", x.barrier && sp("u", DOT + x.barrier)), dp[LN] && dv("ed f2", ...dp), x.hint && dv("u", hum("" + x.hint)));
      br && (cmd = SW + (rs === BI ? "models" : "status"));
    } else bd = dv("ed f2", Object.entries(x)[SL](0, 6).map(([z, v]) => rH(z) + ": " + (A(v) ? v[JN](", ") : isO(v) ? "{…}" : rH("" + v)))[JN](DOT));
  } else {
    const cl = hum(raw, bl || dn), cm = bl && cl.match(/\/swarm (?:models|status|doctor|stop(?: --force)?|(?:merge|kill) (?:\w|--all)[\w-]*(?: --(?:squash|ff|check|force))?|model \w[\w-]*(?:\/[\w.:-]+| (?!(?:or|and|then)\b)\w[\w./:-]*)|resume(?: \w[\w-]*)?(?: --extend)?)\b/i);
    if (cm && !/^\s*</.test(cl[SL](cm.index + cm[0][LN]))) { const c0 = cm[0]; cmd = /^\/swarm resume (?!-)/i.test(c0) && !ws.some((w) => w.name === c0[SP](" ")[2]) ? SW + "resume" : c0; }
    bd = dv("x", ...cl[SP](/(^|[^\w/-])(@[a-z0-9][\w-]{0,23})(?![\w/-])/g).map((p, i) => { const u = p[SL](1); return i % 3 === 2 ? (p === "@all" ? p : bt("V" + (wF === u ? " on" : ""), p, () => togW(u))) : p; }));
  }
  const r = el("article", "q" + (k === "system" ? " sy" : ""),
    dv("i rc u", "#" + (m.seq || "?"), bl ? sp("d e") : dn && sp("ok", "✓")),
    dv(0, dv("i H", el("b", "fn", sn), lo(sn) !== k && sp(bl ? "e" : dn ? "ok" : "u", k), rt != null && bt("u el", "↳ #" + rt + (par ? " " + par.sender : ""), () => {
      setV("b"); const id = "msg-" + rt, nd = g(id) || (mm.has(+rt) && (rst(), g(id)));
      nd && ([...F0.children].map((z) => tg(z, "C", z === nd)), nd.scrollIntoView());
    }), m.spoolPath && sp("u fn", "[spooled]"), sp("i T fn", cmd && cb(cmd, "cmd"), sp("u", fTm(m.ts)))), bd),
  );
  return sq > 0 && !(sq % 1) && (r.id = "msg-" + sq), r;
};

const sc = (fn) => { const b = F0.scrollHeight - F0.scrollTop - F0.clientHeight < 48; fn(); b && (F0.scrollTop = F0.scrollHeight); };
const rFeed = () => {
  const a = [...mm.values()].filter(hit).map(mkR);
  sh = a[LN]; sc(() => ls("f", a, "No messages")); uC0();
};

const addM = (m, dr) => {
  const s = +m.seq || 0; if (s > 0 && mm.has(s)) return 0;
  const k = s > 0 ? s : --ng, tl = !mm.size || k > mSq;
  mm.set(k, m); s > mSq && (mSq = s);
  if (!tl) return (mm = new Map([...mm].sort((a, b) => a[0] - b[0])[SL](-500))), 2;
  while (mm.size > 500) { const z = mm.keys().next().value; mm.delete(z); const e = g("msg-" + z); e && (e.remove(), sh && sh--); }
  dr && hit(m) && sc(() => { sh || rc("f"); F0.append(mkR(m)); sh++; });
  return 1;
};

const mkW = (w) => {
  const st = w.state || ST, nm = w.name || "?", pr = w[PR] || "", iw = w.workspace === WT, mg = isM(w), df = dfs?.[nm], pA = st === PA, uW = isU(w), mc = w.mergedCommit;
  const sC = st === "working" ? "ok" : pC(st, pr) || (mg ? "t-merged" : "u");
  const dC = mg ? "ok" : st === WA ? "u i" : st === KL ? "e" : sC;
  const sT = mg && st === WA ? "✓" + (mc ? " " + mc[SL](0, 7) : "") : pS(st, pr);
  const mt = [(w.model || "")[RP](/^.*\/|[-:](?:free|latest|preview)$/gi, ""), w.turnsUsed >= 0 && w.turnsUsed + "t", w.lastReadSeq && "#" + w.lastReadSeq, iw ? (mg ? "wt✓" : "wt") : w.readOnly && "ro"].filter(Boolean)[JN](DOT);
  let l2;
  if (df) {
    const fc = df.files | 0, dR = (p, b, a, d) => dv("i sp", elT("el f2", p), sp("fn u", b ? "bin" : sp(0, a && sp("ok", "+" + a), d && sp("e", " -" + d), !a && !d && "0")));
    const fr = df.entries?.[LN] ? df.entries.map((f) => dR(f.path, f.binary, f.adds, f.dels)) : (df.stat || "")[SP](NL).flatMap((l) => {
      const m = l.match(/^\s*(.+?)\s*\|\s*(?:(Bin)|\+(\d+)\s+-(\d+)|(\d+)\s*([+-]*))/i); if (!m) return [];
      const [, p, b, a, d, n, s = ""] = m, u = s[SP]("+")[LN] - 1, t = u + s[SP]("-")[LN] - 1, ad = a ? +a : t ? M.round(n * u / t) : +n;
      return [dR(p, b, ad, a ? +d : n - ad)];
    });
    l2 = el("details", "diff", el("summary", "i sp W2", sp("el u", mt || "wt"), sp("fn f2", sp("ok", "+" + (df.ins | 0)), "/", sp("e", "-" + (df.del | 0)), " (" + fc + "f)")), dv("dp", fr[LN] ? dv("fc FL", ...fr) : dv("u", fc + "f"), df.truncated && dv("u", "…"), (pA || uW) && dv("i da", pA && pr === BI && cb(SW + "models"), pA && cb(SW + "resume " + nm), uW && cb(SW + "merge " + nm))));
    l2.open = oD.has(nm); ev(l2, () => oD[l2.open ? "add" : "delete"](nm), "toggle");
  } else if (mt) l2 = dv("i W2", sp("el u", mt));
  return ev(dv("W" + (isS(w) ? " dim" : "") + (wF === nm ? " C" : ""), dv("i", sp("d " + dC), elT("el", nm, "b"), sp("fn " + sC, sT)), l2), (e) => e.target?.closest?.("details,button") || togW(nm), 0);
};

const rRos = () => {
  const rk = (w) => ({ working: 0, [PA]: /billing|rate/.test(w[PR]) ? 1 : 2, [WA]: isU(w) ? 3 : 4, [ST]: 5 }[w.state] ?? 6);
  const srt = [...ws].sort((a, b) => rk(a) - rk(b) || (a.name < b.name ? -1 : 1)).filter((w) => !uF || isU(w)), a0 = [], set = [];
  let mc = 0;
  for (const w of srt) isS(w) ? (set.push(w), isM(w) && mc++) : a0.push(w);
  const rows = !uF && ws[LN] > 8 && set[LN] >= 2
    ? [...a0.map(mkW), bt("fd u", (sOp ? "▾ " : "▸ ") + set[LN] + " settled" + (mc ? " (" + mc + " merged)" : ""), () => ((sOp ^= 1), rRos())), ...(sOp ? set.map(mkW) : [])]
    : srt.map(mkW);
  ls("r", rows, "No workers");
  const wc = fC(srt[LN], ws[LN]), lN = lea[LN], bN = bs[LN];
  tx("w", wc); nv[1][TC] = "Roster" + DOT + wc;
  tx("h", "Leases " + lN + (bN ? DOT + "Barriers " + bN : ""));
  nv[2][TC] = "Leases" + DOT + (lN + bN);
  ls("l", [
    ...bs.map((b) => {
      const ts = b.targets || [], ex = ts[LN] > 2 && ts[LN] - 2, wn = b.waiter || "?", hd = wn + " → ", tA = ts[JN](", ") || "-";
      return dv("i L" + (wF && (wF === wn || ts[IN](wF)) ? " C" : ""), sp("w fn", "wait"), elT("el", hd + (ex ? ts[SL](0, 2)[JN](", ") : tA), 0, hd + tA), ex && sp("fn w", "+" + ex), sp("fn u", ">#" + (b.sinceSeq ?? 0)));
    }),
    ...lea.map((l) => { const wh = l.worker || "?"; return ev(dv("i L" + (wF === wh ? " C" : ""), sp("t f2", lo(l.mode) === "read" ? "R" : "W"), elT("el", l.path || "?"), sp("fn u", wh + (l.expiresAt ? DOT + fTm(l.expiresAt)[SL](0, 5) : ""))), () => togW(wh), 0); }),
  ], "No leases");
};

const rAll = () => {
  [...g("k").children].map((b) => tg(b, "on", lo(b[TC]) === kF));
  rc("c", wF && bt("y on el", "@" + wF + " ×", () => togW(wF)));
  rHead(); rFeed(); rRos();
};

const recv = (e, d) => {
  if (!isO(d)) return;
  if (e === "message" || e === "board.post") { const r = addM(d, 1); return r && (rHead(), r > 1 ? rFeed() : uC0()); }
  const s0 = d.swarm, gen = d.gen, w0 = d.workers, t0 = d.stats, m0 = d.messages;
  if (gen > 0) { if (gen < lGn && s0?.id === sid) return; lGn = M.max(lGn, gen); }
  let rb = 0;
  if ("swarm" in d) {
    const ni = s0?.id || null;
    ni !== sid && ((sid = ni), mm.clear(), (sh = mSq = sOp = 0), (lGn = +gen || 0), oD.clear(), (rb = 1));
    sw = s0; bs = A(d.barriers) ? d.barriers : []; dfs = isO(d.diffStats) ? d.diffStats : {};
    ckP = !!(d.clockPaused ?? s0?.clockPaused); pSt = !!(d.postStop ?? s0?.postStop);
  }
  A(w0) && ((ws = w0), (uSet = new Set(w0.filter(isU).map((w) => w.name))));
  uN = d.unmerged === +d.unmerged ? d.unmerged : uSet.size;
  A(d.leases) && (lea = d.leases);
  isO(t0) && ((sto = t0), (sAt = Date.now()), (mSq = M.max(mSq, t0.headSeq | 0)));
  if (A(m0)) { rb |= !mm.size && !!m0[LN]; for (const m of m0) addM(m, !rb) > 1 && (rb = 1); }
  rBan(); rHead(); rRos(); rb ? rFeed() : uC0();
};

const setC = (s, e = "", f = 0, a = 0) => { cSt = s; cEr = e; cFt = f; cAu = a; cl("d", "d " + s); s === "ok" || (cTm = clearInterval(cTm)); rBan(); };
async function conn() {
  ab?.abort(); if (!tok) return setC("w", "Missing token. Open the URL printed by /swarm ui.", 0, 1);
  ab = new AbortController(); setC("w", "Connecting");
  try {
    const h = { Authorization: "Bearer " + tok }; mSq && (h["Last-Event-ID"] = "" + mSq);
    const r = await fetch("/events", { headers: h, signal: ab.signal });
    if ((r.status | 2) === 403) return (tok = ""), setC("e", "Auth " + r.status, 1, 1);
    if (!r.ok || !r.body) throw 0;
    rMs = 1e3; setC("ok");
    const rd = r.body.getReader(), dc = new TextDecoder(); let bf = "";
    for (let x; !(x = await rd.read()).done;) {
      const fs = (bf + dc.decode(x.value, { stream: 1 })[RP](/\r\n/g, NL))[SP](NL + NL); bf = fs.pop() || "";
      for (const f of fs) {
        let en = "message", dl = "";
        for (const l of f[SP](NL)) { const [, k, v] = l.match(/^(event|data): ?(.*)/) || []; k === "event" ? (en = v.trim()) : k && (dl += v + NL); }
        if (dl) try { recv(en, JSON.parse(dl)); } catch {}
      }
    }
    throw 0;
  } catch {
    if (ab?.signal.aborted) return;
    setC("w", "Offline, retry " + (rMs / 1e3 | 0) + "s");
    clearTimeout(rTm); rTm = setTimeout(conn, rMs); rMs = M.min(15e3, rMs * 2);
  }
}

{
  const l = location, lh = l.hash, h = lh[IN]("token=") && exT(lh), ip = g("i"), pd = (e) => e.preventDefault();
  h && ((tok = h), history.replaceState(null, "", l.pathname + l.search));
  rc("k", ..."All Brief Post Done Blocker System"[SP](" ").map((k) => bt(k === "All" ? "on" : "", k, () => ((kF = lo(k)), rAll()))));
  nv.map((b) => ev(b, () => setV(lo(b[TC][0]))));
  ev(Q0, (e) => ((qT = e.target.value), rFeed()), "input");
  ev(g("M"), () => ((uF ^= 1), rAll())); ev(g("th"), () => setTh(de.dataset.theme === "light" ? "dark" : "light", 1));
  ev(g("a"), (e) => (pd(e), (tok = exT(ip.value)), (ip.value = ""), conn()), "submit");
  ev(D, (e) => {
    if (e.ctrlKey | e.metaKey | e.altKey) return;
    const k = e.key, t = e.target;
    if (k === "Escape") return t === Q0 && Q0.blur(), rst();
    if (k === "/" && !/INPUT|TEXT/.test(t?.tagName)) pd(e), Q0.focus();
    if (/^(Enter| )$/.test(k) && t?.matches?.(".W,.L")) pd(e), t.click();
  }, "keydown");
}

rAll(); conn();
