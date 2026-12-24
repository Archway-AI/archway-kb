type SearchParams = { [key: string]: string | string[] | undefined }

/** `to` plus the incoming query string, so an old /bases?queue=x link lands on /health?queue=x. */
export function withSearchParams(to: string, params: SearchParams): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string') q.append(k, v)
    else if (Array.isArray(v)) for (const x of v) q.append(k, x)
  }
  const s = q.toString()
  return s ? `${to}?${s}` : to
}
