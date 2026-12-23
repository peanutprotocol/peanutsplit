import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { test } from './fixtures'

/**
 * The room's drawers download after the room has drawn (`lazy-surface.tsx`). Until one arrives
 * nothing covers the page, so these hold or break that download and keep tapping.
 */

// A first visit: once the service worker is installed it answers for every chunk itself.
test.use({ serviceWorkers: 'block' })

async function openRoom(page: Page, request: APIRequestContext) {
    // Without this the idle preload would fetch every drawer before the first tap.
    await page.addInitScript(() => {
        window.requestIdleCallback = () => 0
    })
    const created = await request.post('/api/rooms', {
        data: { name: 'Slow connection', currency: 'EUR', creatorName: 'Ana' },
    })
    expect(created.status()).toBe(201)
    const { room, memberId } = (await created.json()) as { room: { slug: string }; memberId: string }
    expect((await request.post(`/api/rooms/${room.slug}/members`, { data: { name: 'Bea' } })).status()).toBe(201)
    const expense = await request.post(`/api/rooms/${room.slug}/expenses`, {
        data: { description: 'Dinner', amountMinor: '3000', currency: 'EUR', paidById: memberId, splitMode: 'EQUAL' },
    })
    expect(expense.status()).toBe(201)
    await page.goto(`/r/${room.slug}`)
    await page.locator('[data-testid="claim-member"][data-member="Ana"]').click()
    await expect(page.getByTestId('join-gate')).toHaveCount(0)
    await expect(page.getByTestId('expense-row')).toBeVisible()
    await page.waitForLoadState('networkidle').catch(() => undefined)
}

const CHUNKS = '**/_next/static/chunks/**'

test('Add opens an empty expense when a saved one was tapped while the drawer was downloading', async ({
    page,
    request,
}) => {
    await openRoom(page, request)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let requested = 0
    await page.route(CHUNKS, async (route) => {
        requested++
        await held
        await route.continue()
    })

    await page.getByTestId('expense-row').click()
    await expect(page).toHaveURL(/[?&]expense=/)
    await expect.poll(() => requested).toBeGreaterThan(0)
    await page.getByTestId('open-add-expense').click()
    await expect(page).toHaveURL(/[?&]add=/)
    release()

    await expect(page.getByTestId('expense-composer')).toBeVisible()
    await expect(page).not.toHaveURL(/[?&]expense=/)
    await expect(page.getByTestId('expense-description')).toHaveValue('')
    await expect(page.getByTestId('expense-amount')).toHaveValue('')
})

test('a drawer whose download failed says so, and opens on the next tap', async ({ page, request }) => {
    await openRoom(page, request)
    await page.route(CHUNKS, (route) => route.abort('internetdisconnected'))
    const member = page.getByTestId('open-balance').first()
    await member.click()
    await expect(page.getByText('Could not reach the server — check your connection.')).toBeVisible()
    await expect(page).not.toHaveURL(/[?&]balance=/)
    await expect(page.getByTestId('balance-drawer')).toHaveCount(0)

    await page.unroute(CHUNKS)
    await member.click()
    await expect(page.getByTestId('balance-drawer')).toBeVisible()
})
