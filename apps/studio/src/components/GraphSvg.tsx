'use client'

import { useId, type KeyboardEvent } from 'react'
import { EDGE_STYLE } from '../kb/graph.ts'
import { nodeBox, CAPTION_PX, LABEL_PX, type GhostReason, type GraphViewModel, type ViewNode } from '../kb/graph-views.ts'
import { useStudioAnchor } from '../kb/navigation.tsx'

export const GHOST_LABEL: Record<GhostReason, string> = {
  unresolved: 'Unresolved',
  dangling: 'Missing',
  hidden: 'Hidden by your lens',
  not_loaded: 'Not loaded (quarantined)',
}

export interface GraphSvgProps {
  model: GraphViewModel
  /** Where a node links: usually the graph refocused on it. Null leaves it unlinked. */
  hrefFor: (node: ViewNode) => string | null
  kindOf?: (uri: string) => string | undefined
  /** True for nodes outside the active highlight set. */
  dimmed?: (node: ViewNode) => boolean
  onExpand?: (sector: string) => void
  /** The focus node toggles the inspector instead of linking to itself. */
  onFocusNode?: () => void
}

const activate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  fn()
}

/**
 * One question-shaped graph as SVG. Documents are real links (`<a>` through the Studio anchor, so
 * an embedding host routes them), overflow markers are buttons, and ghosts are labelled images.
 */
export function GraphSvg({ model, hrefFor, kindOf, dimmed = () => false, onExpand, onFocusNode }: GraphSvgProps) {
  const arrow = useId()
  const anchor = useStudioAnchor()
  const dim = new Map(model.nodes.map((n) => [n.key, dimmed(n)]))
  const body = (n: ViewNode) => {
    const subtitle = n.subtitle ?? (n.kind === 'group' ? `${n.count?.toLocaleString()} documents` : n.uri ? kindOf?.(n.uri) : undefined)
    const box = nodeBox(n, model.mode)
    const { x } = box
    return <>
      <rect className="ks-gsvg__box" rx={8} {...box} />
      <text className={`ks-gsvg__label ks-gsvg__label--${n.kind}`} x={x + 14} y={n.y + (subtitle ? -3 : 5)} fontSize={LABEL_PX} data-graph-label="">
        {n.label}
      </text>
      {subtitle && <text className="ks-gsvg__caption" x={x + 14} y={n.y + 17} fontSize={CAPTION_PX}>{subtitle}</text>}
    </>
  }

  const node = (n: ViewNode) => {
    const common = { className: 'ks-gsvg__node', 'data-kind': n.kind, 'data-dim': dim.get(n.key) ? 'true' : undefined, 'data-testid': 'graph-node' } as const
    if (n.kind === 'more' && n.expand && onExpand) {
      const sector = n.expand
      return (
        <g key={n.key} {...common} role="button" tabIndex={0} aria-label={`Show ${n.title}`} onClick={() => onExpand(sector)} onKeyDown={activate(() => onExpand(sector))}>
          {body(n)}
        </g>
      )
    }
    if (n.kind === 'focus' && onFocusNode) {
      return (
        <g key={n.key} {...common} role="button" tabIndex={0} aria-label={`${n.title}: show details`} onClick={onFocusNode} onKeyDown={activate(onFocusNode)}>
          {body(n)}
        </g>
      )
    }
    const href = n.kind === 'ghost' ? null : hrefFor(n)
    if (href) {
      const a = anchor(href)
      return (
        <a key={n.key} {...common} href={a.href} onClick={a.onClick} role="link" tabIndex={0} aria-label={n.title}>
          {body(n)}
        </a>
      )
    }
    return (
      <g key={n.key} {...common} role="img" aria-label={n.kind === 'ghost' ? `${n.title} (${GHOST_LABEL[n.reason ?? 'unresolved'].toLowerCase()})` : n.title}>
        <title>{n.title}</title>
        {body(n)}
      </g>
    )
  }

  return (
    <svg className="ks-gsvg" viewBox={`0 0 ${model.svgViewBox.w} ${model.svgViewBox.h}`} width="100%" role="group" aria-label={model.question} data-testid="graph-svg" data-mode={model.mode}>
      <defs>
        <marker id={arrow} markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="10" refX="10" refY="5" orient="auto">
          <path fill="var(--ds-foreground)" d="M0 0 L10 5 L0 10 Z" />
        </marker>
      </defs>
      <g className="ks-gsvg__edges">
        {model.edges.map((e) => {
          const style = e.kind === 'aggregate' ? null : EDGE_STYLE[e.kind]
          return (
            <path
              key={e.key}
              className={`ks-gsvg__edge${e.ghost ? ' ks-gsvg__edge--ghost' : ''}`}
              role="img"
              aria-label={e.sentence}
              markerEnd={`url(#${arrow})`}
              d={e.d}
              data-kind={e.kind}
              data-dim={dim.get(e.from) || dim.get(e.to) ? 'true' : undefined}
              strokeWidth={e.width ?? style?.width ?? 1}
              strokeDasharray={e.ghost || e.crossCollection || e.kind === 'supersedes' ? '4 3' : undefined}
            />
          )
        })}
      </g>
      <g className="ks-gsvg__captions" aria-hidden="true">
        {model.mode === 'neighbourhood' && model.svgViewBox.w > 390 && <>
          <text x={26} y={26}>Links to this</text>
          <text x={882} y={26}>This links to</text>
        </>}
        {model.captions.map((c) => (
          <text key={c.key} className="ks-gsvg__caption" x={c.x} y={c.y} textAnchor={c.anchor} fontSize={CAPTION_PX} data-graph-caption="">
            {c.text}
          </text>
        ))}
      </g>
      <g className="ks-gsvg__nodes">{model.nodes.map(node)}</g>
    </svg>
  )
}
