import type { Prisma } from '@prisma/client'
import { prisma } from '@/server/db'
import { publish } from '@/server/events'
import {
    buildExpense,
    changeEqualExpenseParticipant,
    expenseNeedsRateTable,
    latchFirstSharedBalance,
} from '@/server/expenses'
import { getRateTable } from '@/server/fx'
import { ApiError, badRequest, conflict, memberTokenOf, notFound, readJson, respond } from '@/server/http'
import {
    actorFromToken,
    appendRoomAuditEvent,
    expenseAuditSnapshot,
    expenseAuditValues,
    expenseRevision,
    lockRoomWrite,
} from '@/server/history'
import { CATCH_UP_LIMIT, WRITE_LIMIT, enforceRateLimit, enforceRateLimitPreflight } from '@/server/rateLimit'
import { loadLiveExpense, loadRoom, loadRoomRoster, toRoomState } from '@/server/roomState'
import { expensePatchSchema } from '@/server/validation'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string; id: string }> }

type ExpenseReader = Pick<Prisma.TransactionClient, 'expense'>

const findExpense = async (room: { id: string }, id: string, db: ExpenseReader = prisma) => {
    const expense = await db.expense.findFirst({ where: { id, roomId: room.id } })
    if (!expense) throw notFound('expense not found', 'EXPENSE_NOT_FOUND')
    return expense
}

export const PATCH = (request: Request, ctx: Ctx) =>
    respond(async () => {
        const { slug, id } = await ctx.params
        // The command discriminator lives in JSON. Invalid payloads spend from
        // a tight pre-parse budget; valid requests spend from the appropriate
        // ordinary or bulk-command budget after discrimination.
        enforceRateLimitPreflight(request, WRITE_LIMIT, 'expense-patch-invalid')
        let body: ReturnType<typeof expensePatchSchema.parse>
        try {
            body = expensePatchSchema.parse(await readJson(request))
        } catch (error) {
            enforceRateLimit(request, WRITE_LIMIT, 'expense-patch-invalid')
            throw error
        }
        enforceRateLimit(
            request,
            'operation' in body ? CATCH_UP_LIMIT : WRITE_LIMIT,
            'operation' in body ? 'catch-up' : 'write'
        )
        const initial = await loadRoomRoster(slug)
        const initialExpense = await findExpense(initial, id)
        if (initialExpense.deletedAt) throw conflict('restore this expense before editing it', 'EXPENSE_DELETED')

        if ('operation' in body) {
            // Under the lock this reads the roster and the one expense, never
            // the ledger; the RoomState is read once after the commit.
            const changed = await prisma.$transaction(async (tx) => {
                await lockRoomWrite(tx, initial.id)
                const room = await loadRoomRoster(slug, tx)
                const previous = await loadLiveExpense(tx, room.id, id)
                const changed = await changeEqualExpenseParticipant(tx, room, id, body)
                if (!changed) return false
                if (!previous) throw conflict('restore this expense before editing it', 'EXPENSE_DELETED')

                const updated = await loadLiveExpense(tx, room.id, id)
                if (!updated) throw conflict('the expense changed during catch-up', 'CATCH_UP_REVIEW_CONFLICT')
                const createdFirstSharedBalance =
                    body.action === 'add'
                        ? await latchFirstSharedBalance(tx, room, id, updated.paidById, updated.shares)
                        : false
                await appendRoomAuditEvent({
                    tx,
                    request,
                    roomId: room.id,
                    actor: actorFromToken(room.members, memberTokenOf(request)),
                    event: {
                        kind: 'expense_edited',
                        subjectType: 'expense',
                        subjectId: id,
                        before: expenseAuditSnapshot(previous),
                        after: expenseAuditSnapshot(updated),
                        detail: {
                            operation: 'catch_up_equal_participant',
                            action: body.action,
                            memberId: body.memberId,
                        },
                    },
                })
                return true
            })
            if (changed) publish(initial.id)
            // Read after the latch committed, so the client that created the
            // first real debt can hand directly to the post-aha share moment.
            return { changed, state: toRoomState(await loadRoom(slug)) }
        }

        if (!body.paidById || body.newPaidByName)
            throw badRequest('a new payer can only be added with a new expense', 'NEW_PAYER_ON_EDIT')
        const editBody = { ...body, paidById: body.paidById }
        // Resolve a genuinely new catalog pair before the transaction. A
        // same-pair edit owns the stored rate, while custom/manual and identity
        // writes cannot use the feed and should not wait for it.
        const rateTable = expenseNeedsRateTable(
            initial.currency,
            body.currency,
            initialExpense.currency,
            body.manualFxRate
        )
            ? await getRateTable(initial.currency)
            : undefined

        const changed = await prisma.$transaction(async (tx) => {
            await lockRoomWrite(tx, initial.id)
            const room = await loadRoomRoster(slug, tx)
            const existing = await findExpense(room, id, tx)
            if (existing.deletedAt) throw conflict('restore this expense before editing it', 'EXPENSE_DELETED')
            const previous = await loadLiveExpense(tx, room.id, id)
            if (!previous) throw conflict('restore this expense before editing it', 'EXPENSE_DELETED')
            // Pre-revision bundles send no baseline and keep editing until they reload.
            const staleRevision =
                body.expectedRevision !== undefined && body.expectedRevision !== expenseRevision(previous)
            const editConflict = () =>
                conflict('This expense just changed. Reopen it to see the latest version.', 'EXPENSE_EDIT_CONFLICT')
            const weightedExisting = existing.splitMode === 'PERCENTAGE' || existing.splitMode === 'SHARES'
            if (
                !staleRevision &&
                ((weightedExisting && body.expectedSplitMode !== existing.splitMode) ||
                    (body.expectedSplitMode !== undefined && body.expectedSplitMode !== existing.splitMode))
            ) {
                throw conflict('the split type changed — reopen the expense and try again', 'SPLIT_MODE_CONFLICT')
            }

            // An edit replaces every column it is handed, so a field the client did
            // not send has to be filled from the row rather than from a schema
            // default: `expenseUpdateSchema` leaves `description` undefined on a
            // PATCH that only moved the amount, and defaulting it to '' silently
            // blanked the name. An explicit '' still clears it.
            const write = await buildExpense(
                room,
                { ...editBody, description: editBody.description ?? existing.description },
                { ...existing, shares: previous.shares },
                rateTable
            ).catch((error) => {
                throw staleRevision && error instanceof ApiError ? editConflict() : error
            })
            const after = expenseAuditSnapshot({
                id,
                roomId: room.id,
                description: write.description,
                amountMinor: write.amountMinor,
                currency: write.currency,
                baseAmountMinor: write.baseAmountMinor,
                fxRate: write.fxRate,
                paidById: write.paidById,
                createdById: existing.createdById,
                splitMode: write.splitMode,
                date: write.date,
                category: write.category,
                createdAt: existing.createdAt,
                deletedAt: existing.deletedAt,
                shares: write.shares,
                reactions: previous.reactions,
            })
            const changed = JSON.stringify(expenseAuditValues(previous)) !== JSON.stringify(expenseAuditValues(after))
            // A stale request that matches the stored expense is a retry after a lost response.
            if (!changed) return false
            if (staleRevision) throw editConflict()
            // Shares are rebuilt wholesale: an edit must behave exactly like a
            // fresh write, or EQUAL splits keep stale per-member amounts.
            await tx.expenseShare.deleteMany({ where: { expenseId: id } })
            await tx.expense.update({
                where: { id },
                data: {
                    description: write.description,
                    amountMinor: write.amountMinor,
                    currency: write.currency,
                    baseAmountMinor: write.baseAmountMinor,
                    fxRate: write.fxRate,
                    paidById: write.paidById,
                    splitMode: write.splitMode,
                    date: write.date,
                    category: write.category,
                    shares: { createMany: { data: write.shares } },
                },
            })
            await latchFirstSharedBalance(tx, room, id, write.paidById, write.shares)
            await appendRoomAuditEvent({
                tx,
                request,
                roomId: room.id,
                actor: actorFromToken(room.members, memberTokenOf(request)),
                event: {
                    kind: 'expense_edited',
                    subjectType: 'expense',
                    subjectId: id,
                    before: expenseAuditSnapshot(previous),
                    after,
                },
            })
            return true
        })
        if (changed) publish(initial.id)
        // After the commit: the full ledger is never loaded under the room lock.
        return toRoomState(await loadRoom(slug))
    })

/** Soft delete — the client shows a 6s Undo that calls /api/rooms/:slug/expenses/:id/restore.
 *  Deleting twice is a no-op, not an error: the undo toast is tappable twice. */
export const DELETE = (request: Request, ctx: Ctx) =>
    respond(async () => {
        enforceRateLimit(request, WRITE_LIMIT, 'write')
        const { slug, id } = await ctx.params
        const initial = await loadRoomRoster(slug)
        const changed = await prisma.$transaction(async (tx) => {
            await lockRoomWrite(tx, initial.id)
            const room = await loadRoomRoster(slug, tx)
            const existing = await findExpense(room, id, tx)
            if (!existing.deletedAt) {
                const deletedAt = new Date()
                const previous = await loadLiveExpense(tx, room.id, id)
                if (!previous) throw conflict('restore this expense before deleting it', 'EXPENSE_DELETED')
                await tx.expense.update({ where: { id }, data: { deletedAt } })
                await appendRoomAuditEvent({
                    tx,
                    request,
                    roomId: room.id,
                    actor: actorFromToken(room.members, memberTokenOf(request)),
                    event: {
                        kind: 'expense_deleted',
                        subjectType: 'expense',
                        subjectId: id,
                        before: expenseAuditSnapshot(previous),
                        after: expenseAuditSnapshot({ ...previous, deletedAt }),
                    },
                })
                return true
            }
            return false
        })
        if (changed) publish(initial.id)
        // After the commit: the full ledger is never loaded under the room lock.
        return toRoomState(await loadRoom(slug))
    })
