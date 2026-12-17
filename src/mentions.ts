import type { MessageKind } from "./types.ts"
const MENTION_RE = /@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_/-])/g, PREV_BLOCK_RE = /[a-zA-Z0-9._%+/\\-]/, SHARD_RE = /^(.+)-(\d+)$/
const LEAD = "(?:@[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}[\\s,;:]+)*", DONE_RE = new RegExp(`^${LEAD}\\[done\\](?:\\s|$)`, "i"), BLOCKER_RE = new RegExp(`^${LEAD}\\[blocker\\](?:\\s|$)`, "i")
function stripInline(line: string): string {
  let out = "", i = 0
  while (i < line.length) {
    if (line[i] !== "`") { out += line[i++]; continue }
    let n = 0; while (line[i + n] === "`") n++
    const end = line.indexOf("`".repeat(n), i + n)
    if (end === -1) { out += "`".repeat(n); i += n } else { out += " "; i = end + n }
  }
  return out
}
export function stripCodeBlocks(text: string): string {
  const out: string[] = []; let ch = "", len = 0
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!ch) { const m = /^ {0,3}(`{3,}|~{3,})/.exec(line); if (m) { ch = m[1][0]; len = m[1].length } else out.push(stripInline(line)) }
    else { const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line); if (c && c[1][0] === ch && c[1].length >= len) { ch = ""; len = 0 } }
  }
  return out.join("\n")
}
export function parseMentions(text: string, opts?: { isCoordinator?: boolean; allowAll?: boolean }): string[] {
  const allowAll = opts?.allowAll ?? opts?.isCoordinator === true, cleaned = stripCodeBlocks(text), seen = new Set<string>()
  MENTION_RE.lastIndex = 0
  for (let m: RegExpExecArray | null; (m = MENTION_RE.exec(cleaned)) !== null; ) {
    const end = m.index + m[0].length, tok = m[1].toLowerCase()
    if ((m.index > 0 && PREV_BLOCK_RE.test(cleaned[m.index - 1])) || (cleaned[end] === "." && /[a-zA-Z]/.test(cleaned[end + 1] || ""))) continue
    if (tok !== "all" || allowAll) seen.add(tok)
  }
  return [...seen]
}
export function mentionKeysFor(memberName: string, includeAll = true): string[] {
  const name = memberName.toLowerCase(), m = SHARD_RE.exec(name)
  return [name, ...(m?.[1] ? [m[1]] : []), ...(includeAll && name !== "all" ? ["all"] : [])]
}
export const matchesMention = (mentions: readonly string[], memberName: string): boolean => { const k = new Set(mentionKeysFor(memberName, true)); return mentions.some((m) => k.has(m.toLowerCase())) }
export const resolveMentionTargets = (mentions: readonly string[], members: readonly string[]): string[] => mentions.length ? members.filter((n) => matchesMention(mentions, n)) : []
export const inferMessageKind = (text: string, explicit?: MessageKind): MessageKind => { const s = String(text ?? "").trimStart(); return explicit ?? (DONE_RE.test(s) ? "done" : BLOCKER_RE.test(s) ? "blocker" : "post") }
