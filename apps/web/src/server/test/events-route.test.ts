/**
 * The SSE route handler against the real database. Next route handlers are plain
 * functions, so the stream can be read directly off the Response — no server, no
 * EventSource, no timers to wait on beyond the poke itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { MAX_SUBSCRIBERS_PER_ROOM, publish, resetEvents, subscribe, subscriberCount } from '@/server/events'
import { EVENTS_LIMIT, resetRateLimits } from '@/server/rateLimit'
import { GET as events, MAX_STREAM_MS, STREAM_LIFETIME_JITTER_MS } from '@/app/api/rooms/[slug]/events/route'
import type { ApiError } from '@/lib/api-types'

const BASE = 'http://localhost'

const openStream = (slug: string, signal?: AbortSignal) =>
    events(new Request(`${BASE}/api/rooms/${slug}/events`, { signal }), { params: Promise.resolve({ slug }) })

/** One chunk, decoded. The handler writes `: open` before anything else, so a
 *  read never blocks on an empty room. */
const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
    const { value, done } = await reader.read()
    if (done || !value) return ''
    return new TextDecoder().decode(value)
}

const seedRoom = async (slug: string) =>
    prisma.room.create({
        data: {
            slug,
            name: 'Ski trip',
            currency: 'EUR',
            members: { create: { name: 'Ana', token: `token-${slug}` } },
        },
        select: { id: true },
    })

beforeEach(async () => {
    resetEvents()
    resetRateLimits()
    await truncateAll()
})

afterEach(() => resetEvents())

describe('GET /api/rooms/[slug]/events', () => {
    it('answers as a live event stream that proxies must not buffer', async () => {
        await seedRoom('ski-trip-aaa')
        const controller = new AbortController()
        const response = await openStream('ski-trip-aaa', controller.signal)

        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Type')).toContain('text/event-stream')
        expect(response.headers.get('Cache-Control')).toContain('no-cache')
        expect(response.headers.get('X-Accel-Buffering')).toBe('no')

        const reader = response.body!.getReader()
        // The immediate flush: without it a buffering proxy leaves the browser in
        // CONNECTING and the client never leaves the 8s poll.
        expect(await readChunk(reader)).toBe(': open\n\n')

        await reader.cancel()
        controller.abort()
    })

    it('delivers a payload-free poke when the room is published to', async () => {
        const room = await seedRoom('ski-trip-bbb')
        const controller = new AbortController()
        const response = await openStream('ski-trip-bbb', controller.signal)
        const reader = response.body!.getReader()
        await readChunk(reader)

        publish(room.id)

        // `bump` and nothing else — the client refetches the authoritative GET.
        expect(await readChunk(reader)).toBe('data: bump\n\n')

        await reader.cancel()
        controller.abort()
    })

    it('registers exactly one subscriber and releases it when the client aborts', async () => {
        const room = await seedRoom('ski-trip-ccc')
        const controller = new AbortController()
        const response = await openStream('ski-trip-ccc', controller.signal)
        const reader = response.body!.getReader()
        await readChunk(reader)

        expect(subscriberCount(room.id)).toBe(1)

        controller.abort()
        expect(subscriberCount(room.id)).toBe(0)
        expect(subscriberCount()).toBe(0)
        await reader.cancel().catch(() => {})
    })

    it('keeps the stream alive with a comment frame rather than letting it idle out', async () => {
        vi.useFakeTimers()
        try {
            await seedRoom('ski-trip-ddd')
            const controller = new AbortController()
            const response = await openStream('ski-trip-ddd', controller.signal)
            const reader = response.body!.getReader()
            await readChunk(reader)

            await vi.advanceTimersByTimeAsync(25_000)

            expect(await readChunk(reader)).toBe(': keepalive\n\n')
            await reader.cancel()
            controller.abort()
        } finally {
            vi.useRealTimers()
        }
    })

    it('404s a slug that does not exist instead of opening a stream for nothing', async () => {
        const response = await openStream('no-such-room')
        expect(response.status).toBe(404)
        expect(subscriberCount()).toBe(0)
        // The house envelope, not a bare status: this route cannot go through
        // `respond`, and the failure shape must not drift because of it.
        expect(((await response.json()) as ApiError).error.code).toBe('NOT_FOUND')
    })

    /**
     * A stream is the most expensive thing one request can hold — a socket and a
     * heartbeat timer, for as long as the client keeps it. Without a ceiling one
     * IP can take every slot on the box and silently put every other room on the
     * slow poll.
     */
    it('caps how many streams one IP can open, with the house envelope', async () => {
        await seedRoom('ski-trip-fff')
        const controllers: AbortController[] = []
        for (let i = 0; i < EVENTS_LIMIT.capacity; i++) {
            const controller = new AbortController()
            controllers.push(controller)
            const response = await openStream('ski-trip-fff', controller.signal)
            expect(response.status).toBe(200)
            await response.body!.cancel()
        }

        const refused = await openStream('ski-trip-fff')
        expect(refused.status).toBe(429)
        expect(((await refused.json()) as ApiError).error.code).toBe('RATE_LIMITED')

        for (const controller of controllers) controller.abort()
    })

    it('answers 204 at capacity, which is the browser-level "do not reconnect"', async () => {
        const room = await seedRoom('ski-trip-eee')
        for (let i = 0; i < MAX_SUBSCRIBERS_PER_ROOM; i++) subscribe(room.id, () => {})

        const response = await openStream('ski-trip-eee')

        expect(response.status).toBe(204)
        expect(response.body).toBeNull()
        expect(subscriberCount(room.id)).toBe(MAX_SUBSCRIBERS_PER_ROOM)
    })

    describe('maximum lifetime and cleanup', () => {
        /** Everything left on the stream, until the server ends it. */
        const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
            let text = ''
            for (;;) {
                const { value, done } = await reader.read()
                if (done) return text
                text += new TextDecoder().decode(value)
            }
        }

        it('ends a stream at its maximum lifetime with a rotate frame, releasing the slot and timers', async () => {
            const room = await seedRoom('ski-trip-ggg')
            vi.useFakeTimers()
            try {
                const timersBefore = vi.getTimerCount()
                const controller = new AbortController()
                const response = await openStream('ski-trip-ggg', controller.signal)
                const reader = response.body!.getReader()
                expect(await readChunk(reader)).toBe(': open\n\n')
                expect(subscriberCount(room.id)).toBe(1)

                // Still open just before the earliest possible (fully jittered) end.
                await vi.advanceTimersByTimeAsync(MAX_STREAM_MS - STREAM_LIFETIME_JITTER_MS - 1)
                expect(subscriberCount(room.id)).toBe(1)

                await vi.advanceTimersByTimeAsync(STREAM_LIFETIME_JITTER_MS + 1)
                const rest = await drain(reader)
                // A named event, never a bare `data:` poke, and it is the last frame.
                expect(rest.endsWith('event: rotate\ndata: rotate\n\n')).toBe(true)
                expect(subscriberCount(room.id)).toBe(0)
                expect(subscriberCount()).toBe(0)
                // Heartbeat and lifetime timers are both gone.
                expect(vi.getTimerCount()).toBe(timersBefore)
                controller.abort()
            } finally {
                vi.useRealTimers()
            }
        })

        it('picks a lifetime no longer than the maximum and no shorter than the jitter allows', () => {
            expect(MAX_STREAM_MS).toBe(15 * 60_000)
            expect(STREAM_LIFETIME_JITTER_MS).toBeLessThan(MAX_STREAM_MS / 5)
        })

        it('releases the slot when the request was already aborted before the stream started', async () => {
            const room = await seedRoom('ski-trip-hhh')
            const controller = new AbortController()
            controller.abort()
            const response = await openStream('ski-trip-hhh', controller.signal)
            expect(subscriberCount(room.id)).toBe(0)
            expect(subscriberCount()).toBe(0)
            await response.body?.cancel().catch(() => {})
        })

        it('releases the slot and timers when the runtime cancels the body', async () => {
            const room = await seedRoom('ski-trip-iii')
            vi.useFakeTimers()
            try {
                // The open-stream gauge is one process-wide timer that outlives
                // any single stream; start it first so the count below is this
                // stream's own timers only.
                subscribe('gauge-warmup', () => {})
                const timersBefore = vi.getTimerCount()
                const response = await openStream('ski-trip-iii', new AbortController().signal)
                const reader = response.body!.getReader()
                await readChunk(reader)
                expect(vi.getTimerCount()).toBe(timersBefore + 2)
                await reader.cancel()
                expect(subscriberCount(room.id)).toBe(0)
                expect(vi.getTimerCount()).toBe(timersBefore)
            } finally {
                vi.useRealTimers()
            }
        })

        it('clears both timers when the client aborts', async () => {
            const room = await seedRoom('ski-trip-jjj')
            vi.useFakeTimers()
            try {
                // The open-stream gauge is one process-wide timer that outlives
                // any single stream; start it first so the count below is this
                // stream's own timers only.
                subscribe('gauge-warmup', () => {})
                const timersBefore = vi.getTimerCount()
                const controller = new AbortController()
                const response = await openStream('ski-trip-jjj', controller.signal)
                const reader = response.body!.getReader()
                await readChunk(reader)
                controller.abort()
                expect(subscriberCount(room.id)).toBe(0)
                expect(vi.getTimerCount()).toBe(timersBefore)
                await reader.cancel().catch(() => {})
            } finally {
                vi.useRealTimers()
            }
        })
    })
})
