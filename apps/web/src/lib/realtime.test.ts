import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BASE_BACKOFF_MS, MAX_BACKOFF_MS, backoffDelay, connectRoomStream, type StreamSource } from './realtime'
import { ROOM_STREAM_ROTATE_EVENT } from './realtime-contract'

describe('reconnect backoff', () => {
    it('starts at a second and doubles', () => {
        // `random = 1` is the top of the jitter window, i.e. the ceiling itself.
        expect(backoffDelay(1, () => 1)).toBe(BASE_BACKOFF_MS)
        expect(backoffDelay(2, () => 1)).toBe(2 * BASE_BACKOFF_MS)
        expect(backoffDelay(3, () => 1)).toBe(4 * BASE_BACKOFF_MS)
    })

    it('never waits longer than the cap, however long the outage runs', () => {
        for (const attempt of [10, 50, 1000]) expect(backoffDelay(attempt, () => 1)).toBe(MAX_BACKOFF_MS)
    })

    it('jitters across the whole lower half — a restart must not resynchronise every phone', () => {
        expect(backoffDelay(5, () => 0)).toBe((16 * BASE_BACKOFF_MS) / 2)
        expect(backoffDelay(5, () => 1)).toBe(16 * BASE_BACKOFF_MS)
        expect(backoffDelay(5, () => 0.5)).toBe(0.75 * 16 * BASE_BACKOFF_MS)
    })

    it('treats a nonsense attempt count as the first one rather than waiting forever', () => {
        expect(backoffDelay(0, () => 1)).toBe(BASE_BACKOFF_MS)
        expect(backoffDelay(-3, () => 1)).toBe(BASE_BACKOFF_MS)
    })
})

/** Just enough EventSource to drive the loop by hand. */
class FakeSource implements StreamSource {
    readyState = 0
    closed = false
    onopen: ((event: Event) => void) | null = null
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    private readonly listeners = new Map<string, Array<() => void>>()
    constructor(readonly url: string) {}
    addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    close() {
        this.closed = true
        this.readyState = 2
    }
    open() {
        this.readyState = 1
        this.onopen?.(new Event('open'))
    }
    emit(type: string) {
        for (const listener of this.listeners.get(type) ?? []) listener()
    }
    fail() {
        this.readyState = 0
        this.onerror?.(new Event('error'))
    }
}

describe('room stream connection', () => {
    let sources: FakeSource[]
    let pokes: number
    let states: boolean[]
    const start = () =>
        connectRoomStream(
            'ski-trip',
            { onPoke: () => (pokes += 1), onConnected: (connected) => states.push(connected) },
            (url) => {
                const source = new FakeSource(url)
                sources.push(source)
                return source
            }
        )

    beforeEach(() => {
        vi.useFakeTimers()
        sources = []
        pokes = 0
        states = []
    })
    afterEach(() => vi.useRealTimers())

    it('refetches on open, so a gap between streams is never missed', () => {
        start()
        expect(sources).toHaveLength(1)
        sources[0].open()
        expect(states).toEqual([true])
        expect(pokes).toBe(1)
    })

    it('reopens at once on a lifetime rotation without ever reporting disconnected', () => {
        start()
        sources[0].open()
        pokes = 0

        sources[0].emit(ROOM_STREAM_ROTATE_EVENT)

        // No backoff: the replacement exists synchronously.
        expect(sources[0].closed).toBe(true)
        expect(sources).toHaveLength(2)
        expect(sources[1].url).toBe('/api/rooms/ski-trip/events')
        // Never flipped to false, so the poll keeps its connected cadence.
        expect(states).toEqual([true])

        sources[1].open()
        // The new stream catches up on anything written during the swap.
        expect(pokes).toBe(1)
        expect(states).toEqual([true, true])
    })

    it('still backs off and reports disconnected on an ordinary failure', () => {
        start()
        sources[0].open()
        sources[0].fail()
        expect(states).toEqual([true, false])
        expect(sources).toHaveLength(1)
        vi.advanceTimersByTime(BASE_BACKOFF_MS)
        expect(sources).toHaveLength(2)
    })

    it('opens nothing more after stop, even if a rotation arrives late', () => {
        const connection = start()
        sources[0].open()
        connection.stop()
        sources[0].emit(ROOM_STREAM_ROTATE_EVENT)
        sources[0].fail()
        vi.advanceTimersByTime(MAX_BACKOFF_MS)
        expect(sources).toHaveLength(1)
    })

    it('resume refetches and reopens a stream that is not OPEN', () => {
        const connection = start()
        connection.resume()
        expect(pokes).toBe(1)
        expect(sources).toHaveLength(2)
        sources[1].open()
        connection.resume()
        expect(sources).toHaveLength(2)
    })
})
