import { roomHistoryExportBySlug } from '@/server/history-export'
import { errorEnvelope, PRIVATE_JSON_CACHE_CONTROL } from '@/server/http'
import { HISTORY_EXPORT_LIMIT, enforceRateLimit, meterRoomLookup } from '@/server/rateLimit'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }

export const GET = async (request: Request, ctx: Ctx): Promise<Response> => {
    try {
        // Every audit event, uncapped: metered on hits too, before the lookup so
        // the refusal is the same for every slug.
        enforceRateLimit(request, HISTORY_EXPORT_LIMIT, 'history-export')
        const { slug } = await ctx.params
        const file = await meterRoomLookup(request, () => roomHistoryExportBySlug(slug))
        return new Response(file.body, {
            status: 200,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="${file.filename}"`,
                'Cache-Control': PRIVATE_JSON_CACHE_CONTROL,
                'X-Content-Type-Options': 'nosniff',
            },
        })
    } catch (error) {
        return errorEnvelope(error)
    }
}
