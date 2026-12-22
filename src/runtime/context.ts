import { capStr, clamp, isLive, isRecoverablePause, isWorktree, PAUSE_TITLE, PARKED_HINT, putBounded, ROLE_COORD, ROLE_WORKER, STATE_SHORT, type RuntimeCtx } from "./types.ts"
import { sliceUtf8 } from "../security.ts"
import type { ReadBoardResult } from "../board.ts"
import type { BarrierRecord, WorkerRecord } from "../types.ts"
import { rowToRecord, type DbHelpers } from "./db.ts"

export interface PackedDelta { text: string; includedKeys: Set<string> }

export function packDelta(entries: ReadonlyArray<{ key: string; text: string }>, maxChars = 600): PackedDelta {
  const includedKeys = new Set<string>()
  if (!entries.length) return { text: "", includedKeys }
  const out: string[] = [entries[0].text]
  includedKeys.add(entries[0].key)
  let used = entries[0].text.length
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i], need = entry.text.length + 1
    if (used + need <= maxChars) {
      out.push(entry.text); includedKeys.add(entry.key); used += need; continue
    }
    const left = entries.length - i, tail = `...(+${left} line${left > 1 ? "s" : ""})`
    const avail = maxChars - used - 1
    if (avail >= Math.min(16, entry.text.length) && avail > tail.length + 4) {
      const cut = sliceUtf8(entry.text, Math.max(0, avail - tail.length - 1))
      if (cut) { out.push(`${cut}…${tail}`); includedKeys.add(entry.key); break }
    }
    if (tail.length <= avail) out.push(tail)
    break
  }
  const text = out.join("\n")
  return { text: text.length <= maxChars ? text : `${sliceUtf8(text, Math.max(0, maxChars - 3))}...`, includedKeys }
}

export function createContextHelpers(ctx: RuntimeCtx, db: DbHelpers) {
  const { deps, state } = ctx

  const noteCompaction = (sid: string) => {
    const b = deps.getBinding(sid)
    if (b?.role === ROLE_COORD) db.setPostCompact(b.swarmId)
  }

  const noteBoardRead = (sid: string, swarmId: string, args: Record<string, unknown> | undefined, res: Pick<ReadBoardResult, "head" | "messages" | "nextSince">) => {
    if (args?.status === true) return undefined
    const hasSeqs = Array.isArray(args?.seqs) && args.seqs.length > 0
    const hasSince = typeof args?.since === "number" && Number.isFinite(args.since)
    const b = deps.getBinding(sid)
    if (b && hasSince && !hasSeqs && !args?.kind && !args?.from && res.nextSince > 0) {
      const reqSince = Math.floor(args!.since as number), next = Math.min(res.head, res.nextSince)
      if (b.role === ROLE_COORD) {
        if (reqSince <= (db.getSwarmMeta(swarmId)?.coordRead ?? 0)) db.advanceCoordRead(swarmId, next)
      } else if (reqSince <= (db.getWorker(swarmId, b.name)?.lastReadSeq ?? 0)) {
        db.updateWorker(swarmId, b.name, "last_read_seq=MAX(last_read_seq,?)", next)
      }
    }
    if (b && (state.waitStrikes.get(sid) ?? 0) >= 1) return PARKED_HINT
    if (hasSeqs || args?.full === true) return undefined
    const empty = !res.messages.length
    const key = empty ? "0" : `${args?.since ?? ""}|${args?.kind ?? ""}|${args?.from ?? ""}|${res.nextSince}`
    const prev = state.polls.get(sid)
    const count = prev && prev.swarmId === swarmId && prev.head === res.head && prev.key === key ? prev.count + 1 : 1
    putBounded(state.polls, sid, { swarmId, head: res.head, count, key })
    return count < 3 ? undefined : `${empty ? "No posts" : "Repeat"} (${count}x #${res.head}); swarm_wait({since:${res.head}}).`.slice(0, 100)
  }

  const buildContextDelta = (sid: string, canInject = true): string => {
    const b = deps.getBinding(sid)
    if (!b || !canInject || (state.waitStrikes.get(sid) ?? 0) > 0) return ""
    const meta = db.getSwarmMeta(b.swarmId); if (!meta) return ""
    const { swarm: sw, head, coordRead } = meta, pct = clamp(Math.round(db.budgetPct(sw)), 999)
    if (b.role === ROLE_WORKER) {
      const w = db.getWorker(sw.id, b.name)
      if (w && w.state === "waiting" && db.inFlight(sid)) return ""
      const flags = (w?.readOnly ? "|ro" : "") + (w && isWorktree(w) ? "|wt" : "")
      return capStr(`[SWARM | you=${b.name} | head=#${head} | ${w?.state ?? sw.status} | read=#${w?.lastReadSeq ?? 0} | budget=${pct}%${flags}]`, 160)
    }
    const ws = db.listWorkers(sw.id)
    const barRows = db.all("SELECT * FROM barriers WHERE swarm_id=? AND status IN ('open','parked') ORDER BY created_at ASC", sw.id)
    const openBars: BarrierRecord[] = barRows.filter((r) => r.status === "open").map((r) => rowToRecord<BarrierRecord>(r))
    const isParked = state.coordWaits.has(sw.id) || barRows.some((r) => r.status === "parked" && r.waiter === ROLE_COORD)
    const { working, killed, queued } = db.countStates(ws), live = ws.filter(isLive)
    const unmerged = live.filter((w) => w.worktreePath && w.mergedAt == null).map((w) => w.name)
    const entries: Array<{ key: string; text: string }> = [{
      key: "header",
      text: `[SWARM ${sw.id} | head=#${head} | unread=${Math.max(0, head - coordRead)} | read=#${coordRead} | ${sw.status}${isParked ? "|parked" : ""} | budget=${pct}% | conc=${working}/${db.maxConc()}${queued ? ` | q=${queued}` : ""}]`,
    }]
    if (sw.postCompact) entries.push({ key: "compact", text: "Post-compaction: board_read(summary=true)." })
    if (state.recovered.has(sw.id)) {
      const recNames = live.filter(isRecoverablePause).slice(0, 6).map((w) => `${w.name}(${PAUSE_TITLE[w.pauseReason!]})`).join(",")
      entries.push({ key: "recovered", text: `Recovered: ${recNames || sw.pauseReason || "restarted"}; /swarm resume.` })
    }
    if (openBars.length) {
      const bStr = openBars.slice(0, 2).map((br) => `[${br.waitFor.join(",")}]@${br.afterSeq ?? 0}`).join(" ")
      entries.push({ key: "barriers", text: `Barriers: ${bStr}${openBars.length > 2 ? " +more" : ""}` })
    }
    if (unmerged.length) entries.push({ key: "unmerged", text: `Unmerged: ${unmerged.slice(0, 6).join(",")}${unmerged.length > 6 ? ` +${unmerged.length - 6}` : ""}` })
    if (ws.length) {
      const fmt = ({ name, state: st, pauseReason: p, worktreePath: wp, mergedAt: ma, readOnly: ro }: WorkerRecord) =>
        `${name}(${[(st === "paused" && p && PAUSE_TITLE[p]) || STATE_SHORT[st] || st, wp ? (ma ? "merged" : "wt") : "", ro ? "ro" : ""].filter(Boolean).join(",")})`
      entries.push({ key: "roster", text: `Roster: ${live.slice(0, 8).map(fmt).join(" ") || "none"}${live.length > 8 ? ` +${live.length - 8}` : ""}${killed ? ` +${killed}k` : ""}` })
    }
    const packed = packDelta(entries, 600)
    if (packed.includedKeys.has("compact")) db.consumePostCompact(sw.id)
    if (packed.includedKeys.has("recovered")) state.recovered.delete(sw.id)
    return packed.text
  }

  return { noteCompaction, noteBoardRead, buildContextDelta, packDelta }
}
export type ContextHelpers = ReturnType<typeof createContextHelpers>
