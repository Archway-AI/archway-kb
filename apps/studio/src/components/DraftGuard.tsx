'use client'

import { useEffect, useState } from 'react'
import { Button, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from '@archwayai/ui/ui'

/** Keep draft contents in the editor only. Never put Markdown in history or storage. */
export function DraftGuard({
  dirty,
  discard,
  title,
  collection = false,
  description = 'Discarding clears your unsent changes. The document stays as it is now.',
}: {
  dirty: boolean
  title?: string
  collection?: boolean
  description?: string
  discard?: () => void
}) {
  const [pending, setPending] = useState<{ leave: () => void; focus: Element | null } | null>(null)
  useEffect(() => {
    if (!dirty) return
    const ask = (leave: () => void) => setPending({ leave, focus: document.activeElement })
    const request = (event: Event) => {
      event.preventDefault()
      ask((event as CustomEvent<() => void>).detail)
    }
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    // Restore the editor entry before the app router can unmount it.
    const here = location.href
    const sameForm = (url: string) => {
      const target = new URL(url)
      const origin = new URL(here)
      return target.pathname === origin.pathname && target.searchParams.has('add') === origin.searchParams.has('add')
    }
    const state = history.state
    const nav = (window as Window & { navigation?: EventTarget & { currentEntry: { index: number } } }).navigation
    const index = nav?.currentEntry.index
    let leaving = false
    const traverse = (event: Event) => {
      const e = event as Event & { navigationType: string; destination: { url: string; index: number } }
      if (leaving || !e.cancelable || e.navigationType !== 'traverse' || sameForm(e.destination.url)) return
      const delta = e.destination.index - (nav?.currentEntry.index ?? 0)
      if (!delta) return
      e.preventDefault()
      ask(() => {
        leaving = true
        history.go(delta)
      })
    }
    nav?.addEventListener('navigate', traverse)
    let restoring = false
    function back(event: PopStateEvent) {
      if (leaving) return
      if (restoring) {
        event.stopImmediatePropagation()
        restoring = false
        return
      }
      if (sameForm(location.href)) return
      event.stopImmediatePropagation()
      const delta = nav && index !== undefined ? nav.currentEntry.index - index : 0
      if (delta) {
        restoring = true
        history.go(-delta)
      } else {
        // Keep Next's original editor tree, not the destination's router state.
        history.pushState(state, '', here)
      }
      ask(() => {
        window.removeEventListener('popstate', back, true)
        history.go(delta || -1)
      })
    }
    window.addEventListener('knowledge-leave', request)
    window.addEventListener('beforeunload', unload)
    window.addEventListener('popstate', back, true)
    return () => {
      nav?.removeEventListener('navigate', traverse)
      window.removeEventListener('knowledge-leave', request)
      window.removeEventListener('beforeunload', unload)
      window.removeEventListener('popstate', back, true)
    }
  }, [dirty])
  const stay = () => {
    if (pending?.focus instanceof HTMLElement) pending.focus.focus()
    setPending(null)
  }
  return (
    <>
      {dirty && discard && <Button onClick={() => setPending({ leave: discard, focus: document.activeElement })}>Discard</Button>}
      <Dialog
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) stay()
        }}
      >
        <DialogContent>
          <DialogTitle>{collection ? 'Leave without saving?' : title ? `Discard your changes to ${title}?` : 'Discard your unsent changes?'}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
          <DialogFooter>
            <Button onClick={stay}>{collection ? 'Stay' : 'Keep editing'}</Button>
            <Button
              variant={collection ? 'primary' : 'danger'}
              onClick={() => {
                setPending(null)
                pending?.leave()
              }}
            >
              {collection ? 'Leave' : 'Discard changes'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
