'use client'

import { useKb, type MapSelection } from '../kb/context.tsx'
import { StudioLink, useStudioLocation, useStudioNavigate } from '../kb/navigation.tsx'
import { graphSetHref, type HighlightSet } from '../kb/graph-views.ts'

export function useMapSelection() {
  const { selection } = useKb()
  const { search } = useStudioLocation()
  return selection?.key === search.get('selection') ? selection : null
}

/** Hands a Health queue or Library filter to the Graph as a highlight set, keeping the pod scope. */
export function OpenInGraph({ set, pod, testId, filtered }: { filtered?: Omit<MapSelection, 'key'> | undefined; set: HighlightSet; pod: string | null; testId: string }) {
  const { setSelection } = useKb()
  const navigate = useStudioNavigate()
  if (filtered) {
    return (
      <button type="button" className="ks-btn" data-testid={testId} onClick={() => {
        const key = crypto.randomUUID()
        setSelection({ ...filtered, key })
        navigate(graphSetHref(set, { pod }) + '&selection=' + key)
      }}>Open in Map</button>
    )
  }
  return (
    <StudioLink className="ks-btn" href={graphSetHref(set, { pod })} data-testid={testId}>
      Open in Map
    </StudioLink>
  )
}
