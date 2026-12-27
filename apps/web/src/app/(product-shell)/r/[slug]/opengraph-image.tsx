/**
 * The invite unfurl. This image is the product's storefront — for most people it
 * is the first and only thing they see before deciding to tap a link a friend
 * dropped in a group chat.
 */
import { ImageResponse } from 'next/og'
import { BrandCard, OG_CACHE_CONTROL, OG_CONTENT_TYPE, OG_SIZE, RoomCard } from '@/server/og/card'
import { emblemDataUri } from '@/server/og/emblem'
import { ogFonts } from '@/server/og/fonts'
import { loadRoomCard } from '@/server/og/roomCard'
import { brandFallback, metadataRequest, spendRenderBudget } from '@/server/og/renderBudget'

const roomBrandCard = <BrandCard lines={['SPLIT', 'ANYTHING']} tagline="Share one link, settle up after." />

// Prisma + `fs` for the fonts: this cannot run on the edge.
export const runtime = 'nodejs'
// Live room state, and the build has no database — never prerender this.
export const dynamic = 'force-dynamic'

export const alt = 'A Peanut Split room'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default async function RoomOgImage({ params }: { params: Promise<{ slug: string }> }) {
    const { slug } = await params
    // Over the render budget: the brand card from memory, and no room lookup.
    if (!spendRenderBudget(await metadataRequest())) {
        return brandFallback(
            'room',
            async () => new ImageResponse(roomBrandCard, { ...OG_SIZE, fonts: await ogFonts() })
        )
    }
    // A dead link still gets pasted into a chat: an unknown slug renders the
    // brand card, never a 500 that every crawler in the group would cache.
    const [fonts, card] = await Promise.all([ogFonts(), loadRoomCard(slug).catch(() => null)])
    const emojiSrc = card ? emblemDataUri(card.emblem) : null

    return new ImageResponse(card ? <RoomCard card={card} emojiSrc={emojiSrc} /> : roomBrandCard, {
        ...OG_SIZE,
        fonts,
        headers: { 'Cache-Control': OG_CACHE_CONTROL },
    })
}
