import type { LintRule } from './lint.ts'

export interface FixGuide {
  steps: readonly string[]
  /** Where Edit should put the cursor: the frontmatter, or the first diagnostic of a rule. */
  edit: { focus: 'frontmatter' } | { rule: LintRule } | null
}

/** How to empty each Health queue, and where the editor should land for a row in it. */
export const FIX_GUIDE: Record<string, FixGuide> = {
  'zombie-active': {
    steps: ['If the page really was replaced, set lifecycle: superseded and superseded_by to the new page.', 'If it still applies, delete the stale "superseded by" or "deprecated" sentence.'],
    edit: { rule: 'zombie-active' },
  },
  'append-log-bloat': {
    steps: ['Move dated updates into evidence notes that cite this page.', 'Keep the rule page to the current rule; history lives in evidence.'],
    edit: null,
  },
  'draft-proposed': {
    steps: ['Finish the page and propose lifecycle: active, or retire it.', 'A draft nobody owns is a candidate for retired.'],
    edit: { focus: 'frontmatter' },
  },
  'broken-links': {
    steps: ['Point each link at a pod:// URI that exists, or remove it.', 'Write frontmatter edges as [[pod://…]] so they stay canonical.'],
    edit: { rule: 'wikilink-broken' },
  },
  'missing-tldr': {
    steps: ['Add a one-sentence tldr that answers the page’s main question.', 'List at least one question under answers: so retrieval can match it.'],
    edit: { focus: 'frontmatter' },
  },
  'overdue-runbooks': {
    steps: ['Walk the runbook once and fix any step that changed.', 'Move valid_until forward, or retire the runbook if the system is gone.'],
    edit: { focus: 'frontmatter' },
  },
  orphans: {
    steps: ['Link the page from the policy, runbook or index it supports.', 'If nothing should point at it, retire it.'],
    edit: null,
  },
}

/** `/edit/…` with the cursor hint for a queue. */
export function editHrefFor(segments: readonly string[], queue: string): string {
  const edit = FIX_GUIDE[queue]?.edit
  const base = `/edit/${segments.join('/')}`
  if (!edit) return base
  return 'focus' in edit ? `${base}?focus=${edit.focus}` : `${base}?rule=${edit.rule}`
}
