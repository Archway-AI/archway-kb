import { EDGE_KINDS } from '@archwayai/kb-contract'
import type { EdgeKindValue, KbVaultGraphEdge, KbVaultGraphNode } from './gaps.ts'

export type LaneFilter = 'all' | 'law' | 'evidence'

export interface GraphFilter {
  /** Pod slugs to show. Empty shows every pod. */
  pods: ReadonlySet<string>
  lane: LaneFilter
  kinds: ReadonlySet<EdgeKindValue>
  showOrphans: boolean
}

export interface GraphView {
  nodes: KbVaultGraphNode[]
  edges: KbVaultGraphEdge[]
  /** Nodes in the filtered view with no visible edge, whether or not they are shown. */
  orphans: ReadonlySet<string>
}

export const ALL_EDGE_KINDS: ReadonlySet<EdgeKindValue> = new Set(EDGE_KINDS)

export function filterGraph(nodes: readonly KbVaultGraphNode[], edges: readonly KbVaultGraphEdge[], f: GraphFilter): GraphView {
  const candidates = nodes.filter((n) => (f.pods.size === 0 || f.pods.has(n.pod)) && (f.lane === 'all' || n.lane === f.lane))
  const keep = new Set(candidates.map((n) => n.uri))
  const visible = edges.filter((e) => e.src_uri !== e.dst_uri && f.kinds.has(e.kind) && keep.has(e.src_uri) && keep.has(e.dst_uri))
  const linked = new Set<string>()
  for (const e of visible) {
    linked.add(e.src_uri)
    linked.add(e.dst_uri)
  }
  const orphans = new Set(candidates.filter((n) => !linked.has(n.uri)).map((n) => n.uri))
  return { nodes: f.showOrphans ? candidates : candidates.filter((n) => !orphans.has(n.uri)), edges: visible, orphans }
}

export const degree = (n: Pick<KbVaultGraphNode, 'inbound_count' | 'outbound_count'>) => n.inbound_count + n.outbound_count

export const nodeRadius = (deg: number) => Math.min(14, 3 + 1.6 * Math.sqrt(deg))

// Collections are identified by name. Use the same ink as the rest of the map.
export const POD_COLOR_VARS = ['--ds-foreground'] as const

/** Sorted-slug order, so a pod keeps its color whatever order the server lists pods in. */
export function assignPodColors(slugs: Iterable<string>): Map<string, (typeof POD_COLOR_VARS)[number]> {
  const sorted = [...new Set(slugs)].sort()
  return new Map(sorted.map((s, i) => [s, POD_COLOR_VARS[i % POD_COLOR_VARS.length] as (typeof POD_COLOR_VARS)[number]]))
}

/** Stroke for each edge kind: law edges heavier, evidence dotted, supersession dashed. */
export const EDGE_STYLE: Record<EdgeKindValue, { dash: readonly number[]; width: number; alpha: number; label: string }> = {
  governs: { dash: [], width: 1.8, alpha: 0.9, label: 'Governs' },
  supersedes: { dash: [6, 3], width: 1.5, alpha: 0.9, label: 'Replaces' },
  cites: { dash: [], width: 1, alpha: 0.7, label: 'Refers to' },
  evidence: { dash: [2, 3], width: 1.2, alpha: 0.8, label: 'Based on' },
  related: { dash: [1, 4], width: 0.8, alpha: 0.55, label: 'Links to' },
}

export function neighborsOf(edges: readonly KbVaultGraphEdge[], uri: string): Set<string> {
  const out = new Set<string>()
  for (const e of edges) {
    if (e.src_uri === uri && e.dst_uri !== uri) out.add(e.dst_uri)
    else if (e.dst_uri === uri && e.src_uri !== uri) out.add(e.src_uri)
  }
  return out
}

/** Best title match for a search box: exact, then prefix, then substring of title or URI. */
export function findNode(nodes: readonly KbVaultGraphNode[], query: string): KbVaultGraphNode | undefined {
  const q = query.trim().toLowerCase()
  if (!q) return undefined
  const title = (n: KbVaultGraphNode) => n.title.toLowerCase()
  return (
    nodes.find((n) => title(n) === q || n.uri === q) ?? nodes.find((n) => title(n).startsWith(q)) ?? nodes.find((n) => title(n).includes(q) || n.uri.includes(q))
  )
}

/** The highest-degree nodes, which get a label at any zoom. */
export function hubUris(nodes: readonly KbVaultGraphNode[], max = 12, minDegree = 4): Set<string> {
  return new Set(
    [...nodes]
      .filter((n) => degree(n) >= minDegree)
      .sort((a, b) => degree(b) - degree(a) || a.uri.localeCompare(b.uri))
      .slice(0, max)
      .map((n) => n.uri)
  )
}

// ---- Force-directed layout ----

export interface Layout {
  uris: string[]
  index: Map<string, number>
  x: Float64Array
  y: Float64Array
  vx: Float64Array
  vy: Float64Array
  fx: Float64Array
  fy: Float64Array
  anchorX: Float64Array
  anchorY: Float64Array
  src: Int32Array
  dst: Int32Array
  /** Spring strength per edge: links across pods pull less, so pod clusters stay apart. */
  weight: Float64Array
  /** Index of a node held by the pointer, or -1. */
  pinned: number
  /** Cooling factor on every force; it decays each step so the layout always comes to rest. */
  alpha: number
}

export interface LayoutParams {
  repulsion: number
  cutoff: number
  springLength: number
  springK: number
  podGravity: number
  crossPodSpring: number
  centerGravity: number
  damping: number
  maxSpeed: number
  alphaDecay: number
}

export const LAYOUT_PARAMS: LayoutParams = {
  repulsion: 600,
  cutoff: 120,
  springLength: 36,
  springK: 0.03,
  podGravity: 0.008,
  crossPodSpring: 0.15,
  centerGravity: 0.0005,
  damping: 0.6,
  maxSpeed: 24,
  alphaDecay: 0.015,
}

/** Mean squared speed under which the animation stops. */
export const SETTLE_THRESHOLD = 0.02

export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return h >>> 0
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Seeded positions: each pod gets an anchor on a ring and its nodes scatter around it, from a hash of the URI. */
export function seedLayout(nodes: readonly Pick<KbVaultGraphNode, 'uri' | 'pod'>[], edges: readonly Pick<KbVaultGraphEdge, 'src_uri' | 'dst_uri'>[], focus?: string): Layout {
  const n = nodes.length
  const uris = nodes.map((d) => d.uri)
  const index = new Map(uris.map((u, i) => [u, i]))
  const pods = [...new Set(nodes.map((d) => d.pod))].sort()
  const size = new Map<string, number>()
  for (const d of nodes) size.set(d.pod, (size.get(d.pod) ?? 0) + 1)
  const spread = (pod: string) => 14 * Math.sqrt(size.get(pod) ?? 1)
  const ring = pods.length > 1 ? Math.max(...pods.map(spread)) * 1.8 : 0
  const anchors = new Map(pods.map((p, i) => [p, { x: ring * Math.cos((2 * Math.PI * i) / pods.length), y: ring * Math.sin((2 * Math.PI * i) / pods.length) }]))

  const L: Layout = {
    uris,
    index,
    x: new Float64Array(n),
    y: new Float64Array(n),
    vx: new Float64Array(n),
    vy: new Float64Array(n),
    fx: new Float64Array(n),
    fy: new Float64Array(n),
    anchorX: new Float64Array(n),
    anchorY: new Float64Array(n),
    src: new Int32Array(0),
    dst: new Int32Array(0),
    weight: new Float64Array(0),
    pinned: -1,
    alpha: 1,
  }
  nodes.forEach((d, i) => {
    const a = anchors.get(d.pod) ?? { x: 0, y: 0 }
    const r = mulberry32(hashString(d.uri))
    const angle = r() * 2 * Math.PI
    const dist = Math.sqrt(r()) * spread(d.pod)
    L.anchorX[i] = a.x
    L.anchorY[i] = a.y
    L.x[i] = a.x + dist * Math.cos(angle)
    L.y[i] = a.y + dist * Math.sin(angle)
  })
  if (focus && index.has(focus)) {
    arrangeFocused(L, focus, false)
    L.alpha = 0
  }
  const pairs = edges
    .map((e) => [index.get(e.src_uri), index.get(e.dst_uri)] as const)
    .filter((p): p is readonly [number, number] => p[0] !== undefined && p[1] !== undefined && p[0] !== p[1])
  L.src = Int32Array.from(pairs.map((p) => p[0]))
  L.dst = Int32Array.from(pairs.map((p) => p[1]))
  L.weight = Float64Array.from(pairs.map(([s, t]) => (nodes[s]?.pod === nodes[t]?.pod ? 1 : LAYOUT_PARAMS.crossPodSpring)))
  return L
}

/** Reserve the centre row for the selected title when three labels cannot fit across. */
export function arrangeFocused(layout: Layout, focus: string, narrow: boolean) {
  const neighbours = layout.uris.length - 1
  const left = Math.ceil(neighbours / 2)
  let position = 0
  layout.uris.forEach((uri, i) => {
    if (uri === focus) {
      layout.x[i] = layout.y[i] = 0
      return
    }
    const first = position < left
    const count = first ? left : neighbours - left
    const row = narrow
      ? position - left + (first ? 0 : 1)
      : (first ? position : position - left) - (count - 1) / 2
    layout.x[i] = (first ? -1 : 1) * (narrow ? 100 : 150)
    layout.y[i] = row * (narrow ? 54 : 72)
    position++
  })
}

/** One integration step: grid-bounded repulsion, edge springs, pod and center gravity, damping. Returns the energy. */
export function stepLayout(L: Layout, p: LayoutParams = LAYOUT_PARAMS): number {
  const n = L.x.length
  const { x, y, vx, vy, fx, fy } = L
  fx.fill(0)
  fy.fill(0)

  const cells = new Map<string, number[]>()
  const key = (cx: number, cy: number) => `${cx},${cy}`
  for (let i = 0; i < n; i++) {
    const k = key(Math.floor((x[i] as number) / p.cutoff), Math.floor((y[i] as number) / p.cutoff))
    const bucket = cells.get(k)
    if (bucket) bucket.push(i)
    else cells.set(k, [i])
  }
  const cutoff2 = p.cutoff * p.cutoff
  for (let i = 0; i < n; i++) {
    const xi = x[i] as number
    const yi = y[i] as number
    const cx = Math.floor(xi / p.cutoff)
    const cy = Math.floor(yi / p.cutoff)
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const bucket = cells.get(key(cx + ox, cy + oy))
        if (!bucket) continue
        for (const j of bucket) {
          if (j <= i) continue
          let dx = xi - (x[j] as number)
          let dy = yi - (y[j] as number)
          let d2 = dx * dx + dy * dy
          if (d2 > cutoff2) continue
          if (d2 < 0.01) {
            dx = ((i * 7 + j) % 5) - 2 || 1
            dy = ((i + j * 3) % 5) - 2 || 1
            d2 = dx * dx + dy * dy
          }
          const f = p.repulsion / (d2 + 16)
          const d = Math.sqrt(d2)
          const ux = (dx / d) * f
          const uy = (dy / d) * f
          fx[i] = (fx[i] as number) + ux
          fy[i] = (fy[i] as number) + uy
          fx[j] = (fx[j] as number) - ux
          fy[j] = (fy[j] as number) - uy
        }
      }
    }
  }

  for (let e = 0; e < L.src.length; e++) {
    const s = L.src[e] as number
    const t = L.dst[e] as number
    const dx = (x[t] as number) - (x[s] as number)
    const dy = (y[t] as number) - (y[s] as number)
    const d = Math.sqrt(dx * dx + dy * dy) || 1
    const f = (p.springK * (L.weight[e] as number) * (d - p.springLength)) / d
    fx[s] = (fx[s] as number) + dx * f
    fy[s] = (fy[s] as number) + dy * f
    fx[t] = (fx[t] as number) - dx * f
    fy[t] = (fy[t] as number) - dy * f
  }

  const alpha = L.alpha
  L.alpha *= 1 - p.alphaDecay
  let energy = 0
  for (let i = 0; i < n; i++) {
    if (i === L.pinned) {
      vx[i] = 0
      vy[i] = 0
      continue
    }
    const xi = x[i] as number
    const yi = y[i] as number
    const ax = alpha * ((fx[i] as number) + ((L.anchorX[i] as number) - xi) * p.podGravity - xi * p.centerGravity)
    const ay = alpha * ((fy[i] as number) + ((L.anchorY[i] as number) - yi) * p.podGravity - yi * p.centerGravity)
    let nvx = ((vx[i] as number) + ax) * p.damping
    let nvy = ((vy[i] as number) + ay) * p.damping
    const speed = Math.sqrt(nvx * nvx + nvy * nvy)
    if (speed > p.maxSpeed) {
      nvx = (nvx / speed) * p.maxSpeed
      nvy = (nvy / speed) * p.maxSpeed
    }
    vx[i] = nvx
    vy[i] = nvy
    x[i] = xi + nvx
    y[i] = yi + nvy
    energy += nvx * nvx + nvy * nvy
  }
  return n === 0 ? 0 : energy / n
}

/** Wakes a settled layout, e.g. after a drag, without restarting it from scratch. */
export function reheat(L: Layout, alpha = 0.3) {
  L.alpha = Math.max(L.alpha, alpha)
}

/** Runs steps until the energy drops under the threshold. Returns the number of steps taken. */
export function settleLayout(L: Layout, maxSteps = 800, threshold = SETTLE_THRESHOLD, p: LayoutParams = LAYOUT_PARAMS): number {
  for (let s = 1; s <= maxSteps; s++) if (stepLayout(L, p) < threshold) return s
  return maxSteps
}

export interface ViewTransform {
  scale: number
  tx: number
  ty: number
}

/** A transform that fits the given nodes (all by default) into a width x height viewport. */
export function fitTransform(L: Layout, width: number, height: number, only?: readonly number[], padding = 32, maxScale = 3): ViewTransform {
  const ids = only ?? Array.from({ length: L.x.length }, (_, i) => i)
  if (ids.length === 0 || width <= 0 || height <= 0) return { scale: 1, tx: width / 2, ty: height / 2 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const i of ids) {
    const xi = L.x[i] as number
    const yi = L.y[i] as number
    minX = Math.min(minX, xi)
    maxX = Math.max(maxX, xi)
    minY = Math.min(minY, yi)
    maxY = Math.max(maxY, yi)
  }
  const w = Math.max(maxX - minX, 1)
  const h = Math.max(maxY - minY, 1)
  const scale = Math.min(maxScale, Math.max(0.02, Math.min((width - 2 * padding) / w, (height - 2 * padding) / h)))
  return { scale, tx: width / 2 - ((minX + maxX) / 2) * scale, ty: height / 2 - ((minY + maxY) / 2) * scale }
}

/** Zoom by `factor` around a screen point, so the point under the cursor stays put. */
export function zoomAt(t: ViewTransform, factor: number, sx: number, sy: number, min = 0.02, max = 8): ViewTransform {
  const scale = Math.min(max, Math.max(min, t.scale * factor))
  const k = scale / t.scale
  return { scale, tx: sx - (sx - t.tx) * k, ty: sy - (sy - t.ty) * k }
}

export function collectionGroups(nodes: readonly KbVaultGraphNode[], label: (slug: string) => string, selected: string | null) {
  const groups = new Map<string, { name: string; dimmed: boolean; indices: number[] }>()
  nodes.forEach((node, i) => {
    let group = groups.get(node.pod)
    if (!group) {
      group = { name: label(node.pod), dimmed: !!selected && selected !== node.pod, indices: [] }
      groups.set(node.pod, group)
    }
    group.indices.push(i)
  })
  return [...groups.values()]
}
