import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { ApiError } from '@/server/http'
import {
    capFromEnv,
    consumeGlobalBudget,
    judgeCount,
    networkKey,
    networkPrefix,
    scanPool,
    windowStartFor,
} from '@/server/usageBudget'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const T0 = Date.UTC(2026, 11, 18, 10, 15, 0)

const scanUnavailable = new ApiError(503, 'SCAN_UNAVAILABLE', 'nope')
const spend = (key: string, cap: number, now = T0, onDbError: 'allow' | ApiError = scanUnavailable) =>
    consumeGlobalBudget(key, { windowMs: HOUR_MS, cap, onDbError, now })

const codeOf = async (promise: Promise<unknown>) => {
    try {
        await promise
        return 'ok'
    } catch (error) {
        return error instanceof ApiError ? `${error.status} ${error.code}` : String(error)
    }
}

describe('window math', () => {
    it('aligns hourly and daily windows to the epoch', () => {
        expect(windowStartFor(T0, HOUR_MS).toISOString()).toBe('2026-12-18T10:00:00.000Z')
        expect(windowStartFor(T0, DAY_MS).toISOString()).toBe('2026-12-18T00:00:00.000Z')
        expect(windowStartFor(Date.UTC(2026, 11, 18, 10, 59, 59, 999), HOUR_MS).toISOString()).toBe(
            '2026-12-18T10:00:00.000Z'
        )
        expect(windowStartFor(Date.UTC(2026, 11, 18, 11), HOUR_MS).toISOString()).toBe('2026-12-18T11:00:00.000Z')
    })

    it('allows up to the cap and flags the half-way count and the first count past it', () => {
        expect(judgeCount(1, 4)).toEqual({ allowed: true, half: false, exhausted: false })
        expect(judgeCount(2, 4)).toEqual({ allowed: true, half: true, exhausted: false })
        expect(judgeCount(3, 4)).toEqual({ allowed: true, half: false, exhausted: false })
        expect(judgeCount(4, 4)).toEqual({ allowed: true, half: false, exhausted: false })
        expect(judgeCount(5, 4)).toEqual({ allowed: false, half: false, exhausted: true })
        expect(judgeCount(6, 4)).toEqual({ allowed: false, half: false, exhausted: false })
        // Odd caps round the half-way point up: 30 -> 15, 3 -> 2, 1 -> 1.
        expect(judgeCount(15, 30).half).toBe(true)
        expect(judgeCount(2, 3).half).toBe(true)
        expect(judgeCount(1, 1)).toEqual({ allowed: true, half: true, exhausted: false })
        // A cap of 0 refuses everything and has no half-way point.
        expect(judgeCount(1, 0)).toEqual({ allowed: false, half: false, exhausted: true })
    })
})

describe('scanPool', () => {
    it('puts rooms a day old or more on the established pool', () => {
        const now = Date.UTC(2026, 11, 18, 12)
        expect(scanPool(new Date(now - 60_000), now)).toBe('scan')
        expect(scanPool(new Date(now - DAY_MS + 1), now)).toBe('scan')
        expect(scanPool(new Date(now - DAY_MS), now)).toBe('scan:est')
    })
})

describe('capFromEnv', () => {
    afterEach(() => {
        delete process.env.TEST_BUDGET_CAP
    })

    it('reads a non-negative integer and falls back on anything else', () => {
        expect(capFromEnv('TEST_BUDGET_CAP', 30)).toBe(30)
        process.env.TEST_BUDGET_CAP = '7'
        expect(capFromEnv('TEST_BUDGET_CAP', 30)).toBe(7)
        process.env.TEST_BUDGET_CAP = '0'
        expect(capFromEnv('TEST_BUDGET_CAP', 30)).toBe(0)
        for (const bad of ['', ' ', '-1', '2.5', 'ten', '1e3']) {
            process.env.TEST_BUDGET_CAP = bad
            expect(capFromEnv('TEST_BUDGET_CAP', 30)).toBe(30)
        }
    })
})

describe('network keys', () => {
    it('buckets IPv4 by /24', () => {
        expect(networkPrefix('203.0.113.7')).toBe('203.0.113.0/24')
        expect(networkPrefix('203.0.113.250')).toBe('203.0.113.0/24')
        expect(networkPrefix('::ffff:203.0.113.9')).toBe('203.0.113.0/24')
        expect(networkPrefix('203.0.114.7')).toBe('203.0.114.0/24')
    })

    it('buckets IPv6 by /48, whatever the notation', () => {
        expect(networkPrefix('2001:db8:abcd:12::1')).toBe('2001:0db8:abcd::/48')
        expect(networkPrefix('2001:0DB8:ABCD:ffff:1:2:3:4')).toBe('2001:0db8:abcd::/48')
        expect(networkPrefix('[2001:db8:abcd::5]')).toBe('2001:0db8:abcd::/48')
        expect(networkPrefix('2001:db8::1')).toBe('2001:0db8:0000::/48')
        expect(networkPrefix('::1')).toBe('0000:0000:0000::/48')
        expect(networkPrefix('fe80::1%eth0')).toBe('fe80:0000:0000::/48')
        expect(networkPrefix('2001:db8:abce::1')).not.toBe(networkPrefix('2001:db8:abcd::1'))
    })

    it('treats a non-address as its own network', () => {
        expect(networkPrefix('unknown')).toBe('other:unknown')
    })

    it('hashes the prefix: same network, same key; the key never contains the address', () => {
        const key = networkKey('198.51.100.23')
        expect(key).toMatch(/^[0-9a-f]{32}$/)
        expect(networkKey('198.51.100.200')).toBe(key)
        expect(networkKey('198.51.101.23')).not.toBe(key)
        for (const fragment of ['198', '51', '100', '23', '198.51.100']) expect(key).not.toContain(fragment)

        const v6 = networkKey('2001:db8:abcd:1::1')
        expect(networkKey('2001:db8:abcd:ffff::9')).toBe(v6)
        expect(v6).not.toContain('2001')
        expect(v6).not.toContain('db8')
    })
})

describe('consumeGlobalBudget', () => {
    beforeEach(async () => {
        await truncateAll()
    })

    afterEach(() => vi.restoreAllMocks())

    it('allows exactly `cap` attempts in a window and records the overflow', async () => {
        for (let i = 0; i < 3; i++) expect(await codeOf(spend('t:hour', 3))).toBe('ok')
        expect(await codeOf(spend('t:hour', 3))).toBe('429 GLOBAL_BUDGET_EXHAUSTED')
        expect(await codeOf(spend('t:hour', 3))).toBe('429 GLOBAL_BUDGET_EXHAUSTED')

        const row = await prisma.usageBudget.findFirstOrThrow({ where: { key: 't:hour' } })
        expect(row).toMatchObject({ count: 5, cap: 3 })
        expect(row.windowStart.toISOString()).toBe('2026-12-18T10:00:00.000Z')
    })

    it('logs half-way and exhaustion once each per window, naming only the key', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        for (let i = 0; i < 8; i++) await codeOf(spend('t:hour', 4))
        expect(warn.mock.calls).toEqual([['[budget] half t:hour'], ['[budget] exhausted t:hour']])

        // A new window starts fresh, and logs each threshold again.
        warn.mockClear()
        for (let i = 0; i < 6; i++) await codeOf(spend('t:hour', 4, T0 + HOUR_MS))
        expect(warn.mock.calls).toEqual([['[budget] half t:hour'], ['[budget] exhausted t:hour']])
    })

    it('logs half-way exactly once under concurrency', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        await Promise.all(Array.from({ length: 10 }, () => codeOf(spend('t:hour', 20))))
        expect(warn.mock.calls).toEqual([['[budget] half t:hour']])
    })

    it('can leave the half-way alarm off', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const options = { windowMs: HOUR_MS, cap: 2, onDbError: 'allow' as const, halfAlarm: false, now: T0 }
        for (let i = 0; i < 3; i++) await codeOf(consumeGlobalBudget('t:hour', options))
        expect(warn.mock.calls).toEqual([['[budget] exhausted t:hour']])
    })

    it('starts a new count in the next window', async () => {
        expect(await codeOf(spend('t:hour', 1))).toBe('ok')
        expect(await codeOf(spend('t:hour', 1))).toBe('429 GLOBAL_BUDGET_EXHAUSTED')
        expect(await codeOf(spend('t:hour', 1, T0 + HOUR_MS))).toBe('ok')
    })

    it('keeps keys independent', async () => {
        expect(await codeOf(spend('a:hour', 1))).toBe('ok')
        expect(await codeOf(spend('b:hour', 1))).toBe('ok')
        expect(await codeOf(spend('a:hour', 1))).toBe('429 GLOBAL_BUDGET_EXHAUSTED')
    })

    it('gives concurrent attempts distinct counts', async () => {
        const results = await Promise.all(Array.from({ length: 20 }, () => codeOf(spend('t:hour', 5))))
        expect(results.filter((result) => result === 'ok')).toHaveLength(5)
        expect((await prisma.usageBudget.findFirstOrThrow({ where: { key: 't:hour' } })).count).toBe(20)
    })

    it('throws the caller-supplied error when one is given', async () => {
        const exhausted = new ApiError(429, 'RATE_LIMITED', 'slow down')
        const options = { windowMs: HOUR_MS, cap: 0, onDbError: scanUnavailable, exhausted, now: T0 }
        expect(await codeOf(consumeGlobalBudget('t:hour', options))).toBe('429 RATE_LIMITED')
    })

    it('prunes rows older than three days when a new window opens', async () => {
        const old = new Date(T0 - 4 * DAY_MS)
        await prisma.usageBudget.create({ data: { key: 'old:hour', windowStart: old, count: 9, cap: 1 } })
        const recent = new Date(T0 - DAY_MS)
        await prisma.usageBudget.create({ data: { key: 'recent:hour', windowStart: recent, count: 9, cap: 1 } })

        await spend('t:hour', 3)
        await vi.waitFor(async () => expect(await prisma.usageBudget.count({ where: { key: 'old:hour' } })).toBe(0))
        expect(await prisma.usageBudget.count({ where: { key: 'recent:hour' } })).toBe(1)
    })

    it('fails open or closed on a database error, as the caller chose', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('connection refused'))

        expect(await codeOf(spend('t:hour', 3, T0, 'allow'))).toBe('ok')
        expect(await codeOf(spend('t:hour', 3, T0, scanUnavailable))).toBe('503 SCAN_UNAVAILABLE')
    })
})
