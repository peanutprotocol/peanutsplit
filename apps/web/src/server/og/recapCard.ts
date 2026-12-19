/**
 * The trip recap: what a room adds up to once it is over.
 *
 * Two shapes, on purpose. `RoomRecap` is the raw derivation — real names, real
 * avatar keys, minor units, counts — and is what the HTML recap page renders,
 * because HTML has no glyph budget and a Cyrillic name is fine there, and it can
 * draw the member's actual doodle rather than a letter. `RecapCardData` is the same
 * facts reduced to strings the two shipped OG fonts can actually draw, and is
 * the only thing the rasterizer ever sees. Mixing the two is how a card ends up
 * with a row of blank boxes where a name should be (see `fonts.ts`).
 *
 * Everything here is pure except `loadRecap`, so the interesting parts — the
 * date span, the top-payer tie-break, the settled fold — are testable without a
 * rasterizer or a database.
 */
import { isLookupSafeSlug } from '@/server/slug'
import { roomEmblemValue } from '@/lib/room-emblem'
import { daySpan } from '@/lib/story'
import type { Translator } from '@/i18n/t'
import { prisma } from '@/server/db'
import { balancesOf, type BalanceInput } from '@/server/roomState'
import {
    bodySafe,
    headlineSafe,
    MAX_AVATARS,
    safeAmount,
    sanitizeDisplayName,
    sanitizeMemberName,
} from '@/server/og/roomCard'

/** The lean row shape `loadRecap` selects. Declared, not inferred, so the query
 *  and the derivation cannot drift apart silently. */
export interface RecapRoomRow {
    name: string
    emoji: string | null
    currency: string
    locale: string | null
    members: {
        id: string
        name: string
        avatar?: string | null
        avatarPalette?: string | null
        removedAt?: Date | string | null
    }[]
    expenses: {
        baseAmountMinor: bigint
        paidById: string
        date: Date
        shares: { memberId: string; amountMinor: bigint }[]
    }[]
    settlements: { fromId: string; toId: string; amountMinor: bigint }[]
}

/**
 * One face on the recap. Avatar and palette travel WITH the name rather than
 * being looked up again per surface, so the HTML page and the generated card
 * describe the same roster in the same colours and order.
 */
export interface RecapMember {
    name: string
    /** A key into `lib/avatars.ts`, never artwork. Null on a legacy row — that is
     *  what `avatarArt` reads as "draw the neutral peanut". */
    avatar: string | null
    /** A reviewed palette key. Null keeps legacy rows on the catalog default. */
    avatarPalette: string | null
}

/** The derivation, in the units the page wants. No font sanitizing applied. */
export interface RoomRecap {
    name: string
    emoji: string | null
    currency: string
    /** The room's creation locale, not the current viewer's cookie. */
    locale: string | null
    /** Minor units as a decimal string — a BigInt never crosses into a client prop. */
    totalMinor: string
    expenseCount: number
    memberCount: number
    /** Calendar days from the first expense to the last, inclusive. 0 when empty. */
    dayCount: number
    settlementCount: number
    /** Roster order, raw as stored — name and avatar key together. */
    members: RecapMember[]
    /** Who fronted the most, raw. Null when there is nothing to be top of. */
    topPayerName: string | null
    settled: boolean
}

/** The same facts, drawable. */
export interface RecapCardData {
    name: string
    /** The room's character, for the story strip — a preset or custom drawing. */
    emblem: string
    /** The hero number: "€2340.00". */
    total: string
    /** Localized "9 days · 14 expenses · 6 people". */
    stat: string
    /** Localized top-payer sentence, or null when the line would be silly. */
    topPayer: string | null
    /** Localized all-settled verdict, sanitized for the stamp's headline font. */
    settledLabel: string
    /**
     * Avatar and reviewed palette keys, in roster order, capped at `MAX_AVATARS` — NOT letters.
     * The card draws the same personas the recap page draws, so the two halves of one artefact
     * cannot disagree about what these people look like. It also sidesteps the glyph budget
     * entirely: a doodle has no codepoint to be missing from the two shipped fonts.
     */
    personas: { avatar: string | null; palette: string | null }[]
    overflow: number
    settled: boolean
}

/**
 * Who fronted the most money, by summed room-currency total.
 *
 * Ties break on the name, in code-unit order — NOT `localeCompare`, whose
 * collation depends on the ICU build the container happens to ship. The recap is
 * cached and re-rendered on other boxes; "deterministic" has to mean across
 * processes, not just within one.
 *
 * A payer missing from the ledger directory is skipped as corrupt/orphaned
 * history. Former identities remain in that directory and are still eligible:
 * lifecycle must not rewrite who historically fronted the most.
 */
export function topPayerName(
    members: readonly { id: string; name: string }[],
    expenses: readonly { paidById: string; baseAmountMinor: bigint }[]
): string | null {
    if (expenses.length === 0) return null

    const fronted = new Map<string, bigint>()
    for (const expense of expenses) {
        fronted.set(expense.paidById, (fronted.get(expense.paidById) ?? 0n) + expense.baseAmountMinor)
    }

    let best: { name: string; paid: bigint } | null = null
    for (const member of members) {
        const paid = fronted.get(member.id)
        if (paid === undefined || paid <= 0n) continue
        if (!best || paid > best.paid || (paid === best.paid && member.name < best.name)) {
            best = { name: member.name, paid }
        }
    }
    return best?.name ?? null
}

/** A room is settled when everybody is square AND there was something to square:
 *  an empty room is not "settled", it is empty, and the card must not claim a
 *  result that never happened.
 *
 *  Folded by `roomState.balancesOf` itself, not by a copy of it: `BalanceInput`
 *  exists precisely so the four columns the recap selects can go through the one
 *  definition of what a balance is. */
export const isSettled = (room: BalanceInput): boolean =>
    room.expenses.length > 0 && [...balancesOf(room).values()].every((net) => net === 0n)

/** Shape the raw room row into the recap. Exported for tests; no I/O. */
export function toRoomRecap(room: RecapRoomRow): RoomRecap {
    const total = room.expenses.reduce((sum, e) => sum + e.baseAmountMinor, 0n)
    const activeMembers = room.members.filter((m) => m.removedAt == null)
    return {
        name: room.name,
        emoji: room.emoji,
        currency: room.currency,
        locale: room.locale,
        totalMinor: total.toString(),
        expenseCount: room.expenses.length,
        memberCount: activeMembers.length,
        dayCount: daySpan(room.expenses.map((e) => e.date)),
        settlementCount: room.settlements.length,
        members: activeMembers.map((m) => ({
            name: m.name,
            avatar: m.avatar ?? null,
            avatarPalette: m.avatarPalette ?? null,
        })),
        topPayerName: topPayerName(room.members, room.expenses),
        settled: isSettled(room),
    }
}

/** Localized day / expense / people line. The day count drops out of an empty
 * room rather than printing "0 days" next to "0 expenses". */
export function recapStatLine(
    recap: Pick<RoomRecap, 'dayCount' | 'expenseCount' | 'memberCount'>,
    t: Translator
): string {
    const parts: string[] = []
    if (recap.dayCount > 0) parts.push(t('room.recap.days', { count: recap.dayCount }))
    parts.push(t('room.recap.expenses', { count: recap.expenseCount }))
    parts.push(t('room.recap.people', { count: recap.memberCount }))
    return bodySafe(parts.join(' · '))
}

/**
 * The recap, drawable.
 *
 * The top-payer line is suppressed below two members: "Ana fronted the most" in
 * a room where Ana is the only person is a true sentence that reads as a bug.
 */
export function toRecapCard(recap: RoomRecap, t: Translator): RecapCardData {
    const personas = recap.members.slice(0, MAX_AVATARS).map((member) => ({
        avatar: member.avatar,
        palette: member.avatarPalette,
    }))
    const overflow = Math.max(0, recap.members.length - MAX_AVATARS)
    const topPayer =
        recap.topPayerName !== null && recap.memberCount > 1
            ? bodySafe(t('room.recap.topPayer', { name: sanitizeMemberName(recap.topPayerName) }))
            : null
    return {
        name: sanitizeDisplayName(recap.name),
        // The story strip's lead character — RoomEmblem's exact chain, so the
        // strip can never disagree with the emblem drawn beside the room name.
        // Resolved from the RAW name, not the sanitized one above: an unset
        // emblem follows what the room is actually called.
        emblem: roomEmblemValue(recap.emoji, recap.name),
        total: safeAmount(BigInt(recap.totalMinor), recap.currency),
        stat: recapStatLine(recap, t),
        topPayer,
        settledLabel: headlineSafe(t('room.recap.settledBadge')),
        personas,
        overflow,
        settled: recap.settled,
    }
}

/**
 * One query, nothing loaded the recap does not use. Returns null for an unknown
 * slug — the image route renders the generic brand card and the page renders the
 * not-found screen, because a dead recap link is what a stale link looks like,
 * and a 500 is what a whole group chat would cache.
 */
export async function loadRecap(slug: string): Promise<RoomRecap | null> {
    if (!isLookupSafeSlug(slug)) return null
    const room = await prisma.room.findUnique({
        where: { slug },
        select: {
            name: true,
            emoji: true,
            currency: true,
            locale: true,
            // `avatar` is what the page draws each face with. Without it every
            // member on the recap fell through to the neutral peanut.
            members: {
                orderBy: { createdAt: 'asc' },
                select: { id: true, name: true, avatar: true, avatarPalette: true, removedAt: true },
            },
            expenses: {
                where: { deletedAt: null },
                select: {
                    baseAmountMinor: true,
                    paidById: true,
                    date: true,
                    shares: { select: { memberId: true, amountMinor: true } },
                },
            },
            settlements: { where: { deletedAt: null }, select: { fromId: true, toId: true, amountMinor: true } },
        },
    })
    return room ? toRoomRecap(room) : null
}
