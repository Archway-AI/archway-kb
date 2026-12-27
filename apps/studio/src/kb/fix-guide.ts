import type { LintRule } from './lint.ts'

export interface FixGuide {
  steps: readonly string[]
  /** Where Edit should put the cursor: the frontmatter, or the first diagnostic of a rule. */
  edit: { focus: 'frontmatter' } | { rule: LintRule } | null
}

/** How to empty each Health queue, and where the editor should land for a row in it. */
export const FIX_GUIDE: Record<string, FixGuide> = {
  'zombie-active': {
    steps: ['Mark a replaced page as Replaced and link to the current page.', 'If it still applies, delete the stale "superseded by" or "deprecated" sentence.'],
    edit: { rule: 'zombie-active' },
  },
  'append-log-bloat': {
    steps: ['Move dated updates into evidence notes that cite this page.', 'Keep the rule page to the current rule; history lives in evidence.'],
    edit: null,
  },
  'draft-proposed': {
    steps: ['Finish the page and propose setting it to Active, or retire it.', 'A draft nobody owns is a candidate for retired.'],
    edit: { focus: 'frontmatter' },
  },
  'broken-links': {
    steps: ['Point each link to an existing document, or remove it.', 'Check the links in the document details too.'],
    edit: { rule: 'wikilink-broken' },
  },
  'no-summary': {
    steps: ['Add a short summary in Details.'],
    edit: { focus: 'frontmatter' },
  },
  'long-drafts': {
    steps: ['Move supporting detail into separate documents and link to them from the draft.'],
    edit: null,
  },
  'missing-tldr': {
    steps: ['Add a one-sentence summary that answers the page’s main question.', 'List at least one question the document answers.'],
    edit: { focus: 'frontmatter' },
  },
  'overdue-runbooks': {
    steps: ['Walk the runbook once and fix any step that changed.', 'Extend the end date, or retire the runbook if the system is gone.'],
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
