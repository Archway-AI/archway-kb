import type { Codemod, CodemodResult, Options } from './codemod.ts'
import type { Files } from './layout.ts'
import { normalizeLifecycle } from './lifecycle.ts'
import { repairLinksAndEdges } from './links.ts'
import { migrateKeystoneLayout } from './migrate.ts'
import { scaffoldTldrAndAnswers } from './scaffold.ts'
import { splitAppendLogs } from './split-logs.ts'

/**
 * Pipeline order: lifecycle first (split and scaffold read it), links before
 * migration (migration only follows links that already resolve), split before
 * migration (archives move with everything else), scaffold last (final paths).
 */
export const PIPELINE: readonly Codemod[] = [
  normalizeLifecycle,
  repairLinksAndEdges,
  splitAppendLogs,
  migrateKeystoneLayout,
  scaffoldTldrAndAnswers,
]

export const CODEMODS: ReadonlyMap<string, Codemod> = new Map(PIPELINE.map((c) => [c.name, c]))

export function runPipeline(files: Files, opts: Options): { files: Files; results: Record<string, CodemodResult> } {
  const results: Record<string, CodemodResult> = {}
  let cur = files
  for (const codemod of PIPELINE) {
    const r = codemod.run(cur, opts)
    results[codemod.name] = r
    cur = r.files
  }
  return { files: cur, results }
}
