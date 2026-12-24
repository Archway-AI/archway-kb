import type { Lane, PodKind } from './envelope.ts'
import { POD_URI_MAX, POD_URI_RE } from './patterns.ts'

export interface PodUriParts {
  pod: string
  /** The inferred kind; a hub may assign another, so pass `kinds` to `checkPodLink()`. */
  podKind: PodKind
  lane: Lane
  path: string
}

export type PodUriResult = { ok: true; value: PodUriParts } | { ok: false; error: string }
export type PodLinkResult = { ok: true } | { ok: false; reason: 'malformed_uri' | 'link_not_allowed' }
/** Hub-assigned kinds by pod slug. Pods missing here fall back to `inferPodKind()`. */
export type PodKinds = Readonly<Record<string, PodKind>>

const URI = new RegExp(POD_URI_RE)

/** The kind of a pod nobody assigned one: `archway` is primary, `personal` and `personal-*` are personal, the rest shared. */
export function inferPodKind(slug: string): PodKind {
  if (slug === 'archway') return 'primary'
  return slug === 'personal' || slug.startsWith('personal-') ? 'personal' : 'shared'
}

export const podKindOf = inferPodKind

export function parsePodUri(uri: string): PodUriResult {
  const m = uri.length <= POD_URI_MAX ? URI.exec(uri) : null
  if (!m) return { ok: false, error: 'not a pod://<pod>/<law|evidence>/<path> URI' }
  const pod = m[1]
  return { ok: true, value: { pod, podKind: inferPodKind(pod), lane: m[3] as Lane, path: m[4] } }
}

/**
 * The only cross-pod direction is primary -> shared: the hub's own pod may cite
 * a shared pod's records, never the reverse, shared pods never cite each other,
 * and personal pods are sealed. Mirrored by kb.pod_link_allowed() in SQL.
 */
export function podLinkAllowed(srcPod: string, srcKind: PodKind, dstPod: string, dstKind: PodKind): boolean {
  return srcPod === dstPod || (srcKind === 'primary' && dstKind === 'shared')
}

export function checkPodLink(srcUri: string, dstUri: string, kinds?: PodKinds): PodLinkResult {
  const src = parsePodUri(srcUri)
  const dst = parsePodUri(dstUri)
  if (!src.ok || !dst.ok) return { ok: false, reason: 'malformed_uri' }
  const kind = (pod: string) => kinds?.[pod] ?? inferPodKind(pod)
  return podLinkAllowed(src.value.pod, kind(src.value.pod), dst.value.pod, kind(dst.value.pod))
    ? { ok: true }
    : { ok: false, reason: 'link_not_allowed' }
}
