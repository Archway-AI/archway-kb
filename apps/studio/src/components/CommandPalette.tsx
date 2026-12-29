'use client'

import { useState } from 'react'
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, Button, SelectField } from '@archwayai/ui/ui'
import { classifyActor } from '../kb/actors.ts'
import { TriangleAlert, FileText } from 'lucide-react'
import type { FrameSearchResult, FrameSearchProvider } from '@archwayai/ui/frame'
import { failureReason } from './States.tsx'
import { visibility } from '../kb/document-facts.ts'
import { METRIC_DEFS } from '../kb/metrics.ts'
import { knowledgeNav } from '../workspace/routes.ts'
import { copyText } from '../kb/clipboard.ts'
import {
  useBases,
  useDocIndex,
  useKb,
  useKbActions,
  useLiveStatus,
  usePodScope,
  usePods,
  useProposals,
  useStudioLocation,
  useStudioNavigate,
} from '../kb/context.tsx'
import { podOf, uriFromSegments, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { parseQuery, rankDocs } from '../kb/search-rank.ts'
import { nextThemePreference, THEME_LABEL } from '../kb/theme.ts'
import { parseStudioPath } from '../workspace/routes.ts'
import { useTheme } from '../workspace/StudioRoot.tsx'

const stateName = (value?: string) => (value === 'superseded' ? 'Replaced' : value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Status unknown')

type SearchReply = {
  failure?: string
  key: string
  hits: { uri: string; chunk_id: string; breadcrumb: string; title: string; snippet: string; anchor: string }[] | null
}

export function scheduleSearch(client: Pick<import('../kb/client.ts').KbClient, 'search'>, key: string, setReply: (result: SearchReply) => void) {
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => {
    client.search(JSON.parse(key), { signal }).then(
      ({ hits }) => {
        if (!signal.aborted) setReply({ key, hits })
      },
      (error: unknown) => {
        if (!signal.aborted) setReply({ key, hits: null, failure: failureReason(error) })
      }
    )
  }, 150)
  return () => {
    clearTimeout(timer)
    controller.abort()
  }
}

export function useKnowledgeSearch() {
  const [filters, setFilters] = useState<string | null>(null)
  const [initialQuery, setInitialQuery] = useState('')
  const { client, showToast, questions, setQuestion } = useKb()
  const navigate = useStudioNavigate()
  const { pathname, search: params } = useStudioLocation()
  const index = useDocIndex()
  const bases = useBases()
  const pods = usePods()
  const proposals = useProposals()
  const live = useLiveStatus()
  const actions = useKbActions()
  const theme = useTheme()
  const { podScope, setPodScope } = usePodScope()
  const [collection, setCollection] = useState('')
  const [type, setType] = useState('*')
  const view = parseStudioPath(pathname, params)
  const docUri = view.screen === 'doc' ? uriFromSegments(view.segments) : null
  const docRow = docUri && index.status === 'ready' ? index.data.byUri.get(docUri) : undefined
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()

  const go = (path: string) => () => navigate(path)
  const testQuestion = (value: string) => () => {
    setQuestion(value)
    navigate('/retrieval')
  }
  const onSearch: FrameSearchProvider['onSearch'] = async (raw, area, signal) => {
    const everywhere = area === 'everywhere'
    const parsed = parseQuery(raw)
    if (!parsed.pods.length && collection && collection !== '*') parsed.pods = [collection]
    if (!parsed.types.length && type !== '*') parsed.types = [type]
    const text = parsed.text.trim()
    const scope = parsed.pods.length || everywhere || collection === '*' ? null : podScope
    const items: FrameSearchResult[] = []
    const needle = text.toLowerCase()
    const add = (group: string, label: string, path: string, detail = '') => {
      if ((label + ' ' + detail).toLowerCase().includes(needle)) items.push({ group, label, detail, ...(group === 'Proposals' && { icon: <FileText size={15} /> }), id: group + path, onSelect: go(path) })
    }
    const matches = index.status === 'ready' ? rankDocs(index.data.rows, parsed, { podScope: scope }) : []
    const subject = docRow ?? matches[0]?.row
    if (everywhere) items.push({ id: 'scope', group: 'All accessible Knowledge collections', label: 'Open Library', detail: 'Search across other apps is unavailable.', onSelect: go('/library') })
    if (index.status === 'ready') {
      for (const { row } of matches) {
        items.push({
          id: row.uri,
          group: 'Documents', icon: <FileText size={15} />,
          label: row.document.title,
          detail: (row.document.lane === 'law' ? 'Rule' : 'Evidence') + ' · ' + visibility(row.document, labels.get(podOf(row.uri)) ?? podOf(row.uri)),
          hint: stateName(row.document.lifecycle),
          onSelect: go('/doc/' + uriSegments(row.uri).join('/')),
        })
      }
    }
    const key = JSON.stringify({
      query: text,
      intent: parsed.lane ?? 'both',
      limit: 8,
      ...(parsed.pods.length ? { pods: parsed.pods } : scope ? { pods: [scope] } : {}),
      ...(parsed.types.length ? { types: parsed.types } : {}),
    })
    const reply = text.length < 2 ? undefined : await new Promise<SearchReply | undefined>(resolve => {
      const cancel = scheduleSearch(client, key, resolve)
      signal.addEventListener('abort', () => { cancel(); resolve(undefined) }, { once: true })
    })
    const hits = reply?.hits
    if (hits) {
      for (const h of hits) {
        const doc = index.data?.byUri.get(h.uri)?.document
        items.push({
          id: 'section:' + h.chunk_id,
          group: 'Sections',
          icon: <FileText size={15} />,
          label: h.breadcrumb?.split(' > ').at(-1) || h.title,
          detail: 'In ' + (doc?.title || h.title),
          hint: stateName(doc?.lifecycle),
          onSelect: go('/doc/' + uriSegments(h.uri).join('/') + '#' + h.anchor),
        })
      }
    } else if (hits === null) {
      items.push({ id: 'failed', group: 'Sections', icon: <TriangleAlert size={16} />, label: 'Document text could not load',
        detail: 'Open Search tests to try again' + (reply?.failure && !reply.failure.startsWith("Couldn't reach") ? ' · ' + reply.failure : ''), onSelect: testQuestion(text) })
    }
    for (const group of knowledgeNav({ openProposals: null, docCount: null })) for (const page of group.items) add('Pages', page.label, page.href)
    questions.forEach((question, i) => {
      if (question.toLowerCase().includes(needle)) items.push({ group: 'Past questions', label: question, id: 'past-' + i, onSelect: testQuestion(question) })
    })
    for (const [slug, label] of labels) add('Collections', label, '/library?pod=' + encodeURIComponent(slug), slug)
    for (const m of METRIC_DEFS) add('Health', m.label, '/health?queue=' + m.id, m.description)
    if (needle)
      for (const p of proposals.data?.proposals ?? []) {
        const target = p.target_document_id ? index.data?.byId.get(p.target_document_id) : undefined
        add(
          'Proposals',
          target?.document.title || p.title || 'New document',
          '/proposals?id=' + encodeURIComponent(p.id),
          classifyActor(p.proposed_by).name + ' · ' + p.rationale.split('pod://')[0]
        )
      }

    const actionList = [
      { id: 'act:new', label: 'New document', run: go('/new') },
      { id: 'health', label: 'Check health', run: go('/health') },
      { id: 'map', label: 'Open the map', run: go('/graph') },

      subject ? { id: 'act:graph', label: `Show ${subject.document.title} on the map`, run: go(`/graph?focus=${encodeURIComponent(subject.uri)}`) } : null,
      subject
        ? {
            id: 'act:copy',
            label: 'Copy the agent address of ' + subject.document.title,

            run: () => {
              void copyText(subject.uri).then((ok) => showToast(ok ? 'Copied the agent address.' : "Couldn't reach the clipboard."))
            },
          }
        : null,
      text ? { id: 'act:debug', label: `Open “${text}” in Search tests`, run: testQuestion(text) } : null,
      ...(bases.status === 'ready'
        ? bases.data.bases
            .filter((b) => b.slug !== podScope)
            .map((b) => ({ id: `act:pod:${b.slug}`, label: `Switch collection → ${labels.get(b.slug) ?? b.slug}`, run: () => setPodScope(b.slug) }))
        : []),
      podScope ? { id: 'act:pod:all', label: 'Switch collection → All collections', run: () => setPodScope(null) } : null,
      pods.status === 'ready' && pods.data.can_manage && live.status !== 'indexing'
        ? {
            id: 'act:reindex',
            label: 'Re-index',
            run: () => {
              actions.reIndex(false).then(
                () => showToast('Re-index finished.'),
                () => showToast('Re-index failed.')
              )
            },
          }
        : null,
      theme.controlled
        ? null
        : {
            id: 'act:theme',
            label: `Toggle theme → ${THEME_LABEL[nextThemePreference(theme.preference)]}`,
            run: () => theme.setPreference(nextThemePreference(theme.preference)),
          },
    ]
    for (const a of actionList) {
      if (a && (!needle || ['act:debug','act:graph','act:copy','act:new'].includes(a.id) || a.label.toLowerCase().includes(needle)))
        items.push({ id: a.id, label: a.label, group: 'Do', icon: <FileText size={15} />, onSelect: a.run })
    }
    items.push({ id: 'filters', group: 'Do', icon: <FileText size={15} />, label: 'Filter by collection and type', detail: [collection !== '*' && labels.get(collection), type !== '*' && type].filter(Boolean).join(' · '), onSelect: () => setFilters(raw) })
    return raw.trim() ? items : items.filter(item => item.group === 'Do' || item.id === 'scope')
  }
  const open = () => document.querySelector<HTMLButtonElement>('button[aria-label="Search Knowledge"]')?.click()
  const types = [...new Set(index.data?.rows.map(r => r.document.type))].sort()
  const search: FrameSearchProvider = {
    label: 'Search Knowledge', initialQuery, onSearch, onOpen: open,
  }
  const panel = filters === null ? null : (
    <Dialog open onOpenChange={value => { if (!value) setFilters(null) }}>
      <DialogContent className="ks-search">
        <DialogTitle>Filter search</DialogTitle>
        <DialogDescription>Search the collections you can access.</DialogDescription>
        <div className="ks-search-filters">
          <SelectField aria-label="Collection" value={collection || podScope || '*'} onValueChange={setCollection}
            options={[{ value: '*', label: 'All collections' }, ...[...labels].map(([value, label]) => ({ value, label }))]} />
          <SelectField aria-label="Document type" value={type} onValueChange={setType}
            options={[{ value: '*', label: 'All types' }, ...types.map(value => ({ value, label: value.replaceAll('_', ' ') }))]} />
        </div>
        <DialogFooter><Button onClick={() => {
          setInitialQuery(filters.split(/\s+/).filter(word => !/^(pod|type):/i.test(word)).join(' '))
          setFilters(null)
          requestAnimationFrame(open)
        }}>Search</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
  return { search, panel }
}
