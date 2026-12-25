export type DiffOp = 'context' | 'add' | 'del'

export interface DiffLine {
  op: DiffOp
  text: string
  /** 1-based line in the old text; null for added lines. */
  oldNo: number | null
  /** 1-based line in the new text; null for deleted lines. */
  newNo: number | null
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

/** Lines of a text; a trailing newline does not make an extra empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Shortest edit script between two line lists (Myers, O((N+M)D)), after trimming the shared prefix and suffix.
 * Shares computeDiff's MYERS_MAX_TRACE guard: past it the result is the bounded anchor diff, not the minimal one.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  return computeDiff(oldText, newText, { exact: true }).lines
}

/** Above either bound the exact Myers diff is too slow for a browser tab: fall back to anchors. */
export const MYERS_MAX_CELLS = 4_000_000
export const MYERS_MAX_LINES = 20_000
/**
 * Myers keeps one Int32 slab per edit step, O(D²) with D up to n + m, so a lopsided input (1 line vs 19,999)
 * passes both bounds above yet allocates gigabytes. Capping (n + m)² keeps the trace under ~64 MB worst case.
 */
export const MYERS_MAX_TRACE = 16_000_000
/** When even the anchor diff changes more than this many lines, show a bounded summary instead. */
export const SUMMARY_MAX_CHANGED = 20_000
export const SUMMARY_LINES = 400

export interface DiffResult {
  lines: DiffLine[]
  /** True when the diff is not the exact shortest edit script (anchor diff or bounded summary). */
  simplified: boolean
  /** Set when only the first SUMMARY_LINES of each side are shown. */
  summary: { oldLines: number; newLines: number; omittedOld: number; omittedNew: number } | null
}

/**
 * The diff Proposals renders. Exact Myers within MYERS_MAX_CELLS / MYERS_MAX_LINES of changed middle;
 * beyond that an O(n log n) anchor diff over lines unique to both sides (patience style), Myers only
 * inside small gaps; and if that still changes more than SUMMARY_MAX_CHANGED lines, the first
 * SUMMARY_LINES of each side plus totals.
 */
export function computeDiff(oldText: string, newText: string, opts: { exact?: boolean } = {}): DiffResult {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const n = midA.length
  const m = midB.length
  const traceTooBig = (n + m) * (n + m) > MYERS_MAX_TRACE
  const big = n * m > MYERS_MAX_CELLS || n + m > MYERS_MAX_LINES || traceTooBig
  if ((opts.exact && !traceTooBig) || !big) return { lines: assemble(a, b, pre, suf, myers(midA, midB)), simplified: false, summary: null }

  const ops = anchorDiff(midA, midB)
  let changed = 0
  for (const op of ops) if (op !== 'context') changed++
  if (changed <= SUMMARY_MAX_CHANGED) return { lines: assemble(a, b, pre, suf, ops), simplified: true, summary: null }

  const lines: DiffLine[] = []
  const keepA = Math.min(SUMMARY_LINES, a.length)
  const keepB = Math.min(SUMMARY_LINES, b.length)
  for (let i = 0; i < keepA; i++) lines.push({ op: 'del', text: a[i] as string, oldNo: i + 1, newNo: null })
  for (let i = 0; i < keepB; i++) lines.push({ op: 'add', text: b[i] as string, oldNo: null, newNo: i + 1 })
  return { lines, simplified: true, summary: { oldLines: a.length, newLines: b.length, omittedOld: a.length - keepA, omittedNew: b.length - keepB } }
}

function assemble(a: readonly string[], b: readonly string[], pre: number, suf: number, middle: readonly DiffOp[]): DiffLine[] {
  const out: DiffLine[] = []
  for (let i = 0; i < pre; i++) out.push({ op: 'context', text: a[i] as string, oldNo: i + 1, newNo: i + 1 })
  let oi = pre
  let ni = pre
  for (const op of middle) {
    if (op === 'context') out.push({ op, text: a[oi] as string, oldNo: ++oi, newNo: ++ni })
    else if (op === 'del') out.push({ op, text: a[oi] as string, oldNo: ++oi, newNo: null })
    else out.push({ op, text: b[ni] as string, oldNo: null, newNo: ++ni })
  }
  for (let i = 0; i < suf; i++) out.push({ op: 'context', text: a[oi] as string, oldNo: ++oi, newNo: ++ni })
  return out
}

/** Gaps between anchors with (ga + gb)² at most this (so ga + gb <= 1000) still get an exact Myers diff. */
const GAP_MYERS_TRACE = 1_000_000

/**
 * Lines that occur exactly once on each side are anchors; the longest increasing run of them (by
 * position in `b`, O(k log k)) is kept as context. Gaps between anchors are diffed exactly when
 * small, otherwise reported as delete-then-add.
 */
function anchorDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
  const count = new Map<string, { a: number; b: number; ai: number; bi: number }>()
  a.forEach((line, i) => {
    const c = count.get(line)
    if (c) c.a++
    else count.set(line, { a: 1, b: 0, ai: i, bi: -1 })
  })
  b.forEach((line, i) => {
    const c = count.get(line)
    if (!c) return
    c.b++
    if (c.bi < 0) c.bi = i
  })
  const pairs: [number, number][] = []
  for (const c of count.values()) if (c.a === 1 && c.b === 1) pairs.push([c.ai, c.bi])
  pairs.sort((x, y) => x[0] - y[0])

  // Longest increasing subsequence on the b positions (patience sorting with predecessor links).
  const tails: number[] = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let i = 0; i < pairs.length; i++) {
    const bi = (pairs[i] as [number, number])[1]
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((pairs[tails[mid] as number] as [number, number])[1] < bi) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1] as number
    tails[lo] = i
  }
  const chain: [number, number][] = []
  for (let i = tails.length ? (tails[tails.length - 1] as number) : -1; i >= 0; i = prev[i] as number) chain.push(pairs[i] as [number, number])
  chain.reverse()

  const ops: DiffOp[] = []
  let ai = 0
  let bi = 0
  const gap = (aEnd: number, bEnd: number) => {
    const ga = a.slice(ai, aEnd)
    const gb = b.slice(bi, bEnd)
    const span = ga.length + gb.length
    if (span * span <= GAP_MYERS_TRACE) for (const op of myers(ga, gb)) ops.push(op)
    else {
      for (let i = 0; i < ga.length; i++) ops.push('del')
      for (let i = 0; i < gb.length; i++) ops.push('add')
    }
  }
  for (const [x, y] of chain) {
    gap(x, y)
    ops.push('context')
    ai = x + 1
    bi = y + 1
  }
  gap(a.length, b.length)
  return ops
}

function myers(a: readonly string[], b: readonly string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0) return Array<DiffOp>(m).fill('add')
  if (m === 0) return Array<DiffOp>(n).fill('del')
  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  // Each step keeps only the diagonals it can reach (-d-1 … d+1), so the trace is O(D²), not O(D·(N+M)).
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1 < 0 ? 0 : offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number)) ? (v[offset + k + 1] as number) : (v[offset + k - 1] as number) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }

  const ops: DiffOp[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const slab = trace[d] as Int32Array
    const lo = offset - d - 1 < 0 ? 0 : offset - d - 1
    const at = (k: number) => slab[offset + k - lo] as number
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push('context')
      x--
      y--
    }
    ops.push(x === prevX ? 'add' : 'del')
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    ops.push('context')
    x--
    y--
  }
  return ops.reverse()
}

/** Groups a diff into unified hunks with `context` unchanged lines around each change. */
export function unifiedHunks(lines: readonly DiffLine[], context = 3): Hunk[] {
  const changed = lines.map((l, i) => (l.op === 'context' ? -1 : i)).filter((i) => i >= 0)
  if (changed.length === 0) return []
  const ranges: Array<[number, number]> = []
  for (const i of changed) {
    const lo = Math.max(0, i - context)
    const hi = Math.min(lines.length - 1, i + context)
    const last = ranges[ranges.length - 1]
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi)
    else ranges.push([lo, hi])
  }
  return ranges.map(([lo, hi]) => {
    const slice = lines.slice(lo, hi + 1)
    const firstOld = slice.find((l) => l.oldNo !== null)?.oldNo
    const firstNew = slice.find((l) => l.newNo !== null)?.newNo
    const oldLines = slice.filter((l) => l.op !== 'add').length
    const newLines = slice.filter((l) => l.op !== 'del').length
    const before = lines.slice(0, lo)
    return {
      oldStart: firstOld ?? before.filter((l) => l.op !== 'add').length,
      oldLines,
      newStart: firstNew ?? before.filter((l) => l.op !== 'del').length,
      newLines,
      lines: slice,
    }
  })
}

export const hunkHeader = (h: Hunk) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`

export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const l of lines) {
    if (l.op === 'add') added++
    else if (l.op === 'del') removed++
  }
  return { added, removed }
}
