import { redirect } from 'next/navigation'
import { withSearchParams } from '../../kb/redirect.ts'

/** /debug was renamed /retrieval. Old links keep their query. */
export default async function DebugPage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  redirect(withSearchParams('/retrieval', await searchParams))
}
