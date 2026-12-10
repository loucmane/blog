import { vi } from 'vitest'

import type { StoryEditorActions, StoryEditorState } from '@/components/owner/use-story-editor'
import type { Article } from '@/server/content/domain'

import type { DesignLabView, DesignLabViewProps } from '../../types'

const date = '2026-12-10T09:00:00.000Z'
const article: Article = {
  createdAt: date,
  currentDraftRevisionId: 'revision-1',
  deletedAt: null,
  dek: 'How northern rooms turn a short season into an atmosphere.',
  id: 'article-1',
  preDeleteStatus: null,
  publishedAt: null,
  publishedRevisionId: null,
  scheduledAt: null,
  scheduledRevisionId: null,
  slug: 'winter-light',
  status: 'draft',
  title: 'The architecture of winter light',
  updatedAt: date,
  version: 1,
}

export const bodyText = 'At four in the afternoon, the room holds the sky.'

export function storyViewProps(
  direction: 'contact' | 'halo',
  view: DesignLabView,
  overrides: Partial<StoryEditorState> = {},
) {
  return {
    actions: {
      addMedia: vi.fn(),
      cancelUnpublish: vi.fn(),
      changeDeleteConfirmation: vi.fn(),
      changeDek: vi.fn(),
      changeDocument: vi.fn(),
      changeScheduleAt: vi.fn(),
      changeTitle: vi.fn(),
      changeUnpublishReason: vi.fn(),
      discardRecovery: vi.fn(),
      lifecycle: vi.fn<StoryEditorActions['lifecycle']>().mockResolvedValue(undefined),
      openPreview: vi.fn<StoryEditorActions['openPreview']>().mockResolvedValue(undefined),
      openRecovery: vi.fn(),
      requestUnpublish: vi.fn(),
      resolveConflict: vi.fn<StoryEditorActions['resolveConflict']>().mockResolvedValue(undefined),
      restoreRevision: vi.fn<StoryEditorActions['restoreRevision']>().mockResolvedValue(undefined),
      saveNow: vi.fn<StoryEditorActions['saveNow']>().mockResolvedValue(undefined),
    },
    navigation: {
      newStoryHref: `/owner/design-lab/${direction}/stories/new`,
      showView: vi.fn(),
      view,
      views: ['desk', 'write', 'reader'],
    },
    state: {
      actionMessage: null,
      article,
      confirmingUnpublish: false,
      currentRevisionId: article.currentDraftRevisionId,
      deleted: false,
      deleteConfirmation: '',
      dek: article.dek,
      document: {
        content: [{ content: [{ text: bodyText, type: 'text' }], type: 'paragraph' }],
        type: 'doc',
      },
      isLifecyclePending: false,
      isPreviewPending: false,
      isRestoringRevision: false,
      media: [],
      message: 'Saved 10:00.',
      ownerControlsDisabled: false,
      recovery: null,
      revisions: [],
      saveState: 'saved',
      scheduleAt: '',
      timeZone: 'Europe/Stockholm',
      title: article.title,
      unpublishReason: '',
      ...overrides,
    },
  } satisfies DesignLabViewProps
}
