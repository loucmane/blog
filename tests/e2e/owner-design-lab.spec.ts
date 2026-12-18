import { randomUUID } from 'node:crypto'

import AxeBuilder from '@axe-core/playwright'
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type Request,
  type TestInfo,
} from '@playwright/test'

const ownerTestToken = 'task43-owner-test-token-with-more-than-thirty-two-bytes'
const viewports = [
  { height: 844, width: 390 },
  { height: 900, width: 1440 },
]
const newDirections = [
  { id: 'contact', name: 'Contact' },
  { id: 'halo', name: 'Halo' },
] as const
const folio = { id: 'folio', name: 'Folio' } as const

async function authenticate(context: BrowserContext) {
  const response = await context.request.post('/api/owner/fixture-session', {
    headers: { authorization: `Bearer ${ownerTestToken}` },
  })
  expect(response.status()).toBe(200)
}

async function seriousAccessibilityViolations(page: Page) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  return result.violations
    .filter(({ impact }) => impact === 'critical' || impact === 'serious')
    .map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))
}

async function fitsViewport(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
  )
}

function labBar(page: Page) {
  return page.getByRole('region', { exact: true, name: 'Design lab' })
}

/** The editor's save status; the media library announces uploads in a status of its own. */
function saveStatus(page: Page) {
  return page.locator('[role="status"][data-save-state]')
}

/** The shared rich-text body editor, which every direction renders. */
function storyBody(page: Page) {
  return page.getByRole('textbox', { name: 'Story body' })
}

/**
 * A story title no other test, project, repeat, or retry uses. Both projects share one fixture
 * server, and the first save derives the story's slug from its title, so a title used twice fails
 * with "The slug … is already in use". The random part covers runs in the same millisecond.
 */
function uniqueTitle(prefix: string, testInfo: TestInfo) {
  return `${prefix} ${testInfo.project.name} ${testInfo.repeatEachIndex}-${testInfo.retry} ${randomUUID().slice(0, 8)}`
}

interface SavedNode {
  readonly content?: readonly SavedNode[]
  readonly text?: string
}

/** Every text node of a saved story document, in order. */
function documentText(node: SavedNode): string {
  return (node.text ?? '') + (node.content ?? []).map(documentText).join('')
}

/** Starts a story and waits until its first save has opened it at its own lab URL. */
async function createLabStory(
  page: Page,
  title: string,
  direction: (typeof newDirections)[number] | typeof folio = folio,
) {
  await page.goto('/owner/design-lab')
  await page
    .locator(`[data-design-lab-direction-card="${direction.id}"]`)
    .getByRole('link', { name: `Write a new story in ${direction.name}` })
    .click()
  await expect(page).toHaveURL(`/owner/design-lab/${direction.id}/stories/new`)
  await expect(page.locator(`[data-design-lab-direction="${direction.id}"]`)).toBeVisible()

  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/owner/stories' &&
      response.request().method() === 'POST',
  )
  await page.getByRole('textbox', { name: 'Story title' }).fill(title)
  await page
    .getByRole('textbox', { name: 'Short summary' })
    .fill('A plain-language summary that prepares readers for this complete story.')
  await page
    .getByRole('textbox', { name: 'Story body' })
    .fill(
      `This story was written in the ${direction.name} direction and saved through the shared editor.`,
    )
  expect((await created).status()).toBe(200)
  await expect(page).toHaveURL(
    new RegExp(`/owner/design-lab/${direction.id}/stories/article-[^/]+$`),
  )
  await expect(page.getByRole('textbox', { name: 'Story title' })).toHaveValue(title)
  const articleId = new URL(page.url()).pathname.split('/').at(-1)
  if (!articleId) throw new Error('The saved story URL did not contain an article ID.')
  return articleId
}

function isStorySave(request: Request, articleId: string) {
  return (
    request.method() === 'PATCH' &&
    new URL(request.url()).pathname === `/api/owner/stories/${articleId}`
  )
}

test('keeps the design lab private to the signed-in owner', async ({ browser, context, page }) => {
  const visitor = await browser.newContext()
  try {
    const visitorPage = await visitor.newPage()
    for (const path of ['/owner/design-lab', '/owner/design-lab/folio/stories/new']) {
      await visitorPage.goto(path)
      await expect(visitorPage, path).toHaveURL('/owner/sign-in')
    }
  } finally {
    await visitor.close()
  }

  await authenticate(context)
  for (const path of [
    '/owner/design-lab',
    '/owner/design-lab/folio/stories/new',
    '/owner/design-lab/current-workspace/stories/new',
  ]) {
    const response = await page.goto(path)
    expect(response?.status(), path).toBe(200)
    expect(response?.headers()['cache-control'], path).toContain('no-store')
    expect(response?.headers()['x-robots-tag'], path).toContain('noindex')
    await expect(page.locator('meta[name="robots"]'), path).toHaveAttribute('content', /noindex/)
  }
  expect((await page.goto('/owner/design-lab/no-such-direction/stories/new'))?.status()).toBe(404)

  await page.goto('/owner')
  await page
    .getByRole('navigation', { name: 'Owner workspace' })
    .getByRole('link', { name: 'Design lab' })
    .click()
  await expect(page).toHaveURL('/owner/design-lab')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
})

test('runs the owner workflow in Folio: create, autosave, reload, preview, publish, unpublish', async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(90_000)
  await authenticate(context)
  const title = uniqueTitle('Folio workflow', testInfo)
  const articleId = await createLabStory(page, title)

  const summary = 'An autosaved summary written in Folio after the story was created.'
  const autosaved = page.waitForResponse(
    (response) => isStorySave(response.request(), articleId) && response.status() === 200,
  )
  await page.getByRole('textbox', { name: 'Short summary' }).fill(summary)
  await autosaved
  await expect(saveStatus(page)).toHaveText(/^Saved/)

  await page.reload()
  await expect(page.locator('[data-design-lab-direction="folio"]')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Story title' })).toHaveValue(title)
  await expect(page.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)

  const popup = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open private preview' }).click()
  const preview = await popup
  await expect(preview.getByRole('status').filter({ hasText: 'Private preview' })).toBeVisible()
  await expect(preview.getByRole('heading', { level: 1 })).toHaveText(title)
  await expect(preview.getByText(summary)).toBeVisible()
  await preview.close()

  await page.getByRole('button', { name: 'Publish now' }).click()
  await expect(saveStatus(page)).toContainText('Published.')
  await expect(page.getByRole('button', { name: 'Publish latest changes' })).toBeVisible()

  await page.getByRole('button', { name: 'Unpublish', exact: true }).click()
  await page
    .getByRole('textbox', { name: 'Reason for the editorial record' })
    .fill('Checking the lab can take a story down again.')
  await page.getByRole('button', { name: 'Unpublish story' }).click()
  await expect(saveStatus(page)).toContainText('Unpublished.')

  const response = await context.request.get(`/api/owner/stories/${articleId}`)
  expect(response.status()).toBe(200)
  await expect(response.json()).resolves.toMatchObject({
    article: { dek: summary, status: 'unpublished', title },
  })
})

test('keeps unsaved text when switching to the current workspace, with no second save', async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(60_000)
  await authenticate(context)
  const articleId = await createLabStory(page, uniqueTitle('Switching', testInfo))
  const saves: Request[] = []
  page.on('request', (request) => {
    if (isStorySave(request, articleId)) saves.push(request)
  })

  const summary = 'Typed in Folio and carried, unsaved, into the current workspace.'
  const body = 'A body rewritten in Folio and carried, unsaved, into the current workspace.'
  await page.getByRole('textbox', { name: 'Short summary' }).fill(summary)
  await storyBody(page).fill(body)
  await labBar(page).getByRole('link', { name: 'Current workspace' }).click()

  // Both edits show in the control at once. A remount would show the saved text instead.
  await expect(page).toHaveURL(`/owner/design-lab/current-workspace/stories/${articleId}`)
  await expect(page.locator('[data-design-lab-direction="current-workspace"]')).toBeVisible()
  await expect(page.getByLabel('Short summary')).toHaveValue(summary)
  await expect(storyBody(page)).toHaveText(body)
  await expect(saveStatus(page)).toHaveText(/^Saved/, { timeout: 15_000 })
  // Long enough for a second autosave or a replayed save to show up if one were sent.
  await page.waitForTimeout(3_000)
  expect(saves).toHaveLength(1)
  // The one save carries the summary and the body document together.
  const saved = saves[0]!.postDataJSON() as { readonly dek: unknown; readonly document: SavedNode }
  expect(saved.dek).toBe(summary)
  expect(saved.document).toMatchObject({ type: 'doc' })
  expect(documentText(saved.document)).toBe(body)

  await page.reload()
  await expect(page.locator('[data-design-lab-direction="current-workspace"]')).toBeVisible()
  await expect(page.getByLabel('Short summary')).toHaveValue(summary)
  await expect(storyBody(page)).toHaveText(body)
  expect(saves).toHaveLength(1)
})

for (const direction of newDirections) {
  test(`creates, autosaves, and reloads a draft in ${direction.name}`, async ({
    context,
    page,
  }, testInfo) => {
    await authenticate(context)
    const title = uniqueTitle(`${direction.name} workflow`, testInfo)
    const articleId = await createLabStory(page, title, direction)
    const summary = `A new summary autosaved in ${direction.name}.`
    const body = `This body was edited in ${direction.name} after the first save.`
    const saved = page.waitForResponse(
      (response) => isStorySave(response.request(), articleId) && response.status() === 200,
    )
    await page.getByRole('textbox', { name: 'Short summary' }).fill(summary)
    await storyBody(page).fill(body)
    await saved
    await expect(saveStatus(page)).toHaveText(/^Saved/)

    await page.reload()
    await expect(page.locator(`[data-design-lab-direction="${direction.id}"]`)).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Story title' })).toHaveValue(title)
    await expect(page.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
    await expect(storyBody(page)).toHaveText(body)
  })

  test(`keeps ${direction.name} accessible at 390 and 1440 pixels`, async ({
    context,
    page,
  }, testInfo) => {
    test.setTimeout(120_000)
    await authenticate(context)
    if (direction.id === 'halo') await page.emulateMedia({ reducedMotion: 'reduce' })
    const articleId = await createLabStory(
      page,
      uniqueTitle(`${direction.name} accessibility`, testInfo),
      direction,
    )
    const stage = page.locator(`[data-design-lab-direction="${direction.id}"]`)

    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      await page.goto(`/owner/design-lab/${direction.id}/stories/${articleId}`)
      await expect(storyBody(page)).toBeVisible()
      for (const view of ['Write', 'Desk', 'Reader']) {
        const label = `${direction.name} ${view} at ${viewport.width}px`
        await labBar(page).getByRole('button', { exact: true, name: view }).click()
        await expect(stage, label).toHaveAttribute('data-design-lab-view', view.toLowerCase())
        expect(await fitsViewport(page), label).toBe(true)
        expect(await seriousAccessibilityViolations(page), label).toEqual([])
        if (direction.id === 'halo') {
          expect(
            await stage.evaluate((element) => element.getAnimations({ subtree: true }).length),
            label,
          ).toBe(0)
        }
      }
    }
  })
}

test('carries the unsaved summary and body from Folio through Contact to Halo with one PATCH', async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(60_000)
  await page.clock.install()
  await authenticate(context)
  const articleId = await createLabStory(page, uniqueTitle('Three directions', testInfo))
  const saves: Request[] = []
  page.on('request', (request) => {
    if (isStorySave(request, articleId)) saves.push(request)
  })

  // Hold the autosave timer while exercising both direction changes.
  await page.clock.pauseAt(new Date(Date.now() + 10_000))
  const summary = 'A summary written in Folio and carried through Contact to Halo.'
  const body = 'A body written in Folio and carried through Contact to Halo.'
  await page.getByRole('textbox', { name: 'Short summary' }).fill(summary)
  await storyBody(page).fill(body)
  for (const direction of newDirections) {
    // Dispatch by accessible name while the browser's animation frame clock is paused.
    await labBar(page)
      .getByRole('link', { exact: true, name: direction.name })
      .dispatchEvent('click')
    await page.clock.runFor(100)
    await expect(page).toHaveURL(`/owner/design-lab/${direction.id}/stories/${articleId}`)
    await expect(page.locator(`[data-design-lab-direction="${direction.id}"]`)).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
    await expect(storyBody(page)).toHaveText(body)
    expect(saves).toHaveLength(0)
  }

  const autosaved = page.waitForResponse(
    (response) => isStorySave(response.request(), articleId) && response.status() === 200,
  )
  await page.clock.runFor(1_500)
  await autosaved
  await expect(saveStatus(page)).toHaveText(/^Saved/)
  await page.clock.runFor(3_000)
  expect(saves).toHaveLength(1)
  const saved = saves[0]!.postDataJSON() as { readonly dek: unknown; readonly document: SavedNode }
  expect(saved.dek).toBe(summary)
  expect(saved.document).toMatchObject({ type: 'doc' })
  expect(documentText(saved.document)).toBe(body)

  await page.clock.resume()
  await page.reload()
  await expect(page.locator('[data-design-lab-direction="halo"]')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Short summary' })).toHaveValue(summary)
  await expect(storyBody(page)).toHaveText(body)
  expect(saves).toHaveLength(1)
})

test('operates the design lab from the keyboard', async ({ context, page }, testInfo) => {
  await authenticate(context)
  const storyTitle = uniqueTitle('Keyboard', testInfo)
  await page.goto('/owner/design-lab')
  await page.getByRole('link', { name: 'Write a new story in Folio' }).focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL('/owner/design-lab/folio/stories/new')

  const title = page.getByRole('textbox', { name: 'Story title' })
  await title.focus()
  await page.keyboard.type(storyTitle)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('textbox', { name: 'Short summary' })).toBeFocused()
  await page.keyboard.type('Every lab control works without a pointer.')
  // The first save opens the story at its own URL; wait for it so the page does not reload below.
  await expect(page).toHaveURL(/\/owner\/design-lab\/folio\/stories\/article-[^/]+$/)
  await expect(title).toHaveValue(storyTitle)

  const bar = labBar(page)
  await bar.getByRole('link', { name: 'All directions' }).focus()
  await page.keyboard.press('Tab')
  const previous = bar.getByRole('button', { name: /^Previous direction/ })
  await expect(previous).toBeFocused()
  const focus = await previous.evaluate((element) => {
    const style = window.getComputedStyle(element)
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth }
  })
  expect(focus.outlineStyle).toBe('solid')
  expect(Number.parseFloat(focus.outlineWidth)).toBeGreaterThanOrEqual(2)

  await page.keyboard.press('Tab')
  await expect(bar.getByRole('link', { name: 'Current workspace' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-design-lab-direction="current-workspace"]')).toBeVisible()
  await expect(page.getByLabel('Story title', { exact: true })).toHaveValue(storyTitle)

  await bar.getByRole('button', { name: 'Next direction: Folio' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-design-lab-direction="folio"]')).toBeVisible()
  await expect(title).toHaveValue(storyTitle)
  await bar.getByRole('button', { name: 'Desk' }).focus()
  await page.keyboard.press('Space')
  await expect(page.locator('[data-design-lab-view="desk"]')).toBeVisible()
  await expect(page.getByRole('heading', { exact: true, level: 3, name: storyTitle })).toBeVisible()
  await page.getByRole('button', { name: 'Continue writing' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-design-lab-view="write"]')).toBeFocused()
  await expect(title).toHaveValue(storyTitle)
})

test('keeps the lab, Folio, and the current workspace free of serious axe violations at 390 and 1440 pixels', async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  await authenticate(context)
  const articleId = await createLabStory(page, uniqueTitle('Accessible', testInfo))

  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    const pages = [
      { label: 'index', path: '/owner/design-lab', view: null },
      { label: 'folio new', path: '/owner/design-lab/folio/stories/new', view: null },
      { label: 'folio write', path: `/owner/design-lab/folio/stories/${articleId}`, view: null },
      { label: 'folio desk', path: `/owner/design-lab/folio/stories/${articleId}`, view: 'Desk' },
      {
        label: 'folio reader',
        path: `/owner/design-lab/folio/stories/${articleId}`,
        view: 'Reader',
      },
      {
        label: 'current workspace',
        path: `/owner/design-lab/current-workspace/stories/${articleId}`,
        view: null,
      },
    ] as const
    for (const { label, path, view } of pages) {
      const name = `${label} at ${viewport.width}px`
      await page.goto(path)
      if (path !== '/owner/design-lab') {
        await expect(page.getByRole('textbox', { name: 'Story body' }), name).toBeAttached()
      }
      if (view) {
        await labBar(page).getByRole('button', { name: view }).click()
        await expect(page.locator(`[data-design-lab-view="${view.toLowerCase()}"]`)).toBeVisible()
      }
      expect(await fitsViewport(page), name).toBe(true)
      expect(await seriousAccessibilityViolations(page), name).toEqual([])
    }
  }
})
