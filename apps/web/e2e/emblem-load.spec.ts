import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'
import { CORE_DOODLE } from '../src/components/ui/doodle-paths-core'
import { SUBJECT_DOODLE } from '../src/components/ui/doodle-paths-subjects'

/**
 * A room can wear an expense-subject drawing, and those paths arrive in their own download. These
 * cover that download going wrong: once (a restarting server), and for good.
 */
const PICKED = SUBJECT_DOODLE.expense_package
const drawing = (page: Page, d: string) => page.locator(`svg path[d="${d}"]`)

// A controlling service worker would answer the chunk itself.
test.use({ serviceWorkers: 'block' })

/** Refuses the subject table's chunk `times` times. The chunk is known by its content: names change per build. */
async function refuseSubjectChunk(page: Page, times: number) {
    const seen = { refused: 0, served: 0 }
    await page.route(/\/_next\/static\/chunks\/.*\.js/, async (route) => {
        const response = await route.fetch()
        if (!(await response.text()).includes(PICKED)) return route.fulfill({ response })
        if (seen.refused < times) {
            seen.refused++
            return route.fulfill({ status: 503, body: 'unavailable' })
        }
        seen.served++
        return route.fulfill({ response })
    })
    return seen
}

test('a room drawing arrives after its first download failed', async ({ page }) => {
    const seen = await refuseSubjectChunk(page, 1)
    await page.goto('/new?emblem=expense_package')
    await expect(drawing(page, PICKED).first()).toBeVisible()
    expect(seen).toEqual({ refused: 1, served: 1 })
})

test('a room drawing that cannot be downloaded shows the peanut and is still the one saved', async ({ page }) => {
    const seen = await refuseSubjectChunk(page, Infinity)
    await page.goto('/new?emblem=expense_package')
    await expect.poll(() => seen.refused).toBe(2)
    await expect(drawing(page, CORE_DOODLE.peanut).first()).toBeVisible()

    await page.getByTestId('room-name').fill('Parcel run')
    await page.getByTestId('creator-name').fill('Ana')
    // A stand-in on screen must not keep asking for the drawing it stands in for.
    expect(seen.refused).toBe(2)
    const saved = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/rooms')
    await page.getByTestId('create-room').click()
    expect((await saved).postDataJSON()).toMatchObject({ emoji: 'expense_package' })
})
