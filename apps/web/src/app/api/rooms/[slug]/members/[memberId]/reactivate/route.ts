/** Confirmed same-name rejoin: reactivate the tombstone and claim that identity. */
import { prisma } from '@/server/db'
import { publish } from '@/server/events'
import { conflict, memberTokenOf, notFound, respond } from '@/server/http'
import { actorFromToken, appendRoomAuditEvent, lockRoomWrite } from '@/server/history'
import { WRITE_LIMIT, enforceRateLimit } from '@/server/rateLimit'
import { loadRoom, loadRoomRoster, toRoomState } from '@/server/roomState'
import { memberToken } from '@/server/slug'
import { isActiveMember } from '@/lib/members'
import type { RoomStateWithMember } from '@/lib/api-types'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string; memberId: string }> }

export const POST = (request: Request, ctx: Ctx) =>
    respond(async (): Promise<RoomStateWithMember> => {
        enforceRateLimit(request, WRITE_LIMIT, 'member-claim')
        const { slug, memberId } = await ctx.params
        const initial = await loadRoomRoster(slug)

        const result = await prisma.$transaction(async (tx) => {
            await lockRoomWrite(tx, initial.id)
            const room = await loadRoomRoster(slug, tx)
            const member = room.members.find((candidate) => candidate.id === memberId)
            if (!member) throw notFound('member not found')
            if (isActiveMember(member)) {
                return { changed: false, memberId: member.id, memberToken: member.token }
            }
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

            const token = memberToken()
            await tx.member.update({ where: { id: member.id }, data: { removedAt: null, token } })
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
            return { changed: true, memberId: member.id, memberToken: token }
        })
        if (result.changed) publish(initial.id)
        // After the commit: the full ledger is never loaded under the room lock.
        return { ...toRoomState(await loadRoom(slug)), memberId: result.memberId, memberToken: result.memberToken }
    })
