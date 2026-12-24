import type { Codemod, Finding } from './codemod.ts'
import type { Doc } from './doc.ts'
import { docsOf } from './layout.ts'
import { effectiveLifecycle } from './lifecycle.ts'
import { headings, parseWikilink, splitLines } from './markdown.ts'
import { docType, isClientFolder } from './rules.ts'

/** Page types that must carry an answer-first card (`tldr` + `answers`). */
export const CARD_TYPES: ReadonlySet<string> = new Set(['hub', 'adr', 'sop', 'runbook'])
const TLDR_MAX = 500
const MAX_ANSWERS = 4

export interface ReviewItem {
  path: string
  type: string
  needs_review: true
  tldr: string | null
  answers: string[]
  sources: { tldr: 'present' | 'first_paragraph' | 'none_found'; answers: 'present' | 'question_headings' | 'none_found' }
}

/** Plain text of the first prose paragraph: no headings, lists, quotes, tables, code or HTML. */
export function firstParagraph(body: string): string | null {
  const para: string[] = []
  for (const line of splitLines(body)) {
    const t = line.text.trim()
    const prose = line.kind === 'text' && t !== '' && !/^(#|>|[-*+] |\d+[.)] |<|!\[|---|\*\*\*|___|\[!)/.test(t)
    if (prose) para.push(t)
    else if (para.length > 0) break
  }
  if (para.length === 0) return null
  const text = para
    .join(' ')
    .replace(/!?\[\[([^[\]\n]+?)\]\]/g, (_, inner: string) => {
      const l = parseWikilink(false, inner)
      return l.alias ?? l.target
    })
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? null : clip(text)
}

function clip(text: string): string {
  if (text.length <= TLDR_MAX) return text
  const cut = text.slice(0, TLDR_MAX)
  const sentence = cut.lastIndexOf('. ')
  if (sentence > TLDR_MAX / 2) return cut.slice(0, sentence + 1)
  return `${cut.slice(0, cut.lastIndexOf(' ')).trimEnd()}…`
}

export function questionHeadings(body: string): string[] {
  return headings(splitLines(body))
    .filter((h) => h.level === 2 && h.text.endsWith('?'))
    .map((h) => h.text)
    .slice(0, MAX_ANSWERS)
}

export function needsCard(doc: Doc): { type: string; tldr: boolean; answers: boolean } | null {
  const type = docType(doc)
  if (!doc.editable || type === null || !CARD_TYPES.has(type) || effectiveLifecycle(doc) !== 'active') return null
  const tldr = doc.str('tldr') === null
  const answers = doc.list('answers').length === 0
  return tldr || answers ? { type, tldr, answers } : null
}

/**
 * Drafts `tldr`/`answers` stubs from text already on the page and returns them
 * as a review pack. It never writes into the vault: a person approves each stub.
 */
export const scaffoldTldrAndAnswers: Codemod = {
  name: 'scaffold-tldr-and-answers',
  run(files) {
    const reviewPack: ReviewItem[] = []
    const findings: Finding[] = []
    for (const doc of docsOf(files)) {
      if (isClientFolder(doc.path)) continue
      const need = needsCard(doc)
      if (!need) continue
      const tldr = need.tldr ? firstParagraph(doc.body) : null
      const answers = need.answers ? questionHeadings(doc.body) : []
      reviewPack.push({
        path: doc.path,
        type: need.type,
        needs_review: true,
        tldr,
        answers,
        sources: {
          tldr: need.tldr ? (tldr ? 'first_paragraph' : 'none_found') : 'present',
          answers: need.answers ? (answers.length > 0 ? 'question_headings' : 'none_found') : 'present',
        },
      })
      const missing = [need.tldr && 'tldr', need.answers && 'answers'].filter(Boolean)
      findings.push({ path: doc.path, code: 'missing_answer_card', queue: 'missing_answer_card', detail: `missing ${missing.join(' and ')}`, data: { missing } })
    }
    return { files: new Map(files), edits: [], findings, reviewPack }
  },
}
