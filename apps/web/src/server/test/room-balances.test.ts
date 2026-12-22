/**
 * `roomBalances` is the in-database restatement of `balancesOf`. Writes use it
 * under the room lock to decide money questions (may this member become
 * Former, how much may this settlement carry), so it must agree with the
 * product's one definition of a balance on every room, not just typical ones.
 *
 * Randomised rooms are written straight into PostgreSQL so they can contain
 * what the routes make rare: foreign-currency rows whose base amount differs
 * from the entered amount, soft-deleted expenses that still have shares,
 * soft-deleted settlements, Former members, amounts past 2^53, and a
 * neighbouring room whose rows must not leak in.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { prisma, truncateAll } from '@/server/test/db'
import { balancesOf, loadRoom, loadRoomRoster, loadRoomRosterById, roomBalances } from '@/server/roomState'

function mulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
    }
}

const CURRENCIES = ['EUR', 'USD', 'JPY', 'BHD', 'BEER']

async function seedRoom(seed: number): Promise<{ slug: string }> {
    const rand = mulberry32(seed)
    const int = (max: number) => Math.floor(rand() * max)
    const pick = <T>(items: readonly T[]): T => items[int(items.length)]
    // Mostly everyday amounts, sometimes one far past Number's exact range.
    const amount = (): bigint =>
        rand() < 0.05 ? 2n ** 60n + BigInt(int(1_000_000)) : BigInt(1 + int(rand() < 0.5 ? 5_000 : 500_000))

    const roomId = randomUUID()
    const slug = `balances-${seed}-${roomId.slice(0, 8)}`
    await prisma.room.create({ data: { id: roomId, slug, name: `Room ${seed}`, currency: 'EUR' } })

    const memberCount = 1 + int(8)
    const members = Array.from({ length: memberCount }, (_, i) => ({
        id: randomUUID(),
        roomId,
        name: `M${i}`,
        token: randomUUID(),
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        removedAt: rand() < 0.2 ? new Date(Date.UTC(2026, 5, 1)) : null,
    }))
    await prisma.member.createMany({ data: members })
    const ids = members.map((m) => m.id)

    const expenses: Parameters<typeof prisma.expense.createMany>[0]['data'] = []
    const shares: Parameters<typeof prisma.expenseShare.createMany>[0]['data'] = []
    for (let e = 0, n = int(40); e < n; e++) {
        const id = randomUUID()
        const currency = pick(CURRENCIES)
        const entered = amount()
        // FX: the base amount is the room-currency total and need not equal
        // the entered one. The fold reads only the base amount.
        const base = currency === 'EUR' ? entered : amount()
        expenses.push({
            id,
            roomId,
            description: `E${e}`,
            amountMinor: entered,
            currency,
            baseAmountMinor: base,
            fxRate: currency === 'EUR' ? '1' : (0.001 + rand() * 300).toFixed(12),
            paidById: pick(ids),
            splitMode: 'EXACT',
            date: new Date(Date.UTC(2026, 1, 1 + int(200))),
            createdAt: new Date(Date.UTC(2026, 1, 1, 0, 0, e)),
            deletedAt: rand() < 0.15 ? new Date(Date.UTC(2026, 6, 1)) : null,
        })
        // Shares deliberately need not sum to the base: the fold must not care.
        for (const memberId of ids)
            if (rand() < 0.6) shares.push({ id: randomUUID(), expenseId: id, memberId, amountMinor: amount() })
    }
    await prisma.expense.createMany({ data: expenses })
    await prisma.expenseShare.createMany({ data: shares })

    const settlements: Parameters<typeof prisma.settlement.createMany>[0]['data'] = []
    if (ids.length > 1) {
        for (let s = 0, n = int(12); s < n; s++) {
            const fromId = pick(ids)
            const toId = pick(ids.filter((id) => id !== fromId))
            settlements.push({
                id: randomUUID(),
                roomId,
                fromId,
                toId,
                amountMinor: amount(),
                deletedAt: rand() < 0.25 ? new Date(Date.UTC(2026, 7, 1)) : null,
            })
        }
    }
    await prisma.settlement.createMany({ data: settlements })
    return { slug }
}

const asRecord = (balances: Map<string, bigint>) =>
    Object.fromEntries([...balances.entries()].map(([id, net]) => [id, net.toString()]))

beforeEach(async () => {
    await truncateAll()
})

describe('roomBalances', () => {
    it('equals balancesOf over the loaded ledger on randomised rooms', async () => {
        const rooms = []
        for (let seed = 1; seed <= 60; seed++) rooms.push(await seedRoom(seed))
        let nonZero = 0
        for (const { slug } of rooms) {
            const full = balancesOf(await loadRoom(slug))
            const aggregate = await roomBalances(prisma, await loadRoomRoster(slug))
            expect(asRecord(aggregate), slug).toEqual(asRecord(full))
            nonZero += [...full.values()].filter((net) => net !== 0n).length
        }
        // The generator must actually produce money, or the comparison is vacuous.
        expect(nonZero).toBeGreaterThan(60)
    })

    it('gives every roster member a zero when the room has no ledger', async () => {
        const roomId = randomUUID()
        await prisma.room.create({
            data: { id: roomId, slug: `empty-${roomId.slice(0, 8)}`, name: 'Empty', currency: 'EUR' },
        })
        await prisma.member.create({ data: { roomId, name: 'Ana', token: randomUUID() } })
        const roster = await loadRoomRosterById(roomId)
        expect(asRecord(await roomBalances(prisma, roster))).toEqual({ [roster.members[0].id]: '0' })
    })
})
