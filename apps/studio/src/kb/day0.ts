// The Day-0 onboarding checklist on /pods/setup. Server facts (pods mounted, documents indexed)
// complete steps on their own; the two steps the server cannot see live in localStorage.

export const DAY0_KEY = 'ks:day0'

export interface Day0Stored {
  /** The operator marked an agent connected. */
  connected: boolean
  /** A first recall check returned at least one hit. */
  recallHit: boolean
}

export const EMPTY_DAY0: Day0Stored = { connected: false, recallHit: false }

/** The stored state, tolerating anything a user or an older Studio left under the key. */
export function parseDay0(raw: string | null): Day0Stored {
  if (!raw) return EMPTY_DAY0
  try {
    const v = JSON.parse(raw) as Partial<Record<keyof Day0Stored, unknown>>
    return { connected: v.connected === true, recallHit: v.recallHit === true }
  } catch {
    return EMPTY_DAY0
  }
}

export const DAY0_STEPS = [
  { id: 'start', label: 'Start' },
  { id: 'index', label: 'Index' },
  { id: 'connect', label: 'Connect an agent' },
  { id: 'recall', label: 'First recall check' },
  { id: 'done', label: 'Done' },
] as const

export type Day0StepId = (typeof DAY0_STEPS)[number]['id']

export interface Day0Step {
  id: Day0StepId
  label: string
  done: boolean
}

export interface Day0Facts {
  /** Mounted pods, or null while unknown. Unknown never completes a step. */
  pods: number | null
  /** Documents in the caller's view, or null while unknown. */
  docCount: number | null
}

export interface Day0State {
  steps: Day0Step[]
  /** The first step not done; `done` once the other four are. */
  current: Day0StepId
  complete: boolean
}

export function deriveDay0(facts: Day0Facts, stored: Day0Stored): Day0State {
  const done: Record<Exclude<Day0StepId, 'done'>, boolean> = {
    start: (facts.pods ?? 0) > 0,
    index: (facts.docCount ?? 0) > 0,
    connect: stored.connected,
    recall: stored.recallHit,
  }
  const complete = Object.values(done).every(Boolean)
  const steps = DAY0_STEPS.map((s) => ({ id: s.id, label: s.label, done: s.id === 'done' ? complete : done[s.id] }))
  const current = steps.find((s) => !s.done)?.id ?? 'done'
  return { steps, current, complete }
}
