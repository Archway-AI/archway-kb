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

/** Shortest edit script between two line lists (Myers, O((N+M)D)), after trimming the shared prefix and suffix. */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const out: DiffLine[] = []
  for (let i = 0; i < pre; i++) out.push({ op: 'context', text: a[i] as string, oldNo: i + 1, newNo: i + 1 })
  const middle = myers(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf))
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

function myers(a: readonly string[], b: readonly string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0) return Array<DiffOp>(m).fill('add')
  if (m === 0) return Array<DiffOp>(n).fill('del')
  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice())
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
    const prev = trace[d] as Int32Array
    const k = x - y
    const prevK = k === -d || (k !== d && (prev[offset + k - 1] as number) < (prev[offset + k + 1] as number)) ? k + 1 : k - 1
    const prevX = prev[offset + prevK] as number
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
