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

type ImageConfig = { remotePatterns?: unknown[]; domains?: unknown[] } | undefined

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
})
