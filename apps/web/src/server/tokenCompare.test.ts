/**
 * Member tokens are compared in constant time everywhere the server checks one.
 * The spy proves each call site actually goes through `timingSafeEqual` rather
 * than `===`, which a plain behavioral test could not tell apart.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { timingSafeEqual } = vi.hoisted(() => ({ timingSafeEqual: vi.fn() }))

vi.mock('node:crypto', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:crypto')>()
    const spied = (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
        timingSafeEqual(a, b)
        return actual.timingSafeEqual(a, b)
    }
    return { ...actual, timingSafeEqual: spied, default: { ...actual, timingSafeEqual: spied } }
})

import { tokensEqual } from '@/server/tokenCompare'
import { assertProvenMember, memberIdForToken, type RoomWithRelations } from '@/server/roomState'
import { actorFromToken } from '@/server/history'

const TOKEN = 'a'.repeat(32)
const members = [
    { id: 'm1', name: 'Ana', token: TOKEN, removedAt: null },
    { id: 'm2', name: 'Bea', token: 'b'.repeat(32), removedAt: new Date('2026-01-01') },
]
const room = { members } as unknown as RoomWithRelations

beforeEach(() => timingSafeEqual.mockClear())

describe('tokensEqual', () => {
    it('matches equal strings and rejects different ones', () => {
        expect(tokensEqual(TOKEN, TOKEN)).toBe(true)
        expect(tokensEqual(TOKEN, 'a'.repeat(31) + 'b')).toBe(false)
        expect(timingSafeEqual).toHaveBeenCalledTimes(2)
    })

    it('rejects a length mismatch without throwing, still doing one comparison', () => {
        expect(tokensEqual(TOKEN, 'a')).toBe(false)
        expect(tokensEqual('', TOKEN)).toBe(false)
        expect(timingSafeEqual).toHaveBeenCalledTimes(2)
    })

    it('rejects missing values', () => {
        expect(tokensEqual(null, TOKEN)).toBe(false)
        expect(tokensEqual(TOKEN, undefined)).toBe(false)
    })

    it('compares multi-byte strings by bytes', () => {
        expect(tokensEqual('é', 'é')).toBe(true)
        expect(tokensEqual('é', 'e')).toBe(false)
    })
})

describe('server token checks are constant-time', () => {
    it('memberIdForToken', () => {
        expect(memberIdForToken(room, TOKEN)).toBe('m1')
        expect(memberIdForToken(room, 'x'.repeat(32))).toBeNull()
        // A Former member's token never resolves.
        expect(memberIdForToken(room, 'b'.repeat(32))).toBeNull()
        expect(timingSafeEqual).toHaveBeenCalled()
    })

    it('assertProvenMember', () => {
        expect(() => assertProvenMember(room, 'm1', TOKEN)).not.toThrow()
        expect(() => assertProvenMember(room, 'm1', 'x'.repeat(32))).toThrow(/not signed in/)
        expect(() => assertProvenMember(room, 'm1', 'short')).toThrow(/not signed in/)
        expect(timingSafeEqual).toHaveBeenCalledTimes(3)
    })

    it('actorFromToken', () => {
        expect(actorFromToken(members, TOKEN)).toEqual({ memberId: 'm1', memberName: 'Ana' })
        expect(() => actorFromToken(members, 'x'.repeat(32))).toThrow(/active member/)
        expect(() => actorFromToken(members, 'b'.repeat(32))).toThrow(/active member/)
        expect(timingSafeEqual).toHaveBeenCalled()
    })
})
