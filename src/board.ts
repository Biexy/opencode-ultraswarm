import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { applyPolicyRedact } from "./policy.ts"
import { checkPostSize, MAX_POST_BYTES, redactSecrets, resolveSafePath, type RedactOptions } from "./security.ts"
import { chmodSafe, ensurePrivateDir, SAFE_ID_RE, type SwarmStore } from "./store.ts"
import type { MessageKind, MessageRecord } from "./types.ts"

type S = string; type N = number; type B = boolean; type SN = S | null; type SS = SwarmStore; type RS = readonly S[]
const IB = 4096, MRB = 16384, DRL = 20, MRL = 100, jS = JSON.stringify
const KINDS = new Set(["brief", "post", "done", "blocker", "system"]), mSp = new WeakMap<SS, Map<S, S>>(), pJ = path.join, isI = Number.isInteger
const isS = (v: unknown): v is S => typeof v === "string"

export interface PostMessageInput {
  swarmId: S; sender: S; text: S; kind?: MessageKind; mentions?: RS; replyTo?: N | null; sessionId?: S; redactOptions?: RedactOptions
}
export interface BoardReadItem extends MessageRecord { byteLen: N; truncated: B; summary?: S }
export interface ReadBoardInput {
  swarmId: S; since?: N; seqs?: readonly N[]; limit?: N; kind?: MessageKind; from?: S; excludeSender?: S; mentions?: RS; summary?: B; full?: B; maxBytes?: N
}
export interface ReadBoardResult { head: N; messages: BoardReadItem[]; hasMore: B; nextSince: N; truncatedCount: N }

const aId = (id: S) => { if (!SAFE_ID_RE.test(id)) throw new Error(`Invalid swarmId: ${id}`); return id }
const uLo = (l?: RS) => [...new Set((l ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))]
const sha8 = (t: S) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 8)
const bL = (t: S) => Buffer.byteLength(t), ph = (n: N) => "?,".repeat(n).slice(0, -1)
const mmSub = (n: N, hs?: B) => `m.seq IN (SELECT mm.seq FROM message_mentions mm WHERE mm.swarm_id=? AND mm.target IN (${ph(n)})${hs ? " AND mm.seq>?" : ""})`
const spDir = (d: S, id: S) => pJ(d, "posts", id), clm = (v: N | undefined, fb: N, lo: N, hi: N) => Math.min(hi, Math.max(lo, Math.floor(v ?? fb)))
const chk = (t: S) => { const c = checkPostSize(t); if (!c.ok) throw new Error(`>${c.maxBytes}B`); return c.bytes }
const slU8 = (t: S, m: N) => {
  if (m <= 0) return ""
  const b = Buffer.from(t); if (b.length <= m) return t
  let e = m; while (e > 0 && (b[e] & 0xc0) === 0x80) e--; return b.subarray(0, e).toString()
}
const mkS = (t: S) => { const c = (t.match(/\S[^\r\n]*/)?.[0] ?? "").replace(/\s+/g, " ").trim(); return c.length > 160 ? `${c.slice(0, 157)}...` : c }
const rdSp = (st: SS, r: any) => {
  const sp = r.spool_path, dd = st.dataDir; if (!sp) return null
  let t: SN = null
  if (!dd) t = mSp.get(st)?.get(sp) ?? null
  else {
    const sf = SAFE_ID_RE.test(r.swarm_id) ? resolveSafePath(pJ(dd, sp), spDir(dd, r.swarm_id)) : null
    if (!sf) return null
    try { const st0 = fs.lstatSync(sf); if (!st0.isFile() || st0.size > MAX_POST_BYTES) return null; t = fs.readFileSync(sf, "utf8") } catch { return null }
  }
  return t !== null && bL(t) === +r.byte_len && (!r.sha256 || sha8(t) === r.sha256) ? t : null
}
const fitB = (it: BoardReadItem, b: S, cap: N) => {
  let lo = 0, hi = Math.min(bL(b), Math.max(0, cap))
  while (lo < hi) { const m = (lo + hi + 1) >> 1; it.body = slU8(b, m); bL(jS(it)) + 2 <= cap ? (lo = m) : (hi = m - 1) }
  it.body = slU8(b, lo)
}
const rnSp = (a: S, b: S) => {
  const w = process.platform === "win32" ? [15, 45, 120] : []
  for (let i = 0; ; i++) try { fs.renameSync(a, b); return } catch (e: any) {
    if (i >= w.length || !/^E(?:PERM|BUSY|ACCES)$/.test(e?.code)) throw e
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, w[i])
  }
}
const postMessage = (st: SS, i: PostMessageInput): BoardReadItem => {
  const id = aId(i.swarmId), sd = isS(i.sender) ? i.sender.trim() : "", k = i.kind ?? "post", rt = i.replyTo ?? null, ro = i.redactOptions
  if (!sd || !KINDS.has(k) || !isS(i.text) || !i.text.trim()) throw new Error("invalid post")
  chk(i.text); if (rt !== null && (!isI(rt) || rt <= 0)) throw new Error("bad replyTo")
  const rd = redactSecrets(i.text, { ...ro, policyRedact: ro?.policyRedact ?? ((t) => applyPolicyRedact(t, i.sessionId)) })
  const bl = chk(rd), mn = uLo(i.mentions), sp = bl > IB, bd = sp ? slU8(rd, IB) : rd, sh = sp ? sha8(rd) : null, sm = mkS(rd), ts = Date.now()
  let wf: SN = null, tf: SN = null
  try {
    return st.tx(() => {
      const h = st.get<any>("UPDATE swarms SET seq_head=seq_head+1,updated_at=? WHERE id=? RETURNING seq_head", ts, id); if (!h) throw new Error(`Swarm not found: ${id}`)
      const q = +h.seq_head, rp = sp ? `posts/${id}/${q}.md` : null, dd = st.dataDir; let op: SN = null
      if (rp) {
        if (dd) {
          const dir = spDir(dd, id); ensurePrivateDir(dir); op = pJ(dir, `${q}.md`); wf = tf = pJ(dir, `.tmp-${q}-${crypto.randomBytes(4).toString("hex")}.md`)
          fs.writeFileSync(tf, rd, { mode: 0o600 }); chmodSafe(tf, 0o600); rnSp(tf, op); wf = op; tf = null
        } else { let m = mSp.get(st); if (!m) mSp.set(st, m = new Map()); m.set(rp, rd); op = rp }
      }
      st.run("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", id, q, ts, sd, k, jS(mn), rt, bd, sm, rp, sh, bl)
      for (const t of mn) st.run("INSERT OR IGNORE INTO message_mentions VALUES (?,?,?)", id, q, t)
      return { swarmId: id, seq: q, ts, sender: sd, kind: k, mentions: mn, replyTo: rt, body: bd, spoolPath: op, sha256: sh, byteLen: bl, truncated: sp }
    })
  } catch (e) { for (const f of [tf, wf]) if (f) try { fs.unlinkSync(f) } catch {}; throw e }
}
const readBoard = (st: SS, i: ReadBoardInput): ReadBoardResult => {
  const id = aId(i.swarmId), hd = +(st.get<any>("SELECT seq_head FROM swarms WHERE id=?", id)?.seq_head ?? 0)
  const lim = clm(i.limit, DRL, 1, 500), bud = clm(i.maxBytes, MRB, 512, 262144), dd = st.dataDir
  const wh = ["m.swarm_id=?"], ps: (S | N)[] = [id], tg = uLo(i.mentions), hs = Number.isFinite(i.since), sf = hs ? Math.floor(i.since!) : 0
  for (const [k, v] of [["kind=", i.kind], ["sender=", i.from], ["sender!=", i.excludeSender]] as const) if (v) { wh.push(`m.${k}?`); ps.push(v) }
  if (tg.length) { wh.push(mmSub(tg.length, hs)); ps.push(id, ...tg, ...(hs ? [sf] : [])) }
  const sq = Array.isArray(i.seqs) ? [...new Set(i.seqs.filter((n) => isI(n) && n > 0))].slice(0, MRL) : []
  const sel = `SELECT m.* FROM messages m WHERE ${wh.join(" AND ")}`; let hm = false, pn = false
  const qL = (t: S, ...a: (S | N)[]) => { const r = st.all<any>(`${sel} ${t} LIMIT ?`, ...ps, ...a, lim + 1); return r.length > lim ? (hm = true, r.slice(0, lim)) : r }
  const rs = sq.length ? st.all<any>(`${sel} AND m.seq IN (${ph(sq.length)}) ORDER BY m.seq ASC`, ...ps, ...sq)
    : hs ? qL("AND m.seq>? ORDER BY m.seq ASC", sf) : (pn = true, qL("ORDER BY m.seq DESC"))
  const msgs: BoardReadItem[] = []; let u = 96, tc = 0
  for (let x = 0; x < rs.length; x++) {
    const r = rs[x], sp = r.spool_path, ap = sp && dd ? pJ(dd, sp) : sp; let body = "", tr = sp !== null, mn: S[] = []
    if (!i.summary) { if (i.full && sp) { const l = rdSp(st, r); body = l ?? r.body; tr = l === null } else body = r.body }
    try { const a = JSON.parse(r.mentions_json); if (Array.isArray(a)) mn = a.filter(isS) } catch {}
    const it: BoardReadItem = {
      swarmId: r.swarm_id, seq: +r.seq, ts: +r.ts, sender: r.sender, kind: r.kind, mentions: mn, replyTo: r.reply_to == null ? null : +r.reply_to,
      body, spoolPath: ap, sha256: r.sha256, byteLen: +r.byte_len, truncated: tr, ...(i.summary ? { summary: r.summary } : {}),
    }
    const sz = bL(jS(it)) + 2
    if (u + sz > bud) { if (!msgs.length && !i.summary) { it.truncated = true; fitB(it, body, bud - u); tc++; msgs.push(it); if (x + 1 < rs.length) hm = true } else hm = true; break }
    if (it.truncated) tc++; u += sz; msgs.push(it)
  }
  if (pn) msgs.reverse()
  return { head: hd, messages: msgs, hasMore: hm, nextSince: msgs.length ? msgs.at(-1)!.seq : (hs ? Math.max(0, sf) : hd), truncatedCount: tc }
}
const hasUnreadMessages = (st: SS, id: S, since: N, tg?: RS, exS?: S) => {
  const sId = aId(id), s = Math.max(0, Math.floor(since)), l = uLo(tg), tl = exS ? [exS] : []
  const b = `SELECT 1 FROM messages m WHERE m.swarm_id=? AND m.seq>?${exS ? " AND m.sender!=?" : ""}`
  return !!(l.length ? st.get(`${b} AND ${mmSub(l.length, true)} LIMIT 1`, sId, s, ...tl, sId, ...l, s) : st.get(`${b} LIMIT 1`, sId, s, ...tl))
}
export { IB as INLINE_BODY_BYTES, MRB as MAX_READ_BYTES, DRL as DEFAULT_READ_LIMIT, MRL as MAX_READ_LIMIT, postMessage, readBoard, hasUnreadMessages }
