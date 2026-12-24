import { EditorScreen } from '../../../screens/Editor.tsx'

export default async function EditPage({ params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params
  return <EditorScreen segments={path} />
}
