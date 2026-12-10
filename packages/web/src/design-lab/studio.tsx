'use client'

import { usePathname, useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

import { useStoryEditor } from '@/components/owner/use-story-editor'
import type { MediaAsset } from '@/server/content/domain'
import type { OwnerStoryWorkspace } from '@/server/owner/workspace'

import { DesignLabBar, designLabViewLabels } from './lab-bar'
import { designLabDirectionFromPath, designLabNewStoryHref, designLabStoryHref } from './navigation'
import { designLabRegistry } from './registry'
import type { DesignLabDirection, DesignLabView } from './types'

/*
 * One story in the design lab. The studio mounts the single editor controller for the page and
 * renders exactly one direction view over it. Switching direction swaps the view and rewrites the
 * URL in place, so the controller, its unsaved draft, and any pending autosave carry over: nothing
 * is saved twice, and no second controller ever mounts.
 */

export interface DesignLabStudioProps {
  /** The direction the page validated from its URL. */
  readonly directionId: string
  readonly initialMedia: readonly MediaAsset[]
  readonly initialWorkspace: OwnerStoryWorkspace | null
  readonly timeZone: string
}

export function DesignLabStudio({
  directionId,
  initialMedia,
  initialWorkspace,
  timeZone,
}: DesignLabStudioProps) {
  const router = useRouter()
  const pathname = usePathname()
  // The path can name another direction than the page props after an in-place switch, when the
  // browser restores this entry from history, so it wins when it names a registered direction.
  const [activeId, setActiveId] = useState(
    () => designLabRegistry.find(designLabDirectionFromPath(pathname))?.id ?? directionId,
  )
  const [requestedView, setRequestedView] = useState<DesignLabView>('write')
  const [announcement, setAnnouncement] = useState('')
  const stageRef = useRef<HTMLDivElement>(null)
  const focusStageRef = useRef(false)
  const { actions, state } = useStoryEditor({
    initialMedia,
    initialWorkspace,
    openCreatedStory: (articleId) => router.replace(designLabStoryHref(activeId, articleId)),
    timeZone,
  })
  const direction = designLabRegistry.find(activeId) ?? designLabRegistry.control
  // Only a view the direction registers is drawn. Any other, such as Folio's desk after a switch to
  // a direction that draws only write, falls back to write.
  const view: DesignLabView = direction.viewOrder.includes(requestedView) ? requestedView : 'write'
  const View = direction.views[view] ?? direction.views.write
  const articleId = state.article?.id ?? null

  useEffect(() => {
    if (!focusStageRef.current) return
    focusStageRef.current = false
    stageRef.current?.focus()
  }, [direction.id, view])

  function hrefFor(target: DesignLabDirection) {
    return articleId ? designLabStoryHref(target.id, articleId) : designLabNewStoryHref(target.id)
  }

  function switchDirection(target: DesignLabDirection) {
    if (target.id === direction.id) return
    setActiveId(target.id)
    setAnnouncement(`Now showing ${target.metadata.name}.`)
    window.history.replaceState(null, '', hrefFor(target))
  }

  function showView(next: DesignLabView, moveFocus: boolean) {
    if (!direction.viewOrder.includes(next) || next === view) return
    setRequestedView(next)
    setAnnouncement(`${designLabViewLabels[next]} view.`)
    // A view's own control unmounts with it, so focus moves to the new view.
    focusStageRef.current = moveFocus
  }

  return (
    <div className="space-y-6">
      <h1 className="sr-only">
        {state.article
          ? `Edit ${state.article.title} in ${direction.metadata.name}`
          : `New story in ${direction.metadata.name}`}
      </h1>
      <DesignLabBar
        announcement={announcement}
        direction={direction}
        hrefFor={hrefFor}
        onDirection={switchDirection}
        onView={(next) => showView(next, false)}
        registry={designLabRegistry}
        view={view}
      />
      <div
        className="outline-none"
        data-design-lab-direction={direction.id}
        data-design-lab-view={view}
        ref={stageRef}
        tabIndex={-1}
      >
        <View
          actions={actions}
          navigation={{
            newStoryHref: designLabNewStoryHref(direction.id),
            showView: (next) => showView(next, true),
            view,
            views: direction.viewOrder,
          }}
          state={state}
        />
      </div>
    </div>
  )
}
