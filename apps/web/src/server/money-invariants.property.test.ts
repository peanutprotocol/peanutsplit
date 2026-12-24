/**
 * Money invariants, checked as properties over seeded random rooms.
 *
 * Each block states one rule the ledger must keep, then throws many generated
 * cases at the real code: `buildExpense` and `split.ts` for shares,
 * `balancesOf` for balances, `suggestedTransfers` for the settle-up plan, and
 * `money.ts` for currency conversion. The checks only use plain BigInt sums and
 * comparisons, so they do not repeat the arithmetic they are testing.
 *
 * Every failure message starts with its seed, so a failing case can be rerun on
 * its own.
 */
import { describe, expect, it } from 'vitest'
import { buildExpense } from '@/server/expenses'
import type { RateTable } from '@/server/fx'
import {
    convertMinorAtManualFxRate,
    convertMinorAtRate,
    decimalsOf,
    MAX_SIGNED_MINOR,
    parseManualFxRate,
    quantiseRate,
} from '@/server/money'
import { balancesOf, suggestedTransfers, type RoomWithRelations } from '@/server/roomState'
import { EXACT_SETTLEMENT_MAX_NONZERO_BALANCES } from '@/server/settlement'
import { equalShares, exactShares, sumShares, weightedShares, type ShareDraft } from '@/server/split'
import type { ExpenseBody } from '@/server/validation'
import { allocateProportionally, equalSplitMinor } from '@/lib/money'
import { activeMembers, balanceMembers } from '@/lib/members'
import { allocateByWeights, MAX_SAFE_MINOR } from '@/tools/allocate'

// ─── seeded generator ────────────────────────────────────────────────────────

/** mulberry32: small, fast and deterministic, so a seed reproduces a case exactly. */
function rngFor(seed: number): () => number {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
    }
}

type Rng = () => number
const int = (rng: Rng, low: number, high: number): number => low + Math.floor(rng() * (high - low + 1))
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]
const chance = (rng: Rng, p: number): boolean => rng() < p

/** A BigInt in [low, high], uniform enough for testing, at any magnitude. */
function bigBetween(rng: Rng, low: bigint, high: bigint): bigint {
    const span = high - low + 1n
    let value = 0n
    for (let i = 0; i < 4; i++) value = (value << 32n) | BigInt(Math.floor(rng() * 4_294_967_296))
    return low + (value % span)
}

/** Amounts on several scales: cents, everyday bills, and values near the int64 ceiling. */
function amount(rng: Rng): bigint {
    const scale = rng()
    if (scale < 0.25) return BigInt(int(rng, 1, 99))
    if (scale < 0.75) return BigInt(int(rng, 100, 2_000_000))
    if (scale < 0.95) return bigBetween(rng, 1n, 10n ** 15n)
    return bigBetween(rng, MAX_SIGNED_MINOR / 1000n, MAX_SIGNED_MINOR / 10n)
}

function subset<T>(rng: Rng, items: readonly T[], p = 0.6): T[] {
    const chosen = items.filter(() => chance(rng, p))
    return chosen.length > 0 ? chosen : [pick(rng, items)]
}

const SEEDS = 400

const absBig = (value: bigint): bigint => (value < 0n ? -value : value)
const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n)

// ─── currencies ──────────────────────────────────────────────────────────────

/** USD per one major unit. Covers 2dp, 0dp (JPY, IRR) and 3dp (KWD, BHD) currencies, and the
 *  tiny cross rates IRR produces against the dinars. */
const USD_PER_UNIT: Record<string, number> = {
    USD: 1,
    EUR: 1.08,
    GBP: 1.27,
    JPY: 0.0064,
    IRR: 0.0000238,
    KWD: 3.25,
    BHD: 2.65,
    CHF: 1.12,
}
const CATALOG_CODES = Object.keys(USD_PER_UNIT)
/** Not in the catalog: needs a manual rate, and has two decimals by contract. */
const CUSTOM_CODE = 'BEER'

const tableFor = (base: string): RateTable => ({
    base,
    basePerUnit: Object.fromEntries(CATALOG_CODES.map((code) => [code, USD_PER_UNIT[code] / USD_PER_UNIT[base]])),
    source: 'static',
    fetchedAt: null,
})

// ─── rooms ───────────────────────────────────────────────────────────────────

interface Member {
    id: string
    removedAt: Date | null
}

const roomOf = (currency: string, members: Member[]): RoomWithRelations =>
    ({ id: 'room', currency, members }) as unknown as RoomWithRelations

type Body = ExpenseBody & { paidById: string }

/** A random but valid expense request over the given active members. */
function randomBody(rng: Rng, roomCurrency: string, active: readonly Member[]): Body {
    const roll = rng()
    const currency = roll < 0.5 ? roomCurrency : roll < 0.9 ? pick(rng, CATALOG_CODES) : CUSTOM_CODE
    const total = amount(rng)
    const base = {
        description: 'x',
        amountMinor: total.toString(),
        currency,
        paidById: pick(rng, active).id,
        ...(currency === CUSTOM_CODE && roomCurrency !== CUSTOM_CODE
            ? { manualFxRate: `${int(rng, 0, 50)}.${String(int(rng, 1, 999_999)).padStart(6, '0')}` }
            : {}),
    }
    const people = subset(rng, active)
    const mode = pick(rng, ['EQUAL', 'EQUAL_DEFAULT', 'EXACT', 'PERCENTAGE', 'SHARES'] as const)

    if (mode === 'EQUAL') return { ...base, splitMode: 'EQUAL', participantIds: people.map((m) => m.id) } as Body
    if (mode === 'EQUAL_DEFAULT') return { ...base, splitMode: 'EQUAL' } as Body
    if (mode === 'EXACT') {
        // Cut the total into parts that add up; zero parts are allowed, as in the form.
        const cuts = people
            .slice(1)
            .map(() => bigBetween(rng, 0n, total))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const bounds = [0n, ...cuts, total]
        return {
            ...base,
            splitMode: 'EXACT',
            exactShares: people.map((m, i) => ({
                memberId: m.id,
                amountMinor: (bounds[i + 1] - bounds[i]).toString(),
            })),
        } as Body
    }
    if (mode === 'PERCENTAGE') {
        // Positive basis points that sum to 10000.
        const count = Math.min(people.length, 50)
        const chosen = people.slice(0, count)
        const cuts = new Set<number>()
        while (cuts.size < count - 1) cuts.add(int(rng, 1, 9_999))
        const bounds = [0, ...[...cuts].sort((a, b) => a - b), 10_000]
        return {
            ...base,
            splitMode: 'PERCENTAGE',
            weightedShares: chosen.map((m, i) => ({ memberId: m.id, weight: String(bounds[i + 1] - bounds[i]) })),
        } as Body
    }
    return {
        ...base,
        splitMode: 'SHARES',
        weightedShares: people.map((m) => ({ memberId: m.id, weight: String(int(rng, 1, 12)) })),
    } as Body
}

interface Ledger {
    members: Member[]
    expenses: {
        paidById: string
        baseAmountMinor: bigint
        shares: { memberId: string; amountMinor: bigint }[]
    }[]
    settlements: { fromId: string; toId: string; amountMinor: bigint }[]
}

async function randomLedger(rng: Rng, seed: number, size: { min: number; max: number } = { min: 2, max: 8 }) {
    const roomCurrency = chance(rng, 0.1) ? CUSTOM_CODE : pick(rng, CATALOG_CODES)
    const members: Member[] = Array.from({ length: int(rng, size.min, size.max) }, (_, i) => ({
        id: `s${seed}m${String(i).padStart(2, '0')}`,
        removedAt: null,
    }))
    const room = roomOf(roomCurrency, members)
    const ledger: Ledger = { members, expenses: [], settlements: [] }
    const expenseCount = int(rng, 1, 10)
    for (let i = 0; i < expenseCount; i++) {
        const body = randomBody(rng, roomCurrency, members)
        // A catalog expense cannot be priced into an invented room currency.
        if (roomCurrency === CUSTOM_CODE && body.currency !== CUSTOM_CODE) body.currency = CUSTOM_CODE
        try {
            const write = await buildExpense(room, body, undefined, tableFor(roomCurrency))
            ledger.expenses.push({
                paidById: write.paidById,
                baseAmountMinor: write.baseAmountMinor,
                shares: write.shares.map((s) => ({ memberId: s.memberId, amountMinor: s.amountMinor })),
            })
        } catch (error) {
            // Only the documented refusals are acceptable; anything else is a bug.
            const code = (error as { code?: string }).code
            expect(`${seed}:${code}`).toMatch(/:(AMOUNT_TOO_LARGE|MANUAL_FX_RATE_INVALID)$/)
        }
    }
    return { room, ledger, roomCurrency }
}

const applyTransfers = (
    ledger: Ledger,
    transfers: readonly { fromId: string; toId: string; amountMinor: string }[]
) => ({
    ...ledger,
    settlements: [
        ...ledger.settlements,
        ...transfers.map((t) => ({ fromId: t.fromId, toId: t.toId, amountMinor: BigInt(t.amountMinor) })),
    ],
})

// ─── 1. shares ───────────────────────────────────────────────────────────────

/** The rules every share vector must meet, whichever mode made it. */
function expectValidShares(label: string, shares: readonly ShareDraft[], total: bigint) {
    expect(`${label}: sum ${sumShares(shares)}`).toBe(`${label}: sum ${total}`)
    for (const share of shares) expect(`${label}: ${share.amountMinor >= 0n}`).toBe(`${label}: true`)
}

describe('shares add up to the total exactly, in minor units', () => {
    it('equal: sums exactly, differs by at most one unit, extra units go to the first people', () => {
        for (let seed = 1; seed <= SEEDS * 5; seed++) {
            const rng = rngFor(seed)
            const total = amount(rng)
            const ids = Array.from({ length: int(rng, 1, 30) }, (_, i) => `m${i}`)
            const shares = equalShares(total, ids)
            expectValidShares(`${seed}`, shares, total)

            const remainder = total % BigInt(ids.length)
            const floor = total / BigInt(ids.length)
            shares.forEach((share, i) => {
                const expected = floor + (BigInt(i) < remainder ? 1n : 0n)
                expect(`${seed}/${i}:${share.amountMinor}`).toBe(`${seed}/${i}:${expected}`)
            })
            // The client prefill uses the same rule, so an EXACT drawer opened from an equal
            // split starts out matching the server.
            expect(equalSplitMinor(total.toString(), ids.length)).toEqual(shares.map((s) => s.amountMinor.toString()))
        }
    })

    it('weighted: sums exactly, each share is the floor or ceiling of its exact quota, larger weight never gets less', () => {
        for (let seed = 1; seed <= SEEDS * 5; seed++) {
            const rng = rngFor(seed)
            const total = amount(rng)
            const entered = Array.from({ length: int(rng, 1, 20) }, (_, i) => ({
                memberId: `m${i}`,
                weight: chance(rng, 0.8) ? BigInt(int(rng, 1, 10_000)) : bigBetween(rng, 1n, 10n ** 12n),
            }))
            const shares = weightedShares(total, entered)
            expectValidShares(`${seed}`, shares, total)

            const weightSum = sum(entered.map((e) => e.weight))
            shares.forEach((share, i) => {
                const floor = (total * entered[i].weight) / weightSum
                const ok = share.amountMinor === floor || share.amountMinor === floor + 1n
                expect(`${seed}/${i}:${ok}`).toBe(`${seed}/${i}:true`)
                expect(share.splitWeight).toBe(entered[i].weight)
            })
            for (let i = 0; i < entered.length; i++)
                for (let j = 0; j < entered.length; j++)
                    if (entered[i].weight > entered[j].weight)
                        expect(`${seed}:${i}>${j}:${shares[i].amountMinor >= shares[j].amountMinor}`).toBe(
                            `${seed}:${i}>${j}:true`
                        )
            // Same input, same output: the rounding unit never moves on a retry.
            expect(weightedShares(total, entered)).toEqual(shares)
        }
    })

    it('exact (foreign currency): sums to the converted total, keeps entered amounts verbatim, never negative', () => {
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed)
            const from = pick(rng, CATALOG_CODES)
            const to = pick(rng, CATALOG_CODES)
            const rate = quantiseRate(USD_PER_UNIT[from] / USD_PER_UNIT[to])
            const total = amount(rng)
            const baseTotal = convertMinorAtRate(total, from, to, rate)
            const people = int(rng, 1, 12)
            const cuts = Array.from({ length: people - 1 }, () => bigBetween(rng, 0n, total)).sort((a, b) =>
                a < b ? -1 : a > b ? 1 : 0
            )
            const bounds = [0n, ...cuts, total]
            const entered = Array.from({ length: people }, (_, i) => ({
                memberId: `m${i}`,
                amountMinor: bounds[i + 1] - bounds[i],
            }))
            const shares = exactShares(entered, from, to, baseTotal, rate)
            expectValidShares(`${seed} ${from}->${to}`, shares, baseTotal)
            shares.forEach((share, i) => expect(share.enteredAmountMinor).toBe(entered[i].amountMinor))
            // A zero entered amount stays zero after conversion: nobody pays for a line they
            // were not on.
            shares.forEach((share, i) => {
                if (entered[i].amountMinor === 0n) expect(`${seed}/${i}:${share.amountMinor}`).toBe(`${seed}/${i}:0`)
            })
        }
    })

    it('buildExpense: every mode, currency pair and amount gives shares that add up', async () => {
        for (let seed = 1; seed <= SEEDS * 2; seed++) {
            const rng = rngFor(seed)
            const roomCurrency = pick(rng, [...CATALOG_CODES, CUSTOM_CODE])
            const members = Array.from({ length: int(rng, 1, 10) }, (_, i) => ({ id: `m${i}`, removedAt: null }))
            const body = randomBody(rng, roomCurrency, members)
            if (roomCurrency === CUSTOM_CODE) body.currency = CUSTOM_CODE
            const label = `${seed} ${body.splitMode} ${body.currency}->${roomCurrency}`
            let write
            try {
                write = await buildExpense(roomOf(roomCurrency, members), body, undefined, tableFor(roomCurrency))
            } catch (error) {
                expect(`${label}:${(error as { code?: string }).code}`).toMatch(
                    /:(AMOUNT_TOO_LARGE|MANUAL_FX_RATE_INVALID)$/
                )
                continue
            }
            expectValidShares(label, write.shares, write.baseAmountMinor)
            expect(`${label}: base ${write.baseAmountMinor >= 0n}`).toBe(`${label}: base true`)
            if (body.currency === roomCurrency) expect(write.baseAmountMinor).toBe(BigInt(body.amountMinor))
        }
    })
})

// ─── 2. balances and settle-up ───────────────────────────────────────────────

const totalOf = (balances: Map<string, bigint>) => sum([...balances.values()])

/** Every check a settle-up plan must pass against the balances it was made from. */
function expectValidPlan(label: string, ledger: Ledger) {
    const balances = balancesOf(ledger)
    expect(`${label}: net ${totalOf(balances)}`).toBe(`${label}: net 0`)

    const plan = suggestedTransfers(balances)
    const nonzero = [...balances.values()].filter((v) => v !== 0n).length
    // People with a zero balance need no transfer; everyone else needs at least one, and a
    // connected payment plan over k people needs at most k - 1 transfers.
    expect(
        `${label}: ${plan.length} transfers fit ${nonzero} nonzero: ${plan.length <= Math.max(nonzero - 1, 0)}`
    ).toBe(`${label}: ${plan.length} transfers fit ${nonzero} nonzero: true`)
    expect(plan.length).toBeLessThanOrEqual(Math.max(ledger.members.length - 1, 0))

    for (const t of plan) {
        const amountMinor = BigInt(t.amountMinor)
        expect(`${label}: positive ${amountMinor > 0n}`).toBe(`${label}: positive true`)
        expect(t.fromId).not.toBe(t.toId)
        // Money only flows from someone who owes to someone who is owed, and never more than
        // either side's balance.
        expect(`${label}: debtor ${(balances.get(t.fromId) ?? 0n) < 0n}`).toBe(`${label}: debtor true`)
        expect(`${label}: creditor ${(balances.get(t.toId) ?? 0n) > 0n}`).toBe(`${label}: creditor true`)
        expect(amountMinor <= absBig(balances.get(t.fromId)!)).toBe(true)
        expect(amountMinor <= balances.get(t.toId)!).toBe(true)
    }

    const after = balancesOf(applyTransfers(ledger, plan))
    for (const [id, value] of after) expect(`${label}: ${id} ${value}`).toBe(`${label}: ${id} 0`)
    expect(suggestedTransfers(after)).toEqual([])
    return { balances, plan }
}

describe('balances net to zero and the suggested settle-up clears them', () => {
    it('for random rooms built through buildExpense', async () => {
        for (let seed = 1; seed <= SEEDS; seed++) {
            const { ledger } = await randomLedger(rngFor(seed), seed)
            expectValidPlan(`${seed}`, ledger)
        }
    })

    it('after random partial settlements, including ones paid the "wrong" way', async () => {
        for (let seed = 1; seed <= SEEDS; seed++) {
            const rng = rngFor(seed * 7919)
            const { ledger } = await randomLedger(rng, seed)
            const settlements = Array.from({ length: int(rng, 0, 5) }, () => {
                const [from, to] = [pick(rng, ledger.members).id, pick(rng, ledger.members).id]
                return { fromId: from, toId: to, amountMinor: BigInt(int(rng, 1, 1_000_000)) }
            }).filter((s) => s.fromId !== s.toId)
            expectValidPlan(`${seed}`, { ...ledger, settlements })
        }
    })

    it('above the exact-solver ceiling, where the greedy plan takes over', async () => {
        const size = EXACT_SETTLEMENT_MAX_NONZERO_BALANCES + 2
        for (let seed = 1; seed <= 60; seed++) {
            const rng = rngFor(seed + 100_000)
            const { ledger } = await randomLedger(rng, seed, { min: size, max: size + 10 })
            expectValidPlan(`${seed}`, ledger)
        }
    })

    it('balances do not depend on the order expenses and settlements are listed in', async () => {
        for (let seed = 1; seed <= SEEDS / 2; seed++) {
            const rng = rngFor(seed + 5_000)
            const { ledger } = await randomLedger(rng, seed)
            const settled = applyTransfers(ledger, suggestedTransfers(balancesOf(ledger)).slice(0, 1))
            const reversed = {
                members: [...settled.members].reverse(),
                expenses: [...settled.expenses].reverse(),
                settlements: [...settled.settlements].reverse(),
            }
            expect(Object.fromEntries(balancesOf(reversed))).toEqual(Object.fromEntries(balancesOf(settled)))
            // The plan is a function of the balances, not of map order.
            expect(suggestedTransfers(balancesOf(reversed))).toEqual(suggestedTransfers(balancesOf(settled)))
        }
    })

    it('keeps exact arithmetic when balances pass Number.MAX_SAFE_INTEGER', () => {
        const big = MAX_SIGNED_MINOR / 3n
        const ledger: Ledger = {
            members: ['a', 'b', 'c'].map((id) => ({ id, removedAt: null })),
            expenses: [
                {
                    paidById: 'a',
                    baseAmountMinor: big * 3n + 1n,
                    shares: equalShares(big * 3n + 1n, ['a', 'b', 'c']),
                },
            ],
            settlements: [],
        }
        const { balances, plan } = expectValidPlan('big', ledger)
        expect(balances.get('b')).toBe(-big)
        expect(plan.map((t) => t.amountMinor).sort()).toEqual([big.toString(), big.toString()])
    })
})

// ─── 3. Former members and deleted settlements ───────────────────────────────

describe('Former members and deleted settlements (member-removal-design.md)', () => {
    it('a Former member stays in the ledger: their history still counts and the room still nets to zero', async () => {
        for (let seed = 1; seed <= SEEDS / 2; seed++) {
            const rng = rngFor(seed + 20_000)
            const { ledger, roomCurrency } = await randomLedger(rng, seed, { min: 3, max: 8 })
            // Settle up, then mark someone Former, as the removal route requires.
            const settled = applyTransfers(ledger, suggestedTransfers(balancesOf(ledger)))
            const former = pick(rng, settled.members)
            const members = settled.members.map((m) => (m.id === former.id ? { ...m, removedAt: new Date() } : m))
            const withFormer = { ...settled, members }
            expect(balancesOf(withFormer).get(former.id)).toBe(0n)

            // New EQUAL expenses without a participant list leave the Former member out.
            const active = activeMembers(members)
            const write = await buildExpense(
                roomOf(roomCurrency, members),
                {
                    description: 'x',
                    amountMinor: '1001',
                    currency: roomCurrency,
                    paidById: active[0].id,
                    splitMode: 'EQUAL',
                },
                undefined,
                tableFor(roomCurrency)
            )
            expect(write.shares.map((s) => s.memberId)).toEqual(active.map((m) => m.id))

            // Deleting one of the settlements reopens balances, the Former member included, and
            // the plan still clears every balance, theirs too.
            if (withFormer.settlements.length === 0) continue
            const dropped = int(rng, 0, withFormer.settlements.length - 1)
            const reopened = { ...withFormer, settlements: withFormer.settlements.filter((_, i) => i !== dropped) }
            const { balances, plan } = expectValidPlan(`${seed}`, reopened)
            const formerBalance = balances.get(former.id)!
            const formerInPlan = plan.some((t) => t.fromId === former.id || t.toId === former.id)
            expect(`${seed}:${formerInPlan}`).toBe(`${seed}:${formerBalance !== 0n}`)
            // The People list shows the Former row exactly while their balance is not zero.
            const shown = balanceMembers(
                members,
                Object.fromEntries([...balances].map(([id, v]) => [id, v.toString()]))
            ).some((m) => m.id === former.id)
            expect(shown).toBe(formerBalance !== 0n)
            // And deleting the settlement moves the balances back by exactly its amount.
            const gone = withFormer.settlements[dropped]
            expect(balances.get(gone.fromId)! - balancesOf(withFormer).get(gone.fromId)!).toBe(
                gone.fromId === gone.toId ? 0n : -gone.amountMinor
            )
        }
    })

    it('a Former member cannot be added to a new expense, as payer or participant', async () => {
        const members: Member[] = [
            { id: 'a', removedAt: null },
            { id: 'b', removedAt: new Date() },
        ]
        const room = roomOf('EUR', members)
        const base = { description: 'x', amountMinor: '100', currency: 'EUR' }
        await expect(
            buildExpense(room, { ...base, paidById: 'b', splitMode: 'EQUAL' }, undefined, tableFor('EUR'))
        ).rejects.toMatchObject({ code: 'MEMBER_FORMER' })
        await expect(
            buildExpense(
                room,
                { ...base, paidById: 'a', splitMode: 'EQUAL', participantIds: ['a', 'b'] },
                undefined,
                tableFor('EUR')
            )
        ).rejects.toMatchObject({ code: 'MEMBER_FORMER' })
    })
})

// ─── 4. currency conversion ──────────────────────────────────────────────────

/** Round-half-up of num/den on the absolute value: the documented conversion rule, written
 *  independently so the check does not lean on the code it checks. */
const roundHalfUp = (num: bigint, den: bigint): bigint => {
    const negative = num < 0n
    const q = (2n * absBig(num) + den) / (2n * den)
    return negative ? -q : q
}

describe('currency conversion', () => {
    it('is the rate applied exactly, rounded half-up once, with symmetric negatives, at any size', () => {
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed + 30_000)
            const from = pick(rng, CATALOG_CODES)
            const to = pick(rng, CATALOG_CODES)
            const rate = quantiseRate(USD_PER_UNIT[from] / USD_PER_UNIT[to])
            const x = amount(rng)
            // The rate column holds 12 decimals, so the stored rate is exactly this rational.
            const [whole, fraction = ''] = rate.toFixed(12).split('.')
            const scaled = BigInt(whole + fraction.padEnd(12, '0'))
            const expected =
                from === to
                    ? x
                    : roundHalfUp(
                          x * scaled * 10n ** BigInt(decimalsOf(to)),
                          10n ** 12n * 10n ** BigInt(decimalsOf(from))
                      )
            const label = `${seed} ${from}->${to} ${x}`
            expect(`${label}:${convertMinorAtRate(x, from, to, rate)}`).toBe(`${label}:${expected}`)
            expect(convertMinorAtRate(-x, from, to, rate)).toBe(-expected)
        }
    })

    it('is monotone: a larger amount never converts to less', () => {
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed + 40_000)
            const from = pick(rng, CATALOG_CODES)
            const to = pick(rng, CATALOG_CODES)
            const rate = quantiseRate(USD_PER_UNIT[from] / USD_PER_UNIT[to])
            const x = amount(rng)
            expect(convertMinorAtRate(x + 1n, from, to, rate) >= convertMinorAtRate(x, from, to, rate)).toBe(true)
        }
    })

    /**
     * A there-and-back trip at reciprocal rates rounds twice. The first rounding loses at most
     * half a unit of the target, which is worth `0.5 * backRate * 10^(dFrom - dTo)` units of the
     * source; the second loses at most half a unit of the source. Each rate is stored to 12
     * decimals, so the pair is only reciprocal to within `5e-13 / rate` relative error each way.
     * That term matters for small cross rates: EUR→IRR→EUR keeps about six significant figures.
     */
    it('round-trips within the two half-unit roundings, including JPY, IRR, KWD and BHD', () => {
        const zeroDecimal = ['JPY', 'IRR']
        const threeDecimal = ['KWD', 'BHD']
        expect(zeroDecimal.map((c) => decimalsOf(c))).toEqual([0, 0])
        expect(threeDecimal.map((c) => decimalsOf(c))).toEqual([3, 3])
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed + 50_000)
            const from = pick(rng, CATALOG_CODES)
            const to = pick(rng, CATALOG_CODES)
            const there = quantiseRate(USD_PER_UNIT[from] / USD_PER_UNIT[to])
            const back = quantiseRate(USD_PER_UNIT[to] / USD_PER_UNIT[from])
            const x = BigInt(int(rng, 0, 1_000_000_000))
            const y = convertMinorAtRate(x, from, to, there)
            const z = convertMinorAtRate(y, to, from, back)
            const unitsPerTargetUnit = back * 10 ** (decimalsOf(from) - decimalsOf(to))
            const quantisation = 5e-13 / there + 5e-13 / back
            const bound = 0.5 + 0.5 * unitsPerTargetUnit + Number(x) * quantisation * 1.01 + 1e-9
            const label = `${seed} ${from}->${to}->${from} ${x}: off by ${Number(z - x)}, bound ${bound}`
            expect(`${label}:${Math.abs(Number(z - x)) <= bound}`).toBe(`${label}:true`)
        }
    })

    it('manual rates convert exactly as the reviewed decimal, round half-up, and stay monotone', () => {
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed + 60_000)
            const to = pick(rng, CATALOG_CODES)
            const text = `${int(rng, 0, 999_999)}.${String(int(rng, 0, 999_999_999_999)).padStart(12, '0')}`
            const rate = parseManualFxRate(text)
            if (rate === null) continue
            const x = amount(rng)
            const expected = roundHalfUp(
                x * rate.scaled * 10n ** BigInt(decimalsOf(to)),
                10n ** 12n * 10n ** BigInt(decimalsOf(CUSTOM_CODE))
            )
            expect(`${seed}:${convertMinorAtManualFxRate(x, CUSTOM_CODE, to, rate)}`).toBe(`${seed}:${expected}`)
            expect(
                convertMinorAtManualFxRate(x + 1n, CUSTOM_CODE, to, rate) >=
                    convertMinorAtManualFxRate(x, CUSTOM_CODE, to, rate)
            ).toBe(true)
        }
    })
})

describe('regression: catalog conversion rounds exact halves up at the stored rate', () => {
    // 0.18 is stored as 0.180000000000, so R$0.25 is exactly 4.5 US cents and rounds up to 5.
    // Before the fix the conversion scaled the double 0.17999999999999999334 and got 4.
    it('converts R$0.25 at 0.18 to 5 US cents', () => {
        expect(convertMinorAtRate(25n, 'BRL', 'USD', 0.18)).toBe(5n)
        expect(convertMinorAtRate(-25n, 'BRL', 'USD', 0.18)).toBe(-5n)
        expect(convertMinorAtRate(5n, 'EUR', 'USD', 0.3)).toBe(2n)
    })

    it('keeps a one-person EXACT share equal to the rounded-up total', () => {
        const total = convertMinorAtRate(25n, 'BRL', 'USD', 0.18)
        const shares = exactShares([{ memberId: 'a', amountMinor: 25n }], 'BRL', 'USD', total, 0.18)
        expect(shares.map((s) => s.amountMinor)).toEqual([5n])
    })

    it('a huge GBP→BHD amount converts as the stored rate times the amount', () => {
        expect(convertMinorAtRate(72_780_200_037_911_404n, 'GBP', 'BHD', quantiseRate(1.27 / 2.65))).toBe(
            348_795_675_653_482_853n
        )
    })
})

// ─── 5. client-side allocators ───────────────────────────────────────────────

describe('client-side allocators keep the same rules', () => {
    it('allocateProportionally (receipt adjustments, multi-payer import) sums exactly and stays within one unit of quota', () => {
        for (let seed = 1; seed <= SEEDS * 3; seed++) {
            const rng = rngFor(seed + 70_000)
            const total = amount(rng)
            const weights = Array.from({ length: int(rng, 1, 15) }, () =>
                chance(rng, 0.85) ? BigInt(int(rng, 1, 100_000)) : bigBetween(rng, 1n, 10n ** 15n)
            )
            const parts = allocateProportionally(total, weights)
            expect(`${seed}:${sum(parts)}`).toBe(`${seed}:${total}`)
            const weightSum = sum(weights)
            parts.forEach((part, i) => {
                const floor = (total * weights[i]) / weightSum
                expect(`${seed}/${i}:${part === floor || part === floor + 1n}`).toBe(`${seed}/${i}:true`)
            })
        }
    })

    it('allocateByWeights (rent and mileage calculators) sums exactly and never goes negative up to MAX_SAFE_MINOR', () => {
        for (let seed = 1; seed <= SEEDS * 5; seed++) {
            const rng = rngFor(seed + 80_000)
            const roll = rng()
            const total =
                roll < 0.5
                    ? int(rng, 0, 1_000_000)
                    : roll < 0.8
                      ? Math.floor(rng() * 1e12)
                      : MAX_SAFE_MINOR - int(rng, 0, 1_000_000)
            const weights = Array.from({ length: int(rng, 1, 12) }, () =>
                chance(rng, 0.1) ? 0 : chance(rng, 0.5) ? int(rng, 1, 40) : Math.round(rng() * 10_000) / 100
            )
            const shares = allocateByWeights(total, weights)
            const label = `${seed} total=${total} weights=${weights.join(',')}`
            expect(`${label}: ${shares.reduce((a, b) => a + b, 0)}`).toBe(`${label}: ${total}`)
            for (const share of shares) {
                expect(`${label}: ${Number.isInteger(share) && share >= 0}`).toBe(`${label}: true`)
            }
        }
    })
})
