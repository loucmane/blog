'use client'

import { StoryEditorWorkspace } from '@/components/owner/story-editor'

import type { DesignLabViewProps } from '../../types'

/** Today's owner editor, unchanged: the control every other direction is compared with. */
export function CurrentWorkspaceWrite({ actions, state }: DesignLabViewProps) {
  return <StoryEditorWorkspace actions={actions} state={state} />
}
