// Live scenario suite for Archway Knowledge Studio in headless Chromium. Run against `pnpm start:demo`:
//   STUDIO_URL=http://127.0.0.1:4110 RECEIPTS_DIR=../../receipts CHROMIUM_PATH=<chrome binary> pnpm e2e
// Scenarios accept and file proposals, so restart the demo (a fresh fixture) before each run.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { KbGraphResponse } from '@archwayai/kb-contract'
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
    if (
      m.type() === 'error' &&
      !(
        page.url().includes('/proposals?id=') &&
        /^Failed to load resource: the server responded with a status of (404|409)/.test(m.text()) &&
        /\/v1\/kb\/(docs|proposals)\//.test(m.location().url)
      )
    )
      consoleErrors.push(`${page.url()} :: ${m.text()}`)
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
    const serifOutside = all
      .filter((el) => /Instrument Serif/.test(getComputedStyle(el).fontFamily) && el.closest('[data-ds-surface]')?.getAttribute('data-ds-surface') !== 'docs')
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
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
        const tokensOk =
          scheme === 'dark'
            ? a.mode === 'dark' && a.background === '#09090b' && a.bodyBg === 'rgb(9, 9, 11)'
            : a.mode === 'light' && a.bodyBg !== 'rgb(9, 9, 11)'
        check(
          `theme ${s.name} @ ${vp.name} ${scheme}`,
          tokensOk && a.inter === 0 && a.serifOutside.length === 0 && (scheme === 'light' || a.bannedFills.length === 0),
          `data-ds-mode=${a.mode}; --ds-background ${a.background}; body ${a.bodyBg}; banned fills ${a.bannedFills.join(' ') || 'none'}; Inter ${a.inter}; serif outside docs ${a.serifOutside.join(' ') || 'none'}`
        )
        if (s.name === 'doc') {
          if (vp.width === 390) await page.getByRole('button', { name: 'Details', exact: true }).click()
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
    const title = document.querySelector('.aui-frame__title')
    return {
      surface: document.documentElement.getAttribute('data-ds-surface'),
      docsSurfaces: document.querySelectorAll('[data-ds-surface="docs"]').length,
      titleFont: ff('.aui-frame__title'),
      titleSize: title ? getComputedStyle(title).fontSize : '',
      titleWeight: title ? getComputedStyle(title).fontWeight : '',
      bodyHeading: ff('.ks-reading__body h2'),
      props: ff('[data-testid="meta-chips"] dd'),
      header: ff('.aui-frame__bar'),
      sansLoaded: Array.from(document.fonts).some((face) => face.family.includes('Instrument Sans') && face.status === 'loaded' && face.weight === '600'),
    }
  })
  check('typography: app surface on <html>', t.surface === 'app', `data-ds-surface=${t.surface}`)
  check('typography: one app surface and no docs surface on a document', t.docsSurfaces === 0, `${t.docsSurfaces} docs surfaces`)
  check(
    'typography: Instrument Sans 600 18px document title',
    /Instrument Sans/.test(t.titleFont) && t.titleSize === '18px' && t.titleWeight === '600' && t.sansLoaded,
    `${t.titleFont} ${t.titleWeight} ${t.titleSize}; loaded=${t.sansLoaded}`
  )
  check(
    'typography: Instrument Sans everywhere else',
    [t.bodyHeading, t.props, t.header].every((f) => /^"?Instrument Sans/.test(f)) && t.sansLoaded,
    `body h2 ${t.bodyHeading}; props ${t.props}; header ${t.header}`
  )
}

async function reader(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, V1, '[data-testid="supersession-banner"]')
  const banner = page.locator('[data-testid="supersession-banner"]')
  check('reader: supersession banner', await banner.isVisible(), (await banner.innerText()).replace(/\s+/g, ' ').slice(0, 120))
  await page.getByRole('button', { name: 'Close details' }).click()
  check('Reader can hide and reopen Details', !await page.getByTestId('meta-chips').isVisible(), 'Closed')
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  const props = await page.locator('[data-testid="meta-chips"]').innerText()
  check(
    'reader: document properties',
    ['Status', 'Owner', 'In force since', 'Until', 'Who sees it', 'Collection', 'Classification'].every((k) => props.includes(k)),
    props.replace(/\s+/g, ' ')
  )
  check('Reader does not infer a replacement date from the next version', !(await page.getByTestId('supersession-banner').innerText()).includes('replaced on'), 'No recorded end date')
  await page.locator('[data-testid="supersession-jump"]').click()
  await page.waitForURL(`**${V2}`)
  check('reader: one-click jump to superseded_by', page.url().endsWith(V2), page.url())
  const contents = page.locator('.ks-docrail__toc [aria-current]')
  await contents.first().waitFor()
  check('Contents mark the current section', (await contents.count()) === 1, 'One current location')
  const backlinks = page.locator('[data-testid="doc-rail"] [data-testid="backlink"]')
  await backlinks.first().waitFor()
  const kinds = await backlinks.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check(
    'reader: typed backlinks',
    kinds.length >= 5 && ['governs', 'evidence', 'cites', 'related'].every((k) => kinds.includes(k)),
    `${kinds.length} backlinks: ${[...new Set(kinds)].join(', ')}`
  )
  const outbound = await page
    .locator('[data-testid="doc-rail"] [data-testid="outbound-edge"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))
  check('reader: outbound edges', outbound.includes('supersedes'), `outbound kinds: ${[...new Set(outbound)].join(', ')}`)
  await page.locator('[data-testid="doc-rail"] [data-testid="backlink"][data-kind="governs"]').first().click()
  await page.waitForURL('**/deploy-checklist.md')
  check('reader: backlink is clickable', page.url().endsWith('/deploy-checklist.md'), page.url())
}

async function palette(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/library', '[data-testid="library-count"]')
  const trigger = page.getByRole('button', { name: 'Search Knowledge' })
  await trigger.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await page.locator('.aui-frame-search[role=dialog]').waitFor()
  await page.getByRole('option').filter({ hasText: 'New document' }).first().waitFor()
  check('Empty search offers actions without implying a conversation', !await page.locator('.aui-frame-search__last').count() &&
    !await page.locator('.aui-frame-search__group').filter({ hasText: /^(Pages|Documents)$/ }).count(), 'No query')
  let reads = 0
  const countSearch = (req: import('playwright-core').Request) => {
    if (req.url().endsWith('/v1/kb/search') && req.method() === 'POST') reads++
  }
  page.on('request', countSearch)
  await page.keyboard.type('ship checklist', { delay: 40 })
  const first = page.getByRole('option').first()
  await first.filter({ hasText: 'Deploy Checklist' }).waitFor({ timeout: 5000 })
  await page.waitForTimeout(350)
  page.off('request', countSearch)
  check('One section request while typing', reads === 1, String(reads))
  await page.keyboard.press('Enter')
  await page.waitForURL(`**${DEPLOY}`)
  check('palette: ⌘K alias search → Enter opens the document', page.url().endsWith(DEPLOY), page.url())

  await trigger.click()
  await page.locator('.aui-frame-search[role=dialog]').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.aui-frame-search[role=dialog]').waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search Knowledge')
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
  check('palette: Esc closes and restores focus', focused === 'Search Knowledge', `focus on ${focused}`)
}

async function live(page: Page, browser: Browser) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  watch(reader)
  try {
    await open(reader, V2, '[data-testid="reading"]')
    await reader.locator('[data-testid="live-status"][data-status="live"]').waitFor({ timeout: 10_000 })
    await reader.evaluate(() => ((window as unknown as { __ksMarker: number }).__ksMarker = 1))
    const before = Number(await reader.locator('a[href="/proposals"] .aui-frame-count').first().innerText())

    await open(page, '/proposals', '[data-testid="proposal-detail"]')
    await page.locator('[data-testid="proposal-item"][data-status="open"]', { hasText: 'Release Policy v2' }).first().click()
    await page.locator('[data-testid="proposal-detail"]', { hasText: 'Friday deploys' }).waitFor()
    await page.getByTestId('accept').click()
    await page.getByTestId('decision-message').filter({ hasText: 'Approved' }).waitFor()
    await page
      .locator('a[href="/proposals"] .aui-frame-count')
      .filter({ hasText: String(before - 1) })
      .first()
      .waitFor({ timeout: 5000 })
    check('live: accept decrements the rail badge', true, `${before} → ${before - 1} open`)

    await reader
      .locator('a[href="/proposals"] .aui-frame-count')
      .filter({ hasText: String(before - 1) })
      .first()
      .waitFor({ timeout: 8000 })
    await reader.locator('[data-testid="reading"]', { hasText: 'Friday deploys need an on-call sign-off' }).waitFor({ timeout: 8000 })
    const kept = await reader.evaluate(() => (window as unknown as { __ksMarker?: number }).__ksMarker === 1)
    check(
      'live: another tab’s Reader shows the accepted text without reload',
      kept,
      `badge ${before - 1} and new text arrived over /v1/kb/events; page kept its state=${kept}`
    )
  } finally {
    await reader.close()
  }
}

async function newDocument(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/new', '[data-testid="new-title"]')
  await page.getByTestId('new-folder').fill('policies')
  await page.locator('.ks-writing .cm-content').waitFor()
  check('Write presents a text card without line numbers', !await page.locator('.cm-lineNumbers').isVisible(), 'New document')
  await page.getByTestId('new-title').fill('Release Policy v2')
  check('Duplicate address marks the folder and blocks filing', await page.getByTestId('new-folder').getAttribute('aria-invalid') === 'true' && await page.getByTestId('new-submit').isDisabled(), 'Existing document')
  await page.getByTestId('new-title').fill('Holiday freeze window')
  check('Proposed address starts with the collection', (await page.getByTestId('new-uri').innerText()).includes('Archway / Rules / Policies / Holiday freeze window'), 'Readable address')
  const uri = (await page.getByTestId('new-uri').textContent() ?? '').replace(/\s+/g, ' ')
  await page.getByTestId('new-rationale').fill('We need one place for the freeze dates.')
  await page.waitForTimeout(400)
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/kb/proposals'), { timeout: 10_000 }),
    page.getByTestId('new-submit').click(),
  ])
  const body = JSON.parse(response.request().postData() ?? '{}') as { target?: string }
  await page.getByTestId('new-result').waitFor()
  check(
    'new: files a proposal with no target',
    response.status() === 201 && body.target === undefined && /pod:\/\/\S+\/law\/policies\/holiday-freeze-window\.md/.test(uri),
    `${uri}; POST ${response.status()}; target ${String(body.target)}`
  )
  await page.getByTestId('new-result').getByRole('link').click()
  await page.waitForURL('**/proposals?id=*')
  const item = page.locator('[data-testid="proposal-item"][data-status="open"]', { hasText: 'Holiday freeze window' })
  await item.first().waitFor({ timeout: 5000 })
  check(
    'new: shows up in Proposals as a new document',
    (await item.first().innerText()).includes('New document'),
    (await item.first().innerText()).replace(/\s+/g, ' ')
  )
}

async function redirects(page: Page) {
  for (const [from, to] of [
    ['/bases?queue=missing-tldr', '/health?queue=missing-tldr'],
    ['/debug?q=release', '/retrieval'],
  ] as const) {
    await page.goto(`${BASE}${from}`, { waitUntil: 'load' })
    if (from.startsWith('/debug')) {
      await page.getByTestId('hit-row').first().waitFor()
      await page.waitForURL('**/retrieval')
      check('redirect keeps question in memory', await page.getByTestId('debug-query').inputValue() === 'release', 'legacy search')
    }
    const u = new URL(page.url())
    check(`redirect ${from}`, `${u.pathname}${u.search}` === to, `${from} → ${u.pathname}${u.search}`)
  }
}

async function legacyQuestion(page: Page) {
  const question = 'privatequestion731'
  const verify = async (step: string) => {
    const clean = await page.evaluate((token) => {
      const links = [...document.querySelectorAll('a, nav, [role="menu"], [role="menuitem"]')].map(el => el.outerHTML)
      return !JSON.stringify([location.href, history.state, localStorage, sessionStorage, document.title, links]).includes(token)
    }, question)
    check('legacy question private after ' + step, clean, 'address, history state, storage, title and links')
  }
  await open(page, V2, '[data-testid="doc-agent-menu"]')
  await open(page, '/retrieval?q=' + question, '[data-testid="debug-query"]')
  await page.waitForURL('**/retrieval')
  check('legacy question reaches search', await page.getByTestId('debug-query').inputValue() === question, 'in memory')
  await verify('open')
  await page.goBack()
  await page.getByTestId('doc-agent-menu').click()
  await page.getByRole('menuitem', { name: 'Open in Search tests' }).waitFor()
  await verify('Back')
  await page.goForward()
  await page.getByTestId('debug-query').waitFor()
  await verify('Forward')
  await page.reload()
  await page.getByTestId('debug-examples').waitFor()
  await verify('reload')
}

async function pendingValues(page: Page) {
  for (const [path, endpoint, selector, count] of [
    ['/', 'docs', 'section[aria-labelledby="ks-home-health"]', 4],
    ['/retrieval?tab=telemetry', 'telemetry/retrieval', '[data-testid="telemetry-stats"]', 7],
    ['/pods', 'events', '[data-testid="last-indexed"]', 1],
  ] as const) {
    const url = '**/v1/kb/' + endpoint + '*'
    const pending = Promise.withResolvers<void>()
    await page.route(url, async route => {
      await pending.promise
      await route.continue()
    })
    try {
      await open(page, path, selector)
      const text = await page.locator(selector).textContent() ?? ''
      check('pending values ' + path, !/Unknown|Unavailable/.test(text) && text.match(/…|···/g)?.length === count, text)
    } finally {
      pending.resolve()
      await page.unrouteAll({ behavior: 'wait' })
    }
    await page.locator(selector).getByText(/^(…|···)$/).first().waitFor({ state: 'detached' })
  }
}

async function retrieval(page: Page) {
  for (const route of ['/pods?connect=1', '/pods#connect']) {
    await open(page, route, '[data-testid="connect-config"]')
    check('connection snippets ' + route, await page.locator('h1').count() === 1 &&
      await page.getByRole('heading', { level: 1, name: 'Connect agents' }).isVisible() &&
      await page.getByTestId('connect-agents').isVisible() && new URL(page.url()).searchParams.has('connect'), route)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, V2, '[data-testid="doc-agent-menu"]')
  await page.getByTestId('doc-as-of-open').click()
  await page.getByTestId('doc-as-of').fill('2026-05-01')
  await page.keyboard.press('Escape')
  check('Closing date picker leaves current date unchanged', !page.url().includes('as_of='), 'No date applied')
  check('Reader date is in the title row', await page.getByTestId('doc-as-of-open').isVisible(), 'View as of')
  await page.getByTestId('doc-agent-menu').click()
  const searchLink = page.getByRole('menuitem', { name: 'Open in Search tests' })
  check('document menu omits question', !(await searchLink.getAttribute('href'))?.includes('q='), 'only focus')
  await searchLink.click()
  await page.getByTestId('hit-row').first().waitFor()
  check('document title passed in memory', await page.getByTestId('debug-query').inputValue() === 'Release Policy v2' &&
    new URL(page.url()).searchParams.get('focus') === V2_URI, 'focused search')
  await open(page, '/retrieval?q=release%20policy', '[data-testid="hit-row"]')
  await page.waitForURL('**/retrieval')
  check('legacy question removed after search', !new URL(page.url()).searchParams.has('q'), 'question consumed')
  const stageCells = await page
    .locator('[data-testid="hit-row"]')
    .first()
    .evaluate((row) => ['bm25', 'dense', 'rrf'].map((s) => row.querySelector(`[data-testid="stage-${s}"]`)?.textContent ?? ''))
  check(
    'retrieval: BM25 / Dense / RRF breakdown',
    stageCells.every((c) => /^-?\d+\.\d+$/.test(c)) && (await page.locator('.ks-debug__results details tbody tr').first().textContent())?.match(/#\d+/g)?.length === 3,
    stageCells.join(' | ')
  )
  const basePods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => [...new Set(rows.map((r) => r.getAttribute('data-pod')))])
  check('retrieval: federated lens spans pods', basePods.length >= 3, basePods.join(', '))
  check(
    'retrieval: winning section highlighted',
    (await page.locator('[data-testid="winning-section"] mark').count()) > 0,
    'query terms marked in the winning snippet'
  )

  for (const [, pod, label] of [
    ['client-bot', 'client-alpha', 'Client Bot'],
    ['field-laptop', 'client-beta', 'Field Laptop'],
  ] as const) {
    await page.getByRole('combobox', { name: 'Ask as' }).click()
    await page.getByRole('option', { name: label, exact: true }).click()
    await page.locator('[data-testid="served-lens"]', { hasText: label }).waitFor({ state: 'attached' })
    await page.locator('[data-testid="hit-row"]').first().waitFor()
    const pods = await page.locator('[data-testid="hit-row"]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-pod')))
    const crossPod = pods.filter((p) => p !== pod).length
    const scope = Number(await page.locator('[data-testid="filtered-scope"]').getAttribute('data-count'))
    const removed = await page.locator('[data-testid="removed-hit"]').count()
    check(
      `retrieval: ${label} lens removes restricted pods`,
      pods.length > 0 && crossPod === 0 && scope > 0 && removed > 0,
      `${pods.length} hits, ${crossPod} cross-pod, scope_denied=${scope}, hidden vs federated=${removed}`
    )
  }

  await page.locator('[data-testid="tab-context"]').click()
  const tokens = page.locator('[data-testid="context-tokens"]')
  await tokens.waitFor()
  check('preview explains own access', await page.getByText(/Uses your access across collections/).isVisible(), 'preview scope')
  const room = page.getByRole('slider', { name: 'Room' })
  check('Room has one visible bar', await page.locator('.ks-pack aside :is(.ks-meter, input[type=range]):visible').count() === 1, 'Preview')
  check('Room slider matches the selected budget', await room.isVisible() && await room.getAttribute('aria-valuetext') === '4,000 tokens', 'Preview')
  const text = (await tokens.innerText()).replace(/\s+/g, ' ')
  check('retrieval: hydrate context pack with token count', /\d[\d,]* tokens used/.test(text) && await page.getByRole('heading', { name: /[\d,]+ of 4,000 tokens/ }).isVisible(), text)
}

async function health(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/health', '[data-testid="queue-meta"]')
  await page.route('**/v1/kb/docs', async route => {
    const response = await route.fetch()
    const data = await response.json()
    data.docs = data.docs.filter((row: { broken_links: number }) => row.broken_links > 0)
    await route.fulfill({ response, json: data })
  })
  await open(page, '/health?queue=broken-links', '[data-testid=source-level-guard]')
  check('Hidden queues withhold the map and link report', await page.getByRole('button', { name: 'Open in Map' }).isDisabled() &&
    !await page.getByTestId('links-breakdown').count() && !await page.locator('.ks-health__held').count(), 'Before showing rows')
  await page.getByText('Show all anyway').click()
  await page.getByTestId('links-breakdown').waitFor({ state: 'attached' })
  if (!await page.getByTestId('open-in-graph').isVisible()) await page.locator('.ks-more-queues > summary').click()
  check('Showing the queue restores the map', await page.getByTestId('open-in-graph').isVisible(), 'After showing rows')
  await page.unroute('**/v1/kb/docs')
  await open(page, '/health', '[data-testid="queue-meta"]')
  const ids = ['zombie-active', 'append-log-bloat', 'draft-proposed', 'broken-links', 'missing-tldr', 'overdue-runbooks']
  const results: Array<{ id: string; rows: number; filterMs: number; clickToDomMs: number; clickToPaintMs: number }> = []
  for (let pass = 0; pass < 2; pass++) {
    for (const id of [...ids.slice(1), ids[0] as string]) {
      const r = await page.evaluate(async (queueId) => {
        const btn = document.querySelector<HTMLButtonElement>(`[data-testid="queue-${queueId}"]`)
        if (!btn) throw new Error(`no tab ${queueId}`)
        const t0 = performance.now()
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
        btn.click()
        const dom = () => document.querySelector('[data-testid="queue-meta"]')?.getAttribute('data-queue') === queueId
        while (!dom() && performance.now() - t0 < 3000) await new Promise((res) => setTimeout(res, 0))
        const t1 = performance.now()
        await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)))
        const t2 = performance.now()
        const meta = document.querySelector('[data-testid="queue-meta"]')
        return {
          id: queueId,
          rows: Number(meta?.getAttribute('data-rows')),
          filterMs: Number(meta?.getAttribute('data-filter-ms')),
          clickToDomMs: t1 - t0,
          clickToPaintMs: t2 - t0,
        }
      }, id)
      if (pass === 1) results.push(r)
    }
  }
  const total = await page.evaluate(() => document.querySelectorAll('button[data-testid^="queue-"]').length)
  for (const r of results) {
    check(
      `health: ${r.id}`,
      r.rows > 0 && r.filterMs < 50 && r.clickToDomMs < 50,
      `${r.rows} rows · filter ${r.filterMs.toFixed(2)} ms · click→DOM ${r.clickToDomMs.toFixed(1)} ms · click→paint ${r.clickToPaintMs.toFixed(1)} ms`
    )
  }
  check('health: eight saved queues plus orphans', total === 9, `${total} queue rows`)
  await page.locator('.ks-more-queues > summary').first().click()
  await page.getByTestId('queue-missing-tldr').click()
  await page.waitForURL((u) => u.searchParams.get('queue') === 'missing-tldr', { timeout: 5000 })
  check('health: queue in the URL', true, page.url())
  writeFileSync(join(OUT, 'health-perf.json'), `${JSON.stringify(results, null, 2)}\n`)
}

async function editor(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Close review' }).click()
  await page.getByRole('button', { name: 'Show review' }).click()
  await page.getByText('More', { exact: true }).first().click()
  const status = await page.locator('[data-testid="frontmatter-status"]').innerText()
  await page.getByText('More', { exact: true }).first().click()
  check('editor: live frontmatter schema validation', /valid/i.test(status) && !/invalid/i.test(status), status.replace(/\s+/g, ' '))
  await page.getByTestId('source-toggle').click()
  const source = await page.locator('[data-testid="editor"] .cm-content').innerText()
  const composed = await page.locator('[data-testid="editor-source-composed"]').count()
  const derived = source.match(/^(id|pod_id|lane|path):/gm) ?? []
  check(
    'editor: opens the lossless source file',
    /^edges:/m.test(source) && derived.length === 0 && composed === 0,
    `edges: ${/^edges:/m.test(source)}; derived keys ${derived.length}; rebuilt-from-sections banner ${composed}`
  )

  await page.locator('[data-testid="editor"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\nSee [[pod://personal-operator/evidence/notes/release-thoughts.md]].')
  await page
    .locator('[data-testid="lint-diagnostic"]', { hasText: /restricted collection/i })
    .first()
    .waitFor({ timeout: 5000 })
  const lastLine = await page.locator('.cm-lineNumbers .cm-gutterElement').last().textContent()
  check('Checks match the folded editor gutter', (await page.getByTestId('lint-diagnostic').first().innerText()).includes('Line ' + lastLine), 'Line ' + lastLine)
  await page.getByTestId('source-toggle').click()
  const writeLine = await page.locator('.cm-lineNumbers .cm-gutterElement').last().textContent()
  const issue = page.getByTestId('lint-diagnostic').filter({ hasText: /restricted collection/i }).first()
  check('Write and Source report the same source location', writeLine === lastLine &&
    (await issue.innerText()).includes('Line ' + lastLine), JSON.stringify({ writeLine, lastLine }))
  await page.getByTestId('source-toggle').click()
  const disabled = await page.locator('[data-testid="propose-update"]').isDisabled()
  await page.getByText('More', { exact: true }).first().click()
  check('Unsent changes show the proposed text', await page.getByText('Unsent changes', { exact: true }).isVisible() &&
    (await page.getByLabel('What changes').innerText()).includes('release-thoughts.md'), 'Draft comparison')
  check('editor: inline lint blocks a cross-pod link', disabled, `pod-boundary diagnostic shown; propose disabled=${disabled}`)

  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  await page.getByTestId('source-toggle').click()
  const raw = await page.locator('[data-testid="editor"] .cm-content').innerText()
  await page.getByTestId('propose-rationale').fill('Clarify the release window.')
  const button = page.getByRole('button', { name: /send for review/i })
  const enabled = await button.isEnabled()
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/v1/kb/proposals'), { timeout: 10_000 }),
    button.click({ timeout: 5000 }),
  ])
  await page.getByTestId('proposal-result').waitFor({ timeout: 5000 })
  check('Filing confirms the review request', await page.getByText('Release Policy v2 is sent for review', { exact: true }).count() > 0, 'Confirmation')
  check(
    'editor: propose update files a source without scope:',
    !/^scope:/m.test(raw) && enabled && response.status() === 201,
    `scope: in source ${/^scope:/m.test(raw)}; button enabled=${enabled}; POST /v1/kb/proposals ${response.status()}`
  )

  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  await page.getByText('More', { exact: true }).first().click()
  await page.locator('[data-testid="rename-open"]').click()
  await page.locator('[data-testid="rename-input"]').fill(RENAMED_URI)
  await page.locator('[data-testid="rename-preview"]').click()
  await page.locator('[data-testid="rename-summary"]').waitFor()
  const previews = await page.getByTestId('rename-change').evaluateAll(els => els.map(el => el.getAttribute('data-uri') ?? '').sort())
  const details = page.locator('.ks-rename details')
  await details.locator('summary').click()
  const rows = await details.locator('div:has(> pre):visible').evaluateAll(els => els.map(el => ({
    uri: el.querySelector('code')?.innerText ?? '',
    before: el.querySelector('pre')?.innerText ?? '',
    after: el.querySelector<HTMLPreElement>('pre + pre')?.innerText ?? '',
  })))
  await details.locator('summary').click()
  const sources = EXPECTED_RENAME_SOURCES.filter((u) => rows.some((r) => r.uri === u))
  const addresses = rows.map(row => row.uri).sort()
  const exact = previews.length === rows.length && previews.every((uri, i) => uri === addresses[i]) &&
    rows.every(r => r.before.includes(V2_URI) && r.after.includes(RENAMED_URI))
  const strays = rows.filter((r) => !EXPECTED_RENAME_SOURCES.includes(r.uri)).length
  const edgeRows = rows.filter((r) => r.before.includes('to:')).length
  const planner = await page.locator('[data-testid="rename-source"]').getAttribute('data-source')
  check(
    'rename: dry-run previews exact wikilinks',
    planner === 'engine' && sources.length === EXPECTED_RENAME_SOURCES.length && strays === 0 && edgeRows > 0 && exact,
    `planner ${planner}; ${rows.length} changes (${edgeRows} frontmatter edges); ${sources.length}/${EXPECTED_RENAME_SOURCES.length} expected sources, ${strays} others; before/after shown=${exact}; summary "${(await page.locator('[data-testid="rename-summary"]').innerText()).replace(/\s+/g, ' ')}"`
  )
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
      const response = g.mode === 'impact' ? page.waitForResponse('**/v1/kb/graph/*?depth=2') : null
      await open(page, g.path, '[data-testid="graph-svg"]')
      await page.waitForTimeout(150)
      const arrows = await page.locator('.ks-gsvg__edge').evaluateAll(paths => {
        const boxes = Array.from(document.querySelectorAll<SVGRectElement>('.ks-gsvg__box'), rect => rect.getBBox())
        return paths.length > 0 && paths.every(el => {
          const path = el as SVGPathElement
          const style = getComputedStyle(path)
          if (style.markerEnd === 'none' || !path.getAttribute('aria-label')) return false
          return [0, 8].every(offset => {
            const p = path.getPointAtLength(path.getTotalLength() - offset)
            return boxes.every(b => p.x < b.x || p.x > b.x + b.width || p.y < b.y || p.y > b.y + b.height)
          })
        })
      })
      check('visible directional arrows ' + g.mode + ' ' + scheme, arrows, 'tips and bases clear of all boxes')
      if (response) {
        const graph = KbGraphResponse.parse(await (await response).json())
        const titles = new Map(graph.nodes.map(node => [node.uri, node.title]))
        const sentences = new Set<string>()
        for (const edge of graph.edges) {
          if (!['cites', 'evidence', 'governs'].includes(edge.kind)) continue
          const source = titles.get(edge.src_uri)
          const target = titles.get(edge.dst_uri)
          sentences.add(`${source} depends on ${target}.`)
          if (edge.kind === 'governs') sentences.add(`${target} depends on ${source}.`)
        }
        const spoken = await page.locator('.ks-gsvg__edge').evaluateAll(paths => paths.map(path => path.getAttribute('aria-label')))
        check('Depends on it follows server links ' + scheme, spoken.length > 0 && spoken.every(label => label && sentences.has(label)), spoken.join(' | '))
      }
      if (g.mode === 'lineage') check('history direction', await page.getByText('replaced by', { exact: true }).isVisible() &&
        await page.getByRole('img', { name: /Release Policy v1 is replaced by Release Policy v2/i }).count() === 1, 'replacement sentence')
      const r = await labelCollisions(page)
      const links = await page.locator('[data-testid="graph-svg"] a[role="link"][tabindex="0"][aria-label]').count()
      check(
        `graph: ${g.mode} labels never overlap @ 1440 ${scheme}`,
        r.labels > 0 && r.collisions === 0,
        `${r.labels} labels, ${r.collisions} intersections ${r.pairs.join(' | ')}; ${links} keyboard links`
      )
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await open(page, '/graph?mode=neighbourhood', '[data-testid="focus-picker-trigger"]')
  await page.getByTestId('focus-picker-trigger').click()
  await page.getByTestId('focus-picker-input').waitFor()
  const choices = await page.getByTestId('focus-picker-option').count()
  check('Map suggests linked documents before typing', choices > 0 && choices <= 8, String(choices))
  await page.keyboard.press('Escape')
  await page.getByTestId('graph-legend').locator('summary').click()
  check('Legend explains direction', (await page.getByTestId('graph-legend').innerText()).includes('Arrows point'), 'Direction')
  await open(page, '/graph?mode=cluster', '[data-testid="graph-canvas"]')
  await page.waitForTimeout(400)
  const placed = Number((await page.locator('[data-testid="graph-canvas"]').getAttribute('data-labels')) ?? '0')
  const canvas = page.getByTestId('graph-canvas')
  const allNodes = await canvas.getAttribute('aria-label')
  await page.locator('#ks-graph-search').fill('Release Policy v2')
  await page.getByRole('button', { name: 'Find', exact: true }).click()
  await page.getByTestId('inspector-open').waitFor()
  const focusedCount = (await canvas.getAttribute('aria-label'))?.split(' ')[3]
  await canvas.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  check('Find labels every direct neighbour in the sample', await canvas.getAttribute('data-labels') === focusedCount, focusedCount ?? 'Missing count')
  check('Find focuses the map on direct connections', await canvas.getAttribute('aria-label') !== allNodes, 'Focused map')
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  check('Fit restores all documents', await canvas.getAttribute('aria-label') === allNodes, 'Full map')
  check('graph: cluster map places labels', placed > 0, `${placed} labels placed without overlap`)
  const totals = await page.locator('[data-testid="graph-totals"]').innerText()
  const kpis = await page.locator('.ks-kpi').count()
  check('graph: one calm totals line, no KPI cards', kpis === 0 && /\d/.test(totals), totals.replace(/\s+/g, ' '))

  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, `/graph?mode=neighbourhood&focus=${encodeURIComponent(V2_URI)}`, '[data-testid="list-twin"]')
  const px = await overflow(page)
  const links = await page.locator('[data-testid="twin-link"]').count()
  const toggle = await page.getByTestId('graph-view-graph').innerText()
  check(
    'graph: 390px opens the List twin with no overflow',
    px === 0 && links > 0 && toggle === 'Map',
    `overflow ${px}px; ${links} list links; toggle "${toggle}"`
  )
  await page.setViewportSize({ width: 1440, height: 900 })
}

async function healthToGraph(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/health?queue=overdue-runbooks', '[data-testid="queue-meta"][data-queue="overdue-runbooks"]')
  const summary = await page.locator('[data-testid="health-summary"] [role="tab"]').count()
  check('health: tabs list every metric', summary === 4 && await page.locator('.ks-more-queues button').count() === 5, `${summary} rows`)
  const rows = Number(await page.getByTestId('queue-meta').getAttribute('data-rows'))
  check('Queue links directly to the map', await page.getByTestId('open-in-graph').isVisible(), 'No menu needed')
  await page.getByTestId('open-in-graph').click()
  await page.waitForURL((u) => u.pathname.endsWith('/graph') && u.searchParams.get('set') === 'queue:overdue-runbooks', { timeout: 5000 })
  const banner = page.getByTestId('set-banner')
  await banner.waitFor()
  const size = Number(await banner.getAttribute('data-size'))
  const text = (await banner.innerText()).replace(/\s+/g, ' ')
  const grouping = page.getByRole('combobox', { name: 'Group by' })
  check('Map groups through one menu', await grouping.isVisible(), 'Group by')
  await grouping.click()
  await page.getByRole('option', { name: 'Group by Type', exact: true }).click()
  await page.locator('[data-testid="graph-node"][data-dim="true"]').first().waitFor({ timeout: 5000 })
  const dim = await page.locator('[data-testid="graph-node"][data-dim="true"]').count()
  const lit = await page.locator('[data-testid="graph-node"]:not([data-dim])').count()
  check(
    'health → graph: Open in Graph highlights the queue',
    size === rows && dim > 0 && lit > 0 && /Highlighting .*Past its end date/i.test(text),
    `set=queue:overdue-runbooks; ${size} docs (queue ${rows}); ${lit} lit, ${dim} dimmed; "${text}"`
  )
  await page.getByTestId('set-back').click()
  await page.waitForURL((u) => u.pathname.endsWith('/health'), { timeout: 5000 })
  await page.locator('[data-testid="queue-meta"][data-queue="overdue-runbooks"]').waitFor({ timeout: 5000 })
  check('health → graph: Back to Health restores the queue', new URL(page.url()).searchParams.get('queue') === 'overdue-runbooks', page.url())

  await open(page, '/health?queue=broken-links', '[data-testid="queue-meta"][data-queue="broken-links"]')
  const breakdown = page.getByTestId('links-breakdown')
  await breakdown.waitFor({ state: 'attached' })
  check('Links breakdown is visible before opening developer information', await breakdown.isVisible(), 'Health')
  await breakdown.waitFor({ timeout: 5000 })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('health-summary').getByRole('tab').nth(2).waitFor({ state: 'detached' })
  check('Phone keeps the link and summary queues in view', await page.getByTestId('health-summary').getByRole('tab').count() === 2, 'Health')
  await page.locator('.ks-more-queues > summary').click()
  check('Phone keeps map and additional queues in More', await page.getByTestId('open-in-graph').isVisible() &&
    await page.getByTestId('queue-long-drafts').isVisible(), 'Health')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1440, height: 900 })
  const head = (await breakdown.locator('thead').innerText()).replace(/\s+/g, ' ')
  check(
    'health: lens-honest links breakdown (operator)',
    (await breakdown.getAttribute('data-operator')) === 'true' && /Missing.*Hidden.*Held back.*Incorrectly formatted/.test(head),
    head
  )
  if (!await page.getByTestId('health-view').isVisible()) await page.locator('.ks-more-queues > summary').click()
  const held = page.getByRole('table', { name: 'Linked files held back' })
  await held.waitFor({ timeout: 5000 })
  check('health: held files remain available below the queue',
    await held.locator('tbody tr').count() > 0 && await page.getByTestId('health-view').evaluate(el => el.getBoundingClientRect().top < innerHeight),
    await held.innerText().then(text => text.split('\n').length + ' files'))
  await page.getByTestId('health-view').click()
  await page.getByTestId('health-view-timeline').click()
  await page.locator('[data-testid="health-timeline"] .ks-timeline__month').first().waitFor({ timeout: 5000 })
  const months = await page.locator('[data-testid="health-timeline"] .ks-timeline__month').count()
  check('health: timeline view groups by month', months > 0, `${months} months`)
}

async function libraryPreview(page: Page) {
  await open(page, '/library', '[data-testid="library-preview"]')
  await page.getByLabel('Search documents').fill('Release Policy')
  const filtered = await page.getByTestId('library-count').getAttribute('data-count')
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  await page.getByTestId('library-open-in-graph').click()
  await page.getByTestId('set-banner').waitFor()
  check('Map highlights the filtered list without exposing search text',
    !page.url().includes('Release') && await page.getByTestId('set-banner').getAttribute('data-size') === filtered, String(filtered))
  await page.getByTestId('set-back').click()
  await page.getByTestId('library-count').waitFor()
  check('Map returns to the same Library search', await page.getByLabel('Search documents').inputValue() === 'Release Policy', 'Restored')
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/library', '[data-testid="library-preview"]')
  const trigger = page.getByTestId('library-preview').first()
  await trigger.locator('xpath=ancestor::tr').locator('td').last().click()
  const pop = page.getByTestId('library-preview-popover')
  await pop.waitFor()
  check('Kind stays in the desktop preview table', await page.locator('.ks-library__table th').filter({ hasText: 'Kind' }).first().isVisible(), 'Library')
  check('Library preview opens a dialog', await page.getByRole('dialog').isVisible(), 'Panel mounted')
  const width = await pop.evaluate((el) => el.getBoundingClientRect().width)
  await page.locator('[data-testid="preview-inbound"]').filter({ hasNotText: '…' }).waitFor({ timeout: 5000 })
  const panel = page.getByRole('dialog')
  const path = await trigger.getAttribute('href')
  check('Preview actions target the selected document',
    !!path && await page.getByTestId('preview-open').getAttribute('href') === path &&
    await panel.getByRole('link', { name: 'Edit' }).getAttribute('href') === path.replace('/doc/', '/edit/') &&
    await panel.getByRole('link', { name: 'Map' }).getAttribute('href') === '/graph?focus=' + encodeURIComponent('pod://' + path.slice(5)) &&
    await panel.getByRole('button', { name: 'Copy link' }).isVisible(), path ?? '')
  const inbound = await page.getByTestId('preview-inbound').innerText()
  const controls = await Promise.all(
    [
      page.getByLabel('Search documents'),
      page.getByRole('button', { name: 'Filter', exact: true }),
      page.getByRole('combobox', { name: 'View' }),
      page.getByRole('combobox', { name: 'Collection', exact: true }),
    ].map((control) => control.boundingBox())
  )
  const ys = controls.map((box) => box?.y ?? -100)
  const [searchY, filterY, viewY, collectionY] = ys as [number, number, number, number]
  check('New document is outlined beside preview', await page.getByRole('link', { name: 'New document', exact: true }).evaluate(el => {
    const style = getComputedStyle(el)
    return style.backgroundColor !== getComputedStyle(document.querySelector('[data-testid=preview-open]')!).backgroundColor &&
      style.borderTopColor !== 'rgba(0, 0, 0, 0)'
  }), 'Open is primary')
  check('Search and Filter above collection and view beside preview',
    Math.abs(searchY - filterY) < 8 && Math.abs(viewY - collectionY) < 8 && viewY > searchY, ys.join(', '))
  await page.keyboard.press('Escape')
  await pop.waitFor({ state: 'detached' })
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  check(
    'library: Preview opens, Esc closes and returns focus',
    width <= 520 && /^\d/.test(inbound) && focused === 'library-preview',
    `width ${Math.round(width)}px; links in ${inbound}; focus on ${focused}`
  )
  await page.getByTestId('browse-button').click()
  const selected = page.locator('.ks-tree__doc[aria-current]')
  check('Folders opens to the previewed document', await selected.getAttribute('href') === path, 'Selected document')
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="library-preview"]').nth(1).focus()
  await page.keyboard.press('p')
  await pop.waitFor()
  await page.mouse.click(5, 5)
  await pop.waitFor({ state: 'detached' })
  check('Outside press closes preview', !(await pop.isVisible()), 'Panel dismissed')
  await trigger.focus()
  await page.keyboard.press('Space')
  await pop.waitFor()
  await page.locator('.aui-side-panel__heading button').first().click()
  await pop.waitFor({ state: 'detached' })
  check('library: p previews the focused row; Close dismisses', true, 'popover opened with p and closed with Close')
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  await page.getByRole('combobox', { name: 'Group by' }).click()
  await page.getByRole('option', { name: 'Type', exact: true }).click()
  await page.locator('[data-testid="library-group-section"]').nth(1).waitFor({ timeout: 5000 })
  const groups = await page.locator('[data-testid="library-group-section"]').count()
  check('library: group by type', groups > 1, `${groups} groups`)
  const graphHref = await page.getByTestId('library-open-in-graph').getAttribute('href')
  check('library: Open in Graph carries the filters', /\/graph\?mode=overview&set=library%3A/.test(graphHref ?? ''), graphHref ?? '')
}

async function editorReview(page: Page) {
  const path = V2.replace('/doc', '/edit')
  await page.route('**/v1/kb/docs/*/raw', async route => {
    const json = await (await route.fetch()).json()
    json.markdown = '---\ntitle: [broken\n---\n\n# Policy'
    await route.fulfill({ json })
  }, { times: 1 })
  await open(page, path, '.cm-content')
  await page.getByTestId('frontmatter-open').click()
  await page.getByText('Fix line 2 in the Markdown').waitFor()
  check('Details highlights the invalid line and blocks Apply',
    (await page.locator('.cm-activeLine').innerText()).includes('title: [broken') && await page.getByTestId('fm-apply').isDisabled(),
    'Invalid document title')

  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, path + '?pane=split', '.cm-content')
  await page.locator('.cm-content').focus()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\n\nSchedule the morning release.')
  const excerpt = page.locator('.ks-edit-excerpt').filter({ hasText: 'Schedule the morning release.' })
  await excerpt.waitFor()
  check('Phone split view shows the excerpt once', !await page.getByLabel('What changes').isVisible(), 'Review card')
  await page.getByText('More', { exact: true }).first().click()
  await page.getByRole('button', { name: 'Discard', exact: true }).click()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  check('Phone split view keeps the draft when discard is cancelled', await excerpt.isVisible(), 'Changed line')
  await page.getByTestId('editor-pane-write').click()
  const footer = page.locator('.ks-review footer')
  await footer.getByRole('button', { name: 'Discard', exact: true }).waitFor()
  check('Phone review keeps both actions together', await footer.getByTestId('propose-update').isVisible(), 'Review footer')
  await page.setViewportSize({ width: 1440, height: 900 })
}

async function largeDraft(page: Page) {
  const raw = '**/v1/kb/docs/*/raw'
  await page.route(raw, async (route) => {
    const json = await (await route.fetch()).json()
    json.markdown = (json.markdown + '\n' + ('A sentence about support. '.repeat(4) + '\n\n').repeat(2000)).slice(0, 200000)
    await route.fulfill({ json })
  })
  await open(page, V2.replace('/doc', '/edit'), '.cm-content')
  await page.unroute(raw)
  await page.getByTestId('propose-rationale').fill('Check a long draft')
  await page.locator('.cm-content').focus()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('More', { delay: 35 })
  await page.getByText('Checking…', { exact: true }).waitFor()
  check('200,000 characters wait for validation', await page.getByTestId('propose-update').isDisabled(), 'No sending pending checks')
  await page.getByTestId('frontmatter-status').filter({ hasText: 'Details valid' }).waitFor({ state: 'attached' })
  await page.getByTestId('propose-update').click({ trial: true })
}
async function editorAuthoring(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/edit/archway/law/policies/release-policy-v2.md', '[data-testid="editor"] .cm-content')
  const write = await page.getByTestId('editor-pane-write').getAttribute('aria-selected')
  await page.getByTestId('editor-pane-preview').click()
  const preview = page.getByTestId('editor-preview')
  await preview.waitFor()
  const font = await preview.evaluate((el) => getComputedStyle(el.querySelector('p, li, h2') ?? el).fontFamily)
  check(
    'editor: Write by default at 1440 with a Sans preview',
    write === 'true' && /Instrument Sans/.test(font) && !/Serif/.test(font),
    `write pressed=${write}; preview font ${font}`
  )
  await page.getByTestId('editor-pane-preview').click()
  await page.locator('.ks-editor__panes[data-pane="preview"]').waitFor({ timeout: 5000 })
  const hidden = await page.locator('[data-testid="editor"]').isHidden()
  await page.getByTestId('editor-pane-write').click()
  await page.locator('.ks-editor__panes[data-pane="write"]').waitFor({ timeout: 5000 })
  check('editor: Preview hides the editor', hidden, `editor hidden in Preview=${hidden}`)

  await page.locator('[data-testid="editor"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\nSee [[deploy check')
  const option = page.locator('.cm-tooltip-autocomplete li', { hasText: 'Deploy Checklist' }).first()
  await option.waitFor({ timeout: 5000 })
  // CodeMirror ignores Enter for 75 ms after the completion list opens.
  await page.waitForTimeout(100)
  await page.keyboard.press('Enter')
  const link = `See [[${DEPLOY_URI}|Deploy Checklist]]`
  const completed = page.locator('[data-testid="editor"] .cm-line').filter({ hasText: link })
  await completed.waitFor()
  const text = await completed.textContent() ?? ''
  check('editor: [[ completes to a pod:// wikilink', text === link, text)

  await page.getByTestId('frontmatter-open').click()
  await page.getByTestId('frontmatter-drawer').waitFor()
  const details = await page.getByTestId('frontmatter-drawer').innerText()
  check('Details names access and replacement fields', ['Access level', 'Audience', 'Replaces'].every(label => details.includes(label)), 'Draft fields')
  await page.getByTestId('fm-scope').fill('team:release')
  await page.getByTestId('fm-apply').click()
  await page.getByTestId('frontmatter-drawer').waitFor({ state: 'hidden' })
  check(
    'editor: Details returns focus after Apply',
    await page.getByTestId('frontmatter-open').evaluate((el) => el === document.activeElement),
    'focus on Details'
  )
  // CodeMirror only renders the current viewport.
  const content = page.locator('[data-testid="editor"] .cm-content')
  await content.focus()
  await page.keyboard.press('ControlOrMeta+Home')
  if (await page.locator('.ks-writing').isVisible()) await page.getByTestId('source-toggle').click()
  await content.getByText('scope: team:release', { exact: true }).waitFor()
  const frontmatter = await content.innerText()
  await page.keyboard.press('ControlOrMeta+End')
  await content.getByText('Deploy Checklist]]', { exact: false }).last().waitFor()
  const after = frontmatter + '\n' + (await content.innerText())
  check(
    'editor: Frontmatter drawer writes back to the Markdown',
    /^scope: team:release$/m.test(after) && after.includes(`[[${DEPLOY_URI}|Deploy Checklist]]`),
    'scope: team:release written; body kept'
  )

  await open(page, '/edit/archway/law/policies/release-policy-v2.md?focus=frontmatter', '[data-testid="frontmatter-drawer"]')
  check('editor: ?focus=frontmatter opens the drawer', await page.getByTestId('frontmatter-drawer').isVisible(), 'drawer open on load')
  await page.keyboard.press('Escape')
}

async function unreadable(page: Page) {
  const missing = /\/v1\/kb\/docs\/[^/]+(?:\/raw)?$/

  await open(page, '/proposals', '[data-testid=proposal-item]')
  await page.getByRole('button', { name: 'Review several' }).click()
  const id = await page.getByTestId('proposals-requests').getByTestId('proposal-item').first().getAttribute('data-proposal-id')
  await page.route(missing, (route) => route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'Unavailable' } } }))
  await open(page, '/proposals?id=' + id, '[data-testid=proposal-detail] [role=alert]')
  check('Missing proposal target explains why', (await page.getByTestId('proposal-detail').innerText()).includes('This item no longer exists.'), '404')
  check(
    'Unreadable target cannot be approved',
    (await page.getByTestId('accept').isDisabled()) && (await page.locator('[aria-current=true][data-proposal-id]').getAttribute('data-proposal-id')) === id,
    'Requested proposal retained'
  )
  const endpoint = '**/v1/kb/proposals/' + id + '/decision'
  await page.route(endpoint, (route) => route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'Already decided' } } }))
  await page.keyboard.press('d')
  await page.waitForFunction(() => document.activeElement?.id === 'ks-decline-code')
  await page.locator('#ks-decline-code').click()
  const reasons = await page.getByRole('option').allTextContents()
  await page.getByRole('option', { name: /Bad or stale data/ }).click()
  check('The dialog offers all five decline codes', ['Missing business rule', 'Wrong judgment', 'Wrong tone or creative', 'Bad or stale data', 'Timing only']
    .every(label => reasons.some(reason => reason.includes(label))), reasons.join(', '))
  const request = page.waitForRequest(endpoint)
  await page.getByTestId('decline').click()
  const body = (await request).postDataJSON()
  check('Decline unreadable target with reason', body.decision === 'decline' && body.decline_code === 'bad_or_stale_data', body.decline_code)
  await page.getByTestId('decision-message').waitFor()
  check('A conflict keeps the refusal and locks the decision', (await page.getByTestId('decision-message').innerText()).includes('Already decided') &&
    await page.getByTestId('decision-panel').count() === 0, 'No second decision')
  await page.unroute(endpoint)
  await page.unroute(missing)
}

async function proposalsTriage(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/proposals', '[data-testid="proposal-item"]')
  check('Proposals opens with a single list', !await page.getByTestId('proposals-suggestions').isVisible() && await page.getByRole('list', { name: 'Proposals', exact: true }).isVisible(), 'Plain list')
  await page.getByRole('button', { name: 'Review several', exact: true }).first().click()
  const requests = await page.getByTestId('proposals-requests').isVisible()
  const batch = page.getByTestId('proposal-batch').filter({ hasText: 'Codex filed' }).first()
  const head = (await batch.getByTestId('batch-toggle').innerText()).replace(/\s+/g, ' ')
  await batch.locator('[data-testid="proposal-item"]').first().click()
  const pills = await batch.getByTestId('proposal-item').first().getByTestId('agent-pill').count()
  check(
    'proposals: Requests and Suggestions, one agent batch',
    requests &&
      /^Codex filed 3 proposals · (\d{1,2}:\d\d|[A-Z][a-z]{2})/.test(head) &&
      Date.parse(await batch.locator('time').first().getAttribute('datetime') ?? '') === Date.parse('2026-12-23T14:02:00Z') &&
      pills > 0,
    `"${head}"; ${pills} agent pills`
  )

  await page.getByTestId('proposal-detail').locator('.ks-changes').waitFor()
  if (!await page.getByTestId('diff-mode-split').isVisible()) await page.getByTestId('proposal-detail').getByText('For developers', { exact: true }).click()
  await page.getByTestId('diff-mode-split').click()
  await page.locator('[data-testid="proposal-diff"][data-mode="split"]').waitFor()
  await page.getByTestId('diff-mode-rendered').click()
  await page.locator('[data-testid="proposal-detail"] [data-testid="editor-preview"]').waitFor()
  check('proposals: Split and Rendered diff views', true, 'split rows and rendered Markdown shown')
  check('Decisions available in Preview', await page.getByTestId('accept').isEnabled(), 'Current document loaded')
  const previewDecision = page.locator('.ks-decision')
  check('Preview names the change before approval', /Adds \d+ lines?, removes \d+/.test(await previewDecision.innerText()), 'Line counts above Approve')
  await previewDecision.getByRole('button', { name: 'Review changes' }).click()
  await page.locator('.ks-changes').waitFor()
  await page.getByTestId('diff-mode-unified').click()

  check('Open requests omit repeated state chips', !await page.locator('[data-testid=proposal-item][data-status=open]').getByText('Open', { exact: true }).count(), 'Open tab')
  const current = async () => page.locator('[data-testid="proposal-item"][aria-current="true"]').getAttribute('data-proposal-id')
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  const before = await current()
  await page.keyboard.press('j')
  const afterJ = await current()
  await page.keyboard.press('k')
  const afterK = await current()
  await page.locator('[data-testid=accept]:enabled').waitFor()
  await page.keyboard.press('a')
  const armed = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  const stillOpen = await page.locator('[data-testid="proposal-item"][aria-current=true][data-status=open]').count()
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('d')
  await page.waitForFunction(() => document.activeElement?.id === 'ks-decline-code')
  await page.keyboard.press('2')
  const code = await page.locator('#ks-decline-code').innerText()
  check(
    'proposals: keyboard triage (j/k, a arms only, d then 1–5)',
    afterJ !== before && afterK === before && armed === 'accept' && stillOpen > 0 && /wrong judgment/i.test(code),
    `j ${before?.slice(-4)}→${afterJ?.slice(-4)}, k →${afterK?.slice(-4)}; a focused ${armed}, still open=${stillOpen > 0}; d,2 → ${code}`
  )

  await page.getByRole('button', { name: 'Cancel' }).click()
  await batch.getByTestId('accept-all-clean').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('.ks-changes').first().waitFor()
  check(
    'Batch compares each target',
    (await dialog.locator('.ks-changes').count()) === 3 && (await dialog.locator('.ks-batch-scroll > article').count()) === 3,
    'All changes expanded'
  )
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'accept-all-clean')
  await batch.getByTestId('accept-all-clean').click()
  const list = '**/v1/kb/proposals*'
  await page.route(
    list,
    async (route) => {
      const json = await (await route.fetch()).json()
      for (const p of json.proposals) p.proposed_markdown += ' changed'
      await route.fulfill({ json })
    },
    { times: 1 }
  )
  await page.getByRole('button', { name: 'Approve 3 changes' }).click()
  await dialog.getByRole('alert').filter({ hasText: 'changed' }).waitFor()
  check('Re-read detects a changed batch', await dialog.getByRole('button', { name: 'Approve 3 changes' }).isDisabled(), 'Review required again')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await batch.getByTestId('accept-all-clean').click()
  await page.getByRole('button', { name: 'Approve 3 changes' }).click()
  const progress = page.getByTestId('batch-progress')
  await progress.filter({ hasText: /Approved 3 of 3/ }).waitFor({ timeout: 10_000 })
  const left = await page.getByTestId('proposal-batch').filter({ hasText: 'Codex filed' }).count()
  check(
    'proposals: Accept all clean decides the batch in order',
    left === 0,
    `${(await progress.innerText()).replace(/\s+/g, ' ')}; Codex batch left in Open: ${left}`
  )
}

async function timeTravel(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const path = '/retrieval?q=release%20freeze&as_of=2026-08-01'
  await open(page, path, '[data-testid="as-of-diff"]')
  const summary = await page.getByTestId('as-of-diff-summary').innerText()
  const left = await page.getByTestId('as-of-left').allInnerTexts()
  check(
    'time-travel: now-vs-then diff',
    /^\+\d+ entered · -[1-9]\d* left · \d+ rank changes?$/.test(summary) && left.some((t) => /freeze/i.test(t)),
    `${summary}; left: ${left.join(' | ')}`
  )
  await page.getByTestId('as-of').locator('summary').click()
  const caption = await page.getByTestId('as-of-caption').innerText()
  check('time-travel: honesty caption visible with date controls', caption.includes('does not restore earlier wording'), caption)
  await page.reload({ waitUntil: 'load' })
  await page.getByTestId('debug-examples').waitFor()
  check('reload forgets the legacy question', await page.getByTestId('debug-query').inputValue() === '' &&
    !new URL(page.url()).searchParams.has('q'), 'empty search')
  await page.getByTestId('debug-query').fill('release freeze')
  await page.getByTestId('debug-run').click()
  await page.getByTestId('as-of-diff').waitFor({ timeout: 20_000 })
  const date = await page.getByTestId('as-of-date').inputValue()
  check(
    'time-travel: as_of deep link survives reload',
    date === '2026-08-01' && page.url().includes('as_of=2026-08-01'),
    `date input ${date}; ${new URL(page.url()).search}`
  )
  await page.getByTestId('as-of').locator('summary').click()
  await page.getByTestId('as-of-now').click()
  await page.waitForFunction(() => !location.search.includes('as_of='))
  await page.getByTestId('as-of-diff').waitFor({ state: 'detached', timeout: 10_000 })
  await page.locator('[data-testid="hit-row"]').first().waitFor()
  check(
    'time-travel: Now clears as_of',
    (await page.getByTestId('as-of-diff').count()) === 0 && (await page.getByTestId('as-of-date').inputValue()) === '',
    new URL(page.url()).search
  )

  await open(page, `${V2}?as_of=2026-05-01`, '[data-testid="doc-as-of-banner"]')
  const banner = page.getByTestId('doc-as-of-banner')
  const valid = await banner.getAttribute('data-valid')
  const text = (await banner.innerText()).replace(/\s+/g, ' ')
  check(
    'reader: as-of banner marks a not-yet-valid document',
    valid === 'false' && text.includes('This version was not in force on 1 May') && text.includes('This check uses the current text.'),
    text
  )
  await page.getByTestId('doc-as-of-open').click()
  await page.getByTestId('doc-as-of-back').click()
  await page.waitForFunction(() => !location.search.includes('as_of='))
  await page.getByTestId('doc-as-of-banner').waitFor({ state: 'detached', timeout: 10_000 })
  check('reader: Back to current clears as_of', (await page.getByTestId('doc-as-of-banner').count()) === 0, new URL(page.url()).search || '(no query)')
}

async function telemetry(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/retrieval?tab=telemetry', '[data-testid="zero-hit-row"]')
  const stats = (await page.getByTestId('telemetry-stats').innerText()).replace(/\s+/g, ' ')
  check('telemetry: stats strip with p50/p95', /Questions\s*[\d,]+/i.test(stats) && /Typical time\s*\d+ ms\s*Slow ones \d+ ms/i.test(stats), stats)
  const firstQuery = (await page.locator('[data-testid="zero-hit-row"] td').first().innerText()).trim()
  await page.getByTestId('telemetry-new-doc').first().click()
  await page.waitForURL('**/new?**')
  await page.getByTestId('new-title').waitFor()
  const title = await page.getByTestId('new-title').inputValue()
  check('telemetry: zero-hit query prefills New document', title === firstQuery && new URL(page.url()).search === '?question=1', 'Question transferred without URL text')

  const firstLine = page.locator('.cm-content .cm-line').first()
  await firstLine.waitFor()
  check('Answer starts at the question heading', (await page.locator('.cm-content').innerText()).trimStart().split('\n')[0] === firstQuery &&
    !await page.locator('.cm-lineNumbers').isVisible(), 'Heading without source marks')
  await page.getByTestId('source-toggle').click()
  check('Answer metadata remains editable', (await firstLine.innerText()).startsWith('---'), 'Raw source')

  await open(page, '/retrieval?tab=telemetry', '[data-testid="telemetry-event"]')
  await page.getByTestId('telemetry-event').filter({ hasText: 'deploy checklist rollback' }).first().click()
  const panel = page.getByTestId('replay-panel')
  await panel.waitFor()
  const extraWidth = await page.getByTestId('telemetry-replay').locator('.ks-table-wrap').evaluate(el => el.scrollWidth - el.clientWidth)
  check('telemetry: recent questions fit beside the open panel', extraWidth === 0, `${extraWidth}px overflow`)
  const sections = await panel.getByTestId('replay-section').count()
  const note = await panel.getByTestId('replay-note').innerText()
  const heading = (await panel.locator('h3').innerText()).replace(/\s+/g, ' ')
  check(
    'telemetry: event replay shows what the principal received',
    heading.includes('deploy checklist rollback') && sections >= 1 && note.startsWith('Resolved'),
    `${heading}; ${sections} sections; ${note}`
  )
  const retryQuestion = page.getByRole('link', { name: 'Try this question' })
  check('Try this question keeps the text out of the address', await retryQuestion.getAttribute('href') === '/retrieval', 'In-memory query')
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  const replay = page.getByTestId('telemetry-event').filter({ hasText: 'deploy checklist rollback' }).first()
  const rowVisible = () => replay.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    return bounds.top >= 56 && bounds.bottom <= innerHeight
  })
  await replay.and(page.locator(':focus')).waitFor()
  check('Escape restores the visible question', await rowVisible() && await replay.evaluate(el => document.activeElement === el), 'Back to the selected question')
  const field = page.getByTestId('debug-query')
  for (const attempt of ['first', 'after editing']) {
    await replay.click()
    await panel.waitFor()
    check(`Question stays beside its replay: ${attempt}`, await rowVisible(), 'Selected row in view')
    await retryQuestion.press('Enter')
    await field.and(page.locator(':focus')).waitFor()
    check(`Try this question: ${attempt}`, await field.inputValue() === heading &&
      await field.evaluate(el => document.activeElement === el) && !new URL(page.url()).searchParams.has('q'),
      'The chosen question is in the focused search field only')
    if (attempt === 'first') await field.fill('Unsubmitted edit')
    await page.getByTestId('tab-telemetry').click()
  }
  await page.getByTestId('deadwood-health').click()
  await page.waitForURL('**/health?queue=orphans')
  check('telemetry: deadwood opens Health', new URL(page.url()).search === '?queue=orphans', page.url())
}

async function day0(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/', '[data-testid="pod-card"]')
  await page.getByRole('table', { name: 'Changed recently' }).waitFor()
  await page.getByTestId('attention-proposals').waitFor()
  check('Demo is labeled', await page.getByText('Sample data', { exact: true }).isVisible(), 'Sample data')
  check(
    'Home shows review actions, linked collection cards and recent changes',
    (await page.getByTestId('attention-proposals').isVisible()) && (await page.locator('a[data-testid="pod-card"][href^="/library?pod="]').count()) > 0 &&
      (await page.getByRole('table', { name: 'Changed recently' }).isVisible()),
    'Proposals and collections loaded'
  )
  await open(page, '/pods/setup', '[data-testid="day0-steps"]')
  await page.evaluate(() => localStorage.removeItem('ks:day0'))
  await page.reload({ waitUntil: 'load' })
  // Index completes once the document index has loaded, so wait for the checklist to settle on Connect.
  await page.locator('[data-testid="day0-steps"][data-current="connect"]').waitFor({ timeout: 20_000 })
  const doneAt = async () =>
    page
      .locator('[data-testid^="day0-step-"]')
      .evaluateAll((els) => els.map((e) => `${e.getAttribute('data-testid')?.slice('day0-step-'.length)}=${e.getAttribute('data-done')}`).join(' '))
  const initial = await doneAt()
  check('day0: server facts complete Start and Index', initial.startsWith('start=true index=true connect=false recall=false'), initial)
  await page.getByTestId('day0-step-index').locator('button').click()
  await page.getByTestId('day0-index').click()
  await page.getByRole('button', { name: 'Continue', exact: true }).waitFor()
  check('Index shows three main figures', await page.getByTestId('index-summary').locator('dd').count() === 3, 'Checked, added or updated, held back')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByTestId('day0-mark-connected').click()
  await page.getByTestId('day0-recall-query').fill('release freeze')
  await page.getByTestId('day0-recall-run').click()
  const hit = page.getByTestId('day0-recall-hit')
  await hit.waitFor({ timeout: 10_000 })
  check('Done waits for Continue', await page.getByTestId('day0-step-done').locator('.ks-day0setup__num').innerText() === '5', 'Step still ahead')
  const hitText = (await hit.innerText()).replace(/\s+/g, ' ')
  await page.getByRole('button', {name:'Continue', exact:true}).click()
  await page.getByTestId('day0-live').waitFor({ timeout: 10_000 })
  const after = await doneAt()
  check('day0: recall check completes the checklist', /^First result\s*Found\s+.+/.test(hitText) && (await page.getByText(/On this computer/).count()) > 0 && after.endsWith('done=true'), `${hitText}; ${after}`)

  await open(page, '/pods', '[data-testid="pod-group"]')
  const groups = await page.getByTestId('pod-group').count()
  check('Collections share one heading and address disclosure', await page.locator('.ks-pods__table thead').count() === 1 &&
    await page.locator('.ks-pods summary', { hasText: 'For developers' }).count() === 1, 'One table and one disclosure')
  const personalTone = await page
    .locator('[data-testid="pod"]')
    .filter({ has: page.locator('[data-kind="personal"]') })
    .locator('[data-tone="warning"], [data-tone="danger"]')
    .count()
  check('pods: grouped table rows, no warning tone on personal', groups >= 2 && personalTone === 0, `${groups} groups; ${personalTone} warning chips on personal`)
  const detach = page.getByTestId('detach').first()
  await detach.click()
  const dialog = page.getByRole('dialog')
  check('Only external collections detach, files stay', await page.locator('[data-external="false"] [data-testid=detach]').count() === 0 &&
    (await dialog.innerText()).includes('folder and files stay') && (await dialog.innerText()).includes('search index'), 'External only')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'detach')
  check('Detach returns focus', await detach.evaluate(el => el === document.activeElement), 'Same collection')
  await page.getByTestId('add-collection').click()
  await page.getByTestId('attach-path').fill('sample')
  await page.evaluate(() => history.back())
  await page.getByText('Stay', { exact: true }).click()
  check('Back preserves an unfinished folder', await page.getByTestId('attach-path').inputValue() === 'sample', 'Draft intact')
  await page.getByRole('link', {name:'Cancel'}).click()
  await page.getByText('Leave', { exact: true }).click()
  await page.getByTestId('pod').first().waitFor()

}

async function layoutStates(_page: Page, browser: Browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
  try {
    await page.route('**/v1/kb/graph/**', route => route.fulfill({ status: 500, json: { error: { code: 'unavailable', message: 'Unavailable' } } }))
    await open(page, '/graph?mode=impact&focus=' + V2_URI + '&view=list', '.ks-state--error')
    check('Failed dependency read retains the table and unavailable total',
      await page.getByText('Could not load dependencies', { exact: true }).isVisible() &&
      await page.locator('thead').filter({ hasText: /Depth.*Document.*Via/ }).isVisible() &&
      await page.locator('.ks-graph__totals').filter({ hasText: /^Unavailable$/ }).isVisible(), 'Depends on it')
    await page.unrouteAll()
    const held = Promise.withResolvers<void>()
    await page.route(/\/v1\/kb\/(docs|bases|proposals)$/, async route => {
      await held.promise
      await route.continue()
    })
    try {
      await open(page, '/', '.ks-home')
      const retry = page.getByRole('button', { name: 'Try again', exact: true })
      await retry.first().waitFor()
      check('Slow Home shows one Try again for all pending reads', await retry.count() === 1, 'Home')
    } finally {
      held.resolve()
      await page.unrouteAll({ behavior: 'wait' })
    }
    let malformed = false
    await page.route('**/v1/kb/docs', async route => {
      const json = await (await route.fetch()).json()
      if (malformed) delete json.docs[0].updated_at
      else json.docs = []
      await route.fulfill({ json })
    })
    await open(page, '/', '[data-testid=day0]')
    check('Empty Home emphasizes setup without health totals', await page.locator('.ks-day0 .ks-btn--primary').count() === 1 && !await page.locator('#ks-home-health').count(), 'Empty index')
    malformed = true
    await open(page, '/library', '.ks-library-failure [role=alert]')
    const alert = page.locator('.ks-library-failure [role=alert]').first()
    check('Library names the failed operation', await alert.getByText('The library did not load', { exact: true }).isVisible(), 'Library')
    check('Invalid response explains the cause', (await alert.innerText()).includes('The server returned data Knowledge could not read.'), 'Invalid index row')
    check('Validation diagnostics are available outside the retry message', !(await alert.innerText()).includes('updated_at') && !!(await alert.textContent())?.includes('updated_at'), 'Invalid index row')
    await page.unrouteAll()
    await open(page, '/?pod=missing', '[data-testid=attention-broken]')
    check('Home links the entire health tile and names affected documents',
      !!await page.getByTestId('health-tile-broken-links').getAttribute('aria-label') &&
      await page.getByTestId('attention-broken').locator('..').locator('small').isVisible(), 'Broken links')
    check('Unknown scope identifies the fallback', await page.getByText(/health counts cover all collections/i).count() === 1, 'Missing collection')
    await page.route('**/v1/kb/docs/**', route => route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'Unavailable' } } }))
    await open(page, V2, '.ks-state--error')
    check('Reader actions survive text errors', await page.getByTestId('doc-agent-menu').isVisible(), 'More')
    check('Failed read keeps Edit and disables copying unavailable text',
      await page.getByTestId('edit-link').isVisible() && await page.getByRole('button', { name: 'Copy for an agent' }).isDisabled(), 'Read error')
    check('Failed read keeps indexed details', /Status.*In force since.*Changed/s.test(await page.locator('body').innerText()), 'Source unavailable')
    await page.unrouteAll()
    await open(page, '/health', '.ks-health__held')
    const health = await page.locator('.ks-health').innerText()
    check('Health names reported destinations', /Catalog gone \d+/i.test(await page.locator('.ks-health__table').innerText()), 'Broken links')
    check('Links breakdown heading precedes the table', await page.locator('#links-breakdown-title + .ks-health__totals table').isVisible(), 'Breakdown')
    check('Held links fit above the limit without inner scrolling', await page.locator('.ks-health__held').evaluate(el =>
      el.scrollHeight === el.clientHeight && el.querySelector('tbody')!.getBoundingClientRect().bottom <= el.querySelector('tfoot')!.getBoundingClientRect().top
    ), 'Held files')
    check('Held files name the referring document', await page.locator('.ks-health__held').getByText('Linked from').count() === 1, 'Held files')
    check('Health omits zero problems and raw addresses', !/\b0 (broken|incorrectly formatted)|pod:\/\//.test(health), 'Broken links')
    await open(page, '/graph?mode=lineage&focus=' + V2_URI + '&view=list', '[data-kind=lineage]')
    check('History includes both validity dates', await page.locator('[data-kind=lineage] thead').getByText('Ends').count() === 1, 'History')
    await page.setViewportSize({ width: 390, height: 844 })
    const fits = await page.locator('table[data-kind=lineage]').evaluate(table => {
      table.querySelector('tbody a')!.textContent = 'LongTitle'.repeat(50)
      return table.scrollWidth <= table.parentElement!.clientWidth &&
        [...table.querySelectorAll('thead th')].every(th => th.getBoundingClientRect().height < 40)
    })
    check('Phone history fits long titles and readable headings', fits, '390px')
    await page.route('**/v1/kb/graph/**', route => route.fulfill({ status: 422, json: { error: { code: 'invalid', message: 'Reduce the depth.' } } }))
    await open(page, V2, '[data-testid=reading]')
    await page.getByRole('button', { name: 'Details', exact: true }).click()
    const connectionsError = page.locator('.ks-details [role=alert]').first()
    await connectionsError.waitFor({ state: 'attached' })
    check('Phone connection failure stays visible', await connectionsError.isVisible() && (await connectionsError.innerText()).includes('Reduce the depth.'), 'Reader')
    await page.route('**/v1/kb/docs/*', route => route.fulfill({ status: 500, json: {} }))
    await page.reload()
    await page.getByText(/Could not load the text/).waitFor()
    await connectionsError.waitFor()
    check('Failed reader names the second failure', (await connectionsError.innerText()).includes('Could not load links'), 'Connections')
    await page.unrouteAll()
    await open(page, '/library', '[data-testid=library-count]')
    await page.setViewportSize({ width: 1440, height: 940 })
    await page.route('**/v1/kb/search', route => route.fulfill({ status: 400, json: { error: { code: 'invalid', message: 'Use fewer words.' } } }))
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('combobox', { name: 'Search Knowledge' }).fill('release')
    await page.getByText('Document text could not load').first().waitFor()
    const search = page.locator('.aui-frame-search')
    const failure = search.getByRole('option').filter({ hasText: 'Document text could not load' })
    check('Sections contains the failed source and correction', await failure.evaluate(el => {
      let heading = el.previousElementSibling
      while (heading && !heading.matches('.aui-frame-search__group')) heading = heading.previousElementSibling
      return heading?.textContent === 'Sections' && el.textContent.includes('Use fewer words.')
    }), '400')
    check('Search offers both scopes', await search.getByRole('tab').count() === 2, 'Shared search')
    await page.unrouteAll()
    await search.getByText('Filter by collection and type').click()
    await page.locator('.ks-search-filters').waitFor()
    check('Filter controls leave room for focus rings', await page.locator('.ks-search-filters').evaluate(el => {
      const [first, second] = el.querySelectorAll('button')
      return !!first && !!second && second.getBoundingClientRect().left - first.getBoundingClientRect().right >= 6
    }), 'Filter gap')
    check('Search offers collection and type filters', await page.locator('.ks-search [aria-label="Document type"]').count() === 1 && await page.locator('.ks-search [aria-label="Collection"]').count() === 1, 'Search filters')
    await open(page, V2.replace('/doc/', '/edit/'), '.cm-content')
    await page.getByTestId('frontmatter-open').click()
    await page.getByTestId('fm-scope').waitFor()
    check('Details includes owner and questions', await page.getByTestId('fm-authority').count() === 1 && await page.getByTestId('fm-answers').count() === 1, 'Metadata')
    check('Details shows dates and keeps UTC time editing under For developers', await page.locator('input[type=date]').count() === 2 &&
      await page.locator('input[type=time]').count() > 0 && !await page.locator('input[type=time]:visible').count(), 'Validity')
    check('Details replaces review while open', !await page.getByTestId('propose-update').isVisible(), 'Details open')
    await open(page, V2.replace('/doc/', '/edit/'), '.cm-content')
    await page.getByText('More', { exact: true }).first().click()
    await page.getByTestId('rename-open').click()
    const name = await page.getByTestId('rename-input').inputValue()
    check('Rename uses a readable path', name === 'Rules / policies / release-policy-v2', name)
    await page.getByTestId('rename-input').fill('Rules / policies / release-policy')
    await page.getByTestId('rename-preview').click()
    await page.getByTestId('rename-summary').waitFor()
    await page.getByTestId('rename-change').filter({ hasText: /Links, line/i }).first().waitFor({ timeout: 5000 })
    check('Rename explains link visibility', await page.getByText('Knowledge checked only the links it can read.', { exact: true }).isVisible(), 'Preview scope')
    check('Rename shows the section for body links', await page.getByTestId('rename-change').filter({ hasText: /Links, line/i }).count() > 0, 'Source sections')
    check('Rename collects raw changes in one disclosure',
      await page.locator('.ks-rename details').count() === 1 && await page.locator('.ks-rename details pre').count() > 0,
      'Original and proposed lines')
    check('Link changes use readable names', !/pod:\/\/|\[\[/.test(await page.locator('.ks-rename').innerText()), 'Preview')
    await page.route('**/v1/kb/rename/preview', route => route.fulfill({ status: 422, json: { error: { code: 'invalid', message: 'Choose a different folder.' } } }))
    await page.getByTestId('rename-preview').click()
    await page.locator('.ks-rename [role=alert]').waitFor()
    check('Rename refusal explains the correction', (await page.locator('.ks-rename').innerText()).includes('Choose a different folder.'), '422')
    const retryPreview = page.locator('.ks-rename [role=alert]').getByRole('button', { name: 'Try again' })
    check('Rename preview offers Try again in its notice', await retryPreview.isVisible(), 'Preview refused')
    await page.unrouteAll()
    await retryPreview.click()
    await page.getByTestId('rename-summary').waitFor()
    await page.getByTestId('rename-input').fill('Rules / policies / release-policy-v1')
    await page.getByTestId('rename-preview').click()
    check('Taken address disables repeat preview', await page.getByTestId('rename-preview').isDisabled(), 'Existing document')
    await page.getByTestId('rename-input').fill(name)
    await page.getByTestId('rename-preview').click()
    await page.getByTestId('rename-error').waitFor()
    check('Invalid rename marks its field', await page.getByTestId('rename-input').getAttribute('aria-invalid') === 'true', 'Same address')
    await page.route('**/v1/kb/graph?*', async route => {
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.continue()
    })
    await open(page, '/health?queue=orphans', '[data-testid=queue-meta]')
    check('Queue search remains available while counts load', await page.getByLabel('Search this queue').isVisible() &&
      await page.getByTestId('queue-meta').getAttribute('data-rows') === '', 'Count pending')
    await page.unrouteAll({ behavior: 'wait' })
    await page.route('**/v1/kb/hydrate', async route => {
      const response = await route.fetch()
      await route.fulfill({ json: { ...await response.json(), items: [], tokens_used: 0 } })
    })
    await open(page, '/retrieval?tab=pack&q=release', '[data-testid=context-tokens]')
    check('Preview offers room next to the task', await page.getByRole('combobox', { name: 'Room' }).isVisible(), 'Token budget')
    check('Successful empty pack explains what to try', await page.getByText('No sections for this task.', { exact: false }).isVisible(), 'Empty response')
    await page.route('**/v1/kb/pods/detach', route => route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'Refresh first.' } } }))
    await open(page, '/pods', '[data-testid=detach]')
    await page.getByTestId('detach').first().click()
    await page.getByTestId('detach-confirm').click()
    const refusal = page.getByTestId('detach-error')
    await refusal.waitFor()
    check('Detach warning follows the table', await refusal.evaluate(el => !!el.closest('.ks-pods') && !el.closest('table')), 'Full row')
    check('Detach refusal offers a fresh read', await refusal.getByRole('button', { name: 'Refresh' }).isVisible(), 'No repeated detach')
    await page.unrouteAll()
    await page.route('**/v1/kb/pods/attach', route => route.fulfill({ status: 500, json: { error: { code: 'attach_index_failed', message: 'Fix the heading in intro.md.' } } }))
    await open(page, '/pods?add=1', '[data-testid=attach-path]')
    const readOnly = page.getByTestId('attach-read-only')
    await readOnly.click()
    check('Read only uses the shared checkbox', await readOnly.getAttribute('aria-checked') === 'true', 'Selected')
    check('Collection options use the shared disclosure', await page.locator('#attach-collection details[data-slot=disclosure]').count() === 1, 'Options')
    await page.getByTestId('attach-path').fill('/srv/pods/acme')
    await page.getByTestId('attach-submit').click()
    const warning = await page.getByTestId('attach-index-failed').innerText()
    check('First index failure shows the cause and prevents duplicate attachment', warning.includes('Fix the heading in intro.md') && await page.getByTestId('attach-submit').isVisible() && await page.getByTestId('attach-submit').isDisabled(), warning)
    const recovery = page.locator('#attach-collection > [role=alert]:last-child')
    const link = recovery.getByRole('link', { name: 'Open Collections', exact: true })
    check('Index recovery stays visible below the fields', await link.isVisible() && await link.getAttribute('href') === '/pods' &&
      await recovery.evaluate(el => {
        const box = el.getBoundingClientRect()
        const fields = el.parentElement!.querySelectorAll('input, textarea, button, summary')
        return box.top >= 0 && box.bottom <= innerHeight && Array.from(fields).every(field =>
          !field.checkVisibility() || field.getBoundingClientRect().bottom <= box.top)
      }), warning)
    check('Attached folder details remain readable and locked', await page.getByTestId('attach-path').isVisible() && await page.getByTestId('attach-path').isDisabled(), 'Index failed')
    await page.unrouteAll()
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, '/proposals', '.ks-decision')
    const time = await page.locator('.ks-proposals__item-meta time').first().evaluate(el => {
      const date = new Date(el.getAttribute('datetime')!)
      const now = new Date()
      const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)
      const expected = date.toDateString() === now.toDateString()
        ? date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hourCycle: 'h23' })
        : date >= cutoff && date < now ? date.toLocaleDateString('en-GB', { weekday: 'short' })
        : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
      return { expected, shown: el.textContent }
    })
    const footer = await page.locator('.ks-decision').evaluate(el => ({
      position: getComputedStyle(el).position,
      gap: el.getBoundingClientRect().top - el.previousElementSibling!.getBoundingClientRect().bottom,
    }))
    check('Decision follows proposal without overlapping it', ['static', 'relative'].includes(footer.position) && footer.gap >= 0, JSON.stringify(footer))
    check('Inbox uses a compact time appropriate to its age', time.shown === time.expected, JSON.stringify(time))
  } finally {
    await page.close()
  }
}

async function reviewStates(_page: Page, browser: Browser) {
  const page = await browser.newPage()
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/', '[data-testid=attention-broken]')
  const attention = await page.getByTestId('attention-broken').locator('..').innerText()
  const tile = await page.getByTestId('health-tile-broken-links').evaluate(el => {
    let parent = el.parentElement
    while (parent && !parent.innerText.includes('Broken links')) parent = parent.parentElement
    return parent?.innerText ?? ''
  })
  check('Broken links agree with the queue total', tile.includes(attention.split(' ')[0]!), attention + ' / ' + tile)
  await open(page, '/?pod=archway', '[data-testid=attention-broken]')
  const broken = await page.getByTestId('attention-broken').locator('..').innerText()
  await page.getByTestId('attention-broken').click()
  await page.locator('[data-testid=queue-meta][data-queue=broken-links]').waitFor()
  check('Scoped Home count follows See them', await page.getByTestId('queue-meta').getAttribute('data-rows') === broken.split(' ')[0], broken)
  await open(page, '/library', '[data-testid=library-count]')
  const create = page.getByRole('link', { name: 'New document', exact: true })
  check('New document is primary without preview', await create.evaluate(el => el.classList.contains('aui-frame-button--primary')), 'Library')
  await page.setViewportSize({ width: 390, height: 844 })
  const search = page.getByLabel('Search documents')
  const width = (await search.boundingBox())?.width ?? 0
  check('Library search uses the phone row', width > 280, String(width))
  await search.fill('release')
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  await page.getByText('Clear filters', { exact: true }).click()
  check('Clear filters clears search', await search.inputValue() === '', await search.inputValue())
  await page.keyboard.press('Escape')
  await page.route('**/v1/kb/docs*', route => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'Forbidden' } } }))
  await open(page, '/library', '.ks-library-failure [role=alert]')
  check('Library respects denied access', !await create.count() && !await page.getByText('Proposals', { exact: true }).count(), 'No workspace menu')
  await page.unroute('**/v1/kb/docs*')
  await open(page, V2, '[data-testid=doc-agent-menu]')
  await page.getByTestId('doc-agent-menu').click()
  await page.getByRole('menuitem', { name: 'Preview connections' }).click()
  await page.getByTestId('local-graph').waitFor()
  check('More opens the phone connection preview', await page.getByTestId('local-graph').isVisible(), 'Connections')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await page.getByTestId('view-in-graph').waitFor()
  check('Phone details lead directly to Open Map', !await page.locator('.ks-edges__graph summary').isVisible(), 'Details')
  await page.keyboard.press('Escape')
  await page.getByTestId('doc-agent-menu').click()
  await page.getByTestId('doc-as-of-open').click()
  await page.getByTestId('doc-as-of').waitFor()
  check('Phone date picker closes More', await page.getByTestId('doc-agent-menu').getAttribute('aria-expanded') === 'false', 'One overlay')
  await page.keyboard.press('Escape')
  for (const status of [401, 403]) {
    await page.route('**/v1/kb/docs', route => route.fulfill({ status, json: { error: { code: 'denied', message: 'This access key cannot read Knowledge.' } } }))
    await page.setViewportSize({ width: 1440, height: 900 })
    await open(page, '/library', '.ks-library-failure [role=alert]')
    check('Locked library with access key status ' + status, !await create.count() &&
      await page.getByRole('button', { name: 'New document', exact: true }).isDisabled() &&
      await page.getByText('Library —', { exact: true }).isVisible() && await page.getByText('Proposals —', { exact: true }).isVisible(), 'Counts unavailable')
    await page.unroute('**/v1/kb/docs')
  }
  await page.setViewportSize({ width: 390, height: 844 })
  let partial = true
  let populated = false
  await page.route('**/v1/kb/proposals*', async route => {
    if (new URL(route.request().url()).searchParams.get('cursor') === '25') {
      return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'Refresh the inbox.' } } })
    }
    const json = await (await route.fetch()).json()
    await route.fulfill({ json: { ...json, proposals: populated ? json.proposals.filter((p: { status: string }) => p.status === 'open').slice(0, 2) : [], next_cursor: partial ? '25' : null } })
  })
  await open(page, '/proposals', '[data-testid=tab-open]')
  const inbox = await page.locator('body').innerText()
  check('Partial inbox avoids a final count', !inbox.includes('Nothing waiting.') && inbox.includes('Load more proposals'), 'Incomplete Open tab')
  await page.getByTestId('proposals-load-more').click()
  await page.getByText('Refresh the inbox.').waitFor()
  check('Failed inbox page offers Retry', await page.getByTestId('proposals-load-more').innerText() === 'Try again', 'Cursor retained')
  for (const tab of ['open', 'accepted', 'declined', 'withdrawn', 'all']) {
    check(`Incomplete inbox omits unknown ${tab} count`, !/\d/.test(await page.getByTestId(`tab-${tab}`).innerText()), 'More pages remain')
  }
  populated = true
  await open(page, '/proposals', '[data-testid=proposal-item]')
  check('Partial inbox shows a lower bound', /2\+/.test(await page.getByTestId('tab-open').innerText()), 'More pages remain')
  populated = false
  partial = false
  await open(page, '/proposals', '[data-testid=tab-open]')
  check('Empty inbox directs to past decisions', (await page.locator('body').innerText()).replace(/\s+/g, ' ').includes('No open proposals Open Accepted or Declined to see past decisions.'), 'Complete Open tab')
  await page.unroute('**/v1/kb/proposals*')
  await open(page, '/retrieval?tab=telemetry', '[data-testid=zero-hit-row]')
  check('Answer size names the average', await page.getByTestId('telemetry-stats').getByTitle('Average answer in tokens').isVisible(), 'Mean tokens')
  await page.close()
}

async function readingTools(page: Page) {
  await open(page, '/library?view=timeline', '.ks-timeline__row')
  await page.getByRole('button', { name: /Assistant/i }).first().click()
  check('Preview needs a task and copy needs a document', await page.getByTestId('agent-copy').isDisabled() &&
    await page.locator('.ks-agent__task button').isDisabled(), 'Empty task')
  await page.keyboard.press('Escape')
  const link = page.getByTestId('library-preview').first()
  await link.focus()
  await page.keyboard.press('?')
  await page.getByRole('dialog', { name: 'Keyboard shortcuts' }).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.ks-shortcuts').waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-preview-uri'))
  check('Timeline shortcut dialog returns focus', await link.evaluate(el => el === document.activeElement), 'Document link')
  const browse = page.getByTestId('browse-button')
  await browse.focus()
  await page.keyboard.press('Enter')
  const drawer = await page.locator('.ks-tree-drawer').boundingBox()
  const bar = await page.locator('.aui-frame__bar').boundingBox()
  check('Folders start below the workspace header', drawer?.x === 0 && !!bar && drawer.y === bar.y + bar.height, JSON.stringify(drawer))
  await page.locator('#ks-tree-filter').fill('release')
  await page.getByTestId('tree-doc').first().waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.ks-tree-drawer').waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'browse-button')
  check('Folders return focus', await browse.evaluate(el => el === document.activeElement), 'Folders button')
  await open(page, V2, '[data-testid=reading]')
  await page.getByRole('button', {name:/Assistant/i}).first().click()
  await page.getByTestId('agent-pack-tokens').waitFor()
  const actions = page.locator('.ks-agent__actions')
  const labels = await actions.locator('button, a').allTextContents()
  check('Assistant puts document copies first', labels.join('|') === 'Copy the document|Copy agent address|Search tests|Connect an agent', labels.join(', '))
  const section = page.locator('.ks-agent__items details').first()
  check('Assistant opens the first section', await section.locator('pre').isVisible(), 'Section body')
  await section.locator('summary').first().click()
  check('Assistant can collapse the first section', !await section.locator('pre').isVisible(), 'Collapsed')
  await section.locator('summary').first().click()
  check('Assistant keeps the task below the scrollable results', await page.locator('.ks-agent__body').evaluate(body => {
    const results = body.querySelector('.ks-drawer__body')!
    const task = body.querySelector('form')!
    return results.getBoundingClientRect().bottom <= task.getBoundingClientRect().top && task.getBoundingClientRect().bottom <= innerHeight
  }), 'Task and sections have separate space')
  check('Assistant exposes the returned section', !!(await section.locator('pre').innerText()), 'Text present')
}

async function draftNavigation(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, V2, '[data-testid="edit-link"]')
  await page.getByTestId('edit-link').click()
  const reason = page.getByTestId('propose-rationale')
  await reason.fill('Review the latest wording')
  const editor = page.locator('.cm-content')
  await editor.click()
  await page.keyboard.insertText('Draft text')
  const stay = async (from: string) => {
    await page.getByRole('button', { name: 'Keep editing' }).click()
    check(
      'Keep editing via ' + from,
      (await editor.innerText()).includes('Draft text') && (await reason.inputValue()) === 'Review the latest wording',
      'Markdown and reason retained'
    )
  }
  await page.locator('a[href="/library"]').first().click()
  await stay('menu')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByRole('combobox', { name: 'Search Knowledge' }).fill('release policy v2')
  await page.getByRole('option').filter({ hasText: /^Release Policy v2/ }).first().click()
  await stay('search')
  check('Folders limited to Library and reader', (await page.getByTestId('browse-button').count()) === 0, 'Editor has no folder drawer')
  await page.evaluate(() => history.back())
  await stay('Back')
  await page.locator('a[href="/library"]').first().click()
  await page.getByRole('button', { name: 'Discard changes' }).click()
  await page.waitForURL('**/library')
  await open(page, '/proposals?id=missing', '.ks-proposals')
  check(
    'Missing proposal never selects a substitute',
    (await page.getByTestId('proposal-detail').count()) === 0 &&
      (await page.locator('[data-testid=accept], [data-testid=start-decline]').count()) === 0 &&
      await page.getByText('This proposal is unavailable', { exact: true }).isVisible(),
    'No decision can be submitted'
  )
}

async function failedReads(_page: Page, browser: Browser) {
  const routes = [
    ['/', 'docs'], ['/library', 'docs'], [V2, 'docs/*'], [V2.replace('/doc/', '/edit/'), 'docs/*/raw'],
    ['/new', 'pods'], ['/proposals', 'proposals*'], ['/health', 'docs'], ['/graph', 'graph?*'],
    ['/retrieval?q=release', 'debug/search'], ['/retrieval?tab=telemetry', 'telemetry/retrieval*'],
    ['/pods', 'pods'], ['/pods?add=1', 'pods'], ['/pods?connect=1', 'connect'], ['/pods/setup', 'pods'],
  ] as const
  for (const status of [403, 500, 'slow'] as const) {
    for (let i = 0; i < routes.length; i += 2) {
      await Promise.all(routes.slice(i, i + 2).map(async ([path, api]) => {
        const page = await browser.newPage()
        const errors: string[] = []
        page.on('pageerror', e => errors.push(e.message))
        let requested = false
        let finished = false
        try {
          await page.route('**/v1/kb/' + api, async route => {
            requested = true
            if (status === 'slow') {
              await new Promise(resolve => setTimeout(resolve, 6000))
              await route.continue()
              finished = true
              return
            }
            await route.fulfill({ status, json: { error: { code: 'failed', message: 'Unavailable' } } })
          })
          await page.goto(BASE + path)
          if (status === 403 && (path === '/retrieval?tab=telemetry' || path === '/pods?connect=1')) {
            const refusal = page.locator('[data-testid=connect-forbidden], [data-testid=telemetry-forbidden]')
            await refusal.waitFor()
            if (api === 'connect') await refusal.getByText('For developers').click()
            check('Operator restriction ' + path, requested && !errors.length && /operator/i.test(await refusal.innerText()) &&
              !await refusal.getByRole('button', { name: 'Try again' }).count() &&
              await page.getByLabel('Search Knowledge').first().isVisible() && !await page.getByTestId('telemetry-stats').count(), 'No permission retry or report data')
            return
          }
          const retry = page.getByRole('button', { name: 'Try again', exact: true }).first()
          await retry.waitFor({ timeout: status === 'slow' ? 5900 : 1600 }).catch(() => {})
          const body = await page.locator('body').innerText()
          const bad = /\b0 (documents|proposals|results|collections)|none yet|NaN/i.exec(body)
          check('Read recovery ' + path + ' ' + status, requested && await retry.isVisible() &&
            await page.locator('[aria-label="Search Knowledge"]').first().isVisible() && !errors.length && !bad,
            JSON.stringify({ requested, retry: await retry.isVisible(), bad, errors }))
          if (status === 'slow') {
            await retry.waitFor({ state: 'hidden', timeout: 5000 })
            check('Delayed read completes ' + path, finished && !errors.length && !await page.locator('.ks-state--error').count(), 'Original request')
          }
        } finally {
          await page.close()
        }
      }))
    }
  }
}

async function menuFocus(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, '/health', '.ks-more-queues > summary')
  const menu = page.locator('.ks-more-queues')
  const trigger = menu.locator('summary')
  await trigger.click()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Escape')
  const closed = () => menu.evaluate(el => !el.hasAttribute('open'))
  check('Escape closes extra queues', await closed(), 'Health')
  if (await closed()) await trigger.click()
  await page.locator('.aui-frame__title').click()
  check('Outside click closes extra queues', await closed(), 'Health')

  await open(page, V2, '[data-testid=doc-agent-menu]')
  const more = page.getByTestId('doc-agent-menu')
  await more.press('Enter')
  const items = await page.getByRole('menu').getByRole('menuitem').allTextContents()
  check('Document actions have menu roles and follow visual order', items.slice(-3).join('|') === 'Copy agent address|Preview for an agent|Open in Search tests', items.join(', '))
  await page.keyboard.press('ArrowDown')
  check('Down enters document actions', await page.locator('.ks-menu__pop button').first().evaluate(el => el === document.activeElement), 'First action')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Escape')
  check('Escape restores document actions focus', await more.evaluate(el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'), 'More')

  const account = page.getByRole('button', { name: /^Account,/ })
  await account.click()
  await page.getByText('Keyboard shortcuts', { exact: true }).click()
  await page.locator('.ks-shortcuts').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.ks-shortcuts').waitFor({ state: 'detached' })
  await account.and(page.locator(':focus')).waitFor({ timeout: 1500 })
  check('Shortcuts returns focus to account', await account.evaluate(el => el === document.activeElement), 'Account menu')
}

async function reviewContext(page: Page) {
  const docs = '**/v1/kb/docs*'
  await page.route(docs, async route => {
    const data = await (await route.fetch()).json()
    data.docs = data.docs.filter((row: { uri: string }) => row.uri !== V2_URI)
    await route.fulfill({ json: data })
  })
  try {
    await open(page, V1, '[data-testid=supersession-banner]')
    const reading = page.getByTestId('reading')
    await reading.getByText(/Superseded by/).first().waitFor()
    const text = await reading.innerText()
    check('Unavailable replacement omits its name and jump',
      text.includes('Superseded by Document outside your view.') && !text.includes('Release Policy v2') &&
      !text.includes(V2_URI) && !await page.getByTestId('supersession-jump').count(), 'Current version outside access')
  } finally {
    await page.unroute(docs)
  }

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await open(page, '/pods', '[data-testid=reindex-full]')
    await page.getByTestId('reindex-full').click()
    const notice = page.getByTestId('day0-quarantine')
    const warning = await notice.innerText()
    const health = notice.getByRole('link', { name: 'Health' })
    check('Held files warning flows as one sentence at ' + width,
      warning.includes('(quarantined). Health lists held-back files found through broken links.') &&
      await health.evaluate(link => {
        const word = document.createRange()
        word.selectNodeContents(link)
        return word.getClientRects().length === 1
      }), warning)

    await open(page, '/proposals', '[data-testid=proposal-item]')
    const agent = page.getByTestId('proposal-item').filter({ hasText: 'Two Friday' }).first()
    await agent.click()
    const detail = page.getByTestId('proposal-detail')
    await detail.getByText(/Two Friday/).first().waitFor()
    check('Agent attribution in list and decision at ' + width, await agent.getByTestId('agent-pill').isVisible() &&
      await detail.getByText('Agent', { exact: true }).isVisible() && (await detail.innerText()).includes('Support bot'), 'Support bot')

    await open(page, V2.replace('/doc/', '/edit/'), '.cm-content')
    await page.locator('.cm-content').focus()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText('\n\nReview the schedule.')
    const reason = page.getByTestId('propose-rationale')
    const send = page.getByTestId('propose-update')
    await reason.fill('   ')
    await page.getByText(/No problems found/).first().waitFor()
    check('Send requires a visible reason at ' + width, await send.isDisabled() &&
      await page.getByText('Why this change (required)', { exact: true }).isVisible(), 'Whitespace only')
    await reason.fill('Clarify the schedule')
    await page.locator('[data-testid=propose-update]:enabled').waitFor()
    check('A reason enables the clean edit at ' + width, await send.isEnabled(), 'Ready for review')
  }
}

async function reviewWarnings(_page: Page, browser: Browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
  page.setDefaultTimeout(6000)
  try {
    await open(page, '/', '[data-testid=pod-card]')
    await page.locator('.ks-scope [role=combobox]').first().click()
    await page.getByRole('option', { name: /Client Alpha/ }).click()
    await page.waitForFunction(() => localStorage.getItem('ks:scope') === 'client-alpha')
    await page.route('**/v1/kb/docs', async route => {
      const data = await (await route.fetch()).json()
      for (const row of data.docs) row.size_bytes = 512
      await route.fulfill({ json: data })
    })
    for (const queue of ['no-summary', 'long-drafts', 'broken-links', 'orphans', 'long-drafts&view=list', 'long-drafts&view=timeline']) {
      await open(page, '/health?queue=' + queue, '[data-testid=queue-meta]:not([data-rows=""])')
      const meta = page.getByTestId('queue-meta')
      await meta.locator('.ks-scope').filter({ hasText: 'Client Alpha' }).waitFor({ state: 'attached' })
      const count = await meta.getAttribute('data-rows')
      check('Health shows saved scope for ' + queue, await meta.locator('.ks-scope').filter({ hasText: 'Client Alpha' }).isVisible() &&
        await meta.getByText(count + ' of 300 documents', { exact: true }).isVisible(), String(count))
      if (queue.startsWith('long-drafts')) check('Empty queue names the collection', await page.getByText('Nothing in Client Alpha.').isVisible(), queue)
    }
    await page.evaluate(() => localStorage.removeItem('ks:scope'))
    await open(page, V1, '[data-testid=supersession-banner]')
    check('Replacement explains retrieval', (await page.getByTestId('supersession-banner').innerText()).includes('Agents no longer retrieve this page'), 'Reader')
    await open(page, V2.replace('/doc/', '/edit/'), '.cm-content')
    await page.getByTestId('frontmatter-open').click()
    await page.getByTestId('frontmatter-drawer').waitFor()
    await page.locator('.cm-content').focus()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText(' ')
    await page.getByText('Reload details').waitFor()
    check('Details explains recovery', (await page.locator('.ks-details-problem').innerText()).includes('Reload details before applying changes'), 'Source changed')
    await open(page, '/retrieval?tab=pack&q=release', '[data-testid=context-tokens]')
    check('Agent context explains filters', await page.getByText(/Search test roles and type filters do not apply/).isVisible(), 'Agent context')
    await page.route('**/v1/kb/debug/search', async route => {
      const data = await (await route.fetch()).json()
      data.hits = []
      for (const key of Object.keys(data.filtered)) data.filtered[key] = 0
      await route.fulfill({ json: data })
    })
    await open(page, '/retrieval?q=nothing', '.ks-debug__results')
    const zeros = await page.locator('.ks-debug__results dd').filter({ hasText: /^0$/ }).count()
    check('Empty search preserves known zero counts', zeros === 4, String(zeros))
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 940 })
      await open(page, '/pods?add=1', '[data-testid=attach-path]')
      await page.getByTestId('attach-path').fill('/srv/pods/globex-site')
      await page.getByTestId('attach-submit').click()
      await page.getByTestId('attach-message').waitFor()
      check('Duplicate address reveals the invalid field and its error', await page.locator('details[open] [aria-invalid=true][data-testid=attach-slug]').isVisible() &&
        await page.locator('details[open] [role=alert]').filter({ hasText: 'Address name already used' }).isVisible(), 'Add collection')
      const slug = page.getByTestId('attach-slug')
      await slug.and(page.locator(':focus')).waitFor({ timeout: 1500 }).catch(() => {})
      check('Duplicate address focuses the field and shows the refusal at ' + width, await slug.evaluate(el => {
        const error = document.getElementById(el.getAttribute('aria-describedby') ?? '')
        return el === document.activeElement && el.getBoundingClientRect().top >= 0 &&
          !!error && error.getBoundingClientRect().bottom <= innerHeight
      }), 'Address name')
      check('Duplicate address is named in the form beside the invalid field', await page.locator('#attach-collection [role=alert][data-tone=danger]').getByText('Address name already used').isVisible(), String(width))
      await slug.fill('new-name')
      check('Editing the address clears its error', !await page.getByTestId('attach-message').count(), 'Add collection')
    }
    await open(page, '/proposals', '[data-testid=accept]')
    await page.getByTestId('proposal-item').filter({ hasText: 'Two Friday' }).first().click()
    const positions = await page.getByText(/Removes 1 line from the current document/).evaluate((count) => {
      const comparison = document.querySelector('.ks-changes')?.getBoundingClientRect()
      const removal = count.getBoundingClientRect()
      return { bottom: removal.bottom, height: removal.height, top: comparison?.top, comparisonHeight: comparison?.height }
    })
    check('Removal count precedes the visible comparison', positions.height > 0 && !!positions.comparisonHeight && positions.top !== undefined && positions.bottom <= positions.top, JSON.stringify(positions))
    const archive = (await page.getByTestId('tab-all').innerText()).replace(/\s+/g, ' ').trim()
    check('Closed tab names and counts the entire archive', archive === 'Closed 3' && await page.getByTestId('tab-all').getAttribute('title') === 'Closed 3', archive)
    await page.route('**/v1/kb/proposals/*/decision', route => route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'Already decided' } } }))
    await page.getByRole('button', { name: 'Review several' }).click()
    await page.getByTestId('accept-all-clean').first().click()
    await page.getByRole('button', { name: 'Approve 3 changes' }).click()
    await page.getByTestId('batch-progress').filter({ hasText: 'Approved 0 of 3' }).waitFor()
    const errors = page.locator('[role=alert][data-tone=danger]').filter({ hasText: /already decided/i })
    check('Each failed decision has a red notice', await errors.count() === 3 && await errors.evaluateAll(nodes =>
      nodes.every(node => {
        const [red, green, blue] = getComputedStyle(node).color.match(/\d+/g)!.map(Number)
        return Number(red) > Math.max(Number(green), Number(blue)) * 1.5
      })), 'Batch')
  } finally {
    await page.close()
  }
}

async function archivePages(page: Page) {
  const path = '**/v1/kb/proposals*'
  await page.route(path, async route => {
    const url = new URL(route.request().url())
    const json = await (await route.fetch({ url: url.origin + url.pathname })).json()
    const last = url.searchParams.has('cursor')
    const proposals = ['open', 'accepted', 'declined', 'withdrawn'].map(status =>
      json.proposals.filter((p: { status: string }) => p.status === status)[0])
    await route.fulfill({ json: { ...json, proposals: last ? proposals.slice(2) : proposals.slice(0, 2), next_cursor: last ? null : '2' } })
  })
  try {
    await open(page, '/proposals', '[data-testid=proposal-item]')
    await page.getByTestId('tab-all').click()
    check('Closed explains its three statuses', await page.getByText('Accepted, declined and withdrawn proposals.', { exact: true }).isVisible(), 'Archive')
    await page.getByTestId('proposals-load-more').click()
    await page.getByTestId('proposals-load-more').waitFor({ state: 'detached' })
    for (const status of ['open', 'accepted', 'declined', 'withdrawn', 'all']) {
      const tab = page.getByTestId('tab-' + status)
      await tab.click()
      const rows = await page.getByTestId('proposal-item').evaluateAll(items => items.map(el => el.dataset.status).sort().join())
      const expected = status === 'all' ? 'accepted,declined,withdrawn' : status
      const label = status === 'all' ? 'closed' : status
      const count = expected.split(',').length
      const visible = (await tab.innerText()).replace(/\s/g, '').toLowerCase()
      check('Complete tab matches rows ' + status, rows === expected &&
        visible === (status === 'open' || status === 'all' ? label + count : label) &&
        (await tab.getAttribute('aria-description'))?.toLowerCase() === label + ' ' + count, rows)
    }
  } finally {
    await page.unroute(path)
  }
}

async function partialSort(page: Page) {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport)
    await open(page, '/health?queue=broken-links' + (viewport.width === 390 ? '&view=table' : ''), '.ks-health__table tbody tr')
    const table = page.locator('.ks-health__table table')
    const top = (await table.boundingBox())!.y
    for (const text of ['107 of 1,500 documents', 'Sorts the loaded rows']) {
      const box = await page.getByText(text, { exact: true }).filter({ visible: true }).evaluateAll(nodes => nodes.find(el => getComputedStyle(el).clipPath === 'none')?.getBoundingClientRect().toJSON())
      check(text + ' above table ' + viewport.width, !!box && box.y + box.height <= top, JSON.stringify(box))
    }
  }
}

async function writeBoundary(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const content = page.locator('.cm-content')
  // innerText inserts an extra newline for each empty CodeMirror line.
  const source = () => content.locator('.cm-line').allTextContents().then(lines => lines.join('\n'))
  const toggle = page.getByTestId('source-toggle')
  for (const key of ['Home', 'Meta+ArrowUp']) {
    await open(page, V2.replace('/doc/', '/edit/'), '.ks-writing .cm-content')
    await toggle.click()
    const original = await source()
    const start = original.indexOf('\n---\n') + 5
    await toggle.click()
    await content.focus()
    await page.keyboard.press(key)
    if (key === 'Home') await page.keyboard.press('Backspace')
    else await page.keyboard.insertText('Body')
    await toggle.click()
    const expected = key === 'Home' ? original : original.slice(0, start) + 'Body' + original.slice(start)
    check('Write protects details after ' + key, start > 4 && (await source()) === expected, key)
    await content.focus()
    await page.keyboard.press('Meta+ArrowUp')
    await page.keyboard.insertText('Source')
    check('Source can edit the first line after ' + key, (await source()).startsWith('Source---'), key)
    await page.keyboard.press('Meta+z')
    await toggle.click()
    if (key === 'Meta+ArrowUp') await page.keyboard.press('Meta+z')
    await toggle.click()
    check('Undo restores the original source after ' + key, await source() === original, key)
  }
  for (const end of ['\n', '\r\n']) for (const bom of ['', '\uFEFF']) {
    const original = bom + ['---', 'title: Book', '---'].join(end)
    const raw = '**/v1/kb/docs/*/raw'
    await page.route(raw, async route => {
      await route.fulfill({ json: { ...await (await route.fetch()).json(), markdown: original } })
    })
    await open(page, V2.replace('/doc/', '/edit/'), '.ks-writing .cm-content')
    await content.focus()
    const session = await page.context().newCDPSession(page)
    await session.send('Input.imeSetComposition', { text: 'Draft', selectionStart: 5, selectionEnd: 5 })
    await session.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    await toggle.click()
    check('Cancelled input preserves the delimiter ' + JSON.stringify(end) + (bom ? ' BOM' : ''),
      (await source()).replaceAll('\n', end) === original, await source())
    await toggle.click()
    await content.focus()
    await session.send('Input.imeSetComposition', { text: 'He', selectionStart: 2, selectionEnd: 2 })
    await session.send('Input.insertText', { text: 'Hello' })
    await session.detach()
    await page.unroute(raw)
    await toggle.click()
    check('Write separates the first body line ' + JSON.stringify(end) + (bom ? ' BOM' : ''),
      (await source()).replaceAll('\n', end) === original + end + 'Hello', await source())
  }
}

async function writeHistory(page: Page) {
  const raw = '**/v1/kb/docs/*/raw'
  const original = '\uFEFF---\ntitle: Book\ntype: policy\nauthority: founder\n---\nBody'
  const toggle = page.getByTestId('source-toggle')
  const content = page.locator('.cm-content')
  await page.route(raw, async route => {
    await route.fulfill({ json: { ...await (await route.fetch()).json(), markdown: original } })
  })
  try {
    await open(page, V2.replace('/doc/', '/edit/'), '.ks-writing .cm-content')
    const typed = original + '!'
    const applied = typed.replace('Book', 'New title')
    const edited = applied.replace('New title', 'New title revised')
    const verify = async (step: string, expected: string) => {
      const hidden = await page.locator('.ks-writing').isVisible() && !(await content.innerText()).includes('title:')
      await toggle.click()
      const actual = (await content.locator('.cm-line').allTextContents()).join('\n')
      check('Write history ' + step, hidden && actual === expected, JSON.stringify(actual))
      await toggle.click()
    }
    await content.focus()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText('!')
    await page.getByTestId('frontmatter-open').click()
    await page.getByTestId('fm-title').fill('New title')
    await page.getByTestId('fm-apply').click()
    await page.getByTestId('frontmatter-drawer').waitFor({ state: 'hidden' })
    await verify('Apply', applied)
    await toggle.click()
    await content.getByText('title: New title', { exact: true }).click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' revised')
    await toggle.click()
    await verify('Source', edited)
    for (const [i, expected] of [applied, typed, original, typed, applied, edited].entries()) {
      await content.focus()
      await page.keyboard.press(i < 3 ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z')
      await verify((i < 3 ? 'Undo ' : 'Redo ') + (i % 3 + 1), expected)
    }
  } finally {
    await page.unroute(raw)
  }
}

async function proposalLayout(page: Page) {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport)
    const gate = Promise.withResolvers<void>()
    const path = '**/v1/kb/proposals*'
    await page.route(path, async route => {
      await gate.promise
      await route.fulfill({ json: { ...await (await route.fetch()).json(), proposals: [], next_cursor: null } })
    })
    try {
      await open(page, '/', '[data-testid=attention-broken]')
      await page.evaluate(() => document.fonts.ready)
      const top = () => page.getByTestId('pod-card').first().evaluate(el => el.getBoundingClientRect().top)
      const before = await top()
      gate.resolve()
      await page.locator('.ks-review-row[aria-hidden]').waitFor({ state: 'detached' })
      const after = await top()
      check('Empty inbox keeps Home steady ' + viewport.width, Math.abs(before - after) < 1 &&
        await page.getByText('No open proposals').isVisible(), before + ' → ' + after)
      await page.route('**/v1/kb/docs', async route => route.fulfill({ json: { ...await (await route.fetch()).json(), docs: [] } }), { times: 1 })
      await open(page, '/', '[data-testid=day0-setup-link]')
      await page.locator('.ks-review-row[aria-hidden]').waitFor({ state: 'detached' })
      check('Empty workspace omits Needs you ' + viewport.width, !await page.locator('.ks-attention').count(), 'Home')
    } finally {
      gate.resolve()
      await page.unroute(path)
    }
  }
}

async function proposalCounts(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  const path = '**/v1/kb/proposals*'
  await page.route(path, async route => {
    const start = Number(new URL(route.request().url()).searchParams.get('cursor'))
    const json = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json()
    const open = json.proposals.find((p: { status: string }) => p.status === 'open')
    const proposals = Array.from({ length: Math.min(50, 240 - start) }, (_, i) => ({
      ...open, id: '019b4a2e-0000-7004-8000-' + String(start + i).padStart(12, '0'),
    }))
    await route.fulfill({ json: { ...json, proposals, next_cursor: start < 200 ? String(start + 50) : null } })
  })
  try {
    await open(page, '/proposals', '[data-testid=proposal-item]')
    const note = page.getByText('Counts cover the proposals loaded so far.').first()
    const tabs = await page.getByRole('tablist', { name: 'Proposal status' }).boundingBox()
    const first = await page.getByTestId('proposal-item').first().boundingBox()
    const box = await note.boundingBox()
    check('Partial count note sits between tabs and first proposal', !!(tabs && box && first &&
      tabs.y + tabs.height <= box.y && box.y + box.height <= first.y && box.y < 900), JSON.stringify(box))
    for (const count of [50, 100, 150, 200, 240]) {
      await page.getByTestId('proposal-item').nth(count - 1).waitFor()
      const expected = count < 240 ? count + '+' : '240'
      const tab = await page.getByTestId('tab-open').innerText()
      const menu = await page.locator('a[href="/proposals"]:visible').first().innerText()
      check('Open tab and menu show ' + expected, tab.trim().endsWith(expected) && menu.split('\n').includes(expected), tab + menu)
      if (count < 240) {
        const archive = await page.getByRole('tablist', { name: 'Proposal status' }).getByRole('tab').allInnerTexts()
        check('No archive figures after ' + count, archive.length === 5 && !/\d/.test(archive.slice(1).join()), archive.join())
        await page.getByTestId('proposals-load-more').click()
      }
    }
    check('Last proposal page clears the caveat', !await note.count() && !await page.getByTestId('proposals-load-more').count(), '240 proposals')
  } finally {
    await page.unroute(path)
  }
}

async function stableLayout(page: Page) {
  for (const { width, height } of VIEWPORTS) for (const broken of [true, false]) {
    await page.setViewportSize({ width, height })
    const scenario = width + (broken ? ' with broken links' : ' without broken links')
    const gate = Promise.withResolvers<void>()
    await page.route('**/v1/kb/docs', async route => {
      await gate.promise
      if (broken) return route.continue()
      const json = await (await route.fetch()).json()
      for (const doc of json.docs) {
        doc.broken_links = 0
        doc.unnormalized_edges = 0
      }
      await route.fulfill({ json })
    }, { times: 1 })
    const top = () => page.getByTestId('pod-card').first().evaluate(el => el.getBoundingClientRect().top)
    let before: number
    try {
      await open(page, '/', '[data-testid=attention-proposals]')
      await page.getByTestId('pod-card').first().waitFor()
      await page.evaluate(() => document.fonts.ready)
      check('Pending Home checks links without totals ' + scenario, await page.getByText('Checking links…').isVisible() &&
        !await page.getByTestId('home-dek').count(), 'Home')
      const gap = await page.locator('.ks-attention').evaluate(el =>
        el.nextElementSibling!.getBoundingClientRect().top - el.getBoundingClientRect().bottom)
      check('Pending Home keeps the normal collection gap ' + scenario, Math.abs(gap - 16) < 1, String(gap))
      before = await top()
    } finally {
      gate.resolve()
    }
    await page.getByTestId('home-dek').waitFor()
    const result = broken ? page.getByTestId('attention-broken') : page.getByText('No broken links', { exact: true })
    const after = await top()
    check('Home stays in place ' + scenario, await result.isVisible() && Math.abs(after - before) < 1, before + ' → ' + after)
  }
  await open(page, '/graph?mode=overview&view=list', '.ks-twin__matrix')
  const intact = await page.locator('.ks-twin__matrix th').evaluateAll(heads => heads.every(head => {
    const range = document.createRange()
    range.selectNodeContents(head)
    return range.getBoundingClientRect().height <= parseFloat(getComputedStyle(head).lineHeight) + 1
  }))
  check('Overview matrix keeps collection names intact', intact && await overflow(page) === 0, 'Phone')
  await page.setViewportSize({ width: 1920, height: 1080 })
  for (const path of ['/', '/library', '/health']) {
    await open(page, path, '.ks-page:is(.ks-home,.ks-library,.ks-health)')
    const [title, body] = await Promise.all([page.locator('.aui-frame__title').boundingBox(), page.locator('.ks-page').first().boundingBox()])
    check('Wide content aligns with title ' + path, !!title && !!body && Math.abs(title.x - body.x) < 1 && body.width >= 1600, JSON.stringify({ title, body }))
  }
  await page.setViewportSize({ width: 1440, height: 900 })
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(6500)
    watch(page)
    const steps: Array<(page: Page, browser: Browser) => Promise<void>> = [
      reviewWarnings,
      reviewContext,
      menuFocus,
      archivePages,
      partialSort,
      writeBoundary,
      writeHistory,
      proposalLayout,
      proposalCounts,
      stableLayout,
      failedReads,
      layoutStates,
      reviewStates,
      renders,
      typography,
      reader,
      palette,
      live,
      newDocument,
      redirects,
      legacyQuestion,
      pendingValues,
      retrieval,
      timeTravel,
      telemetry,
      day0,
      health,
      healthToGraph,
      graphModes,
      libraryPreview,
      editorAuthoring,
      editorReview,
      largeDraft,
      editor,
      unreadable,
      proposalsTriage,
      draftNavigation,
      readingTools,
    ]
    for (const step of steps) {
      try {
        await step(page, browser)
      } catch (e) {
        check(`step ${step.name}`, false, e instanceof Error ? e.message.slice(0, 500) : String(e))
      }
    }
  } finally {
    await browser.close()
  }
  check('zero console errors', consoleErrors.length === 0, consoleErrors.length === 0 ? 'none' : consoleErrors.slice(0, 5).join(' || '))
  const failed = checks.filter((c) => !c.pass)
  writeFileSync(
    join(OUT, 'e2e-report.json'),
    `${JSON.stringify({ base: BASE, at: new Date().toISOString(), passed: failed.length === 0, checks, consoleErrors }, null, 2)}\n`
  )
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main()
