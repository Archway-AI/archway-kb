import type { KbBase, PodKinds } from '@archwayai/kb-contract'
import type { z } from 'zod'

export type Base = z.infer<typeof KbBase>

/** The hub's name for a pod, prefixed by its group: `Clients · Globex`. */
export function podLabel(base: Pick<Base, 'title' | 'group'>): string {
  return base.group ? `${base.group} · ${base.title}` : base.title
}

/** Pod slug -> label for every base; callers fall back to the slug for pods outside the list. */
export function podLabels(bases: readonly Pick<Base, 'slug' | 'title' | 'group'>[]): Map<string, string> {
  return new Map(bases.map((b) => [b.slug, podLabel(b)]))
}

/** The kind each base was mounted with, for `checkPodLink()`. */
export function podKindsOf(bases: readonly Base[]): PodKinds {
  return Object.fromEntries(bases.map((b) => [b.slug, b.kind]))
}
