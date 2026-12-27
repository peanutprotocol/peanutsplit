import { prisma } from '@/server/db'
import { isLookupSafeSlug } from '@/server/slug'
import { subscribe, type Poke } from '@/server/events'
import { errorEnvelope, notFound } from '@/server/http'
import { EVENTS_LIMIT, enforceRateLimit } from '@/server/rateLimit'
import { ROOM_STREAM_ROTATE_EVENT } from '@/lib/realtime-contract'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }

/**
 * The poke. No payload, ever.
 *
 * Pushing the new RoomState down this stream would create a second source of
 * truth for money: two paths that build a balance sheet, one of them fed by a
 * transport with no status code, no retry semantics and no way to tell a
 * dropped frame from a quiet room. The client gets told "something moved" and
 * refetches the one authoritative GET, which is the same request it would have
 * polled for — the socket only changes *when* it asks, never *what it learns*.
 */
const POKE = 'data: bump\n\n'

/** Comment frames. Proxies (and mobile carriers) kill an idle stream well inside
 *  a minute; 25s sits under the usual 30s idle timeout with room to spare. */
const HEARTBEAT = ': keepalive\n\n'
const HEARTBEAT_MS = 25_000

/**
 * The longest one stream may live. Cleanup otherwise rests entirely on the
 * request's abort signal, and any path that runs this handler without a real
 * socket behind it (an internal fetch, a proxy holding the upstream half open)
 * would keep the subscriber slot and the heartbeat timer forever. A ceiling
 * turns every such leak into one that heals by itself.
 *
 * Fifteen minutes: a tab open all day re-opens about four times an hour, well
 * inside `EVENTS_LIMIT`, and the client reconnects at once on the rotate frame
 * and refetches the room on open, so nothing is missed and nothing visible
 * changes.
 */
export const MAX_STREAM_MS = 15 * 60_000

/** Lifetimes are shortened by up to this much at random. Streams opened together
 *  — every phone after a deploy — would otherwise all rotate in the same second,
 *  every fifteen minutes, forever. */
export const STREAM_LIFETIME_JITTER_MS = 90_000

/** Sent just before a lifetime close. Named, so it never reaches `onmessage`. */
const ROTATE = `event: ${ROOM_STREAM_ROTATE_EVENT}\ndata: ${ROOM_STREAM_ROTATE_EVENT}\n\n`

/**
 * Everything that has to succeed before a stream can exist, in one throwing
 * function. Separated because this route is the one that cannot go through
 * `respond`: its success value is a live `Response`, not something to
 * JSON-encode. So the half that can fail is isolated and its failures are given
 * the house envelope by hand, and the stream half never goes near either.
 *
 * Returns the unsubscribe, or null when the room is at capacity.
 */
async function openSubscription(request: Request, ctx: Ctx, onPoke: Poke): Promise<(() => void) | null> {
    // Per IP, before the database is touched. A stream costs a socket and a
    // heartbeat timer for as long as it is held, so the cheap thing to refuse is
    // the request to open one.
    enforceRateLimit(request, EVENTS_LIMIT, 'events')
    const { slug } = await ctx.params
    // Deliberately not `loadRoom` — that pulls every expense, share and
    // settlement to answer a question that is only "does this room exist".
    if (!isLookupSafeSlug(slug)) throw notFound('room not found')
    const room = await prisma.room.findUnique({ where: { slug }, select: { id: true } })
    if (!room) throw notFound('room not found')
    // Capacity has to be checked BEFORE a stream exists: subscribing from inside
    // `start()` would mean the response is already committed by the time we
    // learn the room is full.
    return subscribe(room.id, onPoke)
}

export const GET = async (request: Request, ctx: Ctx): Promise<Response> => {
    // The sink is late-bound: it only exists once the stream's `start` runs, and
    // the subscription has to be taken before that.
    let push: ((chunk: string) => void) | null = null
    let unsubscribe: (() => void) | null = null

    try {
        unsubscribe = await openSubscription(request, ctx, () => push?.(POKE))
    } catch (err) {
        return errorEnvelope(err)
    }

    if (!unsubscribe) {
        // 204 is load-bearing, not a generic "no": per the EventSource spec it
        // tells the browser to close the connection and NOT reconnect. A capped
        // client goes quiet and keeps polling, which is exactly the fallback.
        return new Response(null, { status: 204 })
    }
    const release = unsubscribe

    const encoder = new TextEncoder()
    let heartbeat: ReturnType<typeof setInterval> | null = null
    let lifetime: ReturnType<typeof setTimeout> | null = null
    let sink: ReadableStreamDefaultController<Uint8Array> | null = null
    let closed = false

    /**
     * The ONE cleanup, reached from every way a stream can end: the client hung
     * up (abort), the runtime cancelled the body, an enqueue failed, or the
     * lifetime ran out. Each releases the slot, both timers and the abort
     * listener exactly once; `release` is itself idempotent as a second guard.
     */
    const close = () => {
        if (closed) return
        closed = true
        release()
        if (heartbeat) clearInterval(heartbeat)
        if (lifetime) clearTimeout(lifetime)
        heartbeat = null
        lifetime = null
        push = null
        request.signal.removeEventListener('abort', close)
        try {
            sink?.close()
        } catch {
            // Already closed by the runtime when the client hung up.
        }
        sink = null
    }

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            sink = controller
            push = (chunk: string) => {
                try {
                    controller.enqueue(encoder.encode(chunk))
                } catch {
                    // The socket is gone; the abort signal usually beats us here,
                    // but a failed enqueue is proof enough on its own.
                    close()
                }
            }

            // Closing the tab, navigating away, or the platform reaping an idle
            // connection all arrive here — this is the only cleanup that fires
            // for the common case. A signal that is ALREADY aborted never fires
            // the event, so that case has to be checked by hand or the slot
            // would be held for the whole lifetime.
            if (request.signal.aborted) {
                close()
                return
            }
            request.signal.addEventListener('abort', close)

            // Flush something immediately: a proxy that buffers until the first
            // byte would otherwise hold the response open with the browser still
            // in CONNECTING, and the client would sit on the 8s poll believing
            // the socket never opened.
            push(': open\n\n')
            heartbeat = setInterval(() => push?.(HEARTBEAT), HEARTBEAT_MS)
            lifetime = setTimeout(
                () => {
                    // Tell the client this is a planned end so it reconnects at
                    // once rather than backing off, then end the stream cleanly.
                    push?.(ROTATE)
                    close()
                },
                MAX_STREAM_MS - Math.floor(Math.random() * STREAM_LIFETIME_JITTER_MS)
            )
        },
        cancel() {
            sink = null
            close()
        },
    })

    return new Response(stream, {
        headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            // `no-transform` matters as much as `no-cache`: a compressing proxy
            // will happily buffer a stream it is trying to gzip.
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            // nginx-family proxies buffer proxied responses by default, which
            // turns a live stream into a batch delivered at close.
            'X-Accel-Buffering': 'no',
        },
    })
}
