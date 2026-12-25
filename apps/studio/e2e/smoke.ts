// Live scenario suite for Archway Knowledge Studio in headless Chromium. Run against `pnpm start:demo`:
//   STUDIO_URL=http://127.0.0.1:4110 RECEIPTS_DIR=../../receipts CHROMIUM_PATH=<chrome binary> pnpm e2e
// Scenarios accept and file proposals, so restart the demo (a fresh fixture) before each run.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'

const BASE = process.env.STUDIO_URL ?? 'http://127.0.0.1:4110'
const OUT = resolve(process.env.RECEIPTS_DIR ?? '../../receipts')
const CHROMIUM = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium'
const V1 = '/doc/archway/law/policies/release-policy-v1.md'
const V2 = '/doc/archway/law/policies/release-policy-v2.md'
const V2_URI = 'pod://archway/law/policies/release-policy-v2.md'
const RENAMED_URI = 'pod://archway/law/policies/release-policy.md'
const EXPECTED_RENAME_SOURCES = [
  'pod://archway/law/policies/release-policy-v1.md',
  'pod://archway/law/runbooks/deploy-checklist.md',
  'pod://archway/evidence/reports/release-retro-2026-q4.md',
  'pod://archway/law/decisions/adr-release-freeze.md',
  'pod://archway/law/policies/release-exceptions.md',
]
const DEPLOY = '/doc/archway/law/runbooks/deploy-checklist.md'
const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'mobile-390', width: 390, height: 844 },
] as const
const SCHEMES = ['light', 'dark'] as const
const SCREENS = [
  { name: 'home', path: '/', ready: '[data-testid="pod-card"]' },
  { name: 'library', path: '/library', ready: '[data-testid="library-count"]' },
  { name: 'doc', path: V1, ready: '[data-testid="supersession-banner"]' },
  { name: 'new', path: '/new', ready: '[data-testid="new-title"]' },
  { name: 'retrieval', path: '/retrieval?q=release%20policy', ready: '[data-testid="hit-row"]' },
  { name: 'health', path: '/health', ready: '[data-testid="queue-meta"]' },
  { name: 'graph', path: '/graph', ready: '[data-testid="graph-viewport"]' },
  { name: 'proposals', path: '/proposals', ready: '[data-testid="proposal-detail"]' },
  { name: 'pods', path: '/pods', ready: '[data-testid="pod"]' },
  { name: 'setup', path: '/pods/setup', ready: '[data-testid="day0-steps"]' },
  { name: 'telemetry', path: '/retrieval?tab=telemetry', ready: '[data-testid="zero-hit-row"]' },
  { name: 'editor', path: '/edit/archway/law/policies/release-policy-v2.md', ready: '[data-testid="editor"] .cm-content' },
] as const
// Dark fills the Obsidian palette must never use (warm Stone darks), as computed rgb().
const BANNED_FILLS = ['rgb(12, 10, 9)', 'rgb(20, 18, 16)', 'rgb(28, 25, 23)', 'rgb(36, 33, 31)', 'rgb(41, 37, 36)', 'rgb(63, 63, 70)']

interface Check {
  name: string
  pass: boolean
  detail: string
}

const checks: Check[] = []
const consoleErrors: string[] = []
const check = (name: string, pass: boolean, detail: string) => {
  checks.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
}

function watch(page: Page) {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${page.url()} :: ${m.text()}`)
  })
  page.on('pageerror', (e) => consoleErrors.push(`${page.url()} :: pageerror ${e.message}`))
}

async function overflow(page: Page) {
  return page.evaluate(() => Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)))
}

// The live event stream keeps a request open, so "networkidle" never comes: wait for content instead.
async function open(page: Page, path: string, ready: string) {
  await page.goto(`${BASE}${path}`, { waitUntil: 'load' })
  await page.locator(ready).first().waitFor({ state: 'visible', timeout: 20_000 })
}

/** Dark-mode audit of the current page: tokens, banned fills, fonts and the surface rule. */
async function audit(page: Page) {
  return page.evaluate(async (banned) => {
    await document.fonts.ready
    const html = document.documentElement
    const all = [...document.querySelectorAll<HTMLElement>('body *')].filter((el) => !el.closest('svg') || el.tagName === 'svg')
    const bannedFills = all.filter((el) => banned.includes(getComputedStyle(el).backgroundColor)).map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    const inter = all.filter((el) => /(^|[\s,'"])Inter([\s,'"]|$)/.test(getComputedStyle(el).fontFamily)).length
    const serifOutside = all.filter((el) => /Instrument Serif/.test(getComputedStyle(el).fontFamily) && el.closest('[data-ds-surface]')?.getAttribute('data-ds-surface') !== 'docs').map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    return {
      mode: html.dataset.dsMode,
      background: getComputedStyle(html).getPropertyValue('--ds-background').trim().toLowerCase(),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bannedFills: [...new Set(bannedFills)].slice(0, 5),
      inter,
      serifOutside: [...new Set(serifOutside)].slice(0, 5),
    }
  }, BANNED_FILLS)
}

async function renders(page: Page) {
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      for (const s of SCREENS) {
        await open(page, s.path, s.ready)
        await page.waitForTimeout(250)
        const px = await overflow(page)
        check(`render ${s.name} @ ${vp.name} ${scheme}`, px <= 1, `horizontal overflow ${px}px`)
        const a = await audit(page)
        const tokensOk = scheme === 'dark' ? a.mode === 'dark' && a.background === '#09090b' && a.bodyBg === 'rgb(9, 9, 11)' : a.mode === 'light' && a.bodyBg !== 'rgb(9, 9, 11)'
        check(`theme ${s.name} @ ${vp.name} ${scheme}`, tokensOk && a.inter === 0 && a.serifOutside.length === 0 && (scheme === 'light' || a.bannedFills.length === 0), `data-ds-mode=${a.mode}; --ds-background ${a.background}; body ${a.bodyBg}; banned fills ${a.bannedFills.join(' ') || 'none'}; Inter ${a.inter}; serif outside docs ${a.serifOutside.join(' ') || 'none'}`)
        if (s.name === 'doc') {
          const graphs = await page.locator('[data-testid="local-graph"]').count()
          check(`doc: exactly one local graph @ ${vp.name} ${scheme}`, graphs === 1, `${graphs} local graphs`)
        }
        await page.screenshot({ path: join(OUT, `${s.name}-${vp.name}-${scheme}.png`), fullPage: false })
      }
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

async function typography(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, V2, '[data-testid="meta-chips"]')
  const t = await page.evaluate(async () => {
    await document.fonts.ready
    const ff = (sel: string) => {
      const el = document.querySelector(sel)
      return el ? getComputedStyle(el).fontFamily : ''
    }
    const title = document.querySelector('.ks-reading__title')
    return {
      surface: document.documentElement.getAttribute('data-ds-surface'),
      docsSurfaces: document.querySelectorAll('[data-ds-surface="docs"]').length,
      titleFont: ff('.ks-reading__title'),
      titleSize: title ? getComputedStyle(title).fontSize : '',
      titleWeight: title ? getComputedStyle(title).fontWeight : '',
      bodyHeading: ff('.ks-reading__body h2'),
      props: ff('[data-testid="meta-chips"] dd'),
      header: ff('.ks-topbar__title'),
      serifLoaded: document.fonts.check('400 40px "Instrument Serif"'),
      sansLoaded: document.fonts.check('600 16px "Instrument Sans"'),
    }
  })
  check('typography: app surface on <html>', t.surface === 'app', `data-ds-surface=${t.surface}`)
  check('typography: one docs surface on a document', t.docsSurfaces === 1, `${t.docsSurfaces} docs surfaces`)
  check('typography: Instrument Serif 400 40px document title', /Instrument Serif/.test(t.titleFont) && t.titleSize === '40px' && t.titleWeight === '400' && t.serifLoaded, `${t.titleFont} ${t.titleWeight} ${t.titleSize}; loaded=${t.serifLoaded}`)
  check('typography: Instrument Sans everywhere else', [t.bodyHeading, t.props, t.header].every((f) => /^"?Instrument Sans/.test(f)) && t.sansLoaded, `body h2 ${t.bodyHeading}; props ${t.props}; header ${t.header}`)
}

async function reader(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, V1, '[data-testid="supersession-banner"]')
  const banner = page.locator('[data-testid="supersession-banner"]')
  check('reader: supersession banner', await banner.isVisible(), (await banner.innerText()).replace(/\s+/g, ' ').slice(0, 120))
  const props = await page.locator('[data-testid="meta-chips"]').innerText()
  check('reader: document properties', ['Status', 'Authority', 'Valid window', 'Clearance', 'Pod', 'Trust'].every((k) => props.includes(k)), props.replace(/\s+/g, ' '))
  await page.locator('[data-testid="supersession-jump"]').click()
  await page.waitForURL(`**${V2}`)
  check('reader: one-click jump to superseded_by', page.url().endsWith(V2), page.url())
  const backlinks = page.locator('[data-testid="doc-rail"] [data-testid="backlink"]')
  await backlinks.first().waitFor()
  const kinds = await backlinks.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check('reader: typed backlinks', kinds.length >= 5 && ['governs', 'evidence', 'cites', 'related'].every((k) => kinds.includes(k)), `${kinds.length} backlinks: ${[...new Set(kinds)].join(', ')}`)
  const outbound = await page.locator('[data-testid="doc-rail"] [data-testid="outbound-edge"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check('reader: outbound edges', outbound.includes('supersedes'), `outbound kinds: ${[...new Set(outbound)].join(', ')}`)
  await page.locator('[data-testid="doc-rail"] [data-testid="backlink"][data-kind="governs"]').first().click()
  await page.waitForURL('**/deploy-checklist.md')
  check('reader: backlink is clickable', page.url().endsWith('/deploy-checklist.md'), page.url())
}

async function palette(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/library', '[data-testid="library-count"]')
  const trigger = page.getByTestId('search-trigger')
  await trigger.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('command-palette').waitFor()
  await page.keyboard.type('ship checklist')
  const first = page.locator('[data-testid="palette-item"]').first()
  await first.filter({ hasText: 'Deploy Checklist' }).waitFor({ timeout: 5000 })
  await page.keyboard.press('Enter')
  await page.waitForURL(`**${DEPLOY}`)
  check('palette: ⌘K alias search → Enter opens the document', page.url().endsWith(DEPLOY), page.url())

  await trigger.click()
  await page.getByTestId('command-palette').waitFor()
  await page.keyboard.press('Escape')
  await page.getByTestId('command-palette').waitFor({ state: 'detached' })
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  check('palette: Esc closes and restores focus', focused === 'search-trigger', `focus on ${focused}`)
}

async function live(page: Page, browser: Browser) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  watch(reader)
  try {
    await open(reader, V2, '[data-testid="reading"]')
    await reader.locator('[data-testid="live-status"][data-status="live"]').waitFor({ timeout: 10_000 })
    await reader.evaluate(() => ((window as unknown as { __ksMarker: number }).__ksMarker = 1))
    const before = Number(await reader.getByTestId('nav-badge-proposals').getAttribute('data-count'))

    await open(page, '/proposals', '[data-testid="proposal-detail"]')
    await page.locator('[data-testid="proposal-item"][data-status="open"]', { hasText: 'release-policy-v2' }).first().click()
    await page.locator('[data-testid="proposal-detail"]', { hasText: 'Friday deploys' }).waitFor()
    await page.getByTestId('accept').click()
    await page.getByTestId('decision-message').filter({ hasText: 'Accepted' }).waitFor()
    await page.locator(`[data-testid="nav-badge-proposals"][data-count="${before - 1}"]`).waitFor({ timeout: 5000 })
    check('live: accept decrements the rail badge', true, `${before} → ${before - 1} open`)

    await reader.locator(`[data-testid="nav-badge-proposals"][data-count="${before - 1}"]`).waitFor({ timeout: 8000 })
    await reader.locator('[data-testid="reading"]', { hasText: 'Friday deploys need an on-call sign-off' }).waitFor({ timeout: 8000 })
    const kept = await reader.evaluate(() => (window as unknown as { __ksMarker?: number }).__ksMarker === 1)
    check('live: another tab’s Reader shows the accepted text without reload', kept, `badge ${before - 1} and new text arrived over /v1/kb/events; page kept its state=${kept}`)
  } finally {
    await reader.close()
  }
}

async function newDocument(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/new', '[data-testid="new-title"]')
  await page.getByTestId('new-folder').fill('policies')
  await page.getByTestId('new-title').fill('Holiday freeze window')
  const uri = (await page.getByTestId('new-uri').innerText()).replace(/\s+/g, ' ')
  await page.getByTestId('inspector-propose').click()
  await page.getByTestId('new-rationale').fill('We need one place for the freeze dates.')
  await page.waitForTimeout(400)
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/kb/proposals'), { timeout: 10_000 }),
    page.getByTestId('new-submit').click(),
  ])
  const body = JSON.parse(response.request().postData() ?? '{}') as { target?: string }
  await page.getByTestId('new-result').waitFor()
  check('new: files a proposal with no target', response.status() === 201 && body.target === undefined && /pod:\/\/\S+\/law\/policies\/holiday-freeze-window\.md/.test(uri), `${uri}; POST ${response.status()}; target ${String(body.target)}`)
  await page.getByTestId('new-result').getByRole('link').click()
  await page.waitForURL('**/proposals')
  const item = page.locator('[data-testid="proposal-item"][data-status="open"]', { hasText: 'Holiday freeze window' })
  await item.first().waitFor({ timeout: 5000 })
  check('new: shows up in Proposals as a new document', (await item.first().innerText()).includes('new document'), (await item.first().innerText()).replace(/\s+/g, ' '))
}

async function redirects(page: Page) {
  for (const [from, to] of [
    ['/bases?queue=missing-tldr', '/health?queue=missing-tldr'],
    ['/debug?q=release', '/retrieval?q=release'],
  ] as const) {
    await page.goto(`${BASE}${from}`, { waitUntil: 'load' })
    const u = new URL(page.url())
    check(`redirect ${from}`, `${u.pathname}${u.search}` === to, `${from} → ${u.pathname}${u.search}`)
  }
}

async function retrieval(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/retrieval?q=release%20policy', '[data-testid="hit-row"]')
  const stageCells = await page.locator('[data-testid="hit-row"]').first().evaluate((row) => ['bm25', 'dense', 'rrf'].map((s) => row.querySelector(`[data-testid="stage-${s}"]`)?.textContent ?? ''))
  check('retrieval: BM25 / Dense / RRF breakdown', stageCells.every((c) => /#\d+/.test(c)), stageCells.join(' | '))
  const basePods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => [...new Set(rows.map((r) => r.getAttribute('data-pod')))])
  check('retrieval: federated lens spans pods', basePods.length >= 3, basePods.join(', '))
  check('retrieval: winning section highlighted', (await page.locator('[data-testid="winning-section"] mark').count()) > 0, 'query terms marked in the winning snippet')

  for (const [lens, pod, label] of [
    ['client-bot', 'client-alpha', 'Client Bot'],
    ['field-laptop', 'client-beta', 'Field Laptop'],
  ] as const) {
    await page.locator(`[data-testid="lens-${lens}"]`).click()
    await page.locator('[data-testid="served-lens"]', { hasText: label }).waitFor()
    await page.locator('[data-testid="hit-row"]').first().waitFor()
    const pods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-pod')))
    const crossPod = pods.filter((p) => p !== pod).length
    const scope = Number(await page.locator('[data-testid="filtered-scope"]').getAttribute('data-count'))
    const removed = await page.locator('[data-testid="removed-hit"]').count()
    check(`retrieval: ${label} lens removes restricted pods`, pods.length > 0 && crossPod === 0 && scope > 0 && removed > 0, `${pods.length} hits, ${crossPod} cross-pod, scope_denied=${scope}, hidden vs federated=${removed}`)
  }

  await page.locator('[data-testid="tab-context"]').click()
  const tokens = page.locator('[data-testid="context-tokens"]')
  await tokens.waitFor()
  const text = (await tokens.innerText()).replace(/\s+/g, ' ')
  check('retrieval: hydrate context pack with token count', /\d[\d,]* \/ 4,000 tokens/.test(text), text)
}

async function health(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/health', '[data-testid="queue-meta"]')
  const ids = ['zombie-active', 'append-log-bloat', 'draft-proposed', 'broken-links', 'missing-tldr', 'overdue-runbooks']
  const results: Array<{ id: string; rows: number; filterMs: number; clickToDomMs: number; clickToPaintMs: number }> = []
  for (let pass = 0; pass < 2; pass++) {
    for (const id of [...ids.slice(1), ids[0] as string]) {
      const r = await page.evaluate(async (queueId) => {
        const btn = document.querySelector<HTMLButtonElement>(`[data-testid="queue-${queueId}"]`)
        if (!btn) throw new Error(`no tab ${queueId}`)
        const t0 = performance.now()
        btn.click()
        const dom = () => document.querySelector('[data-testid="queue-meta"]')?.getAttribute('data-queue') === queueId
        while (!dom()) await new Promise((res) => setTimeout(res, 0))
        const t1 = performance.now()
        await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)))
        const t2 = performance.now()
        const meta = document.querySelector('[data-testid="queue-meta"]')
        return { id: queueId, rows: Number(meta?.getAttribute('data-rows')), filterMs: Number(meta?.getAttribute('data-filter-ms')), clickToDomMs: t1 - t0, clickToPaintMs: t2 - t0 }
      }, id)
      if (pass === 1) results.push(r)
    }
  }
  const total = await page.evaluate(() => document.querySelectorAll('[role="tab"][data-testid^="queue-"]').length)
  for (const r of results) {
    check(`health: ${r.id}`, r.rows > 0 && r.filterMs < 50 && r.clickToDomMs < 50, `${r.rows} rows · filter ${r.filterMs.toFixed(2)} ms · click→DOM ${r.clickToDomMs.toFixed(1)} ms · click→paint ${r.clickToPaintMs.toFixed(1)} ms`)
  }
  check('health: six saved queues plus orphans', total === 7, `${total} queue tabs`)
  await page.getByTestId('queue-missing-tldr').click()
  await page.waitForURL((u) => u.searchParams.get('queue') === 'missing-tldr', { timeout: 5000 })
  check('health: queue in the URL', true, page.url())
  writeFileSync(join(OUT, 'health-perf.json'), `${JSON.stringify(results, null, 2)}\n`)
}

async function editor(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  await page.waitForTimeout(400)
  const status = await page.locator('[data-testid="frontmatter-status"]').innerText()
  check('editor: live frontmatter schema validation', /valid/i.test(status) && !/invalid/i.test(status), status.replace(/\s+/g, ' '))
  const source = await page.locator('[data-testid="editor"] .cm-content').innerText()
  const composed = await page.locator('[data-testid="editor-source-composed"]').count()
  const derived = source.match(/^(id|pod_id|lane|path):/gm) ?? []
  check('editor: opens the lossless source file', /^edges:/m.test(source) && derived.length === 0 && composed === 0, `edges: ${/^edges:/m.test(source)}; derived keys ${derived.length}; rebuilt-from-sections banner ${composed}`)

  await page.locator('[data-testid="editor"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\nSee [[pod://personal-operator/evidence/notes/release-thoughts.md]].')
  await page.locator('[data-testid="lint-diagnostic"]', { hasText: /pod boundary/i }).first().waitFor({ timeout: 5000 })
  await page.getByTestId('inspector-propose').click()
  const disabled = await page.locator('[data-testid="propose-update"]').isDisabled()
  check('editor: inline lint blocks a cross-pod link', disabled, `pod-boundary diagnostic shown; propose disabled=${disabled}`)

  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  const raw = await page.locator('[data-testid="editor"] .cm-content').innerText()
  await page.getByTestId('inspector-propose').click()
  await page.getByTestId('propose-rationale').fill('Clarify the release window.')
  const button = page.getByRole('button', { name: /propose update/i })
  const enabled = await button.isEnabled()
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/kb/proposals'), { timeout: 10_000 }),
    button.click({ timeout: 5000 }),
  ])
  await page.getByTestId('proposal-result').waitFor({ timeout: 5000 })
  check('editor: propose update files a source without scope:', !/^scope:/m.test(raw) && enabled && response.status() === 201, `scope: in source ${/^scope:/m.test(raw)}; button enabled=${enabled}; POST /v1/kb/proposals ${response.status()}`)

  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  await page.getByTestId('inspector-rename').click()
  await page.locator('[data-testid="rename-open"]').click()
  await page.locator('[data-testid="rename-input"]').fill(RENAMED_URI)
  await page.locator('[data-testid="rename-preview"]').click()
  await page.locator('[data-testid="rename-summary"]').waitFor()
  const rows = await page.locator('[data-testid="rename-change"]').evaluateAll((els) => els.map((e) => ({ uri: e.getAttribute('data-uri') ?? '', text: e.textContent ?? '' })))
  const sources = EXPECTED_RENAME_SOURCES.filter((u) => rows.some((r) => r.uri === u))
  const exact = rows.every((r) => r.text.includes(V2_URI) && r.text.includes(RENAMED_URI))
  const strays = rows.filter((r) => !EXPECTED_RENAME_SOURCES.includes(r.uri)).length
  const edgeRows = rows.filter((r) => r.text.includes('to:')).length
  const planner = await page.locator('[data-testid="rename-source"]').getAttribute('data-source')
  check('rename: dry-run previews exact wikilinks', planner === 'engine' && sources.length === EXPECTED_RENAME_SOURCES.length && strays === 0 && edgeRows > 0 && exact, `planner ${planner}; ${rows.length} changes (${edgeRows} frontmatter edges); ${sources.length}/${EXPECTED_RENAME_SOURCES.length} expected sources, ${strays} others; before/after shown=${exact}; summary "${(await page.locator('[data-testid="rename-summary"]').innerText()).replace(/\s+/g, ' ')}"`)
  await page.screenshot({ path: join(OUT, 'rename-dry-run-desktop-1440.png') })
  await page.locator('[data-testid="rename-confirm"]').click()
  const result = await page.locator('[data-testid="rename-result"]').innerText({ timeout: 5000 })
  check('rename: confirm files a proposal', /open/i.test(result), result.replace(/\s+/g, ' '))
}

const DEPLOY_URI = 'pod://archway/law/runbooks/deploy-checklist.md'
const ADR_URI = 'pod://archway/law/decisions/adr-release-freeze.md'
const GRAPH_MODES = [
  { mode: 'overview', path: '/graph?mode=overview' },
  { mode: 'overview-types', path: '/graph?mode=overview&group=types' },
  { mode: 'neighbourhood', path: `/graph?mode=neighbourhood&focus=${encodeURIComponent(V2_URI)}` },
  { mode: 'impact', path: `/graph?mode=impact&focus=${encodeURIComponent(V2_URI)}` },
  { mode: 'lineage', path: `/graph?mode=lineage&focus=${encodeURIComponent(V2_URI)}` },
  { mode: 'path', path: `/graph?mode=path&from=${encodeURIComponent(DEPLOY_URI)}&to=${encodeURIComponent(ADR_URI)}` },
] as const

/** Every SVG label and caption, boxed in screen space (getBBox through getCTM), and the pairs that overlap. */
async function labelCollisions(page: Page) {
  return page.evaluate(() => {
    const svg = document.querySelector('[data-testid="graph-svg"]') as SVGSVGElement | null
    if (!svg) return { labels: -1, collisions: -1, pairs: [] as string[] }
    const els = [...svg.querySelectorAll<SVGTextElement>('[data-graph-label], [data-graph-caption]')]
    const boxes = els.map((el) => {
      const b = el.getBBox()
      const m = el.getCTM() ?? svg.createSVGMatrix()
      const pts = [
        [b.x, b.y],
        [b.x + b.width, b.y],
        [b.x, b.y + b.height],
        [b.x + b.width, b.y + b.height],
      ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(m))
      const xs = pts.map((p) => p.x)
      const ys = pts.map((p) => p.y)
      return { text: el.textContent ?? '', x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
    })
    const pairs: string[] = []
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!
        const b = boxes[j]!
        if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) pairs.push(`${a.text} × ${b.text}`)
      }
    return { labels: boxes.length, collisions: pairs.length, pairs: pairs.slice(0, 3) }
  })
}

async function graphModes(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const g of GRAPH_MODES) {
      await open(page, g.path, '[data-testid="graph-svg"]')
      await page.waitForTimeout(150)
      const r = await labelCollisions(page)
      const links = await page.locator('[data-testid="graph-svg"] a[role="link"][tabindex="0"][aria-label]').count()
      check(`graph: ${g.mode} labels never overlap @ 1440 ${scheme}`, r.labels > 0 && r.collisions === 0, `${r.labels} labels, ${r.collisions} intersections ${r.pairs.join(' | ')}; ${links} keyboard links`)
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await open(page, '/graph?mode=cluster', '[data-testid="graph-canvas"]')
  await page.waitForTimeout(400)
  const placed = Number((await page.locator('[data-testid="graph-canvas"]').getAttribute('data-labels')) ?? '0')
  check('graph: cluster map places labels', placed > 0, `${placed} labels placed without overlap`)
  const totals = await page.locator('[data-testid="graph-totals"]').innerText()
  const kpis = await page.locator('.ks-kpi').count()
  check('graph: one calm totals line, no KPI cards', kpis === 0 && /\d/.test(totals), totals.replace(/\s+/g, ' '))

  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, `/graph?mode=neighbourhood&focus=${encodeURIComponent(V2_URI)}`, '[data-testid="list-twin"]')
  const px = await overflow(page)
  const links = await page.locator('[data-testid="twin-link"]').count()
  const toggle = await page.getByTestId('graph-view-graph').innerText()
  check('graph: 390px opens the List twin with no overflow', px === 0 && links > 0 && /show graph/i.test(toggle), `overflow ${px}px; ${links} list links; toggle "${toggle}"`)
  await page.setViewportSize({ width: 1440, height: 900 })
}

async function healthToGraph(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/health?queue=overdue-runbooks', '[data-testid="queue-meta"][data-queue="overdue-runbooks"]')
  const summary = await page.locator('[data-testid="health-summary"] tbody tr').count()
  check('health: summary table lists every metric', summary === 7, `${summary} rows`)
  const rows = Number(await page.getByTestId('queue-meta').getAttribute('data-rows'))
  await page.getByTestId('open-in-graph').click()
  await page.waitForURL((u) => u.pathname.endsWith('/graph') && u.searchParams.get('set') === 'queue:overdue-runbooks', { timeout: 5000 })
  const banner = page.getByTestId('set-banner')
  await banner.waitFor()
  const size = Number(await banner.getAttribute('data-size'))
  const text = (await banner.innerText()).replace(/\s+/g, ' ')
  await page.getByTestId('overview-group-types').click()
  await page.locator('[data-testid="graph-node"][data-dim="true"]').first().waitFor({ timeout: 5000 })
  const dim = await page.locator('[data-testid="graph-node"][data-dim="true"]').count()
  const lit = await page.locator('[data-testid="graph-node"]:not([data-dim])').count()
  check('health → graph: Open in Graph highlights the queue', size === rows && dim > 0 && lit > 0 && /Highlighting .*Overdue/i.test(text), `set=queue:overdue-runbooks; ${size} docs (queue ${rows}); ${lit} lit, ${dim} dimmed; "${text}"`)
  await page.getByTestId('set-back').click()
  await page.waitForURL((u) => u.pathname.endsWith('/health'), { timeout: 5000 })
  await page.locator('[data-testid="queue-meta"][data-queue="overdue-runbooks"]').waitFor({ timeout: 5000 })
  check('health → graph: Back to Health restores the queue', new URL(page.url()).searchParams.get('queue') === 'overdue-runbooks', page.url())

  await open(page, '/health?queue=broken-links', '[data-testid="queue-meta"][data-queue="broken-links"]')
  const breakdown = page.getByTestId('links-breakdown')
  await breakdown.waitFor({ timeout: 5000 })
  const head = (await breakdown.locator('thead').innerText()).replace(/\s+/g, ' ')
  check('health: lens-honest links breakdown (operator)', (await breakdown.getAttribute('data-operator')) === 'true' && /Missing \(dangling\).*Hidden.*Not loaded/.test(head), head)
  await page.getByTestId('health-view-timeline').click()
  await page.locator('[data-testid="health-timeline"] .ks-timeline__month').first().waitFor({ timeout: 5000 })
  const months = await page.locator('[data-testid="health-timeline"] .ks-timeline__month').count()
  check('health: timeline view groups by month', months > 0, `${months} months`)
}

async function libraryPreview(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/library', '[data-testid="library-preview"]')
  const trigger = page.getByTestId('library-preview').first()
  await trigger.click()
  const pop = page.getByTestId('library-preview-popover')
  await pop.waitFor()
  const width = await pop.evaluate((el) => el.getBoundingClientRect().width)
  await page.locator('[data-testid="preview-inbound"]').filter({ hasNotText: '…' }).waitFor({ timeout: 5000 })
  const inbound = await page.getByTestId('preview-inbound').innerText()
  await page.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  check('library: Preview opens, Esc closes and returns focus', width <= 520 && /^\d/.test(inbound) && focused === 'library-preview', `width ${Math.round(width)}px; links in ${inbound}; focus on ${focused}`)
  await page.locator('[data-testid="library-preview"]').nth(1).focus()
  await page.keyboard.press('p')
  await pop.waitFor()
  await page.mouse.click(5, 5)
  await pop.waitFor({ state: 'detached' })
  check('library: p previews the focused row; outside click dismisses', true, 'popover opened with p and closed on outside click')
  await page.getByTestId('library-group-type').click()
  await page.locator('[data-testid="library-group-section"]').nth(1).waitFor({ timeout: 5000 })
  const groups = await page.locator('[data-testid="library-group-section"]').count()
  check('library: group by type', groups > 1, `${groups} groups`)
  const graphHref = await page.getByTestId('library-open-in-graph').getAttribute('href')
  check('library: Open in Graph carries the filters', /\/graph\?mode=overview&set=library%3A/.test(graphHref ?? ''), graphHref ?? '')
}

async function editorAuthoring(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  const split = await page.getByTestId('editor-pane-split').getAttribute('aria-pressed')
  const preview = page.getByTestId('editor-preview')
  await preview.waitFor()
  const font = await preview.evaluate((el) => getComputedStyle(el.querySelector('p, li, h2') ?? el).fontFamily)
  check('editor: Split by default at 1440 with a Sans preview', split === 'true' && /Instrument Sans/.test(font) && !/Serif/.test(font), `split pressed=${split}; preview font ${font}`)
  await page.getByTestId('editor-pane-preview').click()
  await page.locator('.ks-editor__panes[data-pane="preview"]').waitFor({ timeout: 5000 })
  const hidden = await page.locator('[data-testid="editor"]').isHidden()
  await page.getByTestId('editor-pane-split').click()
  await page.locator('.ks-editor__panes[data-pane="split"]').waitFor({ timeout: 5000 })
  check('editor: Preview hides the editor', hidden, `editor hidden in Preview=${hidden}`)

  await page.locator('[data-testid="editor"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\nSee [[deploy check')
  const option = page.locator('.cm-tooltip-autocomplete li', { hasText: 'Deploy Checklist' }).first()
  await option.waitFor({ timeout: 5000 })
  await page.keyboard.press('Enter')
  const text = await page.locator('[data-testid="editor"] .cm-content').innerText()
  check('editor: [[ completes to a pod:// wikilink', text.includes(`[[${DEPLOY_URI}|Deploy Checklist]]`), text.split('\n').slice(-1)[0] ?? '')

  await page.getByTestId('frontmatter-open').click()
  await page.getByTestId('frontmatter-drawer').waitFor()
  await page.getByTestId('fm-scope').fill('team:release')
  await page.getByTestId('fm-apply').click()
  await page.getByTestId('frontmatter-drawer').waitFor({ state: 'hidden' })
  const after = await page.locator('[data-testid="editor"] .cm-content').innerText()
  check('editor: Frontmatter drawer writes back to the Markdown', /^scope: team:release$/m.test(after) && after.includes(`[[${DEPLOY_URI}|Deploy Checklist]]`), 'scope: team:release written; body kept')

  await open(page, '/edit/archway/law/policies/release-policy-v2.md?focus=frontmatter', '[data-testid="frontmatter-drawer"]')
  check('editor: ?focus=frontmatter opens the drawer', await page.getByTestId('frontmatter-drawer').isVisible(), 'drawer open on load')
  await page.keyboard.press('Escape')
}

async function proposalsTriage(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/proposals', '[data-testid="proposals-suggestions"]')
  const requests = await page.getByTestId('proposals-requests').isVisible()
  const batch = page.getByTestId('proposal-batch').filter({ hasText: 'Codex filed' }).first()
  const head = (await batch.getByTestId('batch-toggle').innerText()).replace(/\s+/g, ' ')
  const pills = await page.getByTestId('agent-pill').count()
  check('proposals: Requests and Suggestions, one agent batch', requests && /Codex filed 3 proposals · 14:02/.test(head) && pills > 0, `"${head}"; ${pills} agent pills`)

  await batch.locator('[data-testid="proposal-item"]').first().click()
  await page.getByTestId('diff-mode-split').click()
  await page.locator('[data-testid="proposal-diff"][data-mode="split"]').waitFor()
  await page.getByTestId('diff-mode-rendered').click()
  await page.locator('[data-testid="proposal-detail"] [data-testid="editor-preview"]').waitFor()
  check('proposals: Split and Rendered diff views', true, 'split rows and rendered Markdown shown')
  await page.getByTestId('diff-mode-unified').click()

  const current = async () => page.locator('[data-testid="proposal-item"][aria-current="true"]').getAttribute('data-proposal-id')
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  const before = await current()
  await page.keyboard.press('j')
  const afterJ = await current()
  await page.keyboard.press('k')
  const afterK = await current()
  await page.keyboard.press('a')
  const armed = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  const stillOpen = await page.locator('[data-testid="proposal-detail"] .ks-chip', { hasText: 'open' }).count()
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('d')
  await page.keyboard.press('2')
  const code = await page.getByTestId('decline-code').inputValue()
  check('proposals: keyboard triage (j/k, a arms only, d then 1–5)', afterJ !== before && afterK === before && armed === 'accept' && stillOpen > 0 && code === 'wrong_judgment', `j ${before?.slice(-4)}→${afterJ?.slice(-4)}, k →${afterK?.slice(-4)}; a focused ${armed}, still open=${stillOpen > 0}; d,2 → ${code}`)

  await page.locator('body').click({ position: { x: 5, y: 5 } })
  await batch.getByTestId('accept-all-clean').click()
  const progress = page.getByTestId('batch-progress')
  await progress.filter({ hasText: /accepted 3 of 3/ }).waitFor({ timeout: 10_000 })
  const left = await page.getByTestId('proposal-batch').filter({ hasText: 'Codex filed' }).count()
  check('proposals: Accept all clean decides the batch in order', left === 0, `${(await progress.innerText()).replace(/\s+/g, ' ')}; Codex batch left in Open: ${left}`)
}

async function timeTravel(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const path = '/retrieval?q=release%20freeze&as_of=2026-08-01'
  await open(page, path, '[data-testid="as-of-diff"]')
  const summary = await page.getByTestId('as-of-diff-summary').innerText()
  const left = await page.getByTestId('as-of-left').allInnerTexts()
  check('time-travel: now-vs-then diff', /^\+\d+ entered · -[1-9]\d* left · \d+ rank changes?$/.test(summary) && left.some((t) => /freeze/i.test(t)), `${summary}; left: ${left.join(' | ')}`)
  const caption = await page.getByTestId('as-of-caption').innerText()
  check('time-travel: honesty caption always visible', caption.includes('does not restore earlier wording'), caption)
  await page.reload({ waitUntil: 'load' })
  await page.getByTestId('as-of-diff').waitFor({ timeout: 20_000 })
  const date = await page.getByTestId('as-of-date').inputValue()
  check('time-travel: as_of deep link survives reload', date === '2026-08-01' && page.url().includes('as_of=2026-08-01'), `date input ${date}; ${new URL(page.url()).search}`)
  await page.getByTestId('as-of-now').click()
  await page.waitForFunction(() => !location.search.includes('as_of='))
  await page.getByTestId('as-of-diff').waitFor({ state: 'detached', timeout: 10_000 })
  await page.locator('[data-testid="hit-row"]').first().waitFor()
  check('time-travel: Now clears as_of', (await page.getByTestId('as-of-diff').count()) === 0 && (await page.getByTestId('as-of-date').inputValue()) === '', new URL(page.url()).search)

  await open(page, `${V2}?as_of=2026-05-01`, '[data-testid="doc-as-of-banner"]')
  const banner = page.getByTestId('doc-as-of-banner')
  const valid = await banner.getAttribute('data-valid')
  const text = (await banner.innerText()).replace(/\s+/g, ' ')
  check('reader: as-of banner marks a not-yet-valid document', valid === 'false' && text.includes('Not valid on 2026-05-01') && text.includes('does not restore earlier wording'), text)
  await page.getByTestId('doc-as-of-back').click()
  await page.waitForFunction(() => !location.search.includes('as_of='))
  await page.getByTestId('doc-as-of-banner').waitFor({ state: 'detached', timeout: 10_000 })
  check('reader: Back to current clears as_of', (await page.getByTestId('doc-as-of-banner').count()) === 0, new URL(page.url()).search || '(no query)')
}

async function telemetry(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/retrieval?tab=telemetry', '[data-testid="zero-hit-row"]')
  const stats = (await page.getByTestId('telemetry-stats').innerText()).replace(/\s+/g, ' ')
  check('telemetry: stats strip with p50/p95', /events \d+/i.test(stats) && /\d+ ms \/ \d+ ms/i.test(stats), stats)
  const firstQuery = (await page.locator('[data-testid="zero-hit-row"] td').first().innerText()).trim()
  await page.getByTestId('telemetry-new-doc').first().click()
  await page.waitForURL('**/new?**')
  await page.getByTestId('new-title').waitFor()
  const title = await page.getByTestId('new-title').inputValue()
  check('telemetry: zero-hit query prefills New document', title === firstQuery, `query "${firstQuery}" → title "${title}"`)

  await open(page, '/retrieval?tab=telemetry', '[data-testid="telemetry-event"]')
  await page.getByTestId('telemetry-event').filter({ hasText: 'deploy checklist rollback' }).first().click()
  const panel = page.getByTestId('replay-panel')
  await panel.waitFor()
  const sections = await panel.getByTestId('replay-section').count()
  const note = await panel.getByTestId('replay-note').innerText()
  const heading = (await panel.locator('h3').innerText()).replace(/\s+/g, ' ')
  check('telemetry: event replay shows what the principal received', /^What \S+ received at /.test(heading) && sections >= 1 && note.startsWith('Resolved'), `${heading}; ${sections} sections; ${note}`)
  await page.getByTestId('deadwood-health').click()
  await page.waitForURL('**/health?queue=orphans')
  check('telemetry: deadwood opens Health', new URL(page.url()).search === '?queue=orphans', page.url())
}

async function day0(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/', '[data-testid="pod-card"]')
  await open(page, '/pods/setup', '[data-testid="day0-steps"]')
  await page.evaluate(() => localStorage.removeItem('ks:day0'))
  await page.reload({ waitUntil: 'load' })
  // Index completes once the document index has loaded, so wait for the checklist to settle on Connect.
  await page.locator('[data-testid="day0-steps"][data-current="connect"]').waitFor({ timeout: 20_000 })
  const doneAt = async () => page.locator('[data-testid^="day0-step-"]').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-testid')?.slice('day0-step-'.length)}=${e.getAttribute('data-done')}`).join(' '))
  const initial = await doneAt()
  check('day0: server facts complete Start and Index', initial.startsWith('start=true index=true connect=false recall=false'), initial)
  await page.getByTestId('day0-mark-connected').click()
  await page.getByTestId('day0-recall-query').fill('release freeze')
  await page.getByTestId('day0-recall-run').click()
  const hit = page.getByTestId('day0-recall-hit')
  await hit.waitFor({ timeout: 10_000 })
  const hitText = (await hit.innerText()).replace(/\s+/g, ' ')
  await page.getByTestId('day0-live').waitFor({ timeout: 10_000 })
  const after = await doneAt()
  check('day0: recall check completes the checklist', hitText.startsWith('Your agent would get:') && after.endsWith('done=true'), `${hitText}; ${after}`)

  await open(page, '/pods', '[data-testid="pod-group"]')
  const groups = await page.getByTestId('pod-group').count()
  const personalTone = await page.locator('[data-testid="pod"]').filter({ has: page.locator('[data-kind="personal"]') }).locator('[data-tone="warning"], [data-tone="danger"]').count()
  check('pods: grouped cards, no warning tone on personal', groups >= 2 && personalTone === 0, `${groups} groups; ${personalTone} warning chips on personal`)
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    watch(page)
    const steps: Array<(page: Page, browser: Browser) => Promise<void>> = [renders, typography, reader, palette, live, newDocument, redirects, retrieval, timeTravel, telemetry, day0, health, healthToGraph, graphModes, libraryPreview, editorAuthoring, editor, proposalsTriage]
    for (const step of steps) {
      try {
        await step(page, browser)
      } catch (e) {
        check(`step ${step.name}`, false, e instanceof Error ? e.message.split('\n')[0] ?? '' : String(e))
      }
    }
  } finally {
    await browser.close()
  }
  check('zero console errors', consoleErrors.length === 0, consoleErrors.length === 0 ? 'none' : consoleErrors.slice(0, 5).join(' || '))
  const failed = checks.filter((c) => !c.pass)
  writeFileSync(join(OUT, 'e2e-report.json'), `${JSON.stringify({ base: BASE, at: new Date().toISOString(), passed: failed.length === 0, checks, consoleErrors }, null, 2)}\n`)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
