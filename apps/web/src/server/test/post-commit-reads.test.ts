/**
 * The RoomState a write returns is read after its transaction commits, so other
 * writes can land in between. These tests put one there on purpose and hold the
 * response to a state the room really had, and a failed read to a safe retry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { resetPushConfig } from '@/server/push'
import { resetRateLimits } from '@/server/rateLimit'

/** Every payload handed to the push service, with nothing leaving the process. */
const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn() }))
vi.mock('web-push', async (importOriginal) => {
    const actual = await importOriginal<typeof import('web-push')>()
    return { ...actual, default: { setVapidDetails: vi.fn(), sendNotification } }
})

/** Runs once, immediately before the next full room read. */
const hook = vi.hoisted(() => ({ beforeLoad: null as null | (() => Promise<void>) }))

vi.mock('@/server/roomState', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/server/roomState')>()
    return {
        ...actual,
        loadRoom: async (...args: Parameters<typeof actual.loadRoom>) => {
            const run = hook.beforeLoad
            hook.beforeLoad = null
            await run?.()
            return actual.loadRoom(...args)
        },
    }
})

import { POST as postRoom } from '@/app/api/rooms/route'
import { GET as getRoom, PATCH as patchRoom } from '@/app/api/rooms/[slug]/route'
import { POST as postMember } from '@/app/api/rooms/[slug]/members/route'
import { POST as claimMember } from '@/app/api/rooms/[slug]/members/[memberId]/claim/route'
import { POST as reactivateMember } from '@/app/api/rooms/[slug]/members/[memberId]/reactivate/route'
import { POST as postExpense } from '@/app/api/rooms/[slug]/expenses/route'
import { POST as postSettlement } from '@/app/api/rooms/[slug]/settlements/route'
import type { RoomState, RoomStateWithMember } from '@/lib/api-types'

type Params = Record<string, string>
type Handler = (request: Request, ctx: { params: Promise<Params> }) => Promise<Response>

const send = async <T = RoomState>(handler: unknown, method: string, params: Params, body?: unknown) => {
    resetRateLimits()
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const request = new Request('http://localhost/api/test', {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(payload === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(payload)) }),
        },
        body: payload,
    })
    const response = await (handler as Handler)(request, { params: Promise.resolve(params) })
    return { status: response.status, body: (await response.json()) as T }
}

async function roomOfTwo() {
    const created = await send<RoomStateWithMember>(
        postRoom,
        'POST',
        {},
        {
            name: 'Trip',
            emoji: '🏔️',
            currency: 'EUR',
            creatorName: 'Ana',
        }
    )
    const slug = created.body.room.slug
    const joined = await send<RoomStateWithMember>(postMember, 'POST', { slug }, { name: 'Bea' })
    const ana = created.body.memberId
    const bea = joined.body.memberId
    const dinner = {
        description: 'Dinner',
        amountMinor: '1000',
        currency: 'EUR',
        paidById: ana,
        splitMode: 'EQUAL',
        participantIds: [ana, bea],
    }
    return { slug, ana, bea, dinner }
}

const sumOf = (state: RoomState) => Object.values(state.balances).reduce((sum, net) => sum + BigInt(net), 0n)

/** Holds `read` between its expense query and its share query, doubles the
 *  expense there, and lets it finish. */
async function whileExpenseDoubles<T>(expenseId: string, read: () => Promise<T>): Promise<T> {
    let pending!: Promise<T>
    await prisma.$transaction(
        async (tx) => {
            await tx.$executeRaw`LOCK TABLE "split"."ExpenseShare" IN ACCESS EXCLUSIVE MODE`
            pending = read()
            pending.catch(() => undefined)
            for (let waiting = 0n; waiting === 0n;) {
                const [row] = await tx.$queryRaw<{ count: bigint }[]>`
                    SELECT count(*) AS count FROM pg_locks
                    WHERE NOT granted AND relation = '"split"."ExpenseShare"'::regclass
                      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
                waiting = row.count
            }
            await tx.expense.update({
                where: { id: expenseId },
                data: { amountMinor: 2000n, baseAmountMinor: 2000n },
            })
            await tx.expenseShare.updateMany({ where: { expenseId }, data: { amountMinor: 1000n } })
        },
        { timeout: 20_000 }
    )
    return pending
}

beforeEach(async () => {
    process.env.SPLIT_FX_MODE = 'static'
    hook.beforeLoad = null
    await truncateAll()
    vi.stubEnv('SPLIT_VAPID_PUBLIC_KEY', 'test-public')
    vi.stubEnv('SPLIT_VAPID_PRIVATE_KEY', 'test-private')
    vi.stubEnv('SPLIT_VAPID_SUBJECT', 'mailto:test@peanut.me')
    resetPushConfig()
    sendNotification.mockReset()
    sendNotification.mockResolvedValue({ statusCode: 201 })
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    resetPushConfig()
})

describe('a full room read is one snapshot', () => {
    it.each([
        ['a write response', (slug: string) => send(patchRoom, 'PATCH', { slug }, { name: 'Trip 2' })],
        ['a GET', (slug: string) => send(getRoom, 'GET', { slug })],
    ])('never mixes an old total with new shares in %s', async (_name, read) => {
        const { slug, dinner } = await roomOfTwo()
        const expense = await send(postExpense, 'POST', { slug }, dinner)
        const { status, body } = await whileExpenseDoubles(expense.body.expenses[0].id, () => read(slug))
        expect(status).toBe(200)
        expect(sumOf(body)).toBe(0n)
        expect(body.expenses[0].shares.reduce((sum, s) => sum + BigInt(s.amountMinor), 0n).toString()).toBe(
            body.expenses[0].baseAmountMinor
        )
    })
})

describe('a create whose response read fails can be retried without a second entry', () => {
    const KEY = '22222222-2222-4222-8222-222222222222'
    const subscribe = async (slug: string, memberId: string) => {
        const room = await prisma.room.findUniqueOrThrow({ where: { slug }, select: { id: true } })
        const endpoint = 'https://fcm.googleapis.com/fcm/send/peer'
        await prisma.pushSubscription.create({
            data: { roomId: room.id, memberId, endpoint, p256dh: 'p256dh', auth: 'auth' },
        })
    }
    /** The entry was announced once: not lost with the failed read, not repeated by the retry. */
    const expectOnePush = async (template: string, eventId: string) => {
        await vi.waitFor(async () => {
            const sends = await prisma.notificationSend.findMany({ where: { template } })
            expect(sends.map(({ status, dedupeKey }) => [status, dedupeKey.endsWith(eventId)])).toEqual([
                ['sent', true],
            ])
        })
    }
    const failOnce = () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        hook.beforeLoad = () => Promise.reject(new Error('read failed'))
    }

    it.each([
        ['without a client key', {}],
        ['with a client key', { clientKey: KEY }],
    ])('settlement %s', async (_name, key) => {
        const { slug, ana, bea, dinner } = await roomOfTwo()
        await send(postExpense, 'POST', { slug }, { ...dinner, amountMinor: '2000' })
        const pay = () => send(postSettlement, 'POST', { slug }, { fromId: bea, toId: ana, amountMinor: '300', ...key })
        await subscribe(slug, ana)
        failOnce()
        expect((await pay()).status).toBe(500)
        const retried = await pay()
        expect(retried.status).toBe(201)
        expect(retried.body.balances[bea]).toBe('-700')
        expect(await prisma.settlement.count()).toBe(1)
        await expectOnePush('settlement_recorded', retried.body.settlements[0].id)
    })

    it.each([
        ['without a client key', {}],
        ['with a client key', { clientKey: KEY }],
    ])('expense %s', async (_name, key) => {
        const { slug, bea, dinner } = await roomOfTwo()
        const add = () => send(postExpense, 'POST', { slug }, { ...dinner, ...key })
        await subscribe(slug, bea)
        failOnce()
        expect((await add()).status).toBe(500)
        const retried = await add()
        expect(retried.status).toBe(201)
        expect(retried.body.balances[bea]).toBe('-500')
        expect(await prisma.expense.count()).toBe(1)
        await expectOnePush('expense_added', retried.body.expenses[0].id)
    })
})

describe('a member token always belongs to the roster it is returned with', () => {
    const remove = (id: string) => prisma.member.update({ where: { id }, data: { removedAt: new Date() } })
    const restore = (id: string) =>
        prisma.member.update({ where: { id }, data: { removedAt: null, token: 'rotated-token' } })

    it.each([
        ['claim', claimMember, false],
        ['reactivate', reactivateMember, true],
    ])('%s refuses a member removed before the read', async (_name, handler, startRemoved) => {
        const { slug, bea } = await roomOfTwo()
        if (startRemoved) await remove(bea)
        hook.beforeLoad = async () => void (await remove(bea))
        const response = await send<RoomStateWithMember>(handler, 'POST', { slug, memberId: bea })
        expect(response.status).toBe(404)
        expect(response.body.memberToken).toBeUndefined()
    })

    it.each([
        ['claim', claimMember, false],
        ['reactivate', reactivateMember, true],
    ])('%s returns the current token after a removal and restore', async (_name, handler, startRemoved) => {
        const { slug, bea } = await roomOfTwo()
        if (startRemoved) await remove(bea)
        hook.beforeLoad = async () => {
            await remove(bea)
            await restore(bea)
        }
        const response = await send<RoomStateWithMember>(handler, 'POST', { slug, memberId: bea })
        expect(response.status).toBe(200)
        expect(response.body.memberId).toBe(bea)
        expect(response.body.memberToken).toBe('rotated-token')
    })
})
