/**
 * The achievement artwork, as one route.
 *
 * A plain Route Handler rather than Next's metadata-image convention, because
 * the convention is one image per segment and six kinds sit behind one path.
 * Every element this file rasterizes comes out of `achievementCardArt.tsx`, so
 * this stays a `.ts` file with no JSX in it.
 *
 * Its important consumer is the share button, which FETCHES these bytes and
 * hands them to `navigator.share({ files })` — the artefact that leaves the
 * group is an image, not a URL carrying the room's credential. That is also why
 * an unknown slug answers 200 with the brand card rather than a 404 or a 500: a
 * failed fetch is a dead button for a member who did nothing wrong.
 *
 * There is a second reason, learned later and the hard way — see
 * `recap/card/route.ts`, which now exists because of it. Next appends a
 * build-scoped hash to a generated metadata-image SEGMENT whenever a parent
 * segment is a route group, and every page here sits under `(product-shell)`. A
 * metadata image's URL therefore cannot be built from a slug at all, which is
 * fatal for any card whose consumer fetches it. Route Handlers are served at the
 * path they are written at; that is the property, not a detail.
 *
 * The service worker caches these URLs. `sw.ts`'s `NetworkOnly` rule covers
 * `/api/` only, so a card path falls through to `defaultCache`'s "others"
 * `NetworkFirst` bucket, and its full URL — slug included — is persisted in
 * Cache Storage for 24h. That already happens to `/r/<slug>/recap/card` and to
 * the room page itself, so it is no new class; it is written down because
 * "the slug only ever lives in a path" is the sentence the rest of this wave
 * leans on. The share path fetches with `cache: 'no-store'`, so what gets shared
 * is never a stale card; the `<img>` shelf tiles keep the cache, which is right —
 * a shelf is a snapshot.
 */
import { ImageResponse } from 'next/og'
import { CARD_KINDS, type AlterEgoCardParams, type CardKind } from '@/lib/achievements-contract'
import { isAvatarPaletteKey } from '@/lib/avatar-palettes'
import { isAvatarKey } from '@/lib/avatars'
import { isAwardId, loadAchievementCard, loadInviteCard } from '@/server/og/achievementCard'
import { renderAchievementCard } from '@/server/og/achievementCardArt'
import { inviteFonts, ogFonts } from '@/server/og/fonts'
import { OG_CACHE_CONTROL, OG_SIZE } from '@/server/og/frame'
import { enforceRateLimit, LOOKUP_MISS_LIMIT, LOOKUP_MISS_SCOPE } from '@/server/rateLimit'
import { ApiError, readJsonCapped } from '@/server/http'
import { brandFallback, spendRenderBudget } from '@/server/og/renderBudget'

// Prisma + `fs` for the fonts: this cannot run on the edge.
export const runtime = 'nodejs'
// Live room state, and the build has no database — never prerender this.
export const dynamic = 'force-dynamic'

const isCardKind = (value: string): value is CardKind => (CARD_KINDS as readonly string[]).includes(value)

const personalizedCacheControl = 'private, no-store'

const fontsFor = (fontSet: 'achievement' | 'invite') => (fontSet === 'invite' ? inviteFonts() : ogFonts())

async function cardResponse(
    request: Request,
    lookupCard: () => ReturnType<typeof loadAchievementCard>,
    cacheControl: string,
    fontSet: 'achievement' | 'invite'
) {
    // Over the render budget: the brand card from memory, and no room lookup.
    if (!spendRenderBudget(request)) {
        return brandFallback(
            `card:${fontSet}`,
            async () => new ImageResponse(renderAchievementCard(null), { ...OG_SIZE, fonts: await fontsFor(fontSet) })
        )
    }

    // A miss and a failed lookup are not the same fact. Only a miss is evidence
    // about whether the room exists, so only a miss may spend from the budget.
    const [fonts, lookup] = await Promise.all([
        fontsFor(fontSet),
        lookupCard().then(
            (card) => ({ card, missed: card === null }),
            () => ({ card: null, missed: false })
        ),
    ])

    if (lookup.missed) {
        try {
            enforceRateLimit(request, LOOKUP_MISS_LIMIT, LOOKUP_MISS_SCOPE)
        } catch {
            /* budget only */
        }
    }

    return new ImageResponse(renderAchievementCard(lookup.card), {
        ...OG_SIZE,
        fonts,
        headers: { 'Cache-Control': cacheControl },
    })
}

export async function GET(request: Request, { params }: { params: Promise<{ slug: string; kind: string }> }) {
    const { slug, kind } = await params
    if (!isCardKind(kind)) return new Response(null, { status: 404 })

    // The alter-ego card's whole input, and deliberately not a member id: two
    // closed catalogs, so the query string carries no identifier. Anything outside
    // them is a 404 rather than a fallback — a card drawn for an award nobody
    // holds would be a false claim about a person.
    let alterEgo: AlterEgoCardParams | undefined
    if (kind === 'alterego') {
        const query = new URL(request.url).searchParams
        const award = query.get('a')
        const persona = query.get('p')
        const palette = query.get('c')
        if (!isAwardId(award) || !isAvatarKey(persona)) return new Response(null, { status: 404 })
        if (palette !== null && !isAvatarPaletteKey(palette)) return new Response(null, { status: 404 })
        alterEgo = { award, persona, palette }
    }

    return cardResponse(
        request,
        () => loadAchievementCard(slug, kind, alterEgo),
        OG_CACHE_CONTROL,
        kind === 'invite' ? 'invite' : 'achievement'
    )
}

/** The body is one member id; anything bigger is not this request. */
const INVITE_CARD_BODY_BYTES = 1024

/**
 * The one personalized card. POST keeps the active member id out of the URL and
 * out of Cache Storage; the response is private/no-store and naturally falls
 * back to text+link sharing when the device is offline.
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string; kind: string }> }) {
    const { slug, kind } = await params
    if (kind !== 'invite') return new Response(null, { status: 405, headers: { Allow: 'GET' } })

    let memberId: string | undefined
    try {
        const body: unknown = await readJsonCapped(
            request,
            INVITE_CARD_BODY_BYTES,
            new ApiError(413, 'REQUEST_TOO_LARGE', 'request body is too large')
        )
        if (body && typeof body === 'object') {
            const value = (body as Record<string, unknown>).memberId
            if (typeof value === 'string' && value.length > 0 && value.length <= 128) memberId = value
        }
    } catch {
        // A malformed or absent body is the anonymous invite, not a dead button.
    }

    return cardResponse(request, () => loadInviteCard(slug, memberId), personalizedCacheControl, 'invite')
}
