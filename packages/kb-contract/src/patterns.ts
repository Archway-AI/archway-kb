// Regex sources shared verbatim with sql/0001_kb_core.sql. They use only the
// syntax JavaScript and PostgreSQL AREs agree on (no \b, no lookaround), so the
// database CHECKs and these guards return the same verdict for the same input.

export const UUIDV7_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
export const POD_SLUG_RE = '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'
export const KB_PATH_RE = '^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$'
export const POD_URI_RE = '^pod://([a-z][a-z0-9]*(-[a-z0-9]+)*)/(law|evidence)/([a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*)$'
export const SCOPE_RE = '^(company|team:[a-z0-9][a-z0-9-]{0,62}|personal:[a-z0-9][a-z0-9-]{0,62})$'
export const DOC_TYPE_RE = '^[a-z][a-z0-9_-]{0,63}$'
export const SHA256_RE = '^[0-9a-f]{64}$'

export const POD_SLUG_MAX = 64
export const KB_PATH_MAX = 512
export const POD_URI_MAX = 600

// Leading guard instead of \b: start of text or a non-word character.
const L = '(^|[^A-Za-z0-9_])'

/** Ordered: the first match names the violation. Kinds are reported, values never are. */
export const RAW_SECRET_PATTERNS = [
  ['private_key', '-----BEGIN ([A-Z]+ )*PRIVATE KEY-----'],
  ['github_token', `${L}(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})`],
  ['aws_access_key', `${L}(AKIA|ASIA)[A-Z0-9]{16}`],
  ['slack_token', `${L}xox[abprs]-[A-Za-z0-9-]{10,}`],
  ['stripe_key', `${L}[rs]k_live_[A-Za-z0-9]{16,}`],
  ['api_key', `${L}sk-[A-Za-z0-9_-]{20,}`],
  ['jwt', `${L}eyJ[A-Za-z0-9_-]{10,}[.]eyJ[A-Za-z0-9_-]{10,}[.][A-Za-z0-9_-]{10,}`],
  ['url_credentials', '[a-z][a-z0-9+.-]*://[^/:@ \\t\\r\\n]+:[^/@ \\t\\r\\n]+@'],
] as const

/** Home-directory paths leak a person's machine layout and usually their name. */
export const PERSONAL_PATH_PATTERNS = [
  '(^|[^A-Za-z0-9_.-])/Users/[^/ \\t\\r\\n]+',
  '(^|[^A-Za-z0-9_.-])/home/[^/ \\t\\r\\n]+',
  '[A-Za-z]:\\\\Users\\\\',
  '(^|[ \\t\\r\\n])~/',
] as const

export type RawSecretKind = (typeof RAW_SECRET_PATTERNS)[number][0]
