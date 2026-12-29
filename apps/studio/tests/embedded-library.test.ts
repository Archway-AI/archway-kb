import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { KnowledgeStudioWorkspace } from '../src/workspace/KnowledgeStudioWorkspace.tsx'

const index = vi.hoisted(() => vi.fn())
vi.mock('../src/kb/context.tsx', () => ({ useDocIndex: index, StudioLink: 'a' }))
vi.mock('../src/workspace/StudioRoot.tsx', () => ({ StudioRoot: ({ children }: { children: ReactNode }) => children }))
vi.mock('../src/components/StudioShell.tsx', () => ({ Browse: () => null, StudioOverlays: () => null }))
vi.mock('../src/screens/Library.tsx', () => ({ LibraryScreen: () => null }))

it('shows New document in the embedded Library header only when the index permits it', () => {
  const header = () => renderToStaticMarkup(createElement(KnowledgeStudioWorkspace, { view: { screen: 'library' }, navigate: vi.fn() }))
  index.mockReturnValue({ status: 'ready', data: { rows: [{}] } })
  expect(header()).toContain('href="/new"')
  index.mockReturnValue({ status: 'ready', data: { rows: [] } })
  expect(header()).not.toContain('New document')
  index.mockReturnValue({ status: 'error' })
  expect(header()).not.toContain('New document')
})
