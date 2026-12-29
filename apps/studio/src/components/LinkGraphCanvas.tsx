'use client'

import { useEffect, useRef, type RefObject } from 'react'
import {
  arrangeFocused,
  collectionGroups,
  EDGE_STYLE,
  SETTLE_THRESHOLD,
  degree,
  fitTransform,
  nodeRadius,
  reheat,
  seedLayout,
  settleLayout,
  stepLayout,
  zoomAt,
  type Layout,
  type ViewTransform,
} from '../kb/graph.ts'
import type { KbVaultGraphEdge, KbVaultGraphNode } from '../kb/gaps.ts'
import { placeCanvasLabels, type LabelCandidate, type PlacedLabel } from '../kb/graph-views.ts'

export interface GraphCanvasApi {
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
}

export interface GraphFocus {
  uri: string | null
  /** Bumped to re-apply the same focus. */
  nonce: number
}

export interface LinkGraphCanvasProps {
  nodes: readonly KbVaultGraphNode[]
  edges: readonly KbVaultGraphEdge[]
  /** Pod slug -> CSS custom property holding its color. */
  collection: string | null
  label: (slug: string) => string
  focusedUri?: string | undefined
  selected: string | null
  /** Nodes to emphasise; everything else dims. Null emphasises nothing. */
  highlight: ReadonlySet<string> | null
  orphans: ReadonlySet<string>
  highlightOrphans: boolean
  hubs: ReadonlySet<string>
  focus: GraphFocus
  onSelect: (uri: string | null) => void
  onOpen: (uri: string) => void
  apiRef?: RefObject<GraphCanvasApi | null>
}

type Follow = { mode: 'all' } | { mode: 'nodes'; ids: number[] } | null

const ZOOM_STEP = 1.3
const LABEL_LIMIT = 250

export function LinkGraphCanvas(props: LinkGraphCanvasProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const propsRef = useRef(props)
  const layoutRef = useRef<Layout | null>(null)
  const nodeIndexRef = useRef<readonly KbVaultGraphNode[]>([])
  const viewRef = useRef<ViewTransform>({ scale: 1, tx: 0, ty: 0 })
  const sizeRef = useRef({ w: 0, h: 0 })
  const followRef = useRef<Follow>({ mode: 'all' })
  const hoverRef = useRef(-1)
  const rafRef = useRef(0)
  const drawQueuedRef = useRef(0)
  const actionsRef = useRef<{ draw: () => void; paint: () => void; kick: () => void; applyFollow: () => void } | null>(null)

  useEffect(() => {
    propsRef.current = props
    actionsRef.current?.draw()
  })

  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const screenRadius = (i: number) => {
      const n = nodeIndexRef.current[i]
      const s = viewRef.current.scale
      return nodeRadius(n ? degree(n) : 0) * Math.max(0.55, Math.min(1.6, Math.sqrt(s)))
    }

    const applyFollow = () => {
      const L = layoutRef.current
      const f = followRef.current
      const { w, h } = sizeRef.current
      if (!L || !f || w === 0) return
      const focus = propsRef.current.focusedUri
      if (focus && L.index.has(focus)) arrangeFocused(L, focus, w < 520)
      viewRef.current = f.mode === 'all' ? fitTransform(L, w, h) : fitTransform(L, w, h, f.ids, 64, 2.2)
    }

    let focusedLabels: PlacedLabel[] = []
    const draw = () => {
      const L = layoutRef.current
      const { w, h } = sizeRef.current
      const dpr = window.devicePixelRatio || 1
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      if (!L || w === 0) return
      const p = propsRef.current
      const css = getComputedStyle(canvas)
      const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
      const fg = token('--ds-foreground', 'CanvasText')
      const edgeColor = token('--ds-line-strong', 'GrayText')
      const danger = token('--ds-danger', 'red')
      const labelBg = token('--ds-card', 'Canvas')
      const font = css.fontFamily || 'sans-serif'
      const { scale: s, tx, ty } = viewRef.current
      const nodes = nodeIndexRef.current
      const hl = p.highlight
      const selected = p.selected ? (L.index.get(p.selected) ?? -1) : -1
      const isLit = (i: number) => (!p.collection || nodes[i]?.pod === p.collection) && (!hl || hl.has(L.uris[i] as string))

      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * tx, dpr * ty)
      ctx.lineCap = 'round'
      const edgeKinds = Object.keys(EDGE_STYLE) as (keyof typeof EDGE_STYLE)[]
      const edges = p.edges
      for (const lit of [false, true]) {
        for (const kind of edgeKinds) {
          const style = EDGE_STYLE[kind]
          ctx.setLineDash(style.dash.map((d) => d / s))
          ctx.lineWidth = (lit && hl ? style.width + 0.6 : style.width) / s
          ctx.strokeStyle = lit && hl ? fg : edgeColor
          ctx.fillStyle = ctx.strokeStyle
          ctx.globalAlpha = hl ? (lit ? 0.95 : 0.1) : style.alpha * 0.75
          ctx.beginPath()
          const heads: number[] = []
          for (const e of edges) {
            if (e.kind !== kind) continue
            const a = L.index.get(e.src_uri)
            const b = L.index.get(e.dst_uri)
            if (a === undefined || b === undefined || a === b) continue
            if ((isLit(a) && isLit(b)) !== lit) continue
            const x1 = L.x[a] as number
            const y1 = L.y[a] as number
            const x2 = L.x[b] as number
            const y2 = L.y[b] as number
            const d = Math.hypot(x2 - x1, y2 - y1) || 1
            const ux = (x2 - x1) / d
            const uy = (y2 - y1) / d
            const tip = (p.focusedUri ? Math.min(88 / Math.abs(ux), 25 / Math.abs(uy), d * s / 2) : screenRadius(b) + 1.5) / s
            const ex = x2 - ux * tip
            const ey = y2 - uy * tip
            ctx.moveTo(x1, y1)
            ctx.lineTo(ex, ey)
            heads.push(ex, ey, ux, uy)
          }
          ctx.stroke()
          ctx.setLineDash([])
          const len = (kind === 'related' ? 4.5 : 6) / s
          ctx.beginPath()
          for (let k = 0; k < heads.length; k += 4) {
            const [ex, ey, ux, uy] = heads.slice(k, k + 4) as [number, number, number, number]
            ctx.moveTo(ex, ey)
            ctx.lineTo(ex - ux * len - uy * len * 0.5, ey - uy * len + ux * len * 0.5)
            ctx.lineTo(ex - ux * len + uy * len * 0.5, ey - uy * len - ux * len * 0.5)
            ctx.closePath()
          }
          ctx.fill()
        }
      }

      for (let i = 0; i < L.uris.length; i++) {
        const n = nodes[i]
        if (!n) continue
        const lit = isLit(i)
        const r = screenRadius(i) / s
        ctx.globalAlpha = lit ? 1 : 0.18
        ctx.beginPath()
        const box = (radius: number) => ctx.rect((L.x[i] as number) - radius, (L.y[i] as number) - radius, 2 * radius, 2 * radius)
        box(r)
        ctx.fillStyle = labelBg
        ctx.fill()
        ctx.lineWidth = 1.25 / s
        ctx.strokeStyle = edgeColor
        ctx.stroke()
        if (p.highlightOrphans && p.orphans.has(n.uri)) {
          ctx.globalAlpha = 1
          ctx.beginPath()
          box(r + 3 / s)
          ctx.lineWidth = 2 / s
          ctx.strokeStyle = danger
          ctx.stroke()
        }
        if (i === selected || i === hoverRef.current) {
          ctx.globalAlpha = 1
          ctx.beginPath()
          box(r + 2.5 / s)
          ctx.lineWidth = 2.25 / s
          ctx.strokeStyle = fg
          ctx.stroke()
        }
      }

      ctx.globalAlpha = 1
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const labelled = new Set<number>()
      for (const u of p.hubs) {
        const i = L.index.get(u)
        if (i !== undefined && isLit(i)) labelled.add(i)
      }
      if (hl && hl.size <= 40)
        for (const u of hl) {
          const i = L.index.get(u)
          if (i !== undefined) labelled.add(i)
        }
      if (p.focusedUri || s >= 1.4) {
        for (let i = 0; i < L.uris.length && labelled.size < LABEL_LIMIT; i++) {
          const sx = (L.x[i] as number) * s + tx
          const sy = (L.y[i] as number) * s + ty
          if (sx > 0 && sx < w && sy > 0 && sy < h && isLit(i)) labelled.add(i)
        }
      }
      if (selected >= 0) labelled.add(selected)
      if (hoverRef.current >= 0) labelled.add(hoverRef.current)
      // Selected, then hovered, then hubs, then degree: a label is drawn only where it clears the
      // ones already placed, so labels never overlap at any zoom.
      const hubIdx = new Set([...p.hubs].map((u) => L.index.get(u)).filter((i): i is number => i !== undefined))
      const fontFor = (px: number) => `400 ${px}px ${font}`
      const candidates: LabelCandidate[] = []
      const groups = p.focusedUri ? [] : collectionGroups(nodes, p.label, p.collection)
      groups.forEach(({ name, indices }, j) => {
        const mean = (coords: Float64Array | Float32Array | number[]) => indices.reduce((sum, i) => sum + (coords[i] ?? 0), 0) / indices.length
        candidates.push({ key: -1 - j, x: mean(L.x) * s + tx, y: mean(L.y) * s + ty, text: name, px: 14, priority: 2.5e9, pin: true })
      })
      for (const i of labelled) {
        const n = nodes[i]
        if (!n) continue
        const strong = i === selected || i === hoverRef.current
        const px = strong || p.focusedUri ? 13 : 11.5
        candidates.push({
          key: i,
          x: (L.x[i] as number) * s + tx,
          y: (L.y[i] as number) * s + ty - (p.focusedUri ? 2 : screenRadius(i) + 6),
          subtitle: [n.pod && p.label(n.pod), n.lane === 'law' ? 'Rule' : 'Evidence'].filter(Boolean).join(' · '),
          text: n.title.length > 42 ? `${n.title.slice(0, 41)}…` : n.title,
          px,
          priority: (i === selected ? 4e9 : i === hoverRef.current ? 3e9 : hubIdx.has(i) ? 2e9 : 0) + degree(n),
          pin: strong || (!!p.focusedUri && !!followRef.current),
        })
      }
      const placed = placeCanvasLabels(candidates, {
        width: w,
        height: h,
        measure: (text, px) => {
          ctx.font = fontFor(px)
          return ctx.measureText(text).width
        },
      })
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      for (const l of placed) {
        ctx.font = fontFor(l.px)
        ctx.globalAlpha = 1
        ctx.fillStyle = labelBg
        ctx.beginPath()
        ctx.roundRect(l.box.x, l.box.y, l.box.w, l.box.h, 5)
        ctx.fill()
        ctx.globalAlpha = (l.key < 0 ? groups[-1 - l.key]?.dimmed : !isLit(l.key)) ? 0.4 : 1
        ctx.strokeStyle = l.key === selected || l.key === hoverRef.current ? fg : edgeColor
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = fg
        ctx.fillText(l.text, l.box.x + (l.subtitle ? 12 : 5), l.y)
        if (l.subtitle) {
          ctx.font = fontFor(11)
          ctx.fillStyle = token('--ds-muted', fg)
          ctx.fillText(l.subtitle, l.box.x + 12, l.y + 14)
        }
      }
      focusedLabels = p.focusedUri ? placed : []
      canvas.dataset.labels = String(placed.length)
    }

    const requestDraw = () => {
      if (rafRef.current || drawQueuedRef.current) return
      drawQueuedRef.current = requestAnimationFrame(() => {
        drawQueuedRef.current = 0
        draw()
      })
    }

    const tick = () => {
      const L = layoutRef.current
      if (!L) {
        rafRef.current = 0
        return
      }
      let energy = 0
      for (let k = 0; k < 2; k++) energy = stepLayout(L)
      applyFollow()
      draw()
      if (L.pinned < 0 && (energy < SETTLE_THRESHOLD || L.alpha < 0.002)) {
        rafRef.current = 0
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    }

    const kick = () => {
      const L = layoutRef.current
      if (!L) return
      if (reducedMotion()) {
        settleLayout(L)
        applyFollow()
        requestDraw()
        return
      }
      if (!rafRef.current) rafRef.current = requestAnimationFrame(tick)
    }

    actionsRef.current = { draw: requestDraw, kick, applyFollow, paint: draw }

    const resize = () => {
      const rect = wrap.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      if (sizeRef.current.w === rect.width && sizeRef.current.h === rect.height &&
          canvas.width === Math.round(rect.width * dpr) && canvas.height === Math.round(rect.height * dpr)) return
      sizeRef.current = { w: rect.width, h: rect.height }
      canvas.width = Math.max(1, Math.round(rect.width * dpr))
      canvas.height = Math.max(1, Math.round(rect.height * dpr))
      applyFollow()
      draw()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(wrap)
    resize()

    const theme = new MutationObserver(requestDraw)
    theme.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['data-ds-mode', 'data-ds-theme'] })
    const scheme = window.matchMedia('(prefers-color-scheme: dark)')
    scheme.addEventListener('change', requestDraw)

    const toWorld = (e: { clientX: number; clientY: number }) => {
      const rect = canvas.getBoundingClientRect()
      const sx = e.clientX - rect.left
      const sy = e.clientY - rect.top
      const { scale, tx, ty } = viewRef.current
      return { sx, sy, wx: (sx - tx) / scale, wy: (sy - ty) / scale }
    }
    const nodeAt = (wx: number, wy: number) => {
      const L = layoutRef.current
      if (!L) return -1
      const s = viewRef.current.scale
      const x = wx * s + viewRef.current.tx
      const y = wy * s + viewRef.current.ty
      const hit = focusedLabels.find(({ box }) => x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h)
      if (hit) return hit.key
      let best = -1
      let bestD = Infinity
      for (let i = 0; i < L.uris.length; i++) {
        const d = Math.hypot((L.x[i] as number) - wx, (L.y[i] as number) - wy)
        const reach = (screenRadius(i) + 4) / s
        if (d <= reach && d < bestD) {
          best = i
          bestD = d
        }
      }
      return best
    }

    let drag: { mode: 'node' | 'pan'; id: number; x0: number; y0: number; tx0: number; ty0: number; moved: boolean; pointer: number } | null = null

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      const { sx, sy, wx, wy } = toWorld(e)
      const id = nodeAt(wx, wy)
      canvas.setPointerCapture(e.pointerId)
      drag = { mode: id >= 0 ? 'node' : 'pan', id, x0: sx, y0: sy, tx0: viewRef.current.tx, ty0: viewRef.current.ty, moved: false, pointer: e.pointerId }
    }
    const onMove = (e: PointerEvent) => {
      const { sx, sy, wx, wy } = toWorld(e)
      if (drag && drag.pointer === e.pointerId) {
        if (!drag.moved && Math.hypot(sx - drag.x0, sy - drag.y0) < 4) return
        drag.moved = true
        followRef.current = null
        const L = layoutRef.current
        if (drag.mode === 'node' && L) {
          L.pinned = drag.id
          L.x[drag.id] = wx
          L.y[drag.id] = wy
          reheat(L, 0.25)
          kick()
          requestDraw()
        } else {
          viewRef.current = { ...viewRef.current, tx: drag.tx0 + sx - drag.x0, ty: drag.ty0 + sy - drag.y0 }
          requestDraw()
        }
        return
      }
      const id = nodeAt(wx, wy)
      if (id !== hoverRef.current) {
        hoverRef.current = id
        canvas.style.cursor = id >= 0 ? 'pointer' : 'grab'
        requestDraw()
      }
    }
    const onUp = (e: PointerEvent) => {
      if (!drag || drag.pointer !== e.pointerId) return
      const L = layoutRef.current
      if (L) L.pinned = -1
      if (!drag.moved) propsRef.current.onSelect(drag.id >= 0 ? (L?.uris[drag.id] ?? null) : null)
      drag = null
    }
    const onLeave = () => {
      if (hoverRef.current >= 0) {
        hoverRef.current = -1
        requestDraw()
      }
    }
    const onDouble = (e: MouseEvent) => {
      const { wx, wy } = toWorld(e)
      const id = nodeAt(wx, wy)
      const uri = id >= 0 ? layoutRef.current?.uris[id] : undefined
      if (uri) propsRef.current.onOpen(uri)
    }
    const zoomBy = (factor: number, sx = sizeRef.current.w / 2, sy = sizeRef.current.h / 2) => {
      followRef.current = null
      viewRef.current = zoomAt(viewRef.current, factor, sx, sy)
      requestDraw()
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const { sx, sy } = toWorld(e)
      zoomBy(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), sx, sy)
    }
    const fit = () => {
      followRef.current = { mode: 'all' }
      applyFollow()
      requestDraw()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '+' || e.key === '=') zoomBy(ZOOM_STEP)
      else if (e.key === '-' || e.key === '_') zoomBy(1 / ZOOM_STEP)
      else if (e.key === '0') fit()
      else if (e.key === 'Escape') propsRef.current.onSelect(null)
      else return
      e.preventDefault()
    }

    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
    canvas.addEventListener('pointerleave', onLeave)
    canvas.addEventListener('dblclick', onDouble)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('keydown', onKey)
    const api = propsRef.current.apiRef
    if (api) api.current = { zoomIn: () => zoomBy(ZOOM_STEP), zoomOut: () => zoomBy(1 / ZOOM_STEP), fit }

    return () => {
      ro.disconnect()
      theme.disconnect()
      scheme.removeEventListener('change', requestDraw)
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      canvas.removeEventListener('pointerleave', onLeave)
      canvas.removeEventListener('dblclick', onDouble)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('keydown', onKey)
      cancelAnimationFrame(rafRef.current)
      cancelAnimationFrame(drawQueuedRef.current)
      rafRef.current = 0
      drawQueuedRef.current = 0
      actionsRef.current = null
      if (api) api.current = null
    }
  }, [])

  const { nodes, edges, focusedUri } = props
  useEffect(() => {
    const prev = layoutRef.current
    const next = seedLayout(nodes, edges, focusedUri)
    let kept = 0
    if (prev && !focusedUri) {
      for (let i = 0; i < next.uris.length; i++) {
        const j = prev.index.get(next.uris[i] as string)
        if (j === undefined) continue
        next.x[i] = prev.x[j] as number
        next.y[i] = prev.y[j] as number
        kept++
      }
      if (kept > next.uris.length * 0.6) next.alpha = 0.35
    }
    if (!focusedUri && followRef.current?.mode === 'nodes') followRef.current = { mode: 'all' }
    layoutRef.current = next
    nodeIndexRef.current = nodes
    hoverRef.current = -1
    actionsRef.current?.applyFollow()
    // Paint the seeded positions before the first simulation frame.
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) actionsRef.current?.paint()
    if (focusedUri) actionsRef.current?.draw()
    else actionsRef.current?.kick()
  }, [nodes, edges, focusedUri])

  const { focus } = props
  useEffect(() => {
    const L = layoutRef.current
    if (!L || !focus.uri || focus.uri !== propsRef.current.selected) return
    const center = L.index.get(focus.uri)
    if (center === undefined) return
    const ids = [center]
    for (const e of propsRef.current.edges) {
      if (e.src_uri === focus.uri) ids.push(L.index.get(e.dst_uri) ?? -1)
      else if (e.dst_uri === focus.uri) ids.push(L.index.get(e.src_uri) ?? -1)
    }
    followRef.current = { mode: 'nodes', ids: ids.filter((i) => i >= 0) }
    actionsRef.current?.applyFollow()
    actionsRef.current?.draw()
  }, [focus, nodes])

  return (
    <div ref={wrapRef} className="ks-graph__canvas-wrap" data-focused={!!focusedUri}>
      <canvas
        ref={canvasRef}
        className="ks-graph__canvas"
        tabIndex={0}
        role="img"
        aria-label={`Link graph of ${nodes.length.toLocaleString()} documents and ${edges.length.toLocaleString()} links. Drag to pan, scroll or press plus and minus to zoom, click a node to inspect it.`}
        data-testid="graph-canvas"
      />
    </div>
  )
}
