/**
 * A NUL byte in the path (`/api/rooms/a%00b`) reaches the handlers decoded.
 * Postgres refuses to compare it (22021), so without the guard every room
 * lookup threw and answered 500. It must read as an unknown room instead.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { truncateAll } from '@/server/test/db'
import { resetRateLimits } from '@/server/rateLimit'
import { GET as getRoom } from '@/app/api/rooms/[slug]/route'
import { GET as getHistory } from '@/app/api/rooms/[slug]/history/route'
import { GET as getEvents } from '@/app/api/rooms/[slug]/events/route'
import { POST as postFeedback } from '@/app/api/rooms/[slug]/feedback/route'
import { loadRoomCard } from '@/server/og/roomCard'
import { loadRecap } from '@/server/og/recapCard'
import { loadAchievementCard } from '@/server/og/achievementCard'

const SLUG = 'ski-trip\0x'
const ctx = { params: Promise.resolve({ slug: SLUG }) }
const req = (method = 'GET', body?: unknown) =>
    new Request('http://localhost/api/rooms/ski-trip%00x', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    })

beforeEach(async () => {
    await truncateAll()
    resetRateLimits()
})

describe('a slug with a NUL byte', () => {
    it('is an unknown room on every lookup route', async () => {
        expect((await getRoom(req(), ctx)).status).toBe(404)
        expect((await getHistory(req(), ctx)).status).toBe(404)
        expect((await getEvents(req(), ctx)).status).toBe(404)
        const feedback = await postFeedback(
            req('POST', {
                message: 'The total looks wrong after an edit.',
                consent: { confirmed: true, diagnostics: false, roomSnapshot: false, screenshot: false },
            }),
            ctx
        )
        expect(feedback.status).toBe(404)
    })

    it('gives the link-preview loaders no room', async () => {
        expect(await loadRoomCard(SLUG)).toBeNull()
        expect(await loadRecap(SLUG)).toBeNull()
        expect(await loadAchievementCard(SLUG, 'invite')).toBeNull()
    })
})
