/** Confirmed same-name rejoin: reactivate the tombstone and claim that identity. */
import { prisma } from '@/server/db'
import { publish } from '@/server/events'
import { conflict, memberTokenOf, notFound, respond } from '@/server/http'
import { actorFromToken, appendRoomAuditEvent, lockRoomWrite } from '@/server/history'
import { WRITE_LIMIT, enforceRateLimit } from '@/server/rateLimit'
import { loadRoom, loadRoomRoster, toRoomState } from '@/server/roomState'
import { memberToken } from '@/server/slug'
import { activeMember, isActiveMember } from '@/lib/members'
import type { RoomStateWithMember } from '@/lib/api-types'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string; memberId: string }> }

export const POST = (request: Request, ctx: Ctx) =>
    respond(async (): Promise<RoomStateWithMember> => {
        enforceRateLimit(request, WRITE_LIMIT, 'member-claim')
        const { slug, memberId } = await ctx.params
        const initial = await loadRoomRoster(slug)

        const changed = await prisma.$transaction(async (tx) => {
            await lockRoomWrite(tx, initial.id)
            const room = await loadRoomRoster(slug, tx)
            const member = room.members.find((candidate) => candidate.id === memberId)
            if (!member) throw notFound('member not found')
            if (isActiveMember(member)) return false
            const collision = await tx.member.findFirst({
                where: {
                    roomId: room.id,
                    id: { not: member.id },
                    removedAt: null,
                    name: { equals: member.name, mode: 'insensitive' },
                },
                select: { id: true },
            })
            if (collision) throw conflict('another active member already uses this name', 'MEMBER_NAME_CONFLICT')

            await tx.member.update({ where: { id: member.id }, data: { removedAt: null, token: memberToken() } })
            await appendRoomAuditEvent({
                tx,
                request,
                roomId: room.id,
                actor: actorFromToken(room.members, memberTokenOf(request)),
                event: {
                    kind: 'member_restored',
                    subjectType: 'member',
                    subjectId: member.id,
                    before: { id: member.id, name: member.name, removedAt: member.removedAt },
                    after: { id: member.id, name: member.name, removedAt: null },
                    detail: { reusedMemberId: true, tokenRotated: true, claimedByCaller: true },
                },
            })
            return true
        })
        if (changed) publish(initial.id)
        // After the commit: the full ledger is never loaded under the room lock.
        // Another device can remove this member again before the read, so the
        // token comes from the snapshot it is returned with, never from above.
        const room = await loadRoom(slug)
        const member = activeMember(room.members, memberId)
        if (!member) throw notFound('member not found')
        return { ...toRoomState(room), memberId: member.id, memberToken: member.token }
    })
