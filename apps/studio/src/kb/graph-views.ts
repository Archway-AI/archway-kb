// Question-shaped graph views: pure, deterministic layouts with no React and no DOM, so the same
// model drives the SVG, its List twin, server rendering and the collision tests. Every label box is
// estimated with `tw`, the one character-width table placement and collision checks share.
import type { EdgeKindValue } from './gaps.ts'

export type GraphMode = 'neighbourhood' | 'impact' | 'lineage' | 'path' | 'overview'

export const GRAPH_MODES: readonly { id: GraphMode; label: string; question: string }[] = [
  { id: 'neighbourhood', label: 'Connections', question: 'What is this document connected to, by edge type?' },
  { id: 'impact', label: 'Depends on it', question: 'What depends on this document?' },
  { id: 'lineage', label: 'History', question: 'What did this document replace, and what replaced it?' },
  { id: 'path', label: 'Path', question: 'How is one document connected to another?' },
  { id: 'overview', label: 'Overview', question: 'How do pods and types connect?' },
]

/** Why a link target is missing. Only an operator ever sees anything but `unresolved`. */
export type GhostReason = 'unresolved' | 'dangling' | 'hidden' | 'not_loaded'

export interface GNode {
  uri: string
  title: string
  pod?: string
  lane?: string
  lifecycle?: string
  doc_type?: string
}
export interface GEdge {
  src_uri: string
  dst_uri: string
  kind: EdgeKindValue
}
export interface GGhost extends GEdge {
  reason: GhostReason
}

export interface Box {
  id: string
  x: number
  y: number
  w: number
  h: number
}

// ---- Text metrics ----

const NARROW = new Set("ijlI.,:;'|!()[] ")
const SEMI = new Set('frt-/')
const WIDE = new Set('mwMW@%')

/**
 * Estimated advance width of `text` at `px`. Deliberately generous for Instrument Sans and Geist
 * Mono, so a box that clears its neighbours here clears them in the browser too.
 */
export function tw(text: string, px: number, mono = false): number {
  if (mono) return [...text].length * 0.62 * px
  let em = 0
  for (const ch of text) {
    if (NARROW.has(ch)) em += 0.3
    else if (SEMI.has(ch)) em += 0.4
    else if (WIDE.has(ch)) em += 0.9
    else if (ch >= 'A' && ch <= 'Z') em += 0.7
    else if (ch >= 'a' && ch <= 'z') em += 0.56
    else if (ch >= '0' && ch <= '9') em += 0.6
    else em += 0.75
  }
  return em * px
}

/** `text`, cut with an ellipsis so it fits `maxW`. */
export function fitText(text: string, maxW: number, px: number, mono = false): string {
  if (tw(text, px, mono) <= maxW) return text
  const chars = [...text]
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (tw(`${chars.slice(0, mid).join('').trimEnd()}…`, px, mono) <= maxW) lo = mid
    else hi = mid - 1
  }
  return `${chars.slice(0, lo).join('').trimEnd()}…`
}

export type Anchor = 'start' | 'middle' | 'end'

/** The box a single line of text occupies when drawn with its baseline at `y`. */
export function textBox(id: string, text: string, x: number, y: number, anchor: Anchor, px: number, mono = false): Box {
  const w = tw(text, px, mono)
  const left = anchor === 'start' ? x : anchor === 'middle' ? x - w / 2 : x - w
  return { id, x: left, y: y - px * 0.95, w, h: px * 1.25 }
}

/** True when the boxes share any area; boxes that only touch do not overlap. */
export function boxesOverlap(a: Box, b: Box, pad = 0): boolean {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
}

/** Pairs of overlapping boxes. */
export function countCollisions(boxes: readonly Box[], pad = 0): number {
  let n = 0
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (boxesOverlap(boxes[i] as Box, boxes[j] as Box, pad)) n++
  return n
}

// ---- The view model ----

export type ViewNodeKind = 'focus' | 'doc' | 'ghost' | 'more' | 'group'

export interface ViewNode {
  subtitle?: string
  key: string
  kind: ViewNodeKind
  /** The document this node opens; null for ghosts, overflow markers and groups. */
  uri: string | null
  /** Full name, for aria-label and tooltips. */
  title: string
  /** What is drawn: the title cut to fit. */
  label: string
  x: number
  y: number
  r: number
  boxWidth?: number
  lx: number
  ly: number
  anchor: Anchor
  /** `more` nodes: the sector a click expands. */
  expand?: string
  reason?: GhostReason
  /** `group` nodes: the document URIs inside it, for set highlighting. */
  members?: readonly string[]
  count?: number
}

export interface ViewEdge {
  key: string
  kind: EdgeKindValue | 'aggregate'
  crossCollection?: boolean
  d: string
  sentence?: string
  ghost?: boolean
  width?: number
  /** Node keys at either end, for dimming. */
  from: string
  to: string
}

/** Small mono text that is not a node: lane headers, edge verbs. */
export interface Caption {
  key: string
  text: string
  x: number
  y: number
  anchor: Anchor
}

export interface Ref {
  uri: string
  title: string
  ghost?: GhostReason
}

export type ListModel =
  | { kind: 'neighbourhood'; focus: Ref; groups: { side: 'in' | 'out'; verb: EdgeKindValue; rows: Ref[] }[] }
  | { kind: 'impact'; focus: Ref; limit: number; rows: { parent: Ref; depth: number; ref: Ref | null; via: string; more?: number }[] }
  | { kind: 'lineage'; rows: { ref: Ref; validFrom: string | null; validUntil: string | null; lifecycle: string; focus: boolean }[] }
  | { kind: 'path'; from: Ref; to: Ref; routes: { steps: Ref[]; verbs: string[] }[] }
  | { kind: 'overview'; group: OverviewGroup; source?: string; groups: { key: string; label: string; count: number }[]; matrix: number[][] }

export interface ViewWarning {
  kind: 'cycle' | 'date-inversion' | 'outside-view'
  text: string
}

export interface GraphViewModel {
  mode: GraphMode
  question: string
  svgViewBox: { w: number; h: number }
  nodes: ViewNode[]
  edges: ViewEdge[]
  captions: Caption[]
  /** Overflow markers: how many neighbours each `+N more` stands for. */
  overflow: { key: string; label: string; count: number }[]
  warnings: ViewWarning[]
  /** Every drawn label and caption. `countCollisions(boxes)` is 0 by construction. */
  boxes: Box[]
  /** Nothing to draw, with the reason. */
  empty: string | null
  listModel: ListModel
}

export const LABEL_PX = 15
export const CAPTION_PX = 14
const W = 1200

/** Edge kinds in display order: law first, then supporting links. */
export const EDGE_ORDER: readonly EdgeKindValue[] = ['governs', 'supersedes', 'cites', 'evidence', 'related']
const kindRank = (k: EdgeKindValue) => EDGE_ORDER.indexOf(k)

const byTitle = (a: Ref, b: Ref) => a.title.localeCompare(b.title) || a.uri.localeCompare(b.uri)

/** Boxes for every node label and caption in a model. */
function collectBoxes(nodes: readonly ViewNode[], captions: readonly Caption[]): Box[] {
  return [
    ...nodes.filter((n) => n.label).map((n) => textBox(n.key, n.label, n.lx, n.ly, n.anchor, n.kind === 'focus' ? LABEL_PX + 1 : LABEL_PX)),
    ...captions.map((c) => textBox(c.key, c.text, c.x, c.y, c.anchor, CAPTION_PX, true)),
  ]
}

export function nodeBox(n: ViewNode, mode: GraphMode) {
  const width = n.boxWidth ?? (mode === 'neighbourhood' ? 306 : mode === 'impact' ? 246 :
    Math.max(218, tw(n.label, LABEL_PX + 1) + 28))
  const x = n.anchor === 'middle' ? n.lx - width / 2 : n.anchor === 'end' ? n.lx - width + 14 : n.lx - 14
  return { x, y: n.y - 29, width, height: 58 }
}

export const linkVerb = { supersedes: 'replaces', cites: 'cites', related: 'links to', evidence: 'is based on', governs: 'governs' }

function finish(m: Omit<GraphViewModel, 'boxes' | 'question'>): GraphViewModel {
  const question = GRAPH_MODES.find((g) => g.id === m.mode)?.question ?? ''
  const nodes = new Map(m.nodes.map(n => [n.key, n]))
  const incoming = new Map<string, ViewEdge[]>()
  for (const edge of m.edges) {
    if (edge.kind === 'aggregate') continue
    const links = incoming.get(edge.to) ?? []
    links.push(edge)
    incoming.set(edge.to, links)
  }
  for (const [key, links] of incoming) {
    const target = nodes.get(key)!
    const b = nodeBox(target, m.mode)
    links.sort((l, r) => nodes.get(l.from)!.y - nodes.get(r.from)!.y)
    links.forEach((edge, i) => {
      const source = nodes.get(edge.from)!
      const a = nodeBox(source, m.mode)
      if (m.mode === 'impact') edge.sentence = target.title + ' depends on ' + source.title + '.'
      else if (m.mode === 'lineage') edge.sentence = source.title + ' is replaced by ' + target.title + '.'
      else if (edge.kind !== 'aggregate') edge.sentence = source.title + ' ' + linkVerb[edge.kind] + ' ' + target.title + '.'
      if (m.mode === 'lineage' && source.y !== target.y) {
        edge.d = `M${a.x + 16},${a.y + a.height} V${b.y - 4}`
        return
      }
      const right = a.x < b.x
      const offset = links.length === 1 ? 0 : 40 * (i / (links.length - 1) - .5)
      edge.d = curve(right ? a.x + a.width : a.x, source.y, right ? b.x - 4 : b.x + b.width + 4, target.y + offset)
    })
  }
  return { ...m, question, boxes: collectBoxes(m.nodes, m.captions) }
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const mx = (x1 + x2) / 2
  return `M${x1.toFixed(1)},${y1.toFixed(1)} C${mx.toFixed(1)},${y1.toFixed(1)} ${mx.toFixed(1)},${y2.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`
}

export const verbArrow = (kind: string, side: 'in' | 'out') => (side === 'out' ? `${kind} →` : `← ${kind}`)

export function connection(kind: string, side: 'in' | 'out') {
  const incoming = side === 'in'
  switch (kind) {
    case 'supersedes': return incoming ? 'Replaces this' : 'This replaces it'
    case 'evidence': return incoming ? 'Is based on this' : 'This is based on it'
    case 'governs': return incoming ? 'Governs this' : 'This governs it'
    case 'related': return incoming ? 'Links to this' : 'This links to it'
    default: return incoming ? 'Cites this' : 'This cites it'
  }
}

export function describeHop(verb: string) {
  return connection(verb.replace(/[←→]/g, '').trim(), verb.startsWith('←') ? 'in' : 'out')
}

// ---- Neighbourhood ----

export const NEIGHBOUR_CAP = 25
const LANES_PER_SIDE = 4
const EXPANDED_MAX = 60
const ROW = 88

export interface NeighbourhoodInput {
  focus: GNode
  byUri: ReadonlyMap<string, GNode>
  edges: readonly GEdge[]
  ghosts?: readonly GGhost[]
  /** Sectors (`in:cites`, `out:rest`, …) the reader opened with `+N more`. */
  expanded?: ReadonlySet<string>
  cap?: number
}

interface Lane {
  side: 'in' | 'out'
  verb: EdgeKindValue
  rows: Ref[]
}

function lanesOf({ focus, byUri, edges, ghosts = [] }: NeighbourhoodInput): Lane[] {
  const lanes = new Map<string, Lane>()
  const seen = new Set<string>()
  const add = (side: 'in' | 'out', verb: EdgeKindValue, ref: Ref) => {
    const id = `${side}:${verb}:${ref.uri}`
    if (seen.has(id)) return
    seen.add(id)
    const key = `${side}:${verb}`
    const lane = lanes.get(key) ?? { side, verb, rows: [] }
    lane.rows.push(ref)
    lanes.set(key, lane)
  }
  const ref = (uri: string): Ref => ({ uri, title: byUri.get(uri)?.title ?? uri })
  for (const e of edges) {
    if (e.src_uri === e.dst_uri) continue
    if (e.dst_uri === focus.uri) add('in', e.kind, ref(e.src_uri))
    else if (e.src_uri === focus.uri) add('out', e.kind, ref(e.dst_uri))
  }
  for (const g of ghosts) if (g.src_uri === focus.uri && g.dst_uri !== focus.uri) add('out', g.kind, { uri: g.dst_uri, title: g.dst_uri, ghost: g.reason })
  for (const l of lanes.values()) l.rows.sort((a, b) => Number(!!a.ghost) - Number(!!b.ghost) || byTitle(a, b))
  return [...lanes.values()].sort((a, b) => b.rows.length - a.rows.length || kindRank(a.verb) - kindRank(b.verb))
}

/** Labelled rows per lane: round-robin across lanes until the cap, so every verb gets a voice. */
function allocate(lanes: readonly Lane[], cap: number, expanded: ReadonlySet<string>): number[] {
  const shown = lanes.map((l) => (expanded.has(`${l.side}:${l.verb}`) ? Math.min(l.rows.length, EXPANDED_MAX) : 0))
  let budget = cap
  for (let more = true; more && budget > 0; ) {
    more = false
    lanes.forEach((l, i) => {
      if (budget <= 0 || expanded.has(`${l.side}:${l.verb}`) || (shown[i] as number) >= l.rows.length) return
      shown[i] = (shown[i] as number) + 1
      budget--
      more = true
    })
  }
  return shown
}

function focusSubtitle(node: GNode) {
  const kind = node.lane === 'law' ? 'Rule' : node.lane === 'evidence' ? 'Evidence' : ''
  return [kind, node.lifecycle].filter(Boolean).join(', ')
}

export function neighbourhoodView(input: NeighbourhoodInput): GraphViewModel {
  const { focus, expanded = new Set<string>(), cap = NEIGHBOUR_CAP } = input
  const all = lanesOf(input)
  const sides = { in: all.filter((l) => l.side === 'in'), out: all.filter((l) => l.side === 'out') }
  const drawn: Lane[] = []
  const rest: Record<'in' | 'out', Lane[]> = { in: [], out: [] }
  for (const side of ['in', 'out'] as const) {
    const open = expanded.has(`${side}:rest`)
    sides[side].forEach((l, i) => (i < LANES_PER_SIDE || open ? drawn.push(l) : rest[side].push(l)))
  }
  const shown = allocate(drawn, cap, expanded)

  const nodes: ViewNode[] = []
  const edges: ViewEdge[] = []
  const captions: Caption[] = []
  const overflow: GraphViewModel['overflow'] = []
  const columns = { in: { x: 330, lx: 318, anchor: 'end' as Anchor, rows: 0 }, out: { x: 870, lx: 882, anchor: 'start' as Anchor, rows: 0 } }
  const LABEL_W = 280
  const top = 72
  const rowY = (n: number) => top + n * ROW

  // Rows first, so the focus can be centred on the taller column.
  type Row = { side: 'in' | 'out'; at: number; draw: (y: number) => void }
  const rows: Row[] = []
  drawn.forEach((lane, li) => {
    const col = columns[lane.side]
    const key = `${lane.side}:${lane.verb}`
    const n = shown[li] as number
    lane.rows.slice(0, n).forEach((ref) => {
      rows.push({
        side: lane.side,
        at: col.rows++,
        draw: (y) => {
          const nodeKey = `${key}:${ref.uri}`
          const incoming = lane.side === 'in'
          captions.push({
            key: `cap:${nodeKey}`, text: connection(lane.verb, lane.side),
            x: incoming ? 344 : 856, y: y - 6, anchor: incoming ? 'start' : 'end',
          })
          nodes.push({
            key: nodeKey,
            ...(!incoming && !ref.ghost ? { subtitle: lane.verb === 'evidence' ? 'Based on' :
              lane.verb === 'supersedes' ? 'Replaces' : connection(lane.verb, lane.side) } : {}),
            kind: ref.ghost ? 'ghost' : 'doc',
            uri: ref.ghost ? null : ref.uri,
            title: ref.ghost === 'hidden' ? 'One document you cannot see' : ref.ghost ? `Unresolved link: ${ref.uri}` : ref.title,
            label: fitText(ref.ghost === 'hidden' ? 'One document you cannot see' : ref.ghost ? ref.uri.replace(/^pod:\/\//, '') : ref.title, LABEL_W, LABEL_PX, false),
            x: col.x,
            y,
            r: 6,
            lx: col.lx,
            ly: y + 4,
            anchor: col.anchor,
            ...(ref.ghost ? { reason: ref.ghost } : {}),
          })
          edges.push({ key: `e:${nodeKey}`, kind: lane.verb, d: '', ghost: !!ref.ghost, from: lane.side === 'in' ? nodeKey : 'focus', to: lane.side === 'in' ? 'focus' : nodeKey })
        },
      })
    })
    const hidden = lane.rows.length - n
    if (hidden > 0) {
      rows.push({
        side: lane.side,
        at: col.rows++,
        draw: (y) => {
          const label = `+${hidden} more`
          nodes.push({ key: `more:${key}`, kind: 'more', uri: null, title: `${hidden} more ${lane.verb} links`, label, x: col.x, y, r: 5, lx: col.lx, ly: y + 4, anchor: col.anchor, expand: key, count: hidden })
          overflow.push({ key, label: `${connection(lane.verb, lane.side)} ${label}`, count: hidden })
        },
      })
    }
  })
  for (const side of ['in', 'out'] as const) {
    const folded = rest[side]
    if (folded.length === 0) continue
    const col = columns[side]
    const count = folded.reduce((s, l) => s + l.rows.length, 0)
    const verbs = folded.map((l) => connection(l.verb, side)).join(', ')
    rows.push({
      side,
      at: col.rows++,
      draw: (y) => {
        nodes.push({ key: `more:${side}:rest`, kind: 'more', uri: null, title: `${count} more links: ${verbs}`, label: fitText(`+${count} more · ${verbs}`, LABEL_W, LABEL_PX), x: col.x, y, r: 5, lx: col.lx, ly: y + 4, anchor: col.anchor, expand: `${side}:rest`, count })
        overflow.push({ key: `${side}:rest`, label: `+${count} more · ${verbs}`, count })
      },
    })
  }

  const tallest = Math.max(columns.in.rows, columns.out.rows, 1)
  const h = Math.max(360, rowY(tallest) + 40)
  const cy = h / 2
  // Centre short columns against the taller one.
  for (const side of ['in', 'out'] as const) {
    const offset = ((tallest - columns[side].rows) * ROW) / 2
    for (const r of rows) if (r.side === side) r.draw(rowY(r.at) + offset)
  }
  const focusNode: ViewNode = { key: 'focus', kind: 'focus', uri: focus.uri, title: focus.title, subtitle: focusSubtitle(focus), label: fitText(focus.title, 204, LABEL_PX + 1), x: W / 2, y: cy, r: 16, lx: W / 2, ly: cy + 4, anchor: 'middle' }
  nodes.unshift(focusNode)
  return finish({
    mode: 'neighbourhood',
    svgViewBox: { w: W, h },
    nodes,
    edges,
    captions,
    overflow,
    warnings: [],
    empty: all.length === 0 ? 'No typed links in or out of this document.' : null,
    listModel: { kind: 'neighbourhood', focus: { uri: focus.uri, title: focus.title }, groups: all.map((l) => ({ side: l.side, verb: l.verb, rows: l.rows })) },
  })
}

// ---- Impact ----

export const IMPACT_CHILDREN = 5
export const IMPACT_PER_LEVEL = 20
const DEPENDS_IN: ReadonlySet<EdgeKindValue> = new Set(['governs', 'cites', 'evidence'])

/**
 * Documents that depend on `uri`: whatever cites it, governs it or rests on it as evidence (inbound
 * governs, cites, evidence), and whatever it governs (outbound governs).
 */
export function dependentsOf(uri: string, edges: readonly GEdge[]): { uri: string; via: string }[] {
  const out = new Map<string, string>()
  for (const e of edges) {
    if (e.src_uri === e.dst_uri) continue
    if (e.dst_uri === uri && DEPENDS_IN.has(e.kind) && !out.has(e.src_uri)) out.set(e.src_uri, verbArrow(e.kind, 'in'))
    else if (e.src_uri === uri && e.kind === 'governs' && !out.has(e.dst_uri)) out.set(e.dst_uri, verbArrow(e.kind, 'out'))
  }
  return [...out].map(([u, via]) => ({ uri: u, via }))
}

export function impactView({ focus, byUri, edges, depth }: { focus: GNode; byUri: ReadonlyMap<string, GNode>; edges: readonly GEdge[]; depth: number }): GraphViewModel {
  const title = (u: string) => byUri.get(u)?.title ?? u
  type T = { uri: string | null; title: string; via: string; depth: number; more?: number; children: T[] }
  const root: T = { uri: focus.uri, title: focus.title, via: '', depth: 0, children: [] }
  const seen = new Set([focus.uri])
  let level: T[] = [root]
  for (let d = 1; d <= depth && level.length > 0; d++) {
    const next: T[] = []
    let budget = IMPACT_PER_LEVEL
    for (const parent of level) {
      if (!parent.uri) continue
      const kids = dependentsOf(parent.uri, edges)
        .filter((k) => !seen.has(k.uri))
        .sort((a, b) => title(a.uri).localeCompare(title(b.uri)) || a.uri.localeCompare(b.uri))
      for (const k of kids) seen.add(k.uri)
      const take = Math.max(0, Math.min(IMPACT_CHILDREN, kids.length, budget))
      budget -= take
      for (const k of kids.slice(0, take)) {
        const t: T = { uri: k.uri, title: title(k.uri), via: k.via, depth: d, children: [] }
        parent.children.push(t)
        next.push(t)
      }
      if (kids.length > take) parent.children.push({ uri: null, title: `${kids.length - take} more`, via: '', depth: d, more: kids.length - take, children: [] })
    }
    level = next
  }

  const nodes: ViewNode[] = []
  const edgesOut: ViewEdge[] = []
  const overflow: GraphViewModel['overflow'] = []
  const list: Extract<ListModel, { kind: 'impact' }>['rows'] = []
  const deepest = (node: T): number => Math.max(node.depth, ...node.children.map(deepest))
  const INDENT = 900 / Math.max(2, deepest(root))
  let row = 0
  const walk = (t: T, parent: ViewNode | null, path: string) => {
    const y = 80 + row * 112
    const x = 36 + t.depth * INDENT
    const key = t.depth === 0 ? 'focus' : t.more ? `more:${path}` : `n:${path}`
    const maxW = W - (x + 12) - 20
    const text = t.more ? `+${t.more} more` : t.depth === 0 ? t.title : `${t.title}`
    const node: ViewNode = {
      key,
      kind: t.depth === 0 ? 'focus' : t.more ? 'more' : 'doc',
      uri: t.uri,
      title: t.more ? `${t.more} more dependents` : t.title,
      label: fitText(text, Math.min(maxW - 24, INDENT - 64, 216), LABEL_PX + 1),
      ...(t.depth === 0 ? { subtitle: focusSubtitle(focus) }
        : parent && t.depth > 1 && !t.more ? { subtitle: fitText('Through ' + parent.title, 216, CAPTION_PX + 1) } : {}),
      x,
      y,
      r: t.depth === 0 ? 9 : t.more ? 4 : 6,
      lx: x + 14,
      ly: y + 4,
      anchor: 'start',
      ...(t.more ? { count: t.more, expand: path } : {}),
    }
    nodes.push(node)
    if (t.more) overflow.push({ key: path, label: `+${t.more} more`, count: t.more })
    if (parent?.uri) list.push({ parent: {uri:parent.uri, title:parent.title}, depth: t.depth, ref: t.uri ? { uri: t.uri, title: t.title } : null, via: t.via, ...(t.more ? { more: t.more } : {}) })
    if (!t.children.length) row++
    t.children.forEach((c, i) => walk(c, node, `${path}.${i}`))
    if (t.children.length) {
      node.y = (y + 80 + (row - 1) * 112) / 2
      node.ly = node.y + 4
    }
    if (parent && !t.more) edgesOut.push({ key: `e:${key}`, kind: t.via.includes('governs') ? 'governs' : t.via.includes('evidence') ? 'evidence' : 'cites', d: '', from: parent.key, to: key })
  }
  walk(root, null, '0')
  return finish({
    mode: 'impact',
    svgViewBox: { w: W, h: Math.max(160, 48 + row * 112) },
    nodes,
    edges: edgesOut,
    captions: ['Changes here', 'Read these after', 'Then these', 'Then these'].slice(0, deepest(root) + 1).map((text, i) => ({ key: 'level:' + i, text, x:36 + i * INDENT, y:i === 0 ? nodes[0]!.y - 46 : 26, anchor:'start' })),
    overflow,
    warnings: [],
    empty: root.children.length === 0 ? 'Nothing cites, governs or rests on this document.' : null,
    listModel: { kind: 'impact', limit: depth, focus: { uri: focus.uri, title: focus.title }, rows: list },
  })
}

// ---- Lineage ----

export interface LineageDoc {
  id: string
  uri: string
  title: string
  supersedes: string | null
  superseded_by: string | null
  valid_from: string | null
  valid_until?: string | null
  lifecycle: string
}

/**
 * The supersession chain through `focusId`, oldest first. Walks `supersedes` back and
 * `superseded_by` forward, stops at a repeat and reports it as a cycle, and flags a successor that
 * claims to start before the document it replaced.
 */
export function lineageChain(focusId: string, byId: ReadonlyMap<string, LineageDoc>): { chain: LineageDoc[]; warnings: ViewWarning[] } {
  const focus = byId.get(focusId)
  if (!focus) return { chain: [], warnings: [] }
  const warnings: ViewWarning[] = []
  const seen = new Set([focus.id])
  const back: LineageDoc[] = []
  const walk = (start: LineageDoc, step: (d: LineageDoc) => string | null, into: LineageDoc[], dir: 'back' | 'forward') => {
    let cur = start
    for (let next = step(cur); next; next = step(cur)) {
      const d = byId.get(next)
      if (!d) {
        warnings.push({ kind: 'outside-view', text: `${cur.title} ${dir === 'back' ? 'replaced' : 'is replaced by'} a document outside your view.` })
        return
      }
      if (seen.has(d.id)) {
        warnings.push({ kind: 'cycle', text: `Cycle: ${cur.title} ↔ ${d.title}` })
        return
      }
      seen.add(d.id)
      into.push(d)
      cur = d
    }
  }
  walk(focus, (d) => d.supersedes, back, 'back')
  const forward: LineageDoc[] = []
  walk(focus, (d) => d.superseded_by, forward, 'forward')
  const chain = [...back.reverse(), focus, ...forward]
  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1] as LineageDoc
    const next = chain[i] as LineageDoc
    if (prev.valid_from && next.valid_from && Date.parse(next.valid_from) < Date.parse(prev.valid_from)) {
      warnings.push({ kind: 'date-inversion', text: `Date inversion: ${next.title} starts ${next.valid_from.slice(0, 10)}, before ${prev.title} (${prev.valid_from.slice(0, 10)}).` })
    }
  }
  return { chain, warnings }
}

export function lineageView(focusId: string, byId: ReadonlyMap<string, LineageDoc>): GraphViewModel {
  const { chain, warnings } = lineageChain(focusId, byId)
  const PITCH = 132
  const nodes: ViewNode[] = []
  const captions: Caption[] = []
  const edges: ViewEdge[] = []
  chain.forEach((d, i) => {
    const horizontal = chain.length <= 4
    const width = W / chain.length
    const x = horizontal ? (i + .5) * width : 120
    const y = horizontal ? 100 : 40 + i * PITCH
    const focus = d.id === focusId
    const anchor = horizontal ? 'middle' : 'start'
    const lx = horizontal ? x : x + 16
    const label = fitText(d.title, horizontal ? Math.min(width - 116, 360) : 760, LABEL_PX + 1)
    const replaced = d.lifecycle === 'superseded'
    const timestamp = replaced ? d.valid_until : d.valid_from
    const date = timestamp && new Date(timestamp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    let subtitle = d.lifecycle.charAt(0).toUpperCase() + d.lifecycle.slice(1) + (date ? ' · ' + date : '')
    if (replaced) subtitle = date ? `Replaced ${date}` : 'Replaced'
    if (d.lifecycle === 'active' && date) subtitle = `In force since ${date}`
    nodes.push({ key: focus ? 'focus' : `n:${d.id}`, kind: focus ? 'focus' : 'doc', uri: d.uri, title: d.title, label, subtitle, x, y, r: 6, lx, ly: y + 4, anchor })
    if (i > 0) {
      const prev = nodes[i - 1] as ViewNode
      const me = nodes[i] as ViewNode
      captions.push({ key: `verb:${d.id}`, text: 'replaced by', x: horizontal ? (x + prev.x) / 2 : lx + 28, y: horizontal ? y + 5 : y - 52, anchor })
      edges.push({ key: `e:${d.id}`, kind: 'supersedes', d: '', from: prev.key, to: me.key })
    }
  })
  return finish({
    mode: 'lineage',
    svgViewBox: { w: W, h: chain.length <= 4 ? 230 : 40 + chain.length * PITCH },
    nodes,
    edges,
    captions,
    overflow: [],
    warnings,
    empty: chain.length <= 1 ? 'This document neither replaces nor is replaced by another.' : null,
    listModel: { kind: 'lineage', rows: chain.map((d) => ({ ref: { uri: d.uri, title: d.title }, validFrom: d.valid_from, validUntil: d.valid_until ?? null, lifecycle: d.lifecycle, focus: d.id === focusId })) },
  })
}

// ---- Path ----

export const PATH_MAX_LEN = 5
export const PATH_MAX_ROUTES = 3
const PATH_BUDGET = 200_000

interface Hop {
  to: string
  verb: string
}

/** One hop per neighbour pair, in URI order: the strongest edge kind, outbound before inbound. */
function adjacency(edges: readonly GEdge[]): Map<string, Hop[]> {
  const best = new Map<string, Map<string, { rank: number; verb: string }>>()
  const put = (a: string, b: string, kind: EdgeKindValue, side: 'in' | 'out') => {
    const rank = kindRank(kind) * 2 + (side === 'out' ? 0 : 1)
    const m = best.get(a) ?? new Map()
    const cur = m.get(b)
    if (!cur || rank < cur.rank) m.set(b, { rank, verb: verbArrow(kind, side) })
    best.set(a, m)
  }
  for (const e of edges) {
    if (e.src_uri === e.dst_uri) continue
    put(e.src_uri, e.dst_uri, e.kind, 'out')
    put(e.dst_uri, e.src_uri, e.kind, 'in')
  }
  return new Map([...best].map(([a, m]) => [a, [...m].map(([to, h]) => ({ to, verb: h.verb })).sort((x, y) => (x.to < y.to ? -1 : x.to > y.to ? 1 : 0))]))
}

/**
 * Up to `maxRoutes` simple routes from `from` to `to` over visible edges, in either direction,
 * shortest first and then in URI order, none longer than `maxLen` links.
 */
export function findRoutes(from: string, to: string, edges: readonly GEdge[], maxLen = PATH_MAX_LEN, maxRoutes = PATH_MAX_ROUTES): { nodes: string[]; verbs: string[] }[] {
  if (from === to) return []
  const adj = adjacency(edges)
  const dist = new Map<string, number>([[to, 0]])
  for (let frontier = [to], d = 1; frontier.length > 0 && d <= maxLen; d++) {
    const next: string[] = []
    for (const u of frontier) {
      for (const h of adj.get(u) ?? []) {
        if (dist.has(h.to)) continue
        dist.set(h.to, d)
        next.push(h.to)
      }
    }
    frontier = next
  }
  const shortest = dist.get(from)
  if (shortest === undefined) return []
  const routes: { nodes: string[]; verbs: string[] }[] = []
  let work = 0
  for (let len = shortest; len <= maxLen && routes.length < maxRoutes; len++) {
    const path = [from]
    const verbs: string[] = []
    const on = new Set([from])
    const dfs = (u: string, left: number): void => {
      if (routes.length >= maxRoutes || ++work > PATH_BUDGET) return
      if (left === 0) {
        if (u === to) routes.push({ nodes: [...path], verbs: [...verbs] })
        return
      }
      for (const h of adj.get(u) ?? []) {
        const rest = dist.get(h.to)
        if (rest === undefined || rest > left - 1 || on.has(h.to) || (h.to === to && left !== 1)) continue
        path.push(h.to)
        verbs.push(h.verb)
        on.add(h.to)
        dfs(h.to, left - 1)
        on.delete(h.to)
        path.pop()
        verbs.pop()
        if (routes.length >= maxRoutes) return
      }
    }
    dfs(from, len)
  }
  return routes
}

export function pathView({ from, to, byUri, edges, narrow = false }: { narrow?: boolean; from: GNode; to: GNode; byUri: ReadonlyMap<string, GNode>; edges: readonly GEdge[] }): GraphViewModel {
  const routes = findRoutes(from.uri, to.uri, edges)
  const title = (u: string) => byUri.get(u)?.title ?? u
  const nodes: ViewNode[] = []
  const captions: Caption[] = []
  const viewEdges: ViewEdge[] = []
  const M = 144
  const BAND = 170
  const joined = !narrow && routes.length > 1
  const center = 105 + (routes.length - 1) * BAND / 2
  const endpointWidth = Math.min(230, (W - 2 * M) / Math.max(...routes.map(r => r.verbs.length)) - 28)
  routes.forEach((r, ri) => {
    const y = 105 + ri * BAND
    const k = r.nodes.length - 1
    const step = (W - 2 * M) / k
    const maxW = Math.min(step - 56, 200)
    const key = (i: number) => joined && (i === 0 || i === k) ? (i === 0 ? 'from' : 'to') : `r${ri}:${i}`
    if (!joined) captions.push({ key: `cap:route:${ri}`, text: `Route ${ri + 1} · ${k} link${k === 1 ? '' : 's'}`, x: 40, y: y - 66, anchor: 'start' })
    r.nodes.forEach((u, i) => {
      const x = M + i * step
      const end = i === 0 || i === k
      if (!joined || !end || ri === 0) {
        const row = joined && end ? center : y
        const boxWidth = joined && end ? endpointWidth : Math.min(230, step - 28)
        nodes.push({ key: key(i), kind: end ? 'focus' : 'doc', uri: u, title: title(u),
          label: fitText(title(u), boxWidth - 28, LABEL_PX + 1), x, y: row, boxWidth,
          r: end ? 9 : 6, lx: x, ly: row + 4, anchor: 'middle' })
      }
      if (i > 0) {
        const px = M + (i - 1) * step
        const verb = r.verbs[i - 1] as string
        captions.push({ key: `cap:r${ri}:${i}`, text: fitText(describeHop(verb), maxW, CAPTION_PX, true), x: (px + x) / 2, y: joined ? y - 45 : step > 330 ? y + 5 : y - 38, anchor: 'middle' })
        const kind = (EDGE_ORDER.find((e) => verb.includes(e)) ?? 'related') as EdgeKindValue
        const left = key(i - 1)
        const right = key(i)
        const reverse = verb.startsWith('←')
        viewEdges.push({ key: `e:r${ri}:${i}`, kind, d: '', from: reverse ? right : left, to: reverse ? left : right })
      }
    })
  })
  const ref = (u: string): Ref => ({ uri: u, title: title(u) })
  return finish({
    mode: 'path',
    svgViewBox: { w: W, h: Math.max(200, 80 + routes.length * BAND) },
    nodes,
    edges: viewEdges,
    captions,
    overflow: [],
    warnings: [],
    empty: routes.length === 0 ? `No route within ${PATH_MAX_LEN} links between these documents.` : null,
    listModel: { kind: 'path', from: ref(from.uri), to: ref(to.uri), routes: routes.map((r) => ({ steps: r.nodes.map(ref), verbs: r.verbs })) },
  })
}

// ---- Overview ----

export type OverviewGroup = 'pods' | 'types' | 'collection-type'
export const OVERVIEW_MAX_GROUPS = 24

// Keep neighbouring type groups together when their links fit in the gaps.
// Longer links or coincident captions need the two-column routing lanes.
function compactOverview(keys: string[], matrix: number[][]) {
  if (keys.length < 5 || keys.length > 6) return null
  const order = keys.map((key, index) => ({ index, pod: key.split('/')[0]! }))
    .sort((a, b) => a.pod.localeCompare(b.pod))
  const positions = new Map<number, { x: number; y: number }>()
  order.forEach(({ index }, slot) => {
    const column = Math.floor(slot / 2)
    const { index: first } = order[column * 2]!
    const second = order[column * 2 + 1]?.index
    const reverse = second !== undefined && matrix[second]![first]! > 0
    const row = second === undefined ? .5 : reverse ? 1 - slot % 2 : slot % 2
    positions.set(index, { x: 180 + column * 420, y: 110 + row * 166 + (column === 1 ? 83 : 0) })
  })
  const captions = new Set<string>()
  for (const [i, row] of matrix.entries()) for (const [j, count] of row.entries()) {
    if (!count || i === j) continue
    const a = positions.get(i)!
    const b = positions.get(j)!
    const midpoint = `${a.x + b.x}/${a.y + b.y}`
    if (Math.abs(a.x - b.x) > 420 || captions.has(midpoint)) return null
    captions.add(midpoint)
  }
  return positions
}

export function overviewView({ nodes, edges, group, labelOf = (k) => k, source, narrow }: {
  nodes: readonly GNode[]
  edges: readonly GEdge[]
  group: OverviewGroup
  labelOf?: (key: string) => string
  source?: string
  narrow?: boolean
}): GraphViewModel {
  const keyOf = (n: GNode) => {
    const pod = n.pod ?? 'unknown'
    if (group === 'pods') return pod
    const type = n.doc_type ?? 'unknown'
    return group === 'types' ? type : `${pod}/${type}`
  }
  const members = new Map<string, string[]>()
  for (const n of nodes) {
    const k = keyOf(n)
    const m = members.get(k) ?? []
    m.push(n.uri)
    members.set(k, m)
  }
  let keys = [...members.keys()].sort((a, b) => (members.get(b)?.length ?? 0) - (members.get(a)?.length ?? 0) || a.localeCompare(b))
  if (keys.length > OVERVIEW_MAX_GROUPS) {
    const other = keys.slice(OVERVIEW_MAX_GROUPS - 1).flatMap((k) => members.get(k) ?? [])
    keys = [...keys.slice(0, OVERVIEW_MAX_GROUPS - 1), '(other)']
    members.set('(other)', other)
  }
  const slot = new Map<string, number>()
  keys.forEach((k, i) => {
    for (const u of members.get(k) ?? []) slot.set(u, i)
  })
  const matrix = keys.map(() => keys.map(() => 0))
  for (const e of edges) {
    const a = slot.get(e.src_uri)
    const b = slot.get(e.dst_uri)
    const row = a === undefined ? undefined : matrix[a]
    if (!row || b === undefined || e.src_uri === e.dst_uri) continue
    row[b] = (row[b] ?? 0) + 1
  }
  const counts = keys.map((k) => members.get(k)?.length ?? 0)
  const height = Math.max(400, Math.ceil(keys.length / 2) * 150)
  const label = (k: string) => {
    if (k === '(other)') return 'Other'
    if (group === 'types') return k
    if (group === 'pods') return labelOf(k)
    const split = k.indexOf('/')
    return labelOf(k.slice(0, split)) + ' ' + k.slice(split + 1)
  }
  const positions = group === 'collection-type' ? compactOverview(keys, matrix) : null
  const viewNodes: ViewNode[] = keys.map((k, i) => {
    const position = positions?.get(i)
    const x = position?.x ?? (i % 2 ? 900 : 300)
    const y = position?.y ?? height * (Math.floor(i / 2) + .5) / Math.ceil((keys.length - i % 2) / 2)
    const count = counts[i] as number
    return { key: `g:${k}`, kind: 'group', uri: null, title: `${label(k)}: ${count.toLocaleString('en-US')} documents`, label: fitText(label(k), 258, LABEL_PX), x, y, r: 0, lx: x, ly: y + 4, anchor: 'middle', members: members.get(k) ?? [], count }
  })
  const pairs: { i: number; j: number; w: number }[] = []
  for (let i = 0; i < keys.length; i++) for (let j = 0; j < keys.length; j++) {
    if (i === j) continue
    const w = matrix[i]![j]!
    if (w > 0) pairs.push({ i, j, w })
  }
  const groups = keys.map((key, i) => ({ key, label: label(key), count: counts[i]! }))
  if (group === 'collection-type' && ((keys.length > 6 && pairs.length > keys.length) || (narrow && pairs.length > 0))) {
    const origin = source && keys.includes(source) ? keys.indexOf(source) : pairs[0]!.i
    const outgoing = pairs.filter(pair => pair.i === origin).sort((a, b) => b.w - a.w)
    const rows = Math.ceil(outgoing.length / 2)
    const h = narrow ? 104 + outgoing.length * 82 : Math.max(320, 44 + rows * 84)
    const place = (index: number, x: number, y: number): ViewNode => ({
      ...viewNodes[index]!, x, y, lx: x, ly: y + 4,
      label: fitText(label(keys[index]!), narrow ? 184 : 244, LABEL_PX),
    })
    const root = narrow ? place(origin, 184, 48) : place(origin, W / 2, h / 2)
    const targets = outgoing.map(({ j }, slot) => narrow
      ? place(j, 246, 134 + slot * 82)
      : place(j, slot % 2 ? 1030 : 170, h / 2 + (Math.floor(slot / 2) - (rows - 1) / 2) * 84))
    const captions: Caption[] = []
    const links = outgoing.map(({ j, w }, slot): ViewEdge => {
      const target = targets[slot]!
      const start = nodeBox(root, 'overview')
      const end = nodeBox(target, 'overview')
      const left = target.x < root.x
      const sx = left ? start.x : start.x + start.width
      const tx = left ? end.x + end.width + 4 : end.x - 4
      const x = narrow ? 76 : left ? 390 : 810
      const key = 'pair:' + origin + ':' + j
      const text = w.toLocaleString() + (w === 1 ? ' link' : ' links')
      captions.push({ key, text, x, y: target.y + 5, anchor: 'middle' })
      return {
        key, kind: 'aggregate', from: root.key, to: target.key,
        crossCollection: keys[origin]!.split('/')[0] !== keys[j]!.split('/')[0],
        sentence: root.title + ' has ' + text + ' to ' + target.title + '.',
        d: narrow ? `M${start.x},${root.y} H16 V${target.y} H${tx}`
          : `M${sx},${root.y} L${left ? 442 : 758},${target.y} H${tx}`,
      }
    })
    return finish({
      mode: 'overview', svgViewBox: { w: narrow ? 368 : W, h },
      nodes: [root, ...targets], edges: links, captions, overflow: [], warnings: [],
      empty: links.length ? null : 'No links to other groups.',
      listModel: { kind: 'overview', group, groups, matrix, source: keys[origin]! },
    })
  }
  const captions: Caption[] = []
  const viewEdges: ViewEdge[] = pairs.map(({ i, j, w }) => {
    const a = viewNodes[i] as ViewNode
    const b = viewNodes[j] as ViewNode
    const sameSide = a.x === b.x
    const x = positions ? (a.x + b.x) / 2 : sameSide ? (a.x === 300 ? 96 : 1104) : 500 + (i % 3) * 100
    const entersLeft = sameSide ? a.x === 300 : a.x < b.x
    const start = nodeBox(a, 'overview')
    const end = nodeBox(b, 'overview')
    const exitsLeft = sameSide ? a.x === 300 : a.x > b.x
    const sx = exitsLeft ? start.x : start.x + start.width
    const tx = entersLeft ? end.x - 4 : end.x + end.width + 4
    // Give incoming arrows separate landing points on each side, in source row order.
    const rows = Math.ceil((keys.length - i % 2) / 2)
    const dy = rows === 1 ? 0 : 42 * (Math.floor(i / 2) / (rows - 1) - .5)
    let y = positions ? (a.y + b.y) / 2 : dy + (sameSide ? (a.y + b.y) / 2 : a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x))
    while (captions.some(c => c.x === x && Math.abs(c.y - (y + 5)) < 28)) y += 28
    const key = `pair:${i}:${j}`
    captions.push({ key, text: `${w.toLocaleString()} ${w === 1 ? 'link' : 'links'}`, x, y: y + 5, anchor: 'middle' })
    const crossCollection = group === 'pods' || (group === 'collection-type' &&
      keys[i]!.split('/')[0] !== keys[j]!.split('/')[0])
    const d = positions && sameSide
      ? `M${a.x},${start.y + start.height} V${end.y - 4}`
      : `M${sx},${a.y} L${x},${y} L${tx + (entersLeft ? -20 : 20)},${b.y + dy} H${tx}`
    return { key, kind: 'aggregate', crossCollection, sentence: `${label(keys[i]!)} has ${w} ${w === 1 ? 'link' : 'links'} to ${label(keys[j]!)}.`, d, from: a.key, to: b.key }
  })
  return finish({
    mode: 'overview',
    svgViewBox: { w: W, h: Math.max(height, ...captions.map(c => c.y + 24)) },
    nodes: viewNodes,
    edges: viewEdges,
    captions,
    overflow: [],
    warnings: [],
    empty: keys.length === 0 ? 'No documents to group.' : null,
    listModel: { kind: 'overview', group, groups, matrix },
  })
}

// ---- Cluster map labels (canvas) ----

export interface LabelCandidate {
  key: number
  /** Screen position of the label's centre and baseline. */
  x: number
  y: number
  text: string
  px: number
  priority: number
  subtitle?: string
  /** Selected or hovered: near a canvas edge the label is slid inside the canvas instead of dropped. */
  pin?: boolean
}

export interface PlacedLabel extends LabelCandidate {
  box: Box
}

/**
 * Greedy label placement for the cluster map: highest priority first, a label is drawn only when
 * its padded box clears every label already placed and the viewport. `measure` lets the canvas use
 * its real text metrics; the estimator is the default.
 */
export function placeCanvasLabels(candidates: readonly LabelCandidate[], opts: { width: number; height: number; pad?: number; measure?: (text: string, px: number) => number }): PlacedLabel[] {
  const pad = opts.pad ?? 3
  const measure = opts.measure ?? ((t: string, px: number) => tw(t, px))
  const CELL = 64
  const grid = new Map<string, Box[]>()
  const cells = (b: Box) => {
    const out: string[] = []
    for (let cx = Math.floor((b.x - pad) / CELL); cx <= Math.floor((b.x + b.w + pad) / CELL); cx++) for (let cy = Math.floor((b.y - pad) / CELL); cy <= Math.floor((b.y + b.h + pad) / CELL); cy++) out.push(`${cx},${cy}`)
    return out
  }
  const placed: PlacedLabel[] = []
  const sorted = [...candidates].sort((a, b) => b.priority - a.priority || a.key - b.key)
  for (const c of sorted) {
    const w = Math.max(measure(c.text, c.px), c.subtitle ? measure(c.subtitle, 11) : 0) + (c.subtitle ? 24 : 10)
    const box: Box = { id: String(c.key), x: c.x - w / 2, y: c.y - c.px - (c.subtitle ? 8 : 2), w, h: c.px + (c.subtitle ? 32 : 6) }
    let dx = 0
    let dy = 0
    if (c.pin && box.w <= opts.width - 2 * pad && box.h <= opts.height - 2 * pad) {
      dx = Math.min(Math.max(box.x, pad), opts.width - pad - box.w) - box.x
      dy = Math.min(Math.max(box.y, pad), opts.height - pad - box.h) - box.y
      box.x += dx
      box.y += dy
    }
    if (box.x < 0 || box.y < 0 || box.x + box.w > opts.width || box.y + box.h > opts.height) continue
    const keys = cells(box)
    if (keys.some((k) => grid.get(k)?.some((o) => boxesOverlap(o, box, pad)))) continue
    for (const k of keys) {
      const list = grid.get(k)
      if (list) list.push(box)
      else grid.set(k, [box])
    }
    placed.push({ ...c, x: c.x + dx, y: c.y + dy, box })
  }
  return placed
}

// ---- Highlight sets (`?set=`) ----

export type HighlightSet = { source: 'queue'; queue: string } | { source: 'library'; filters: Record<string, string> }

/** `queue:zombie-active` or `library:pod=archway&type=policy` (`filter:` is accepted for `library:`). */
export function parseSet(raw: string | null | undefined): HighlightSet | null {
  if (!raw) return null
  const at = raw.indexOf(':')
  if (at < 0) return null
  const kind = raw.slice(0, at)
  const rest = raw.slice(at + 1)
  if (kind === 'queue' && rest) return { source: 'queue', queue: rest }
  if (kind === 'library' || kind === 'filter') {
    const filters = Object.fromEntries([...new URLSearchParams(rest)].filter(([k, v]) => ['pod', 'lane', 'type', 'lifecycle', 'folder'].includes(k) && v))
    return { source: 'library', filters }
  }
  return null
}

export function formatSet(set: HighlightSet): string {
  if (set.source === 'queue') return `queue:${set.queue}`
  const params = new URLSearchParams(Object.entries(set.filters).filter(([, v]) => v))
  return `library:${params.toString()}`
}

/** The Graph link a Health queue or Library filter hands off to, pod scope kept. */
export function graphSetHref(set: HighlightSet, opts: { mode?: GraphMode; pod?: string | null } = {}): string {
  const q = new URLSearchParams({ mode: opts.mode ?? 'overview', set: formatSet(set) })
  if (opts.pod) q.set('pod', opts.pod)
  return `/graph?${q.toString()}`
}

/** Keep document links and their directions when the columns need to stack. */
export function phoneGraph(model: GraphViewModel): GraphViewModel {
  if (model.mode === 'overview') return model
  const captions: Caption[] = []
  const nodes = model.nodes.map((node, i) => {
    const y = 64 + i * 106
    const label = fitText(node.label, 196, LABEL_PX + 1)
    const caption = model.mode === 'impact' ? model.captions.find(c => c.x === node.x)
      : model.mode === 'neighbourhood' ? model.captions.find(c => c.key === 'cap:' + node.key)
      : model.mode === 'lineage' ? model.captions[i - 1]
      : model.captions[i]
    if (caption) captions.push({ ...caption, key: node.key + ':caption', anchor: 'middle', x: 202, y: y - 42 })
    return { ...node, label, boxWidth: 306, x: 204, lx: 204, y, ly: y + 4, anchor: 'middle' as const }
  })
  const positions = new Map(nodes.map(n => [n.key, n]))
  const edges = model.edges.map((edge, i) => {
    const a = positions.get(edge.from)!
    const b = positions.get(edge.to)!
    const left = nodeBox(a, model.mode).x
    const right = nodeBox(b, model.mode).x - 4
    const track = 8 + (i % 8) * 4
    return { ...edge, d: `M${left},${a.y} H${track} V${b.y} H${right}` }
  })
  return { ...model, nodes, edges, captions, boxes: collectBoxes(nodes, captions), svgViewBox: { w: 374, h: 106 * nodes.length + 10 } }
}
