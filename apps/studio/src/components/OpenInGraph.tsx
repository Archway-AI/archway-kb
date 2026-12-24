'use client'

import { StudioLink } from '../kb/navigation.tsx'
import { graphSetHref, type HighlightSet } from '../kb/graph-views.ts'

/** Hands a Health queue or Library filter to the Graph as a highlight set, keeping the pod scope. */
export function OpenInGraph({ set, pod, testId }: { set: HighlightSet; pod: string | null; testId: string }) {
  return (
    <StudioLink className="ks-btn" href={graphSetHref(set, { pod })} data-testid={testId}>
      Open in Graph
    </StudioLink>
  )
}
