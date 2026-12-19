/**
 * Global and per-network budgets for the writes that cost us something.
 *
 * `rateLimit.ts` meters each IP in memory. That stops a runaway client, but not
 * a caller that spreads its writes over rotating residential addresses, one
 * write per address. These budgets cap the total instead: so many receipt scans
 * (model calls) and so many new rooms per hour and per day, across every caller,
 * container and deploy. They live in Postgres because the app already depends on
 * it and the containers have no other shared store.
 *
 * Each budget is a fixed window. One row per key per window counts every
 * attempt, including rejected ones, so `count > cap` marks an exhausted window.
 * The host steward polls two queries. Exhausted (requests are being refused):
 *
 *   select key, "windowStart", count, cap from split."UsageBudget"
 *   where count > cap and "windowStart" > now() - interval '1 day'
 *
 * At or past half (an early warning; per-network and per-room rows are left out
 * because one busy group reaches half of its own allowance in ordinary use):
 *
 *   select key, "windowStart", count, cap from split."UsageBudget"
 *   where count * 2 >= cap and key not like 'room:net:%' and key not like 'feedback:room:%'
 *     and "windowStart" > now() - interval '1 day'
 *
 * The app logs one line at each threshold per window: `[budget] half <key>`
 * and `[budget] exhausted <key>`.
 *
 * Caps come from env at call time. A cap of 0 rejects everything, which makes
 * each variable an emergency switch as well as a ceiling.
 */
import { createHash } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { prisma } from '@/server/db'
import { ApiError } from '@/server/http'
import { clientIp } from '@/server/rateLimit'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** Old windows decide nothing. Three days keeps yesterday's rows for the steward. */
const RETENTION_MS = 3 * DAY_MS

export interface BudgetOptions {
    windowMs: number
    cap: number
    /**
     * What a database error means: `'allow'` lets the request through, an
     * `ApiError` is thrown instead. Each caller chooses, and says why.
     */
    onDbError: 'allow' | ApiError
    /** The error thrown once the window is spent. Defaults to the global one. */
    exhausted?: ApiError
    /** Log `[budget] half <key>` when the window reaches half its cap. Default true. */
    halfAlarm?: boolean
    now?: number
}

/** Same sentence for every global ceiling: it tells the person to wait without
 *  telling a prober which budget ran out. */
export const globalBudgetExhausted = () =>
    new ApiError(429, 'GLOBAL_BUDGET_EXHAUSTED', 'Split is busy right now — try again in a little while')

const perNetworkExhausted = () =>
    new ApiError(429, 'RATE_LIMITED', 'that was a lot of requests — give it a minute and try again')

/** Windows are aligned to the epoch, so every container computes the same row. */
export function windowStartFor(now: number, windowMs: number): Date {
    return new Date(Math.floor(now / windowMs) * windowMs)
}

/** The decision, separated from the SQL so it can be tested without a database.
 *  Counts are distinct per window, so each flag is true for exactly one request:
 *  `half` for the one that reaches ceil(cap / 2), `exhausted` for the first one
 *  over the cap. A cap of 0 has no half-way point. */
export function judgeCount(count: number, cap: number): { allowed: boolean; half: boolean; exhausted: boolean } {
    return { allowed: count <= cap, half: cap > 0 && count === Math.ceil(cap / 2), exhausted: count === cap + 1 }
}

/**
 * Count one attempt against `key` in the current window and throw if the
 * window is spent. The upsert is a single statement, so concurrent requests in
 * any container each get a distinct count.
 */
export async function consumeGlobalBudget(key: string, options: BudgetOptions): Promise<void> {
    const now = options.now ?? Date.now()
    const windowStart = windowStartFor(now, options.windowMs)

    // Prisma stores DateTime as UTC in a zone-less column, so the timestamps are
    // bound from JS rather than taken from the session's `now()`.
    const updatedAt = new Date()
    let row: { count: number; inserted: boolean }
    try {
        const rows = await prisma.$queryRaw<{ count: number; inserted: boolean }[]>`
            INSERT INTO "split"."UsageBudget" ("key", "windowStart", "count", "cap", "updatedAt")
            VALUES (${key}, ${windowStart}, 1, ${options.cap}, ${updatedAt})
            ON CONFLICT ("key", "windowStart") DO UPDATE
                SET "count" = "UsageBudget"."count" + 1, "cap" = EXCLUDED."cap", "updatedAt" = EXCLUDED."updatedAt"
            RETURNING "count", (xmax = 0) AS "inserted"`
        row = rows[0]
    } catch (error) {
        console.error(`[budget] check failed ${key}: ${error instanceof Error ? error.name : 'unknown error'}`)
        if (options.onDbError === 'allow') return
        throw options.onDbError
    }

    // A new window row means the previous window just closed — a natural, rare
    // moment to drop rows nobody will read again. Not awaited: pruning must not
    // delay or fail the request.
    if (row.inserted) {
        prisma.$executeRaw`DELETE FROM "split"."UsageBudget" WHERE "windowStart" < ${new Date(now - RETENTION_MS)}`.catch(
            () => {}
        )
    }

    const { allowed, half, exhausted } = judgeCount(row.count, options.cap)
    if (half && options.halfAlarm !== false) console.warn(`[budget] half ${key}`)
    if (exhausted) console.warn(`[budget] exhausted ${key}`)
    if (!allowed) throw options.exhausted ?? globalBudgetExhausted()
}

// ── configuration ────────────────────────────────────────────────────────────

/** A non-negative integer from env, or the default when unset or unparsable. */
export function capFromEnv(name: string, fallback: number): number {
    const raw = process.env[name]?.trim()
    if (!raw || !/^\d+$/.test(raw)) return fallback
    return Number(raw)
}

/** Per scan pool. The deployment-wide scan ceiling is the two pools added together. */
export const SCAN_BUDGET_HOURLY_DEFAULT = 30
export const SCAN_BUDGET_DAILY_DEFAULT = 150
export const ROOM_BUDGET_HOURLY_DEFAULT = 40
export const ROOM_BUDGET_DAILY_DEFAULT = 200
export const ROOM_BUDGET_PER_NETWORK_HOURLY_DEFAULT = 10
export const FEEDBACK_BUDGET_PER_ROOM_DAILY_DEFAULT = 5
export const FEEDBACK_BUDGET_DAILY_DEFAULT = 50

// ── network keys ─────────────────────────────────────────────────────────────

/** Expand an IPv6 address to eight lowercase groups, or null if it is not one. */
function ipv6Groups(addr: string): string[] | null {
    if (!isIPv6(addr)) return null
    let text = addr.toLowerCase()
    // An embedded IPv4 tail (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) is two groups.
    const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
    if (v4) {
        const [a, b, c, d] = v4.slice(1).map(Number)
        text = text.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
    }
    const [head, tail] = text.split('::')
    const left = head ? head.split(':') : []
    const right = tail !== undefined && tail !== '' ? tail.split(':') : []
    const fill = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0')
    return [...left, ...fill, ...right].map((group) => group.padStart(4, '0'))
}

/**
 * The network a client address belongs to: its /24 for IPv4 and its /48 for
 * IPv6 — roughly one customer site. IPv4-mapped IPv6 counts as the IPv4 it
 * carries. Anything that is not an address (the limiter's `unknown`) is its own
 * single network.
 */
export function networkPrefix(ip: string): string {
    let addr = ip.trim().replace(/^\[|\]$/g, '')
    addr = addr.replace(/%.*$/, '') // zone id
    const mapped = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
    if (mapped) addr = mapped[1]
    if (isIPv4(addr)) return `${addr.split('.').slice(0, 3).join('.')}.0/24`
    const groups = ipv6Groups(addr)
    if (groups) return `${groups.slice(0, 3).join(':')}::/48`
    return `other:${addr}`
}

/**
 * The prefix is hashed so the table never holds an address or prefix in plain
 * form. The app has no general server secret to key an HMAC with, so this is a
 * SHA-256 under a fixed app salt. That is not anonymity — the IPv4 space is
 * small enough to enumerate — but it keeps prefixes out of casual reads and
 * dumps, and the rows are pruned after three days.
 */
const NETWORK_KEY_SALT = 'peanut-split/usage-budget/network/v1'

export function networkKey(ip: string): string {
    const digest = createHash('sha256')
        .update(`${NETWORK_KEY_SALT}\0${networkPrefix(ip)}`)
        .digest('hex')
    return digest.slice(0, 32)
}

// ── the two budgets ──────────────────────────────────────────────────────────

/**
 * Receipt scans: an hourly and a daily ceiling on model calls, in two pools
 * with their own variables. The deployment-wide ceiling is the sum of the two
 * pools — 60/hour and 300/day by default; real use is one or two a day. To
 * stop all scans, set all four variables to 0. Fails CLOSED: a scan is
 * optional, and every scan let through while the counter is unreadable is a
 * model call we pay for with nothing capping it.
 */
export const ESTABLISHED_ROOM_AGE_MS = DAY_MS

/**
 * Scans in rooms older than a day draw on their own pool (`scan:est:*`). An
 * actor rotating addresses scans in rooms it has just created, so on the spot
 * it can exhaust only the new-room pool, never the one real groups use. Age is
 * the only signal here because it is the one a caller cannot fake on the spot:
 * members and expenses are free to create in seconds, an old room is not. A
 * patient actor can still age its own rooms into the established pool, which is
 * why that pool has a ceiling of its own rather than none.
 */
export function scanPool(roomCreatedAt: Date, now: number): 'scan' | 'scan:est' {
    return now - roomCreatedAt.getTime() >= ESTABLISHED_ROOM_AGE_MS ? 'scan:est' : 'scan'
}

const SCAN_POOL_ENV = {
    scan: { hourly: 'SPLIT_SCAN_BUDGET_NEW_ROOM_HOURLY', daily: 'SPLIT_SCAN_BUDGET_NEW_ROOM_DAILY' },
    'scan:est': { hourly: 'SPLIT_SCAN_BUDGET_ESTABLISHED_HOURLY', daily: 'SPLIT_SCAN_BUDGET_ESTABLISHED_DAILY' },
} as const

export async function enforceScanBudget(roomCreatedAt: Date, now = Date.now()): Promise<void> {
    const unavailable = new ApiError(503, 'SCAN_UNAVAILABLE', 'receipt scanning is not available right now')
    const pool = scanPool(roomCreatedAt, now)
    await consumeGlobalBudget(`${pool}:hour`, {
        windowMs: HOUR_MS,
        cap: capFromEnv(SCAN_POOL_ENV[pool].hourly, SCAN_BUDGET_HOURLY_DEFAULT),
        onDbError: unavailable,
        now,
    })
    await consumeGlobalBudget(`${pool}:day`, {
        windowMs: DAY_MS,
        cap: capFromEnv(SCAN_POOL_ENV[pool].daily, SCAN_BUDGET_DAILY_DEFAULT),
        onDbError: unavailable,
        now,
    })
}

/**
 * Room creation, including imports that create a room: a per-network hourly
 * limit first, so one network cannot spend the global budget, then the global
 * hourly and daily ceilings. Real peak is about fourteen rooms a day. Fails
 * OPEN: creating a room is the product's front door, and a counter outage
 * should not close it — the per-IP limiter in `rateLimit.ts` still applies.
 */
export async function enforceRoomCreationBudget(request: Request, now = Date.now()): Promise<void> {
    await consumeGlobalBudget(`room:net:${networkKey(clientIp(request))}:hour`, {
        windowMs: HOUR_MS,
        cap: capFromEnv('SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY', ROOM_BUDGET_PER_NETWORK_HOURLY_DEFAULT),
        onDbError: 'allow',
        exhausted: perNetworkExhausted(),
        // One group starting a few rooms is ordinary; only the global ceilings warn early.
        halfAlarm: false,
        now,
    })
    await consumeGlobalBudget('room:hour', {
        windowMs: HOUR_MS,
        cap: capFromEnv('SPLIT_ROOM_BUDGET_HOURLY', ROOM_BUDGET_HOURLY_DEFAULT),
        onDbError: 'allow',
        now,
    })
    await consumeGlobalBudget('room:day', {
        windowMs: DAY_MS,
        cap: capFromEnv('SPLIT_ROOM_BUDGET_DAILY', ROOM_BUDGET_DAILY_DEFAULT),
        onDbError: 'allow',
        now,
    })
}

/**
 * Feedback reports: a daily limit per room, then a daily ceiling across all
 * rooms. Each report stores text and may store a screenshot, and someone reads
 * them, so a caller rotating addresses could otherwise fill the table and the
 * support queue from rooms it creates. Real use is a few reports a week. Fails
 * OPEN: the report itself is written to the same database, so a counter outage
 * means the write fails too, and refusing early would gain nothing.
 */
export async function enforceFeedbackBudget(roomId: string, now = Date.now()): Promise<void> {
    await consumeGlobalBudget(`feedback:room:${roomId}:day`, {
        windowMs: DAY_MS,
        cap: capFromEnv('SPLIT_FEEDBACK_BUDGET_PER_ROOM_DAILY', FEEDBACK_BUDGET_PER_ROOM_DAILY_DEFAULT),
        onDbError: 'allow',
        exhausted: new ApiError(429, 'RATE_LIMITED', 'this room has sent a lot of reports today — try again tomorrow'),
        halfAlarm: false,
        now,
    })
    await consumeGlobalBudget('feedback:day', {
        windowMs: DAY_MS,
        cap: capFromEnv('SPLIT_FEEDBACK_BUDGET_DAILY', FEEDBACK_BUDGET_DAILY_DEFAULT),
        onDbError: 'allow',
        now,
    })
}
