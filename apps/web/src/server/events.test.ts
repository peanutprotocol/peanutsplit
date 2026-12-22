import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
    MAX_SUBSCRIBERS_PER_ROOM,
    MAX_SUBSCRIBERS_TOTAL,
    STREAM_GAUGE_MS,
    publish,
    resetEvents,
    subscribe,
    subscriberCount,
} from './events'

afterEach(() => resetEvents())

describe('room event pub/sub', () => {
    it('pokes every subscriber on the room and nobody else', () => {
        const a = vi.fn()
        const b = vi.fn()
        const other = vi.fn()
        subscribe('room-1', a)
        subscribe('room-1', b)
        subscribe('room-2', other)

        publish('room-1')

        expect(a).toHaveBeenCalledTimes(1)
        expect(b).toHaveBeenCalledTimes(1)
        expect(other).not.toHaveBeenCalled()
    })

    it('publishing a room nobody is watching is a no-op, not a throw', () => {
        expect(() => publish('nobody-here')).not.toThrow()
    })

    it('stops poking after unsubscribe and frees the slot', () => {
        const poke = vi.fn()
        const unsubscribe = subscribe('room-1', poke)
        expect(subscriberCount('room-1')).toBe(1)

        unsubscribe?.()
        publish('room-1')

        expect(poke).not.toHaveBeenCalled()
        expect(subscriberCount('room-1')).toBe(0)
        expect(subscriberCount()).toBe(0)
    })

    it('unsubscribing twice does not hand out a free slot', () => {
        const unsubscribe = subscribe('room-1', vi.fn())
        unsubscribe?.()
        unsubscribe?.()
        expect(subscriberCount()).toBe(0)
    })

    it('one dead subscriber does not stop the fan-out', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const dead = vi.fn(() => {
            throw new Error('socket is gone')
        })
        const alive = vi.fn()
        subscribe('room-1', dead)
        subscribe('room-1', alive)

        publish('room-1')

        expect(alive).toHaveBeenCalledTimes(1)
        warn.mockRestore()
    })

    it('a subscriber that unsubscribes while being poked does not break the loop', () => {
        // The route does exactly this: a failed enqueue closes the stream, which
        // unsubscribes, mid-iteration over the set.
        const alive = vi.fn()
        let unsubscribe: (() => void) | null = null
        unsubscribe = subscribe('room-1', () => unsubscribe?.())
        subscribe('room-1', alive)

        expect(() => publish('room-1')).not.toThrow()
        expect(alive).toHaveBeenCalledTimes(1)
        expect(subscriberCount('room-1')).toBe(1)
    })

    it('refuses past the per-room cap and keeps serving other rooms', () => {
        for (let i = 0; i < MAX_SUBSCRIBERS_PER_ROOM; i++) expect(subscribe('room-1', vi.fn())).not.toBeNull()

        expect(subscribe('room-1', vi.fn())).toBeNull()
        expect(subscriberCount('room-1')).toBe(MAX_SUBSCRIBERS_PER_ROOM)
        expect(subscribe('room-2', vi.fn())).not.toBeNull()
    })

    it('a slot freed under the cap is handed to the next arrival', () => {
        const unsubscribes: (() => void)[] = []
        for (let i = 0; i < MAX_SUBSCRIBERS_PER_ROOM; i++) {
            const off = subscribe('room-1', vi.fn())
            if (off) unsubscribes.push(off)
        }
        expect(subscribe('room-1', vi.fn())).toBeNull()

        unsubscribes[0]()
        expect(subscribe('room-1', vi.fn())).not.toBeNull()
    })

    it('refuses past the process-wide cap however the rooms are spread', () => {
        const perRoom = MAX_SUBSCRIBERS_PER_ROOM
        const roomsNeeded = MAX_SUBSCRIBERS_TOTAL / perRoom
        for (let room = 0; room < roomsNeeded; room++) {
            for (let i = 0; i < perRoom; i++) subscribe(`room-${room}`, vi.fn())
        }
        expect(subscriberCount()).toBe(MAX_SUBSCRIBERS_TOTAL)
        expect(subscribe('one-more-room', vi.fn())).toBeNull()
    })
})

describe('open-stream gauge', () => {
    let info: MockInstance<typeof console.info>
    const lines = () => info.mock.calls.map((call) => String(call[0]))

    beforeEach(() => {
        vi.useFakeTimers()
        info = vi.spyOn(console, 'info').mockImplementation(() => {})
    })
    afterEach(() => {
        resetEvents()
        info.mockRestore()
        vi.useRealTimers()
    })

    it('starts no timer until the first stream opens', () => {
        expect(vi.getTimerCount()).toBe(0)
        vi.advanceTimersByTime(5 * STREAM_GAUGE_MS)
        expect(info).not.toHaveBeenCalled()

        subscribe('room-1', () => {})
        subscribe('room-2', () => {})
        expect(vi.getTimerCount()).toBe(1)
    })

    it('writes one counts-only line a minute while streams are open', () => {
        subscribe('room-secret-a', () => {})
        subscribe('room-secret-a', () => {})
        subscribe('room-secret-b', () => {})

        vi.advanceTimersByTime(STREAM_GAUGE_MS - 1)
        expect(info).not.toHaveBeenCalled()
        vi.advanceTimersByTime(1)
        expect(lines()).toEqual([`[streams] open=3 rooms=2 max_room=2 cap=${MAX_SUBSCRIBERS_TOTAL}`])

        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        expect(info).toHaveBeenCalledTimes(2)
        expect(lines().join('\n')).not.toContain('secret')
    })

    it('logs the drop to zero once, then goes quiet and stops its timer', () => {
        const release = subscribe('room-1', () => {})
        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        release?.()

        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        expect(lines().at(-1)).toBe(`[streams] open=0 rooms=0 max_room=0 cap=${MAX_SUBSCRIBERS_TOTAL}`)
        expect(vi.getTimerCount()).toBe(0)

        vi.advanceTimersByTime(10 * STREAM_GAUGE_MS)
        expect(info).toHaveBeenCalledTimes(2)
    })

    it('says nothing for a stream that opened and closed between two ticks', () => {
        subscribe('room-1', () => {})?.()
        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        expect(info).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('restarts on the next subscribe after going idle, never stacking timers', () => {
        subscribe('room-1', () => {})?.()
        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        subscribe('room-1', () => {})
        subscribe('room-1', () => {})
        expect(vi.getTimerCount()).toBe(1)
        vi.advanceTimersByTime(STREAM_GAUGE_MS)
        expect(lines()).toEqual([`[streams] open=2 rooms=1 max_room=2 cap=${MAX_SUBSCRIBERS_TOTAL}`])
    })

    it('does not hold the process open', () => {
        vi.useRealTimers()
        const spy = vi.spyOn(globalThis, 'setInterval')
        subscribe('room-1', () => {})
        const timer = spy.mock.results[0]?.value as NodeJS.Timeout
        expect(timer.hasRef()).toBe(false)
        spy.mockRestore()
    })

    it('resetEvents clears the timer', () => {
        subscribe('room-1', () => {})
        resetEvents()
        expect(vi.getTimerCount()).toBe(0)
    })
})
