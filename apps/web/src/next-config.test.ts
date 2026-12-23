/**
 * `/_next/image` fetches any URL the image config allows, from the server. With
 * no remote allowlist it only optimizes our own files; adding `remotePatterns`
 * or `domains` turns it into a fetch proxy (SSRF) aimed wherever the pattern
 * reaches. This test makes that a deliberate, reviewed change.
 */
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const CONFIG_PATH = require.resolve('../next.config.js')

type LocalPattern = { pathname?: string; search?: string }
type ImageConfig = { remotePatterns?: unknown[]; domains?: unknown[]; localPatterns?: LocalPattern[] } | undefined

/** Next's own matcher, so the test asks exactly the question the optimizer asks. */
const { hasLocalMatch } = require('next/dist/shared/lib/match-local-pattern') as {
    hasLocalMatch: (patterns: LocalPattern[] | undefined, url: string) => boolean
}

async function loadConfig(nodeEnv: string): Promise<{ images?: ImageConfig }> {
    vi.stubEnv('NODE_ENV', nodeEnv)
    delete require.cache[CONFIG_PATH]
    const exported = require(CONFIG_PATH)
    return typeof exported === 'function' ? await exported('phase-production-server', {}) : exported
}

afterEach(() => {
    vi.unstubAllEnvs()
    delete require.cache[CONFIG_PATH]
})

describe('next.config image allowlist', () => {
    it.each(['development', 'production'])('allows no remote image hosts (%s)', async (nodeEnv) => {
        const { images } = await loadConfig(nodeEnv)
        expect(images?.remotePatterns ?? []).toEqual([])
        expect(images?.domains ?? []).toEqual([])
    })

    /**
     * A local `url` is fetched by replaying it through the app's own router, so with
     * no `localPatterns` `/_next/image?url=/api/rooms/<slug>/events` runs the room's
     * event-stream handler on the server. That internal request has no abort signal:
     * the stream, its heartbeat and its subscriber slot outlive the caller, so anyone
     * who creates a room can fill the per-room and process-wide stream caps. Only
     * build-emitted static media may be optimized.
     */
    it.each(['development', 'production'])('optimizes only static media, never a route (%s)', async (nodeEnv) => {
        const { images } = await loadConfig(nodeEnv)
        const patterns = images?.localPatterns
        expect(patterns?.length).toBeGreaterThan(0)
        expect(hasLocalMatch(patterns, '/split-static/_next/static/media/hand.0a1b2c3d.png')).toBe(true)
        for (const url of [
            '/api/rooms/ski-trip-R7LxQ3TBJV_uQ2PMhzc8rw/events',
            '/api/rooms/ski-trip-R7LxQ3TBJV_uQ2PMhzc8rw',
            '/healthcheck',
            '/r/ski-trip-R7LxQ3TBJV_uQ2PMhzc8rw',
            '/split-static/_next/static/media/../../../../api/rooms/x/events',
            '/split-static/_next/static/media/%2e%2e/%2e%2e/%2e%2e/%2e%2e/api/rooms/x/events',
            '/split-static/_next/static/media/hand.png?x=1',
        ]) {
            expect(hasLocalMatch(patterns, url), url).toBe(false)
        }
    })
})
