import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.E2E_PORT ?? 3100)
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`
const browserName =
    process.env.E2E_BROWSER === 'firefox' || process.env.E2E_BROWSER === 'webkit' ? process.env.E2E_BROWSER : 'chromium'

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
 * Mobile-first: 390x844 is the design target.
 *
 * The webServer runs the real app against the real local dev database — these
 * specs assert backend truth (balances, settlements), not screenshots, so a
 * mocked API would defeat the point. Port 3100 keeps it clear of a dev server on
 * 3000. FX is pinned to the static table so a foreign-currency expense has
 * deterministic maths.
 */
export default defineConfig({
    testDir: './e2e',
    // Compiles the on-demand dev routes once, so no test pays a cold start inside its own timeout.
    globalSetup: './e2e/global-setup.ts',
    fullyParallel: true,
    /**
     * ONE `next dev` process serves every worker, so the server is the bottleneck and the CPU is
     * not. Playwright's default (half the cores) oversubscribes it on a large box: the long
     * two-device journeys then spend their wall clock waiting on a saturated server and fail as
     * timeouts that read exactly like races — a click whose target is already "visible, enabled and
     * stable" simply running out of budget. Six is measured, not guessed: on a 16-core box the
     * default left 7 tests failing per run and 6 left none, at the same total runtime, because the
     * server was always the limit.
     */
    workers: Number(process.env.E2E_WORKERS ?? 6),
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    reporter: process.env.CI ? 'html' : 'list',
    use: {
        baseURL,
        // Production handoff cookies are deliberately Secure. Let the deep
        // WebKit matrix exercise them against Next's self-signed localhost
        // HTTPS server without weakening the application cookie contract.
        ignoreHTTPSErrors: baseURL.startsWith('https://localhost:'),
        trace: 'on-first-retry',
    },
    webServer: process.env.E2E_BASE_URL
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
                  // Keep the notification control in the e2e surface. Tests that exercise it
                  // stop at the browser permission result, so this short fixture key is never
                  // passed to PushManager.
                  NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'aGkh',
              },
          },
    projects: [
        // NOTE: these per-project addresses are a fallback tier only —
        // `e2e/fixtures.ts` re-keys every context (default page, API request,
        // second devices) with its own per-test address, because the server's
        // 20-per-hour creation budget is per address and the suite creates far
        // more than 20 rooms per project.
        // iPhone 14 geometry on Chromium by default. `E2E_BROWSER=firefox` or
        // `E2E_BROWSER=webkit` enables the deep cross-engine matrix without
        // duplicating projects. The nightly workflow provisions each engine's
        // host dependencies before it starts the suite.
        {
            name: 'mobile',
            use: {
                ...devices['iPhone 14'],
                browserName,
                // The two projects model independent visitors. Keeping their
                // TEST-NET addresses distinct prevents one project's room/member
                // creation budget from making the other project's QA order-dependent.
                extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.10' },
            },
        },
        {
            name: 'desktop',
            use: {
                ...devices['Desktop Chrome'],
                browserName,
                extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.11' },
            },
        },
    ],
})
