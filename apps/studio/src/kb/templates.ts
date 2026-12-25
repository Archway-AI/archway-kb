import { stringify } from 'yaml'

/** Starter bodies by document type. Every template lints clean (`lintMarkdown()` 0 errors) as filed. */
export const TEMPLATE_TYPES = ['policy', 'runbook', 'decision', 'concept', 'pattern', 'guide', 'log', 'default'] as const
export type TemplateType = (typeof TEMPLATE_TYPES)[number]

const BODIES: Record<TemplateType, readonly string[]> = {
  policy: ['## Rule', '', 'State the rule in one or two sentences.', '', '## Scope', '', 'Who and what it applies to.', '', '## Exceptions', '', '## Enforcement', ''],
  runbook: ['## When to use this', '', '## Steps', '', '1. First step.', '2. Second step.', '', '## Verify', '', '## Roll back', ''],
  decision: ['## Context', '', '## Decision', '', '## Options considered', '', '## Consequences', ''],
  concept: ['## Definition', '', '## Why it matters', '', '## Examples', '', '## Related', ''],
  pattern: ['## Problem', '', '## Solution', '', '## When not to use it', '', '## Examples', ''],
  guide: ['## Before you start', '', '## Steps', '', '## Troubleshooting', ''],
  log: ['## Entries', '', 'Add dated entries as evidence notes that cite the page they inform.', ''],
  default: ['## Overview', '', '## Details', ''],
}

export function templateType(type: string): TemplateType {
  return (TEMPLATE_TYPES as readonly string[]).includes(type) ? (type as TemplateType) : 'default'
}

export interface TemplateInput {
  title: string
  type: string
  lane: 'law' | 'evidence'
  authority: string
  validFrom: string
  /** Questions the page answers; a gap mined from retrieval telemetry seeds the first one. */
  answers?: readonly string[]
}

/** archway.kb.v1 frontmatter for a draft, then the starter headings for its type. */
export function renderTemplate({ title, type, lane, authority, validFrom, answers = [] }: TemplateInput): string {
  const name = title || 'Untitled'
  const front = stringify({ title: name, type, lane, lifecycle: 'draft', authority, valid_from: validFrom, answers: [...answers] }, { lineWidth: 0 })
  return `---\n${front}---\n\n# ${name}\n\nOne or two sentences on what this page settles.\n\n${BODIES[templateType(type)].join('\n')}`
}
