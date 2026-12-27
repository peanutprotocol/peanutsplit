/**
 * The expensive reads are metered on hits as well as misses, each before any
 * room is looked up. Buckets are drained directly rather than by making
 * thousands of real requests: the claim is that the ROUTE spends from the
 * bucket, which the first refused (or degraded) call proves.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const forwardedFor = vi.hoisted(() => ({ value: '203.0.113.7' }))
vi.mock('next/headers', () => ({
    headers: async () => new Headers({ 'x-forwarded-for': forwardedFor.value }),
}))

import { prisma, truncateAll } from '@/server/test/db'
import {
    CARD_RENDER_LIMIT,
    HISTORY_EXPORT_LIMIT,
    LOOKUP_MISS_LIMIT,
    LOOKUP_MISS_SCOPE,
    ROOM_READ_LIMIT,
    enforceRateLimit,
    enforceRateLimitPreflight,
    resetRateLimits,
    type Limit,
} from '@/server/rateLimit'
import { CARD_RENDER_SCOPE } from '@/server/og/renderBudget'
import { GET as getRoom } from '@/app/api/rooms/[slug]/route'
import { GET as getHistoryExport } from '@/app/api/rooms/[slug]/history/export/route'
import { GET as getCard } from '@/app/(product-shell)/r/[slug]/card/[kind]/route'
import { GET as getRecapCard } from '@/app/(product-shell)/r/[slug]/recap/card/route'
import RoomOgImage from '@/app/(product-shell)/r/[slug]/opengraph-image'
import RecapOgImage from '@/app/(product-shell)/r/[slug]/recap/opengraph-image'
import type { ApiError } from '@/lib/api-types'

const SLUG = 'ski-trip-meter01'
const from = (ip: string, path = `/api/rooms/${SLUG}`) =>
    new Request(`http://localhost${path}`, { headers: { 'x-forwarded-for': ip } })
const drain = (ip: string, limit: Limit, scope: string) => {
    const caller = from(ip)
    // Spend whatever is left (the route may already have taken one).
    for (let i = 0; i < limit.capacity; i++) {
        try {
            enforceRateLimit(caller, limit, scope)
        } catch {
            return
        }
    }
}
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) })
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

beforeEach(async () => {
    await truncateAll()
    resetRateLimits()
    await prisma.room.create({
        data: { slug: SLUG, name: 'Ski trip', currency: 'EUR', members: { create: { name: 'Ana', token: 'tok-ana' } } },
    })
})

describe('room GET', () => {
    it('answers 429 once one address has spent the read budget, and only for that address', async () => {
        expect((await getRoom(from('198.51.100.1'), params({ slug: SLUG }))).status).toBe(200)
        drain('198.51.100.1', ROOM_READ_LIMIT, 'room-read')
        const refused = await getRoom(from('198.51.100.1'), params({ slug: SLUG }))
        expect(refused.status).toBe(429)
        expect(((await refused.json()) as ApiError).error.code).toBe('RATE_LIMITED')
        // Refused before the lookup: a missing slug answers the same.
        expect((await getRoom(from('198.51.100.1'), params({ slug: 'nope-000000' }))).status).toBe(429)
        expect((await getRoom(from('198.51.100.2'), params({ slug: SLUG }))).status).toBe(200)
    })

    it('is generous: far above a device polling every 8s', () => {
        expect(ROOM_READ_LIMIT.capacity).toBeGreaterThanOrEqual(10 * (3_600_000 / 8_000))
    })
})

describe('history export', () => {
    it('answers 429 once one address has spent the export budget', async () => {
        const path = `/api/rooms/${SLUG}/history/export`
        expect((await getHistoryExport(from('198.51.100.3', path), params({ slug: SLUG }))).status).toBe(200)
        drain('198.51.100.3', HISTORY_EXPORT_LIMIT, 'history-export')
        const refused = await getHistoryExport(from('198.51.100.3', path), params({ slug: SLUG }))
        expect(refused.status).toBe(429)
        expect((await getHistoryExport(from('198.51.100.4', path), params({ slug: SLUG }))).status).toBe(200)
    })
})

describe('card renders', () => {
    it('serves a cached, uncacheable brand card past the budget, with no room lookup', async () => {
        const ip = '198.51.100.5'
        const path = `/r/${SLUG}/card/crew`
        // Under budget, an unknown slug renders the brand card and bills the miss budget.
        const brand = await getCard(
            from('198.51.100.6', `/r/nope-000000/card/crew`),
            params({ slug: 'nope-000000', kind: 'crew' })
        )
        const brandBytes = await bytesOf(brand)
        const real = await bytesOf(await getCard(from(ip, path), params({ slug: SLUG, kind: 'crew' })))
        expect(real).not.toEqual(brandBytes)

        drain(ip, CARD_RENDER_LIMIT, CARD_RENDER_SCOPE)
        const degraded = await getCard(from(ip, path), params({ slug: SLUG, kind: 'crew' }))
        expect(degraded.status).toBe(200)
        expect(degraded.headers.get('Content-Type')).toBe('image/png')
        // Never cached as this room's card by a crawler, CDN or the service worker.
        expect(degraded.headers.get('Cache-Control')).toBe('private, no-store')
        expect(await bytesOf(degraded)).toEqual(brandBytes)

        // No lookup, so no miss is billed even for an unknown slug.
        const missCaller = from(ip)
        for (let i = 0; i < LOOKUP_MISS_LIMIT.capacity - 1; i++) {
            enforceRateLimit(missCaller, LOOKUP_MISS_LIMIT, LOOKUP_MISS_SCOPE)
        }
        await bytesOf(
            await getCard(from(ip, `/r/nope-000000/card/crew`), params({ slug: 'nope-000000', kind: 'crew' }))
        )
        expect(() => enforceRateLimitPreflight(missCaller, LOOKUP_MISS_LIMIT, LOOKUP_MISS_SCOPE)).not.toThrow()
    }, 60_000)

    it('meters the recap card route the same way', async () => {
        const ip = '198.51.100.7'
        drain(ip, CARD_RENDER_LIMIT, CARD_RENDER_SCOPE)
        const degraded = await getRecapCard(from(ip, `/r/${SLUG}/recap/card`), params({ slug: SLUG }))
        expect(degraded.status).toBe(200)
        expect(degraded.headers.get('Cache-Control')).toBe('private, no-store')
    }, 60_000)

    it('meters both unfurl images by the caller address from the request headers', async () => {
        forwardedFor.value = '198.51.100.8'
        const live = await RoomOgImage({ params: Promise.resolve({ slug: SLUG }) })
        expect(live.headers.get('Cache-Control')).toContain('public')
        await live.arrayBuffer()

        drain('198.51.100.8', CARD_RENDER_LIMIT, CARD_RENDER_SCOPE)
        const room = await RoomOgImage({ params: Promise.resolve({ slug: SLUG }) })
        expect(room.headers.get('Cache-Control')).toBe('private, no-store')
        expect((await bytesOf(room)).byteLength).toBeGreaterThan(5_000)
        const recap = await RecapOgImage({ params: Promise.resolve({ slug: SLUG }) })
        expect(recap.headers.get('Cache-Control')).toBe('private, no-store')
        expect((await bytesOf(recap)).byteLength).toBeGreaterThan(5_000)
    }, 60_000)

    it('is generous: twenty renders a minute, sustained, per address', () => {
        expect(CARD_RENDER_LIMIT.capacity / (CARD_RENDER_LIMIT.windowMs / 60_000)).toBeGreaterThanOrEqual(20)
    })
})
