import { timingSafeEqual } from 'node:crypto'

/**
 * Compare two secrets (member tokens, proof hashes) without leaking, through
 * timing, how long a matching prefix was.
 *
 * Not a practical attack today — a 192-bit token, compared after a database
 * load and over the network — but it costs nothing, and `===` on a credential is
 * the line a future reader copies. A length mismatch still does one full-length
 * comparison so it costs the same as a mismatch of equal length; only the
 * length itself, which is public for every token this app mints, can show.
 */
export function tokensEqual(a: string | null | undefined, b: string | null | undefined): boolean {
    if (typeof a !== 'string' || typeof b !== 'string') return false
    const left = Buffer.from(a, 'utf8')
    const right = Buffer.from(b, 'utf8')
    if (left.length !== right.length) {
        timingSafeEqual(left, left)
        return false
    }
    return timingSafeEqual(left, right)
}
