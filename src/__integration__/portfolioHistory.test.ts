import "./requireTestDatabase.js";
// Snapshots are written for users it never removes: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { prisma, disconnectPrisma } from "../lib/prisma.js";
import { getPortfolioSummary } from "../services/portfolio/portfolioSummary.service.js";
import { ensureAccount } from "../services/portfolio/virtualAccount.service.js";

after(disconnectPrisma);

test("private performance history excludes stale, future and other users' snapshots", async () => {
  const now = new Date();
  const user = randomUUID();
  for (const id of [user, randomUUID()]) {
    await prisma.$executeRaw`insert into app_users(id,email,email_normalized) values(${id}::uuid,${id},${id})`;
    const account = await ensureAccount(id);
    const start = Number(account.starting_cash);
    assert.equal((await getPortfolioSummary(id, now, true)).performanceHistory, undefined);
    for (const minutes of [-3, -2, -1, 1]) {
      const equity = start * (1 + minutes / 100);
      await prisma.virtualEquitySnapshots.create({
        data: {
          userId: id, virtualAccountId: account.id, cashBalance: equity,
          positionsMarketValue: 0, equityValue: equity, isStale: minutes === -2,
          calculatedAt: new Date(now.getTime() + minutes * 60000),
        },
      });
    }
  }
  const summary = await getPortfolioSummary(user, now, true);
  assert.equal(summary.totalPnLPercent, 0);
  assert.deepEqual(summary.performanceHistory?.map((point) => point.percent), [-3, -1]);
  assert.equal((await getPortfolioSummary(user, now)).performanceHistory, undefined);
});
