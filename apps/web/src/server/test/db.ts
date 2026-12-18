import '@/server/test/env'
import { prisma } from '@/server/db'

/** Wipe everything between tests. Room cascades to members/expenses/shares/
 *  settlements; FxRate, User and UsageBudget are independent roots. */
export async function truncateAll(): Promise<void> {
    await prisma.$executeRawUnsafe(
        'TRUNCATE "split"."Room", "split"."FxRate", "split"."User", "split"."UsageBudget" CASCADE'
    )
}

export { prisma }
