import { redirect } from 'next/navigation'
import { withSearchParams } from '../../kb/redirect.ts'

/** /bases was renamed /health. Old links keep their query. */
export default async function BasesPage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  redirect(withSearchParams('/health', await searchParams))
}
