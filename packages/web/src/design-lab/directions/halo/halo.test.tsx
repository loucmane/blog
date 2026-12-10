// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineDesignLabDirection } from '../../contract'
import { bodyText, storyViewProps } from '../contact/story-view.fixture'

import { haloDirection } from './index'
import { HaloDesk, HaloReader, HaloWrite } from './views'

vi.mock('@/components/owner/structured-editor', () => ({
  StructuredEditor: ({ disabled }: { readonly disabled: boolean }) => (
    <textarea aria-label="Story body" disabled={disabled} readOnly />
  ),
}))

afterEach(cleanup)

describe('Halo', () => {
  it('registers desk, write and reader as finalist D3', () => {
    expect(defineDesignLabDirection(haloDirection)).toMatchObject({
      metadata: { collection: 'Round 4 · Finalists', name: 'Halo', order: 'D3' },
      viewOrder: ['desk', 'write', 'reader'],
    })
  })

  it('derives the orbit and checklist from the draft even when the publication is already scheduled', () => {
    const ready = storyViewProps('halo', 'write')
    const scheduled = {
      ...ready,
      state: {
        ...ready.state,
        article: {
          ...ready.state.article!,
          scheduledAt: '2026-12-12T08:00:00Z',
          status: 'scheduled' as const,
        },
        dek: '',
      },
    }
    const result = render(<HaloWrite {...scheduled} />)
    const publication = within(screen.getByRole('complementary', { name: 'Publication' }))
    expect(
      publication.getByText('2 of 3 readiness checks complete.').parentElement,
    ).toHaveAttribute('data-story-status', 'scheduled')
    expect(
      publication.getByRole('heading', { name: 'A few details still need you.' }),
    ).toBeVisible()
    expect(publication.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Add a clear headlineDone',
      'Add a short summary (about a sentence)Needs you',
      'Write at least a few lines of the storyDone',
    ])
    fireEvent.click(publication.getByRole('button', { name: 'Cancel scheduled publication' }))
    expect(scheduled.actions.lifecycle).toHaveBeenCalledWith('cancel-schedule')

    result.rerender(<HaloWrite {...ready} />)
    expect(
      publication.getByText('3 of 3 readiness checks complete.').parentElement,
    ).toHaveAttribute('data-story-status', 'draft')
    expect(publication.getByRole('heading', { name: 'Ready for final review.' })).toBeVisible()
    expect(publication.queryByRole('button', { name: 'Cancel scheduled publication' })).toBeNull()
  })

  it('exposes accessible editing and publication controls with the controller’s actions', () => {
    const props = storyViewProps('halo', 'write', { scheduleAt: '2026-12-12T09:00' })
    render(<HaloWrite {...props} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Story title' }), {
      target: { value: 'New heading' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Short summary' }), {
      target: { value: 'A new summary.' },
    })
    expect(props.actions.changeTitle).toHaveBeenCalledWith('New heading')
    expect(props.actions.changeDek).toHaveBeenCalledWith('A new summary.')
    expect(screen.getByRole('textbox', { name: 'Story body' })).toBeEnabled()
    expect(screen.getByRole('link', { name: 'Publication check' })).toBeVisible()
    expect(screen.getByLabelText('Schedule for')).toHaveValue('2026-12-12T09:00')
    fireEvent.click(screen.getByRole('button', { name: 'Save now' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open private preview' }))
    fireEvent.click(screen.getByRole('button', { name: 'Schedule publication' }))
    expect(props.actions.saveNow).toHaveBeenCalledOnce()
    expect(props.actions.openPreview).toHaveBeenCalledOnce()
    expect(props.actions.lifecycle).toHaveBeenCalledWith('schedule')
  })

  it('reports the real save state and readiness on the desk and reads back the draft', () => {
    const desk = storyViewProps('halo', 'desk', {
      document: { type: 'doc' },
      message: 'Saving draft…',
      saveState: 'saving',
    })
    const result = render(<HaloDesk {...desk} />)
    expect(screen.getByRole('status')).toHaveTextContent('Saving draft…')
    expect(screen.getByText('2 of 3 readiness checks complete.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Start a story' })).toHaveAttribute(
      'href',
      desk.navigation.newStoryHref,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue writing' }))
    expect(desk.navigation.showView).toHaveBeenCalledWith('write')

    const reader = storyViewProps('halo', 'reader')
    result.rerender(<HaloReader {...reader} />)
    expect(screen.getByRole('heading', { name: reader.state.title, level: 2 })).toBeVisible()
    expect(screen.getByText(bodyText)).toBeVisible()
    expect(screen.getByText('This private preview shows your latest edits.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the editor' }))
    expect(reader.navigation.showView).toHaveBeenCalledWith('write')
  })
})
