import type { MessageKind } from "./types.ts"
type S = string
const M = /@([a-z0-9][\w-]{0,23})(?![\w/-])/gi, P = /[\w.%+/\\-]/, SR = /^(.+)-(\d+)$/, lc = (s: S) => s.toLowerCase()
const K = (k: S) => new RegExp(`^(?:@[a-z0-9][\\w-]{0,23}[\\s,;:]+)*\\[${k}\\](?:\\s|[:;,.!\\u2014-]|$)`, "i"), D = K("done"), B = K("blocker")
const N = /\b(?:do\s+not|don['\u2019]t|never|avoid|without)\s+(?:(?:tag|mention|cc|ping)\w*|wak(?:e|ing)|notif(?:y|ying))\s+@[a-z0-9][\w-]{0,23}(?:\s*(?:,|and|or)\s*@[a-z0-9][\w-]{0,23})*/gi
const sI = (l: S) => {
  let o = "", i = 0, n: number, e: number
  while (i < l.length) if (l[i] !== "`") o += l[i++]; else { for (n = 0; l[i + n] === "`"; n++); e = l.indexOf("`".repeat(n), i + n); o += e < 0 ? "`".repeat(n) : " "; i = e < 0 ? i + n : e + n }
  return o
}
const sC = (t: S): S => {
  const o: S[] = []; let c = "", n = 0
  for (const l of String(t ?? "").split(/\r?\n/)) {
    const m = (!c ? /^ {0,3}(`{3,}|~{3,})/ : /^ {0,3}(`{3,}|~{3,})\s*$/).exec(l)
    if (!c) { if (m) { c = m[1][0]; n = m[1].length } else o.push(sI(l)) } else if (m && m[1][0] === c && m[1].length >= n) c = ""
  }
  return o.join("\n")
}
const pM = (t: S, o?: { isCoordinator?: boolean; allowAll?: boolean }): S[] => {
  const a = o?.allowAll ?? o?.isCoordinator === true, c = sC(t).replace(N, " "), s = new Set<S>(); M.lastIndex = 0
  for (let m: RegExpExecArray | null; (m = M.exec(c));) {
    const e = m.index + m[0].length, k = lc(m[1])
    if ((m.index > 0 && P.test(c[m.index - 1])) || (c[e] === "." && /[a-z]/i.test(c[e + 1] || ""))) continue
    if (k !== "all" || a) s.add(k)
  }
  return [...s]
}
const mK = (nm: S, a = true): S[] => { const n = lc(nm), m = SR.exec(n); return [n, ...(m?.[1] ? [m[1]] : []), ...(a && n !== "all" ? ["all"] : [])] }
const mM = (ms: readonly S[], nm: S) => { const k = new Set(mK(nm, true)); return ms.some((m) => k.has(lc(m))) }
const rMT = (ms: readonly S[], mb: readonly S[]) => (ms.length ? mb.filter((n) => mM(ms, n)) : [])
const xP = (ts: readonly S[], mb: readonly S[]): S[] => {
  const l = mb.map(lc), e = new Set(l), o = new Set<S>()
  for (const r of ts) { const t = lc(r.trim()); if (!t) continue; const m = e.has(t) ? [t] : l.filter((n) => SR.exec(n)?.[1] === t); for (const n of m.length ? m : [t]) o.add(n) }
  return [...o]
}
const iMK = (t: S, ex?: MessageKind): MessageKind => { const s = String(t ?? "").trimStart(); return ex ?? (D.test(s) ? "done" : B.test(s) ? "blocker" : "post") }
export { sC as stripCodeBlocks, pM as parseMentions, mK as mentionKeysFor, mM as matchesMention, rMT as resolveMentionTargets, xP as expandPoolTargets, iMK as inferMessageKind }
