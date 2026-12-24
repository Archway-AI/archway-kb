import type { NextConfig } from 'next'

// /v1/kb/* is proxied by src/app/v1/kb/[...path]/route.ts, which reads KB_API_URL per request.
// Do not add a rewrite here: Next writes rewrite destinations into the build output.
const config: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@archwayai/kb-contract'],
}

export default config
