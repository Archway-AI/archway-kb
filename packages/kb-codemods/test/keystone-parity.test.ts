import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOC_TYPE_RE, KB_PATH_RE, SCOPE_RE, TLDR_MAX } from '../src/contract.ts'
import { Doc } from '../src/doc.ts'
import type { Files } from '../src/layout.ts'
import { normalizeLifecycle, STATUS_MAP } from '../src/lifecycle.ts'
import { EDGE_KIND_MAP, edgeKind, repairLinksAndEdges } from '../src/links.ts'
import { migrateKeystoneLayout } from '../src/migrate.ts'
import { runPipeline } from '../src/pipeline.ts'
import { FOLDER_RULES, folderKey } from '../src/rules.ts'
import { loadVault, treeManifest } from '../src/vault.ts'
import { changed, cli, opts, twice } from './helpers.ts'

const doc = (fm: string, body = 'Body text.\n') => `---\n${fm}\n---\n# Doc\n\n${body}`
const vault = (entries: Record<string, string>): Files => new Map(Object.entries(entries))
const front = (files: Files, path: string) => Doc.parse(path, files.get(path) as string)

const KEYSTONE: Record<string, string> = {
  'Wiki/Concepts/Flywheel.md': doc('title: Flywheel\nstatus: decided'),
  'Wiki/Concepts/Old Flywheel.md': doc('title: Old Flywheel\nstatus: parked'),
  'Wiki/Patterns/Retry Loop.md': doc('title: Retry Loop\nstatus: emerging'),
  'Wiki/People/Ada Lovelace.md': doc('title: Ada Lovelace\nstatus: active'),
  'Wiki/Repos/Archway KB.md': doc('title: Archway KB\nstatus: committed'),
  'Wiki/Company/Values.md': doc('title: Values\nstatus: ratified'),
  'Wiki/Product-Ideas/Smart Cart.md': doc('title: Smart Cart\nstatus: spark'),
  'Wiki/Generated/Daily Digest.md': doc('title: Daily Digest\nstatus: open'),
  'Wiki/Clients/northstar/foo.md': doc('title: Foo\nstatus: active'),
}

describe('Keystone folder rules', () => {
  const placements: [string, string, string][] = [
    ['Wiki/Concepts/Flywheel.md', 'archway/law/concepts/flywheel.md', 'concept'],
    ['Wiki/Patterns/Retry Loop.md', 'archway/law/patterns/retry-loop.md', 'pattern'],
    ['Wiki/People/Ada Lovelace.md', 'archway/law/people/ada-lovelace.md', 'person'],
    ['Wiki/Repos/Archway KB.md', 'archway/law/repos/archway-kb.md', 'repo'],
    ['Wiki/Company/Values.md', 'archway/law/company/values.md', 'guide'],
    ['Wiki/Product-Ideas/Smart Cart.md', 'archway/evidence/product-ideas/smart-cart.md', 'research'],
    ['Wiki/Generated/Daily Digest.md', 'archway/evidence/generated/daily-digest.md', 'log'],
  ]

  it.each(placements)('migrates %s to %s with type %s', (from, to, type) => {
    const r = migrateKeystoneLayout.run(vault(KEYSTONE), opts())
    expect(r.files.has(from)).toBe(false)
    const moved = front(r.files, to)
    expect(moved.str('type')).toBe(type)
    expect(moved.str('lane')).toBe(to.split('/')[1])
    expect(moved.str('pod')).toBe('archway')
  })

  it('never maps Clients/: client pages stay put as unknown_folder for client pod isolation', () => {
    expect(Object.hasOwn(FOLDER_RULES, folderKey('Clients'))).toBe(false)
    const r = migrateKeystoneLayout.run(vault(KEYSTONE), opts())
    expect(r.files.get('Wiki/Clients/northstar/foo.md')).toBe(KEYSTONE['Wiki/Clients/northstar/foo.md'])
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Clients/northstar/foo.md', code: 'unknown_folder', queue: 'legacy_layout' }))
    expect([...r.files.keys()].filter((p) => p.startsWith('archway/') && p.includes('foo'))).toEqual([])
  })

  it('every folder rule yields a contract-valid type and path', () => {
    for (const [key, rule] of Object.entries(FOLDER_RULES)) {
      expect(rule.type, key).toMatch(new RegExp(DOC_TYPE_RE))
      expect(`${rule.category}/x.md`, key).toMatch(new RegExp(KB_PATH_RE))
    }
  })
})

describe('Keystone status synonyms and superseded_by', () => {
  const synonyms: [string, string][] = [
    ...['decided', 'ratified', 'resolved', 'reviewed', 'committed', 'realized', 'designed', 'refined-by-implementation'].map((s): [string, string] => [s, 'active']),
    ['partially-ratified', 'proposed'],
    ...['emerging', 'exploring', 'evaluating', 'spark', 'open', 'post-meeting'].map((s): [string, string] => [s, 'draft']),
    ...['parked', 'not-applicable'].map((s): [string, string] => [s, 'retired']),
  ]

  it.each(synonyms)('status: %s -> lifecycle: %s', (status, lifecycle) => {
    expect(STATUS_MAP[status]).toBe(lifecycle)
    const path = 'Wiki/Concepts/X.md'
    const r = normalizeLifecycle.run(vault({ [path]: doc(`title: X\nstatus: ${status}`) }), opts())
    expect(front(r.files, path).str('lifecycle')).toBe(lifecycle)
    expect(r.findings.filter((f) => f.code === 'unknown_status')).toEqual([])
  })

  it('unwraps a one-element superseded_by list and is idempotent', () => {
    const files = vault({
      'Wiki/Concepts/Old.md': doc('title: Old\nstatus: superseded\nsuperseded_by: ["Wiki/Concepts/New"]'),
      'Wiki/Concepts/New.md': doc('title: New\nstatus: decided'),
    })
    const { first, second } = twice(normalizeLifecycle, files, opts())
    const old = front(first.files, 'Wiki/Concepts/Old.md')
    expect(old.get('superseded_by')).toBe('Wiki/Concepts/New')
    expect(old.str('lifecycle')).toBe('superseded')
    expect(first.edits).toContainEqual(
      expect.objectContaining({ path: 'Wiki/Concepts/Old.md', code: 'superseded_by_unwrapped', queue: 'lifecycle_drift', from: ['Wiki/Concepts/New'], to: 'Wiki/Concepts/New' }),
    )
    expect(first.findings.filter((f) => f.code === 'superseded_without_target')).toEqual([])
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })

  it('flags multi-element or object superseded_by instead of guessing', () => {
    const files = vault({
      'Wiki/Concepts/Many.md': doc('title: Many\nstatus: active\nsuperseded_by:\n  - A\n  - B'),
      'Wiki/Concepts/Obj.md': doc('title: Obj\nstatus: active\nsuperseded_by:\n  target: A'),
    })
    const r = normalizeLifecycle.run(files, opts())
    for (const path of files.keys()) {
      expect(r.findings).toContainEqual(expect.objectContaining({ path, code: 'malformed_superseded_by', queue: 'lifecycle_drift' }))
      expect(front(r.files, path).get('superseded_by')).toEqual(front(files, path).get('superseded_by'))
    }
    expect(r.edits.filter((e) => e.code === 'superseded_by_unwrapped')).toEqual([])
  })
})

const LEGACY_EDGES = `title: Flywheel
status: decided
edges:
  - type: governs
    target: "[[Retry Loop]]"
  - type: Applies To
    target: Wiki/Company/Values.md
  - type: supersedes
    target: Old Flywheel
  - type: source
    target: Daily Digest
  - type: decided_by
    target: "[[Archway KB|the repo]]"
  - type: relates-to
    target: Ada Lovelace
  - type: totally_new_kind
    target: Smart Cart
  - kind: cites
    target: Retry Loop
  - type: governs
    to: Retry Loop
  - Smart Cart
  - "[[Ada Lovelace]]"
  - type: cites
    target: Nowhere Page
  - type: evidence
    target: https://example.com/spec`

function keystoneWithEdges(): Files {
  return vault({ ...KEYSTONE, 'Wiki/Concepts/Flywheel.md': doc(LEGACY_EDGES) })
}

describe('legacy Keystone edges -> archway.kb.v1 { kind, to }', () => {
  it('maps every legacy type to one of the five contract kinds', () => {
    const buckets: Record<string, string[]> = {
      governs: ['governs', 'applies_to', 'applies'],
      supersedes: ['supersedes'],
      evidence: ['evidence', 'source', 'fed_by', 'worked_example'],
      cites: [
        'cites', 'cited_by', 'decided_by', 'governed_by', 'depends_on', 'implements', 'implemented_by', 'built_per', 'informed_by', 'consumes',
        'consumed_by', 'details', 'detailed_by', 'refines', 'feeds_into', 'operationalized_by', 'inventoried_by', 'context', 'triggers', 'blocks',
        'owned_by', 'authored',
      ],
      related: [
        'related', 'relates_to', 'related_to', 'complements', 'adjacent', 'part_of', 'lives_in', 'competes_with', 'works_at', 'works_with',
        'mirrors', 'contrasts_with', 'superseded_by',
      ],
    }
    for (const [kind, types] of Object.entries(buckets)) {
      for (const t of types) {
        expect(EDGE_KIND_MAP[t], t).toBe(kind)
        expect(edgeKind(` ${t.toUpperCase().replace(/_/g, '-')} `), t).toBe(kind)
      }
    }
    expect(new Set(Object.values(EDGE_KIND_MAP))).toEqual(new Set(['cites', 'supersedes', 'governs', 'evidence', 'related']))
    expect(edgeKind('never seen before')).toBe('related')
    expect(edgeKind('Works With')).toBe('related')
  })

  it('rewrites legacy objects and plain strings, unwraps [[...]], resolves targets and dedupes', () => {
    const r = repairLinksAndEdges.run(keystoneWithEdges(), opts())
    const fly = front(r.files, 'Wiki/Concepts/Flywheel.md')
    expect(fly.get('edges')).toEqual([
      { kind: 'governs', to: '[[Wiki/Patterns/Retry Loop]]' },
      { kind: 'governs', to: '[[Wiki/Company/Values]]' },
      { kind: 'supersedes', to: '[[Wiki/Concepts/Old Flywheel]]' },
      { kind: 'evidence', to: '[[Wiki/Generated/Daily Digest]]' },
      { kind: 'cites', to: '[[Wiki/Repos/Archway KB]]' },
      { kind: 'related', to: '[[Wiki/People/Ada Lovelace]]' },
      { kind: 'related', to: '[[Wiki/Product-Ideas/Smart Cart]]' },
      { kind: 'cites', to: '[[Wiki/Patterns/Retry Loop]]' },
      { kind: 'cites', to: '[[nowhere page]]' },
      { kind: 'evidence', to: 'https://example.com/spec' },
    ])
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Concepts/Flywheel.md', code: 'dangling_edge', queue: 'link_defects' }))
    expect(r.edits).toContainEqual(expect.objectContaining({ path: 'Wiki/Concepts/Flywheel.md', code: 'edge_shape_normalized', queue: 'link_defects' }))
    // the body and every other key keep their bytes
    const text = r.files.get('Wiki/Concepts/Flywheel.md') as string
    expect(text.startsWith('---\ntitle: Flywheel\nstatus: decided\nedges:\n')).toBe(true)
    expect(text.endsWith('---\n# Doc\n\nBody text.\n')).toBe(true)
  })

  it('reports an ambiguous edge target but still converts the shape', () => {
    const files = vault({
      'Wiki/Concepts/A.md': doc('title: A\nedges:\n  - type: depends_on\n    target: Twin'),
      'Wiki/Concepts/Twin.md': doc('title: Twin'),
      'Wiki/Patterns/Twin.md': doc('title: Twin'),
    })
    const r = repairLinksAndEdges.run(files, opts())
    expect(front(r.files, 'Wiki/Concepts/A.md').get('edges')).toEqual([{ kind: 'cites', to: '[[twin]]' }])
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Concepts/A.md', code: 'ambiguous_edge' }))
  })

  it('leaves the mapping form of edges alone', () => {
    const fm = 'title: A\nedges:\n  relates_to:\n    - Wiki/Concepts/B'
    const files = vault({ 'Wiki/Concepts/A.md': doc(fm), 'Wiki/Concepts/B.md': doc('title: B') })
    const r = repairLinksAndEdges.run(files, opts())
    expect(r.files.get('Wiki/Concepts/A.md')).toBe(files.get('Wiki/Concepts/A.md'))
  })

  it('is idempotent: a second run makes no edits and no diff', () => {
    const { first, second } = twice(repairLinksAndEdges, keystoneWithEdges(), opts())
    expect(first.edits.length).toBeGreaterThan(0)
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })

  it('writes every edge in the Rust canonical_ref form: [[ref]], lowercase pod://, URLs untouched', () => {
    const files = vault({
      'archway/law/concepts/a.md': doc(
        'title: A\nedges:\n  - type: cites\n    target: law/concepts/b.md\n  - type: related\n    target: POD://Archway/law/concepts/B\n  - type: evidence\n    target: https://Example.com/Spec\n  - Missing Page.md',
      ),
      'archway/law/concepts/b.md': doc('title: B'),
    })
    const { first, second } = twice(repairLinksAndEdges, files, opts())
    expect(front(first.files, 'archway/law/concepts/a.md').get('edges')).toEqual([
      { kind: 'cites', to: '[[law/concepts/b]]' },
      { kind: 'related', to: 'pod://archway/law/concepts/b' },
      { kind: 'evidence', to: 'https://Example.com/Spec' },
      { kind: 'related', to: '[[missing page]]' },
    ])
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })

  it('leaves a native pod page already in canonical { kind, to } form untouched', () => {
    const files = vault({
      'archway/law/concepts/a.md': doc('title: A\nedges:\n  - kind: cites\n    to: "[[law/concepts/b]]"'),
      'archway/law/concepts/b.md': doc('title: B'),
    })
    for (const r of Object.values(runPipeline(files, opts()).results)) expect(r.edits).toEqual([])
    expect(changed(files, runPipeline(files, opts()).files)).toEqual([])
  })

  it('migration rewrites { kind, to } targets when documents move', () => {
    const { files } = runPipeline(keystoneWithEdges(), opts())
    const fly = front(files, 'archway/law/concepts/flywheel.md')
    expect(fly.get('edges')).toEqual([
      { kind: 'governs', to: '[[law/patterns/retry-loop]]' },
      { kind: 'governs', to: '[[law/company/values]]' },
      { kind: 'supersedes', to: '[[law/concepts/old-flywheel]]' },
      { kind: 'evidence', to: '[[evidence/generated/daily-digest]]' },
      { kind: 'cites', to: '[[law/repos/archway-kb]]' },
      { kind: 'related', to: '[[law/people/ada-lovelace]]' },
      { kind: 'related', to: '[[evidence/product-ideas/smart-cart]]' },
      { kind: 'cites', to: '[[law/patterns/retry-loop]]' },
      { kind: 'cites', to: '[[nowhere page]]' },
      { kind: 'evidence', to: 'https://example.com/spec' },
    ])
    const again = runPipeline(files, opts())
    expect(changed(files, again.files)).toEqual([])
    for (const r of Object.values(again.results)) expect(r.edits).toEqual([])
  })
})

const LONG_SENTENCES = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} explains one more part of the flywheel in plain words.`).join(' ')
const LONG_WORDS = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ')

describe('strict tldr and scope during migration', () => {
  it('exports the contract limits', () => {
    expect(TLDR_MAX).toBe(500)
    expect(new RegExp(SCOPE_RE).test('company')).toBe(true)
    expect(new RegExp(SCOPE_RE).test('team:platform-eng')).toBe(true)
    expect(new RegExp(SCOPE_RE).test('Engineering team')).toBe(false)
  })

  it('trims an oversized tldr at the last sentence boundary', () => {
    const path = 'Wiki/Concepts/A.md'
    const r = migrateKeystoneLayout.run(vault({ [path]: doc(`title: A\ntldr: "${LONG_SENTENCES}"`) }), opts())
    const tldr = front(r.files, 'archway/law/concepts/a.md').get('tldr') as string
    expect(LONG_SENTENCES.length).toBeGreaterThan(500)
    expect([...tldr].length).toBeLessThanOrEqual(500)
    expect(tldr.length).toBeGreaterThanOrEqual(200)
    expect(LONG_SENTENCES.startsWith(tldr)).toBe(true)
    expect(tldr.endsWith('plain words.')).toBe(true)
    expect(r.edits).toContainEqual(expect.objectContaining({ path, code: 'tldr_trimmed', queue: 'legacy_layout', from: LONG_SENTENCES, to: tldr }))
  })

  it('trims a tldr with no usable sentence boundary at a word boundary and appends ...', () => {
    const path = 'Wiki/Concepts/A.md'
    const r = migrateKeystoneLayout.run(vault({ [path]: doc(`title: A\ntldr: ${LONG_WORDS}`) }), opts())
    const tldr = front(r.files, 'archway/law/concepts/a.md').get('tldr') as string
    expect([...tldr].length).toBeLessThanOrEqual(500)
    expect(tldr.endsWith('...')).toBe(true)
    const kept = tldr.slice(0, -3)
    expect(LONG_WORDS.startsWith(kept)).toBe(true)
    expect(LONG_WORDS[kept.length]).toBe(' ')
  })

  it('collapses whitespace in a multi-line tldr and stops there when that is enough', () => {
    const path = 'Wiki/Concepts/A.md'
    const lines = Array.from({ length: 40 }, (_, i) => `    line ${i}        end`).join('\n')
    const r = migrateKeystoneLayout.run(vault({ [path]: doc(`title: A\ntldr: |\n${lines}`) }), opts())
    const raw = front(vault({ [path]: doc(`title: A\ntldr: |\n${lines}`) }), path).get('tldr') as string
    expect(raw.length).toBeGreaterThan(500)
    const tldr = front(r.files, 'archway/law/concepts/a.md').get('tldr') as string
    expect(tldr).toBe(Array.from({ length: 40 }, (_, i) => `line ${i} end`).join(' '))
  })

  it('moves freeform scope to legacy_scope and sets scope: company', () => {
    const files = vault({
      'Wiki/Concepts/A.md': doc('title: A\nscope: Engineering team (all squads)'),
      'Wiki/Concepts/B.md': doc('title: B\nscope: team:platform'),
      'Wiki/Concepts/C.md': doc('title: C\nscope: everyone\nlegacy_scope: kept'),
      'Wiki/Scratch/D.md': doc('title: D\nscope: not migrated'),
    })
    const r = migrateKeystoneLayout.run(files, opts())
    const a = front(r.files, 'archway/law/concepts/a.md')
    expect(a.get('scope')).toBe('company')
    expect(a.get('legacy_scope')).toBe('Engineering team (all squads)')
    expect(r.edits).toContainEqual(
      expect.objectContaining({ path: 'Wiki/Concepts/A.md', code: 'scope_normalized', queue: 'legacy_layout', from: 'Engineering team (all squads)', to: 'company' }),
    )
    expect(front(r.files, 'archway/law/concepts/b.md').get('scope')).toBe('team:platform')
    expect(front(r.files, 'archway/law/concepts/b.md').has('legacy_scope')).toBe(false)
    const c = front(r.files, 'archway/law/concepts/c.md')
    expect(c.get('scope')).toBe('company')
    expect(c.get('legacy_scope')).toBe('kept')
    expect(r.files.get('Wiki/Scratch/D.md')).toBe(files.get('Wiki/Scratch/D.md'))
  })

  it('trims a whitespace-padded valid scope', () => {
    const files = vault({ 'Wiki/Concepts/A.md': doc('title: A\nscope: " company "') })
    const { first, second } = twice(migrateKeystoneLayout, files, opts())
    const a = front(first.files, 'archway/law/concepts/a.md')
    expect(a.get('scope')).toBe('company')
    expect(a.has('legacy_scope')).toBe(false)
    expect(first.edits).toContainEqual(expect.objectContaining({ path: 'Wiki/Concepts/A.md', code: 'scope_normalized', from: ' company ', to: 'company' }))
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })

  it('normalizes docs already in the pod layout too, and is idempotent', () => {
    const path = 'archway/law/concepts/a.md'
    const files = vault({ [path]: doc(`title: A\nscope: Whole Company\ntldr: "${LONG_SENTENCES}"`) })
    const { first, second } = twice(migrateKeystoneLayout, files, opts())
    expect(front(first.files, path).get('scope')).toBe('company')
    expect([...(front(first.files, path).get('tldr') as string)].length).toBeLessThanOrEqual(500)
    expect(first.edits.map((e) => e.code).sort()).toEqual(['scope_normalized', 'tldr_trimmed'])
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })
})

describe('Keystone parity vault end to end', () => {
  function writeTree(files: Files): string {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kb-keystone-'))
    for (const [rel, text] of files) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    return dir
  }

  it('all --apply converges, a second run changes nothing, and rollback restores exact bytes', async () => {
    const files = keystoneWithEdges()
    files.set('Wiki/Concepts/Long.md', doc(`title: Long\nstatus: realized\nscope: Ops folks\ntldr: "${LONG_SENTENCES}"`))
    const dir = writeTree(files)
    const original = treeManifest(dir).files
    expect((await cli('all', '--vault', dir, '--apply')).code).toBe(0)
    const once = loadVault(dir).files
    expect(once.has('archway/law/concepts/long.md')).toBe(true)
    expect(once.has('Wiki/Clients/northstar/foo.md')).toBe(true)
    expect((await cli('all', '--vault', dir, '--apply')).code).toBe(0)
    expect(changed(once, loadVault(dir).files)).toEqual([])
    expect((await cli('rollback', '--vault', dir)).code).toBe(0)
    const restored = treeManifest(dir).files
    expect(Object.fromEntries(Object.entries(restored).filter(([p]) => !p.startsWith('.kb-codemods/')))).toEqual(original)
  })

  it('all --apply never touches Clients/ pages, even when their link targets move', async () => {
    const client = doc(
      'title: Northstar doc\nstatus: active\nedges:\n  - type: depends_on\n    target: Concepts/Auth\nrelates_to: Concepts/Auth',
      'See [[Concepts/Auth]] for login.\n',
    )
    const files = vault({
      'Wiki/Clients/northstar/doc.md': client,
      'Wiki/Clients/globex/doc.md': doc('title: Globex doc\nstatus: decided\nsuperseded_by: [x]', 'Uses [[Concepts/Auth]].\n'),
      'Wiki/Concepts/Auth.md': doc('title: Auth\nstatus: decided'),
    })
    const dir = writeTree(files)
    const original = treeManifest(dir).files
    const first = await cli('all', '--vault', dir, '--apply', '--json')
    expect(first.code).toBe(0)
    const once = loadVault(dir).files
    expect(once.has('archway/law/concepts/auth.md')).toBe(true)
    expect(once.get('Wiki/Clients/northstar/doc.md')).toBe(client)
    expect(once.get('Wiki/Clients/globex/doc.md')).toBe(files.get('Wiki/Clients/globex/doc.md'))
    const edits = first.json().edits as { path: string }[]
    expect(edits.filter((e) => /^(Wiki\/)?Clients\//i.test(e.path))).toEqual([])
    expect(first.json().findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Clients/northstar/doc.md', code: 'unknown_folder' }))
    const second = await cli('all', '--vault', dir, '--apply', '--json')
    expect(second.json().edits).toEqual([])
    expect(changed(once, loadVault(dir).files)).toEqual([])
    expect((await cli('rollback', '--vault', dir)).code).toBe(0)
    const restored = treeManifest(dir).files
    expect(Object.fromEntries(Object.entries(restored).filter(([p]) => !p.startsWith('.kb-codemods/')))).toEqual(original)
  })
})
