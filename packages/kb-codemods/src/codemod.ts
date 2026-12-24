import type { Files } from './layout.ts'

export const QUEUES = [
  'lifecycle_drift',
  'zombie_active',
  'link_defects',
  'append_logs',
  'missing_answer_card',
  'legacy_layout',
] as const
export type Queue = (typeof QUEUES)[number]

/** A change a codemod made. Edits with a queue each fix one defect in that queue. */
export interface Edit {
  path: string
  code: string
  queue?: Queue
  detail: string
  from?: unknown
  to?: unknown
}

/** A defect a codemod saw but would not fix on its own; it needs a human. */
export interface Finding {
  path: string
  code: string
  queue: Queue
  detail: string
  data?: Record<string, unknown>
}

export interface Options {
  /** Pod slug for legacy files, such as `archway` or `globex`. */
  pod: string
  applySafeSupersessions: boolean
  minBytes: number
  minDatedHeaders: number
  keepLatest: number
}

export const DEFAULT_OPTIONS: Options = {
  pod: 'archway',
  applySafeSupersessions: false,
  minBytes: 15_360,
  minDatedHeaders: 2,
  keepLatest: 1,
}

export interface CodemodResult {
  files: Files
  edits: Edit[]
  findings: Finding[]
  /** Draft stubs for human approval; never written into the vault. */
  reviewPack?: unknown[]
}

export interface Codemod {
  name: string
  run(files: Files, opts: Options): CodemodResult
}
