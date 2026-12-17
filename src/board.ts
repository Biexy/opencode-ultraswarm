import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { applyPolicyRedact } from "./policy.ts"
import { checkPostSize, MAX_POST_BYTES, redactSecrets, resolveSafePath, type RedactOptions } from "./security.ts"
import { chmodSafe, ensurePrivateDir, SAFE_ID_RE, type SwarmStore } from "./store.ts"
import type { MessageKind, MessageRecord } from "./types.ts"

export const INLINE_BODY_BYTES = 4_096, MAX_READ_BYTES = 16_384, DEFAULT_READ_LIMIT = 20, MAX_READ_LIMIT = 100
const SUMMARY_CHARS = 160, VALID_KINDS = new Set<MessageKind>(["brief", "post", "done", "blocker", "system"])
const memSpools = new WeakMap<SwarmStore, Map<string, string>>()

export interface PostMessageInput {
  swarmId: string; sender: string; text: string; kind?: MessageKind
  mentions?: readonly string[]; replyTo?: number | null; sessionId?: string; redactOptions?: RedactOptions
}
export interface BoardReadItem extends MessageRecord { byteLen: number; truncated: boolean; summary?: string }
export interface ReadBoardInput {
  swarmId: string; since?: number; seqs?: readonly number[]; limit?: number; kind?: MessageKind
  from?: string; excludeSender?: string; mentions?: readonly string[]; summary?: boolean; full?: boolean; maxBytes?: number
}
export interface ReadBoardResult { head: number; messages: BoardReadItem[]; hasMore: boolean; nextSince: number; truncatedCount: number }
interface MsgRow {
  swarm_id: string; seq: number; ts: number; sender: string; kind: MessageKind; mentions_json: string
  reply_to: number | null; body: string; summary: string; spool_path: string | null; sha256: string | null; byte_len: number
}

const assertSafeId = (id: string): string => { if (!SAFE_ID_RE.test(id)) throw new Error(`Invalid swarmId: ${id}`); return id }
const uniqLower = (list?: readonly string[]): string[] => [...new Set((list ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))]
const parseMentions = (raw: string): string[] => { try { const a = JSON.parse(raw); return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [] } catch { return [] } }
const sliceUtf8 = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return ""
  const buf = Buffer.from(text, "utf8")
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString("utf8")
}
const makeSummary = (text: string): string => {
  const clean = (text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").replace(/\s+/g, " ").trim()
  return clean.length > SUMMARY_CHARS ? `${clean.slice(0, SUMMARY_CHARS - 3)}...` : clean
}
function readSpool(store: SwarmStore, row: MsgRow): string | null {
  if (!row.spool_path) return null
  if (!store.dataDir) return memSpools.get(store)?.get(row.spool_path) ?? null
  if (!SAFE_ID_RE.test(row.swarm_id)) return null
  const safe = resolveSafePath(path.join(store.dataDir, row.spool_path), path.join(store.dataDir, "posts", row.swarm_id))
  if (!safe || !fs.existsSync(safe)) return null
  try { return fs.readFileSync(safe, "utf8") } catch { return null }
}
function fitBodyToBudget(item: BoardReadItem, body: string, maxItemBytes: number): void {
  const buf = Buffer.from(body, "utf8")
  let lo = 0, hi = Math.min(buf.length, Math.max(0, maxItemBytes))
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    item.body = sliceUtf8(body, mid)
    if (Buffer.byteLength(JSON.stringify(item), "utf8") + 2 <= maxItemBytes) lo = mid; else hi = mid - 1
  }
  item.body = sliceUtf8(body, lo)
}

export function postMessage(store: SwarmStore, input: PostMessageInput): BoardReadItem {
  const swarmId = assertSafeId(input.swarmId), sender = typeof input.sender === "string" ? input.sender.trim() : ""
  if (!sender) throw new Error("Message sender must be non-empty")
  const kind: MessageKind = input.kind ?? "post"
  if (!VALID_KINDS.has(kind)) throw new Error(`Invalid message kind: ${String(kind)}`)
  if (typeof input.text !== "string" || !input.text.trim()) throw new Error("Message text must be non-empty")
  const rawCheck = checkPostSize(input.text, MAX_POST_BYTES); if (!rawCheck.ok) throw new Error(`Message exceeds ${rawCheck.maxBytes} bytes (got ${rawCheck.bytes})`)
  if (input.replyTo !== undefined && input.replyTo !== null && (!Number.isInteger(input.replyTo) || input.replyTo <= 0)) throw new Error("replyTo must be a positive integer")
  const redacted = redactSecrets(input.text, { extraPatterns: input.redactOptions?.extraPatterns, policyRedact: input.redactOptions?.policyRedact ?? ((t) => applyPolicyRedact(t, input.sessionId)) })
  const redCheck = checkPostSize(redacted, MAX_POST_BYTES)
  if (!redCheck.ok) throw new Error(`Redacted message exceeds ${redCheck.maxBytes} bytes (got ${redCheck.bytes})`)
  const mentions = uniqLower(input.mentions), byteLen = redCheck.bytes, spooled = byteLen > INLINE_BODY_BYTES
  const body = spooled ? sliceUtf8(redacted, INLINE_BODY_BYTES) : redacted, sha256 = spooled ? crypto.createHash("sha256").update(redacted, "utf8").digest("hex").slice(0, 8) : null, summary = makeSummary(redacted), ts = Date.now()
  let writtenFile: string | null = null
  try {
    return store.tx(() => {
      const head = store.get<{ seq_head: number }>("UPDATE swarms SET seq_head = seq_head + 1, updated_at = ? WHERE id = ? RETURNING seq_head", ts, swarmId)
      if (!head) throw new Error(`Swarm not found: ${swarmId}`)
      const seq = Number(head.seq_head), relSpool = spooled ? `posts/${swarmId}/${seq}.md` : null
      let outSpool: string | null = null
      if (relSpool) {
        if (store.dataDir) {
          const dir = path.join(store.dataDir, "posts", swarmId); ensurePrivateDir(dir)
          outSpool = path.join(dir, `${seq}.md`)
          fs.writeFileSync(outSpool, redacted, { encoding: "utf8", mode: 0o600 }); chmodSafe(outSpool, 0o600); writtenFile = outSpool
        } else {
          let m = memSpools.get(store); if (!m) { m = new Map(); memSpools.set(store, m) }
          m.set(relSpool, redacted); outSpool = relSpool
        }
      }
      store.run("INSERT INTO messages (swarm_id, seq, ts, sender, kind, mentions_json, reply_to, body, summary, spool_path, sha256, byte_len) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", swarmId, seq, ts, sender, kind, JSON.stringify(mentions), input.replyTo ?? null, body, summary, relSpool, sha256, byteLen)
      for (const t of mentions) store.run("INSERT OR IGNORE INTO message_mentions (swarm_id, seq, target) VALUES (?,?,?)", swarmId, seq, t)
      return { swarmId, seq, ts, sender, kind, mentions, replyTo: input.replyTo ?? null, body, spoolPath: outSpool, sha256, byteLen, truncated: spooled }
    })
  } catch (err) { if (writtenFile) { try { fs.unlinkSync(writtenFile) } catch {} }; throw err }
}

export function readBoard(store: SwarmStore, input: ReadBoardInput): ReadBoardResult {
  const swarmId = assertSafeId(input.swarmId), head = Number(store.get<{ seq_head: number }>("SELECT seq_head FROM swarms WHERE id = ?", swarmId)?.seq_head ?? 0)
  const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(input.limit ?? DEFAULT_READ_LIMIT))), budget = Math.min(MAX_READ_BYTES, Math.max(512, Math.floor(input.maxBytes ?? MAX_READ_BYTES)))
  const where = ["m.swarm_id = ?"], params: (string | number)[] = [swarmId], targets = uniqLower(input.mentions)
  if (input.kind) { where.push("m.kind = ?"); params.push(input.kind) }
  if (input.from) { where.push("m.sender = ?"); params.push(input.from) }
  if (input.excludeSender) { where.push("m.sender != ?"); params.push(input.excludeSender) }
  if (targets.length) { where.push(`EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.swarm_id=m.swarm_id AND mm.seq=m.seq AND mm.target IN (${targets.map(() => "?").join(",")}))`); params.push(...targets) }
  const seqs = Array.isArray(input.seqs) ? [...new Set(input.seqs.filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_READ_LIMIT) : []
  let rows: MsgRow[], hasMore = false, packNewest = false
  if (seqs.length) rows = store.all<MsgRow>(`SELECT m.* FROM messages m WHERE ${where.join(" AND ")} AND m.seq IN (${seqs.map(() => "?").join(",")}) ORDER BY m.seq ASC`, ...params, ...seqs)
  else if (input.since !== undefined && Number.isFinite(input.since)) {
    rows = store.all<MsgRow>(`SELECT m.* FROM messages m WHERE ${where.join(" AND ")} AND m.seq > ? ORDER BY m.seq ASC LIMIT ?`, ...params, Math.floor(input.since), limit + 1)
    if (rows.length > limit) { hasMore = true; rows = rows.slice(0, limit) }
  } else {
    packNewest = true
    rows = store.all<MsgRow>(`SELECT m.* FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.seq DESC LIMIT ?`, ...params, limit + 1)
    if (rows.length > limit) { hasMore = true; rows = rows.slice(0, limit) }
  }
  const messages: BoardReadItem[] = []
  let used = 96, truncatedCount = 0
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], absSpool = r.spool_path && store.dataDir ? path.join(store.dataDir, r.spool_path) : r.spool_path
    let body = "", truncated = r.spool_path !== null
    if (!input.summary) { if (input.full && r.spool_path) { const loaded = readSpool(store, r); body = loaded ?? r.body; truncated = loaded === null } else body = r.body }
    const item: BoardReadItem = { swarmId: r.swarm_id, seq: Number(r.seq), ts: Number(r.ts), sender: r.sender, kind: r.kind, mentions: parseMentions(r.mentions_json), replyTo: r.reply_to === null ? null : Number(r.reply_to), body, spoolPath: absSpool, sha256: r.sha256, byteLen: Number(r.byte_len), truncated, ...(input.summary ? { summary: r.summary } : {}) }
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + 2
    if (used + size > budget) {
      if (!messages.length && !input.summary) { item.truncated = true; fitBodyToBudget(item, body, budget - used); truncatedCount += 1; messages.push(item); if (i + 1 < rows.length) hasMore = true }
      else hasMore = true
      break
    }
    if (item.truncated) truncatedCount += 1
    used += size; messages.push(item)
  }
  if (packNewest) messages.reverse()
  const nextSince = messages.length ? messages[messages.length - 1].seq : (input.since !== undefined && Number.isFinite(input.since) ? Math.max(0, Math.floor(input.since)) : head)
  return { head, messages, hasMore, nextSince, truncatedCount }
}

export function hasUnreadMessages(store: SwarmStore, swarmId: string, since: number, targets?: readonly string[], excludeSender?: string): boolean {
  const id = assertSafeId(swarmId), s = Math.max(0, Math.floor(since)), list = uniqLower(targets), ex = excludeSender ? " AND m.sender != ?" : "", tail = excludeSender ? [excludeSender] : []
  if (list.length) return Boolean(store.get(`SELECT 1 AS ok FROM messages m WHERE m.swarm_id=? AND m.seq>?${ex} AND EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.swarm_id=m.swarm_id AND mm.seq=m.seq AND mm.target IN (${list.map(() => "?").join(",")})) LIMIT 1`, id, s, ...tail, ...list))
  return Boolean(store.get(`SELECT 1 AS ok FROM messages m WHERE m.swarm_id=? AND m.seq>?${ex} LIMIT 1`, id, s, ...tail))
}
