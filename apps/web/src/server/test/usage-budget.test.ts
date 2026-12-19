/**
 * The global and per-network budgets, through the real route handlers and the
 * real database. Each test sets small caps; `env.ts` keeps them out of the way
 * for every other suite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { resetRateLimits } from '@/server/rateLimit'
import { POST as postRoom } from '@/app/api/rooms/route'
import { POST as postImport } from '@/app/api/import/route'
import { POST as scanParse } from '@/app/api/rooms/[slug]/receipt-parse/route'
import { POST as postFeedback } from '@/app/api/rooms/[slug]/feedback/route'
import { SIMPLE_GROUP } from '@/lib/__fixtures__/splitwise'
import { parseSplitwiseCsv } from '@/lib/splitwise-csv'
import type { ApiError, RoomStateWithMember } from '@/lib/api-types'

const BASE = 'http://localhost'
const BUDGET_ENV = [
    'SPLIT_ROOM_BUDGET_HOURLY',
    'SPLIT_ROOM_BUDGET_DAILY',
    'SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY',
    'SPLIT_SCAN_BUDGET_NEW_ROOM_HOURLY',
    'SPLIT_SCAN_BUDGET_NEW_ROOM_DAILY',
    'SPLIT_SCAN_BUDGET_ESTABLISHED_HOURLY',
    'SPLIT_SCAN_BUDGET_ESTABLISHED_DAILY',
    'SPLIT_FEEDBACK_BUDGET_PER_ROOM_DAILY',
    'SPLIT_FEEDBACK_BUDGET_DAILY',
] as const
const savedEnv = Object.fromEntries(BUDGET_ENV.map((name) => [name, process.env[name]]))
const priorV2 = process.env.NEXT_PUBLIC_SPLIT_V2_ENABLED

const createRoom = async (ip: string) => {
    const response = await postRoom(
        new Request(`${BASE}/api/rooms`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
            body: JSON.stringify({ name: 'Ski Trip', currency: 'EUR', creatorName: 'Ana' }),
        })
    )
    return { status: response.status, body: (await response.json()) as RoomStateWithMember & ApiError }
}

const importRoom = async (ip: string) => {
    const parsed = parseSplitwiseCsv(SIMPLE_GROUP)
    const payload = JSON.stringify({
        roomName: 'Imported group',
        currency: parsed.suggestedCurrency,
        creatorName: parsed.members[0],
        members: parsed.members,
        expenses: parsed.expenses,
    })
    const response = await postImport(
        new Request(`${BASE}/api/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
            body: payload,
        })
    )
    return { status: response.status, body: (await response.json()) as ApiError }
}

const scan = async (slug: string, ip: string) => {
    const imageBase64 = `/9j/${'A'.repeat(2044)}`
    const response = await scanParse(
        new Request(`${BASE}/api/rooms/${slug}/receipt-parse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
            body: JSON.stringify({ imageBase64, mimeType: 'image/jpeg' }),
        }),
        { params: Promise.resolve({ slug }) }
    )
    return { status: response.status, body: (await response.json()) as ApiError }
}

const modelAnswer = () =>
    new Response(
        JSON.stringify({
            candidates: [
                { content: { parts: [{ text: JSON.stringify({ items: [{ label: 'Beer', amountMinor: '500' }] }) }] } },
            ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    )

/** Fail only the budget statement, leaving every other query alone. */
const breakBudgetQueries = () => {
    const original = prisma.$queryRaw.bind(prisma)
    vi.spyOn(prisma, '$queryRaw').mockImplementation(((query: TemplateStringsArray, ...values: unknown[]) => {
        if (Array.isArray(query) && query.join('').includes('UsageBudget')) {
            return Promise.reject(new Error('connection refused'))
        }
        return original(query, ...values)
    }) as typeof prisma.$queryRaw)
}

beforeEach(async () => {
    await truncateAll()
    resetRateLimits()
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    for (const name of BUDGET_ENV) process.env[name] = savedEnv[name]
})

describe('room creation budgets', () => {
    it('caps rooms per hour across every network, with a distinct code', async () => {
        process.env.SPLIT_ROOM_BUDGET_HOURLY = '3'
        // Each room from a different /24, as a caller on rotating proxies would send them.
        for (let i = 1; i <= 3; i++) expect((await createRoom(`203.0.${i}.10`)).status).toBe(201)

        const refused = await createRoom('203.0.99.10')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect(await prisma.room.count()).toBe(3)
    })

    it('applies the daily ceiling independently of the hourly one', async () => {
        process.env.SPLIT_ROOM_BUDGET_DAILY = '2'
        expect((await createRoom('203.0.1.10')).status).toBe(201)
        expect((await createRoom('203.0.2.10')).status).toBe(201)
        expect((await createRoom('203.0.3.10')).body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
    })

    it('limits one /24 without spending the global budget once it is over', async () => {
        process.env.SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY = '2'
        process.env.SPLIT_ROOM_BUDGET_HOURLY = '3'
        // Different addresses, same /24: one network.
        expect((await createRoom('198.51.100.1')).status).toBe(201)
        expect((await createRoom('198.51.100.2')).status).toBe(201)
        const refused = await createRoom('198.51.100.3')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('RATE_LIMITED')

        // The refused request never reached the global counter, so another network still gets in.
        expect((await createRoom('192.0.2.1')).status).toBe(201)
        const rows = await prisma.usageBudget.findMany({ where: { key: 'room:hour' } })
        expect(rows.map((row) => row.count)).toEqual([3])
    })

    it('buckets IPv6 callers by /48', async () => {
        process.env.SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY = '1'
        expect((await createRoom('2001:db8:abcd:1::1')).status).toBe(201)
        expect((await createRoom('2001:db8:abcd:2::1')).status).toBe(429)
        expect((await createRoom('2001:db8:abce:1::1')).status).toBe(201)
    })

    it('stores no address or prefix in the table', async () => {
        await createRoom('198.51.100.77')
        await createRoom('2001:db8:abcd:1::1')
        const keys = (await prisma.usageBudget.findMany()).map((row) => row.key).join(' ')
        for (const fragment of ['198.51', '100.77', '2001', 'db8']) expect(keys).not.toContain(fragment)
    })

    it('counts imports as room creation', async () => {
        process.env.SPLIT_ROOM_BUDGET_HOURLY = '1'
        expect((await importRoom('203.0.1.10')).status).toBe(201)
        const refused = await importRoom('203.0.2.10')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect((await createRoom('203.0.3.10')).status).toBe(429)
    })

    it('does not spend budget on a malformed request', async () => {
        process.env.SPLIT_ROOM_BUDGET_HOURLY = '1'
        const bad = await postRoom(
            new Request(`${BASE}/api/rooms`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.1.10' },
                body: JSON.stringify({ currency: 'EUR' }),
            })
        )
        expect(bad.status).toBe(400)
        expect((await createRoom('203.0.2.10')).status).toBe(201)
    })

    it('fails open when the counter cannot be read', async () => {
        process.env.SPLIT_ROOM_BUDGET_HOURLY = '0'
        vi.spyOn(console, 'error').mockImplementation(() => {})
        breakBudgetQueries()
        expect((await createRoom('203.0.1.10')).status).toBe(201)
    })
})

describe('receipt scan budget', () => {
    beforeEach(() => {
        process.env.NEXT_PUBLIC_SPLIT_V2_ENABLED = '1'
        process.env.SPLIT_GEMINI_API_KEY = 'test-gemini-key'
        process.env.SPLIT_GEMINI_PAID_TIER_CONFIRMED = '1'
        delete process.env.SPLIT_OPENROUTER_API_KEY
        delete process.env.SPLIT_SCAN_PROXY_URL
    })

    afterEach(() => {
        delete process.env.SPLIT_GEMINI_API_KEY
        delete process.env.SPLIT_GEMINI_PAID_TIER_CONFIRMED
        if (priorV2 === undefined) delete process.env.NEXT_PUBLIC_SPLIT_V2_ENABLED
        else process.env.NEXT_PUBLIC_SPLIT_V2_ENABLED = priorV2
    })

    it('stops scans across rooms and addresses before the model is called', async () => {
        process.env.SPLIT_SCAN_BUDGET_NEW_ROOM_HOURLY = '2'
        const fetchMock = vi.fn(async () => modelAnswer())
        vi.stubGlobal('fetch', fetchMock)
        const first = (await createRoom('203.0.1.10')).body.room.slug
        const second = (await createRoom('203.0.2.10')).body.room.slug

        expect((await scan(first, '203.0.3.10')).status).toBe(200)
        expect((await scan(second, '203.0.4.10')).status).toBe(200)
        const refused = await scan(second, '203.0.5.10')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('applies the daily scan ceiling', async () => {
        process.env.SPLIT_SCAN_BUDGET_NEW_ROOM_DAILY = '1'
        const fetchMock = vi.fn(async () => modelAnswer())
        vi.stubGlobal('fetch', fetchMock)
        const slug = (await createRoom('203.0.1.10')).body.room.slug

        expect((await scan(slug, '203.0.3.10')).status).toBe(200)
        expect((await scan(slug, '203.0.4.10')).body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('keeps rooms older than a day on their own scan pool', async () => {
        process.env.SPLIT_SCAN_BUDGET_NEW_ROOM_DAILY = '1'
        process.env.SPLIT_SCAN_BUDGET_ESTABLISHED_DAILY = '1'
        const fetchMock = vi.fn(async () => modelAnswer())
        vi.stubGlobal('fetch', fetchMock)
        const fresh = (await createRoom('203.0.1.10')).body.room.slug
        const old = (await createRoom('203.0.2.10')).body.room.slug
        await prisma.room.update({
            where: { slug: old },
            data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
        })

        expect((await scan(fresh, '203.0.3.10')).status).toBe(200)
        expect((await scan(fresh, '203.0.4.10')).body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect((await scan(old, '203.0.5.10')).status).toBe(200)
        expect((await scan(old, '203.0.6.10')).body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("reads each pool's cap from its own variable", async () => {
        process.env.SPLIT_SCAN_BUDGET_ESTABLISHED_HOURLY = '0'
        const fetchMock = vi.fn(async () => modelAnswer())
        vi.stubGlobal('fetch', fetchMock)
        const fresh = (await createRoom('203.0.1.10')).body.room.slug
        const old = (await createRoom('203.0.2.10')).body.room.slug
        await prisma.room.update({
            where: { slug: old },
            data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
        })

        expect((await scan(old, '203.0.3.10')).body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect((await scan(fresh, '203.0.4.10')).status).toBe(200)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('spends no global budget on a guessed slug', async () => {
        const missing = await scan('no-such-room-aaaaaaaaaaaaaaaaaaaaaa', '203.0.3.10')
        expect(missing.status).toBe(404)
        expect(await prisma.usageBudget.count({ where: { key: { startsWith: 'scan:' } } })).toBe(0)
    })

    it('fails closed when the counter cannot be read', async () => {
        const fetchMock = vi.fn(async () => modelAnswer())
        vi.stubGlobal('fetch', fetchMock)
        const slug = (await createRoom('203.0.1.10')).body.room.slug
        vi.spyOn(console, 'error').mockImplementation(() => {})
        breakBudgetQueries()

        const refused = await scan(slug, '203.0.3.10')
        expect(refused.status).toBe(503)
        expect(refused.body.error.code).toBe('SCAN_UNAVAILABLE')
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

const sendFeedback = async (slug: string, ip: string) => {
    const response = await postFeedback(
        new Request(`${BASE}/api/rooms/${slug}/feedback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
            body: JSON.stringify({
                message: 'The total looks wrong after an edit.',
                consent: { confirmed: true, diagnostics: false, roomSnapshot: false, screenshot: false },
            }),
        }),
        { params: Promise.resolve({ slug }) }
    )
    return { status: response.status, body: (await response.json()) as ApiError }
}

describe('feedback budget', () => {
    it('limits reports per room per day without spending the global budget once it is over', async () => {
        process.env.SPLIT_FEEDBACK_BUDGET_PER_ROOM_DAILY = '2'
        process.env.SPLIT_FEEDBACK_BUDGET_DAILY = '3'
        const busy = (await createRoom('203.0.1.10')).body.room.slug
        const other = (await createRoom('203.0.2.10')).body.room.slug

        // Different addresses: the per-IP limiter does not apply, the room limit does.
        expect((await sendFeedback(busy, '203.0.3.10')).status).toBe(201)
        expect((await sendFeedback(busy, '203.0.4.10')).status).toBe(201)
        const refused = await sendFeedback(busy, '203.0.5.10')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('RATE_LIMITED')

        expect((await sendFeedback(other, '203.0.6.10')).status).toBe(201)
        expect(await prisma.feedbackReport.count()).toBe(3)
    })

    it('applies a daily ceiling across rooms', async () => {
        process.env.SPLIT_FEEDBACK_BUDGET_DAILY = '1'
        const first = (await createRoom('203.0.1.10')).body.room.slug
        const second = (await createRoom('203.0.2.10')).body.room.slug

        expect((await sendFeedback(first, '203.0.3.10')).status).toBe(201)
        const refused = await sendFeedback(second, '203.0.4.10')
        expect(refused.status).toBe(429)
        expect(refused.body.error.code).toBe('GLOBAL_BUDGET_EXHAUSTED')
        expect(await prisma.feedbackReport.count()).toBe(1)
    })

    it('spends no budget on a guessed slug', async () => {
        expect((await sendFeedback('no-such-room-aaaaaaaaaaaaaaaaaaaaaa', '203.0.3.10')).status).toBe(404)
        expect(await prisma.usageBudget.count({ where: { key: { startsWith: 'feedback:' } } })).toBe(0)
    })
})
