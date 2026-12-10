// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MediaAsset } from '@/server/content/domain'

import { defineDesignLabDirection } from '../../contract'

import { contactDirection } from './index'
import { bodyText, storyViewProps } from './story-view.fixture'
import { ContactDesk, ContactReader, ContactWrite } from './views'

vi.mock('@/components/owner/structured-editor', () => ({
  StructuredEditor: ({ disabled }: { readonly disabled: boolean }) => (
    <textarea aria-label="Story body" disabled={disabled} readOnly />
  ),
}))

const libraryImage: MediaAsset = {
  alt: 'Unused archive image',
  animated: false,
  bytes: 42,
  caption: '',
  contentType: 'image/png',
  createdAt: '2026-12-10T09:00:00Z',
  creditName: 'North House',
  creditUrl: null,
  focalX: 0.5,
  focalY: 0.5,
  height: 800,
  id: 'archive-media',
  originalKey: 'unused.png',
  originalSha256: '',
  updatedAt: '2026-12-10T09:00:00Z',
  width: 1200,
}

const firstFrame = { attrs: { alt: 'North window', mediaId: 'north-window' }, type: 'mediaImage' }
const gallery = {
  attrs: { items: [{ alt: 'Evening room', mediaId: 'evening-room' }] },
  type: 'gallery',
}

afterEach(cleanup)

describe('Contact', () => {
  it('registers desk, write and reader as finalist D2', () => {
    expect(defineDesignLabDirection(contactDirection)).toMatchObject({
      metadata: { collection: 'Round 4 · Finalists', name: 'Contact', order: 'D2' },
      viewOrder: ['desk', 'write', 'reader'],
    })
  })

  it('names the editing controls and sends changes and publication through the controller', () => {
    const props = storyViewProps('contact', 'write')
    render(<ContactWrite {...props} />)
    const editor = within(screen.getByRole('region', { name: 'Contact editor' }))
    const title = editor.getByRole('textbox', { name: 'Story title' })
    expect(title).toHaveValue(props.state.title)
    fireEvent.change(title, { target: { value: 'New headline' } })
    fireEvent.change(editor.getByRole('textbox', { name: 'Short summary' }), {
      target: { value: 'A new summary.' },
    })
    expect(props.actions.changeTitle).toHaveBeenCalledWith('New headline')
    expect(props.actions.changeDek).toHaveBeenCalledWith('A new summary.')
    expect(editor.getByRole('textbox', { name: 'Story body' })).toBeEnabled()
    expect(editor.getByRole('link', { name: 'Publication check' })).toBeVisible()
    expect(editor.getByRole('region', { name: 'Media library' })).toBeVisible()
    const proof = within(editor.getByRole('complementary', { name: 'Publication' }))
    expect(proof.getByRole('heading', { name: 'Ready for final review.' })).toBeVisible()
    fireEvent.click(proof.getByRole('button', { name: 'Save now' }))
    fireEvent.click(proof.getByRole('button', { name: 'Open private preview' }))
    fireEvent.click(proof.getByRole('button', { name: 'Publish now' }))
    expect(props.actions.saveNow).toHaveBeenCalledOnce()
    expect(props.actions.openPreview).toHaveBeenCalledOnce()
    expect(props.actions.lifecycle).toHaveBeenCalledWith('publish')
  })

  it.each([
    { content: [], name: 'no images' },
    { content: [firstFrame], name: 'one image' },
  ])('shows the empty sheet with $name', ({ content }) => {
    render(
      <ContactWrite
        {...storyViewProps('contact', 'write', {
          document: { content, type: 'doc' },
          media: [libraryImage],
        })}
      />,
    )
    const sheet = within(screen.getByRole('complementary', { name: 'Contact sheet' }))
    expect(
      sheet.getByText('Insert at least two images into the story to see them here.'),
    ).toBeVisible()
    expect(sheet.queryByRole('img')).toBeNull()
  })

  it('shows document images in order, including gallery frames', () => {
    render(
      <ContactWrite
        {...storyViewProps('contact', 'write', {
          document: {
            content: [{ content: [firstFrame], type: 'editorialBlock' }, gallery],
            type: 'doc',
          },
          media: [libraryImage],
        })}
      />,
    )
    const images = within(
      screen.getByRole('complementary', { name: 'Contact sheet' }),
    ).getAllByRole('img')
    expect(images.map((image) => image.getAttribute('alt'))).toEqual([
      'North window',
      'Evening room',
    ])
    expect(images.map((image) => image.getAttribute('src'))).toEqual([
      '/api/owner/media/north-window',
      '/api/owner/media/evening-room',
    ])
  })

  it('opens the editor from the desk and renders the current draft in the reader layout', () => {
    const desk = storyViewProps('contact', 'desk')
    const result = render(<ContactDesk {...desk} />)
    expect(screen.getByRole('link', { name: 'Start a draft' })).toHaveAttribute(
      'href',
      desk.navigation.newStoryHref,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open story' }))
    expect(desk.navigation.showView).toHaveBeenCalledWith('write')

    const reader = storyViewProps('contact', 'reader', {
      document: { content: [firstFrame, ...(desk.state.document.content ?? [])], type: 'doc' },
    })
    result.rerender(<ContactReader {...reader} />)
    expect(screen.getByText(bodyText)).toBeVisible()
    expect(screen.getAllByRole('img', { name: 'North window' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Back to the editor' }))
    expect(reader.navigation.showView).toHaveBeenCalledWith('write')
  })
})
