-- Global and per-network write budgets (receipt scans, room creation). One row
-- per key per fixed window; a row with count > cap is an exhausted window.
CREATE TABLE "split"."UsageBudget" (
    "key" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "cap" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsageBudget_pkey" PRIMARY KEY ("key","windowStart")
);

CREATE INDEX "UsageBudget_windowStart_idx" ON "split"."UsageBudget"("windowStart");
