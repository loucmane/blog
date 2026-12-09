import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { designLabRegistry } from '@/design-lab/registry'
import { DesignLabStudio } from '@/design-lab/studio'
import { ContentNotFoundError } from '@/server/content/errors'
import { resolveOwnerTimeZone } from '@/server/owner/config'
import { getOwnerRuntime } from '@/server/owner/runtime'
import { requireOwnerPageSession } from '@/server/owner/session'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  robots: { follow: false, index: false, noarchive: true },
  title: 'Design lab',
}

async function loadStory(id: string) {
  const runtime = getOwnerRuntime()
  try {
    return await Promise.all([
      runtime.workspace.loadStory(id),
      runtime.workspace.listMedia(),
      runtime.workspace.publicationSettings(),
    ])
  } catch (error) {
    if (error instanceof ContentNotFoundError) notFound()
    throw error
  }
}

export default async function DesignLabStoryPage({
  params,
}: {
  readonly params: Promise<{ direction: string; id: string }>
}) {
  const { direction: directionId, id } = await params
  await requireOwnerPageSession()
  const direction = designLabRegistry.find(directionId)
  if (!direction) notFound()
  const [workspace, media, settings] = await loadStory(id)
  return (
    <div className="mx-auto max-w-[100rem]">
      <DesignLabStudio
        directionId={direction.id}
        initialMedia={media}
        initialWorkspace={workspace}
        timeZone={settings?.ownerTimeZone ?? resolveOwnerTimeZone()}
      />
    </div>
  )
}
