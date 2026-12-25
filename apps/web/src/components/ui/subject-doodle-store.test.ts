import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The download itself is the only thing faked: `failures` says how many times the chunk refuses
 * before it answers. Every test loads a fresh store, because the table is kept per page.
 */
const chunk = vi.hoisted(() => ({ failures: 0, asked: 0 }))
vi.mock('./doodle-paths-subjects', () => ({
    get SUBJECT_DOODLE() {
        chunk.asked += 1
        if (chunk.asked <= chunk.failures) throw new Error('chunk 503')
        return { expense_package: 'M1 1' }
    },
}))

const freshStore = async (failures: number) => {
    chunk.failures = failures
    chunk.asked = 0
    vi.resetModules()
    return import('./subject-doodle-store')
}

describe('loading the subject drawings', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('gets over one failed download by itself, without ever reporting a failure', async () => {
        const store = await freshStore(1)
        const told = vi.fn()
        store.subscribeSubjectDoodles(told)
        const loading = store.loadSubjectDoodles()
        await vi.advanceTimersByTimeAsync(store.RETRY_AFTER_MS)
        await loading
        expect(chunk.asked).toBe(2)
        expect(store.subjectDoodlePath('expense_package')).toBe('M1 1')
        expect(store.subjectDoodlesFailed()).toBe(false)
        expect(told).toHaveBeenCalledTimes(1)
    })

    it('tells the drawings on screen when both tries fail, and asks no further by itself', async () => {
        const store = await freshStore(2)
        const told = vi.fn()
        store.subscribeSubjectDoodles(told)
        const loading = expect(store.loadSubjectDoodles()).rejects.toThrow('chunk 503')
        await vi.advanceTimersByTimeAsync(store.RETRY_AFTER_MS * 10)
        await loading
        expect(chunk.asked).toBe(2)
        expect(told).toHaveBeenCalledTimes(1)
        expect(store.subjectDoodlesFailed()).toBe(true)
        expect(store.subjectDoodlePath('expense_package')).toBeUndefined()
    })

    it('recovers when a later drawing asks again', async () => {
        const store = await freshStore(2)
        const first = expect(store.loadSubjectDoodles()).rejects.toThrow()
        await vi.advanceTimersByTimeAsync(store.RETRY_AFTER_MS)
        await first
        await store.loadSubjectDoodles()
        expect(store.subjectDoodlePath('expense_package')).toBe('M1 1')
        expect(store.subjectDoodlesFailed()).toBe(false)
    })

    it('shares one download between every drawing that asks at the same time', async () => {
        const store = await freshStore(0)
        await Promise.all([store.loadSubjectDoodles(), store.loadSubjectDoodles(), store.loadSubjectDoodles()])
        expect(chunk.asked).toBe(1)
    })
})
