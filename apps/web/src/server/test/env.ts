/** Test env. Loaded before any test module (and before Prisma is constructed),
 *  so handler tests hit the throwaway `peanut_split_test` database and FX never
 *  reaches the network. */
export const TEST_DATABASE_URL =
    process.env.TEST_DATABASE_URL ?? 'postgresql://split:split@localhost:5433/peanut_split_test'

process.env.DATABASE_URL = TEST_DATABASE_URL
process.env.SPLIT_FX_MODE = 'static'

process.env.NEXT_PUBLIC_BASE_URL = 'http://localhost:3000'
// The branch's ordinary suite exercises the release-candidate surface. Dedicated flag and route
// tests delete this value to prove that an incomplete deployment still fails closed.
process.env.NEXT_PUBLIC_FOSS_RELEASED = '1'
process.env.NEXT_PUBLIC_BUILD_COMMIT = '0123456789abcdef0123456789abcdef01234567'
// The suite creates far more rooms and scans per hour than production allows. The budget
// tests set their own small caps; everything else runs with the ceilings out of the way.
process.env.SPLIT_ROOM_BUDGET_HOURLY = '1000000'
process.env.SPLIT_ROOM_BUDGET_DAILY = '1000000'
process.env.SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY = '1000000'
process.env.SPLIT_SCAN_BUDGET_NEW_ROOM_HOURLY = '1000000'
process.env.SPLIT_SCAN_BUDGET_NEW_ROOM_DAILY = '1000000'
process.env.SPLIT_SCAN_BUDGET_ESTABLISHED_HOURLY = '1000000'
process.env.SPLIT_SCAN_BUDGET_ESTABLISHED_DAILY = '1000000'
process.env.SPLIT_FEEDBACK_BUDGET_PER_ROOM_DAILY = '1000000'
process.env.SPLIT_FEEDBACK_BUDGET_DAILY = '1000000'
