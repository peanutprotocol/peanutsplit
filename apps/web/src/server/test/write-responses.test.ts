/**
 * Room writes build their RoomState from one full read after the commit,
 * instead of from a read inside the locked transaction. Without concurrent
 * writers both are the same state, so every write response must be exactly the
 * RoomState a GET returns right after it, byte for byte, including the no-op
 * retry paths and the extra fields some routes add.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { resetRateLimits } from '@/server/rateLimit'
import { catchUpExpenseInput } from '@/lib/latecomer'
import { POST as addReaction } from '@/app/api/expenses/[id]/reactions/route'
import { POST as postRoom } from '@/app/api/rooms/route'
import { GET as getRoom, PATCH as patchRoom } from '@/app/api/rooms/[slug]/route'
import { POST as postMember } from '@/app/api/rooms/[slug]/members/route'
import { POST as claimMember } from '@/app/api/rooms/[slug]/members/[memberId]/claim/route'
import { DELETE as deleteMember, PATCH as patchMember } from '@/app/api/rooms/[slug]/members/[memberId]/route'
import { POST as restoreMember } from '@/app/api/rooms/[slug]/members/[memberId]/restore/route'
import { POST as reactivateMember } from '@/app/api/rooms/[slug]/members/[memberId]/reactivate/route'
import { POST as postExpense } from '@/app/api/rooms/[slug]/expenses/route'
import { DELETE as deleteExpense, PATCH as patchExpense } from '@/app/api/rooms/[slug]/expenses/[id]/route'
import { POST as restoreExpense } from '@/app/api/rooms/[slug]/expenses/[id]/restore/route'
import { POST as postSettlement } from '@/app/api/rooms/[slug]/settlements/route'
import { DELETE as deleteSettlement } from '@/app/api/rooms/[slug]/settlements/[id]/route'
import { POST as importIntoRoom } from '@/app/api/rooms/[slug]/import/route'
import type { RoomState, RoomStateWithMember } from '@/lib/api-types'

type Params = Record<string, string>
type Handler = (request: Request, ctx: { params: Promise<Params> }) => Promise<Response>

const send = async (
    handler: unknown,
    opts: { method: string; params?: Params; body?: unknown; token?: string }
): Promise<{ status: number; text: string }> => {
    resetRateLimits()
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)
    const request = new Request('http://localhost/api/test', {
        method: opts.method,
        headers: {
            'Content-Type': 'application/json',
            ...(payload === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(payload)) }),
            ...(opts.token ? { 'X-Member-Token': opts.token } : {}),
        },
        body: payload,
    })
    const response = await (handler as Handler)(request, { params: Promise.resolve(opts.params ?? {}) })
    return { status: response.status, text: await response.text() }
}

const roomText = async (slug: string) => (await send(getRoom, { method: 'GET', params: { slug } })).text

/** Run a write and hold its RoomState to the GET that follows it. `extra`
 *  names the fields a route adds next to the RoomState. */
async function expectResponseIsRoom(
    slug: string,
    write: () => Promise<{ status: number; text: string }>,
    { status = 200, extra = [] as string[], wrapped = false } = {}
): Promise<Record<string, unknown>> {
    const response = await write()
    expect(response.status, response.text.slice(0, 300)).toBe(status)
    const after = await roomText(slug)
    const body = JSON.parse(response.text) as Record<string, unknown>
    const state = wrapped ? (body.state as Record<string, unknown>) : { ...body }
    for (const key of extra) {
        expect(state, key).toHaveProperty(key)
        delete state[key]
    }
    // Key order is part of the bytes: the stripped object re-serialises in the
    // order the route wrote it, which must be the GET's order.
    expect(JSON.stringify(state)).toBe(after)
    return body
}

beforeEach(async () => {
    process.env.SPLIT_FX_MODE = 'static'
    await truncateAll()
})

describe('write responses equal the RoomState read after the commit', () => {
    it('holds for every room write, including retries', async () => {
        const created = await send(postRoom, {
            method: 'POST',
            body: { name: 'Trip', emoji: '🏔️', currency: 'EUR', creatorName: 'Ana' },
        })
        const room = JSON.parse(created.text) as RoomStateWithMember
        const slug = room.room.slug
        const ana = { id: room.memberId, token: room.memberToken }
        const join = async (name: string) => {
            const joined = JSON.parse(
                (await send(postMember, { method: 'POST', params: { slug }, body: { name } })).text
            ) as RoomStateWithMember
            return { id: joined.memberId, token: joined.memberToken }
        }
        const bea = await join('Bea')
        const cai = await join('Cai')

        // A ledger with FX rows, reactions and settlements, so every RoomState
        // field has content.
        const expense = (body: Record<string, unknown>, token = ana.token) =>
            send(postExpense, { method: 'POST', params: { slug }, token, body })
        const dinner = await expectResponseIsRoom(
            slug,
            () =>
                expense({
                    description: 'Dinner',
                    amountMinor: '9000',
                    currency: 'EUR',
                    paidById: ana.id,
                    splitMode: 'EQUAL',
                    participantIds: [ana.id, bea.id, cai.id],
                }),
            { status: 201, extra: ['createdFirstSharedBalance'] }
        )
        await expectResponseIsRoom(
            slug,
            () =>
                expense(
                    {
                        description: 'Taxi',
                        amountMinor: '4321',
                        currency: 'USD',
                        paidById: bea.id,
                        splitMode: 'EQUAL',
                        participantIds: [ana.id, bea.id, cai.id],
                        clientKey: '11111111-1111-4111-8111-111111111111',
                    },
                    bea.token
                ),
            { status: 201, extra: ['createdFirstSharedBalance'] }
        )
        // Idempotent replay of the same client key.
        await expectResponseIsRoom(
            slug,
            () =>
                expense(
                    {
                        description: 'Taxi',
                        amountMinor: '4321',
                        currency: 'USD',
                        paidById: bea.id,
                        splitMode: 'EQUAL',
                        participantIds: [ana.id, bea.id, cai.id],
                        clientKey: '11111111-1111-4111-8111-111111111111',
                    },
                    bea.token
                ),
            { status: 201, extra: ['createdFirstSharedBalance'] }
        )
        await expectResponseIsRoom(
            slug,
            () =>
                expense({
                    description: 'New payer',
                    amountMinor: '1500',
                    currency: 'JPY',
                    newPaidByName: 'Eve',
                    splitMode: 'EQUAL',
                }),
            { status: 201, extra: ['createdFirstSharedBalance'] }
        )

        const dinnerId = (dinner as unknown as RoomState).expenses.find((e) => e.description === 'Dinner')!.id
        await send(addReaction, {
            method: 'POST',
            params: { id: dinnerId },
            body: { emoji: '🔥', memberId: bea.id, memberToken: bea.token },
        })

        const settle = (body: Record<string, unknown>) =>
            send(postSettlement, { method: 'POST', params: { slug }, token: cai.token, body })
        const settled = (await expectResponseIsRoom(
            slug,
            () => settle({ fromId: cai.id, toId: ana.id, amountMinor: '1000' }),
            { status: 201 }
        )) as unknown as RoomState
        const tooMuch = await settle({ fromId: cai.id, toId: ana.id, amountMinor: '999999999' })
        expect(tooMuch.status).toBe(400)
        expect(JSON.parse(tooMuch.text).error.code).toBe('SETTLEMENT_EXCEEDS_DEBT')
        const settlementId = settled.settlements[0].id
        await expectResponseIsRoom(slug, () =>
            send(deleteSettlement, { method: 'DELETE', params: { slug, id: settlementId } })
        )
        await expectResponseIsRoom(slug, () =>
            send(deleteSettlement, { method: 'DELETE', params: { slug, id: settlementId } })
        )

        // Expense edit, catch-up, delete, restore — each twice where a retry is a no-op.
        const current = JSON.parse(await roomText(slug)) as RoomState
        const dinnerNow = current.expenses.find((e) => e.id === dinnerId)!
        const edit = {
            description: 'Dinner (edited)',
            amountMinor: '9100',
            currency: 'EUR',
            paidById: ana.id,
            splitMode: 'EQUAL',
            participantIds: [ana.id, bea.id, cai.id],
            expectedRevision: dinnerNow.revision,
        }
        await expectResponseIsRoom(slug, () =>
            send(patchExpense, { method: 'PATCH', params: { slug, id: dinnerId }, body: edit })
        )
        await expectResponseIsRoom(slug, () =>
            send(patchExpense, { method: 'PATCH', params: { slug, id: dinnerId }, body: edit })
        )

        // Dan joins after Dinner was created, so he can be caught up onto it.
        const dan = await join('Dan')
        const beforeCatchUp = (JSON.parse(await roomText(slug)) as RoomState).expenses.find((e) => e.id === dinnerId)!
        const catchUp = { operation: 'CATCH_UP_EQUAL_PARTICIPANT', ...catchUpExpenseInput(beforeCatchUp, dan.id) }
        const caughtUp = await expectResponseIsRoom(
            slug,
            () => send(patchExpense, { method: 'PATCH', params: { slug, id: dinnerId }, body: catchUp }),
            { wrapped: true }
        )
        expect(caughtUp.changed).toBe(true)
        const again = await expectResponseIsRoom(
            slug,
            () => send(patchExpense, { method: 'PATCH', params: { slug, id: dinnerId }, body: catchUp }),
            { wrapped: true }
        )
        expect(again.changed).toBe(false)

        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(slug, () =>
                send(deleteExpense, { method: 'DELETE', params: { slug, id: dinnerId } })
            )
        }
        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(slug, () =>
                send(restoreExpense, { method: 'POST', params: { slug, id: dinnerId } })
            )
        }

        // Room and member presentation.
        await expectResponseIsRoom(slug, () =>
            send(patchRoom, { method: 'PATCH', params: { slug }, body: { name: 'Trip 2' } })
        )
        await expectResponseIsRoom(slug, () =>
            send(patchRoom, { method: 'PATCH', params: { slug }, body: { name: 'Trip 2' } })
        )
        await expectResponseIsRoom(slug, () =>
            send(patchMember, { method: 'PATCH', params: { slug, memberId: bea.id }, body: { avatar: null } })
        )

        // Member lifecycle. Dan owes money now, so removal is refused; Eve's
        // balance is settled to zero first and then she can be marked Former.
        const refused = await send(deleteMember, { method: 'DELETE', params: { slug, memberId: dan.id } })
        expect(refused.status).toBe(409)
        expect(JSON.parse(refused.text).error.code).toBe('MEMBER_BALANCE_NOT_ZERO')

        const state = JSON.parse(await roomText(slug)) as RoomState
        const eve = state.members.find((m) => m.name === 'Eve')!
        const eveBalance = BigInt(state.balances[eve.id])
        expect(eveBalance).toBeGreaterThan(0n)
        // Pay Eve back exactly, from whoever owes the most.
        let remaining = eveBalance
        for (const [memberId, net] of Object.entries(state.balances).sort((a, b) =>
            BigInt(a[1]) < BigInt(b[1]) ? -1 : 1
        )) {
            if (remaining === 0n || BigInt(net) >= 0n) continue
            const pay = -BigInt(net) < remaining ? -BigInt(net) : remaining
            await expectResponseIsRoom(
                slug,
                () => settle({ fromId: memberId, toId: eve.id, amountMinor: pay.toString() }),
                { status: 201 }
            )
            remaining -= pay
        }
        expect(remaining).toBe(0n)
        expect((JSON.parse(await roomText(slug)) as RoomState).members.find((m) => m.id === eve.id)!.canRemove).toBe(
            true
        )
        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(slug, () =>
                send(deleteMember, { method: 'DELETE', params: { slug, memberId: eve.id } })
            )
        }
        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(slug, () =>
                send(restoreMember, { method: 'POST', params: { slug, memberId: eve.id } })
            )
        }
        await expectResponseIsRoom(slug, () =>
            send(deleteMember, { method: 'DELETE', params: { slug, memberId: eve.id } })
        )
        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(
                slug,
                () => send(reactivateMember, { method: 'POST', params: { slug, memberId: eve.id } }),
                { extra: ['memberId', 'memberToken'] }
            )
        }
        const claimed = await expectResponseIsRoom(
            slug,
            () => send(claimMember, { method: 'POST', params: { slug, memberId: cai.id } }),
            { extra: ['memberId', 'memberToken'] }
        )
        expect(claimed.memberToken).toBe(cai.token)

        // Append an import, then replay it.
        const importBody = {
            sourceFingerprint: '7'.repeat(64),
            members: [
                { sourceName: 'Ana', memberId: ana.id },
                { sourceName: 'Bea', memberId: bea.id },
            ],
            expenses: [
                {
                    date: '2026-08-05',
                    description: 'Imported lunch',
                    category: 'Dining out',
                    currencyCode: 'EUR',
                    costMinor: '1000',
                    paidBy: 'Bea',
                    splitMode: 'EQUAL',
                    shares: [
                        { member: 'Ana', amountMinor: '500' },
                        { member: 'Bea', amountMinor: '500' },
                    ],
                },
            ],
        }
        const importExtra = ['batchId', 'importedAt', 'addedExpenses', 'addedMembers', 'alreadyImported']
        for (let i = 0; i < 2; i++) {
            await expectResponseIsRoom(
                slug,
                () => send(importIntoRoom, { method: 'POST', params: { slug }, token: ana.token, body: importBody }),
                { extra: importExtra }
            )
        }
        expect(await prisma.importBatch.count()).toBe(1)
    })
})
