import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.E2E_V2_PORT ?? 3101)
const baseURL = process.env.E2E_V2_BASE_URL ?? `http://localhost:${PORT}`

/**
 * Room-creation caps for the server under test. Production caps new rooms per network and
 * deployment-wide (`src/server/usageBudget.ts`, counted in Postgres). A run creates more rooms
 * than the deployment-wide default of 40 an hour, and specs that send no `x-forwarded-for` all
 * count as one network with a default of 10. Once a cap ran out, every later room-creating spec
 * failed on a 429 that reads like a broken redirect (the page stays on /new). The caps have their
 * own unit tests; here they would only decide which specs run out first. Set any of these
 * variables to test a cap end to end.
 */
const roomBudgetEnv = {
    SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY: process.env.SPLIT_ROOM_BUDGET_PER_NETWORK_HOURLY ?? '100000',
    SPLIT_ROOM_BUDGET_HOURLY: process.env.SPLIT_ROOM_BUDGET_HOURLY ?? '100000',
    SPLIT_ROOM_BUDGET_DAILY: process.env.SPLIT_ROOM_BUDGET_DAILY ?? '100000',
}

/**
 * The v2 journeys, run against a build that opted in.
 *
 * A separate config rather than a project inside `playwright.config.ts` because
 * `NEXT_PUBLIC_SPLIT_V2_ENABLED` is a BUILD-time value that Next inlines into
 * the client bundle: one server cannot serve both answers, and the v1 suite
 * asserts the absence of exactly the affordances this one drives. Two configs,
 * two servers, two ports — and `pnpm e2e` stays the v1 gate it was.
 *
 * Everything else is deliberately identical to the v1 config: same mobile-first
 * geometry, same real database, same static FX.
 */
export default defineConfig({
    testDir: './e2e-v2',
    fullyParallel: true,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    reporter: process.env.CI ? 'html' : 'list',
    use: {
        baseURL,
        trace: 'on-first-retry',
    },
    webServer: process.env.E2E_V2_BASE_URL
        ? undefined
        : {
              command: `pnpm dev --port ${PORT}`,
              url: `${baseURL}/healthcheck`,
              reuseExistingServer: !process.env.CI,
              timeout: 180_000,
              env: {
                  DATABASE_URL:
                      process.env.E2E_DATABASE_URL ?? 'postgresql://split:split@localhost:5433/peanut_split_dev',
                  SPLIT_FX_MODE: 'static',
                  ...roomBudgetEnv,
                  NEXT_PUBLIC_BASE_URL: baseURL,
                  NEXT_PUBLIC_SPLIT_V2_ENABLED: '1',
                  // The scan route refuses before it reads a body without one. The
                  // spec intercepts every model call, so the value is never used —
                  // it only has to exist for the capability probe to say yes.
                  SPLIT_GEMINI_API_KEY: process.env.SPLIT_GEMINI_API_KEY ?? 'e2e-not-a-real-key',
                  SPLIT_GEMINI_PAID_TIER_CONFIRMED: '1',
              },
          },
    projects: [{ name: 'mobile', use: { ...devices['iPhone 14'], browserName: 'chromium' } }],
})
