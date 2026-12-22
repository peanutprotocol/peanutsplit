/**
 * The per-address budget for card and unfurl renders.
 *
 * Satori + resvg is the most CPU one GET can buy here, and every card route
 * answers 200 for any slug, hit or miss, so a single address looping one card
 * URL would otherwise burn the container for free. `CARD_RENDER_LIMIT` is set far
 * above anything a person or a crawler does.
 *
 * Past the budget the route does NOT answer 429. These bytes feed share buttons
 * and chat unfurls, and a refusal there is a dead button for whoever happens to
 * share the address. Instead it serves the brand card, rendered once per process
 * and then replayed from memory, with `no-store` so the stand-in is never cached
 * under a real room's URL. No room is looked up, so the budget is also no
 * room-existence oracle.
 */
import { headers } from 'next/headers'
import { CARD_RENDER_LIMIT, enforceRateLimit } from '@/server/rateLimit'
import { OG_CONTENT_TYPE } from '@/server/og/frame'

export const CARD_RENDER_SCOPE = 'card-render'

/** Spend one render. `null` means there is no request to key on (a build or a
 *  test calling the metadata image directly) and is never metered. */
export function spendRenderBudget(source: Pick<Request, 'headers'> | null): boolean {
    if (!source) return true
    try {
        enforceRateLimit(source, CARD_RENDER_LIMIT, CARD_RENDER_SCOPE)
        return true
    } catch {
        return false
    }
}

/**
 * The request headers of a metadata image route, which receives no `Request`.
 * Outside a request scope (`next/headers` throws there) there is nothing to meter.
 */
export async function metadataRequest(): Promise<Pick<Request, 'headers'> | null> {
    try {
        return { headers: new Headers(await headers()) }
    } catch {
        return null
    }
}

const fallbacks = new Map<string, Promise<ArrayBuffer>>()

/** The brand stand-in for an over-budget caller. `key` names one rendering;
 *  `render` runs at most once per key per process (again only if it failed). */
export async function brandFallback(key: string, render: () => Response | Promise<Response>): Promise<Response> {
    let bytes = fallbacks.get(key)
    if (!bytes) {
        bytes = Promise.resolve()
            .then(render)
            .then((response) => response.arrayBuffer())
        fallbacks.set(key, bytes)
        bytes.catch(() => fallbacks.delete(key))
    }
    return new Response(await bytes, {
        status: 200,
        headers: { 'Content-Type': OG_CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
    })
}
