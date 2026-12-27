import { CLEARANCES } from '@archwayai/kb-contract'

type Access = { scope?: string; clearance?: string }

export function visibility(doc: Access | undefined, collection?: string) {
  const scope = doc?.scope
  const level = doc?.clearance
  const audience =
    scope === 'company' ? 'Everyone' : /^team:.+/.test(scope ?? '') ? 'One team' : /^personal:.+/.test(scope ?? '') ? 'One person' : 'Scope unknown'
  const access = collection ? ' with access to ' + collection : ', collection unknown'
  const clearance = CLEARANCES.find((c) => c === level)
  return audience + access + (!clearance ? ', clearance unknown' : clearance === 'general' ? '' : ', ' + clearance)
}

export function validity(from: string | null, until: string | null, now: number) {
  const future = !!from && Date.parse(from) > now
  return {
    start: future ? 'Starts' : from ? 'In force since' : 'Start',
    note: future ? 'Search does not show it before that day.' : null,
    end: until && Date.parse(until) <= now ? 'Ended' : 'Until',
  }
}
