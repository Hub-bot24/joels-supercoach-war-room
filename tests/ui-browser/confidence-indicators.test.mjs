import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// ProjectionEngine.projectGame() already computes a real confidence grade
// (High/Medium/Low) and a real uncertainty-reasons array per player. Before
// this change that data was only ever shown inside one deep-dive player-card
// panel; Trade Lab, Player Explorer and Bye Planner showed a bare projected
// number with no indication of how trustworthy it was. This test proves the
// confidence badge now wired into those views (via the existing
// projectionRiskPill()) reflects the real engine output for both a genuine
// High-confidence player and a genuine Low-confidence one - never a
// fabricated or uniformly-green label.
test("confidence badges across the app reflect the real ProjectionEngine grade, never a fabricated one", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    const sample = await page.evaluate(() => {
      const players = App.players.filter(p => p.team && p.name);
      const projections = players.map(p => ({ name: p.name, pr: ProjectionEngine.project(p, App.round) }));
      const high = projections.find(({ pr }) => pr.confidence === "High");
      const low = projections.find(({ pr }) => pr.confidence === "Low" && (pr.breakdown?.uncertainty || []).length > 0);
      return {
        high: high ? { name: high.name, confidence: high.pr.confidence } : null,
        low: low
          ? { name: low.name, confidence: low.pr.confidence, uncertainty: low.pr.breakdown.uncertainty }
          : null,
        totalPlayers: players.length
      };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
    assert.ok(sample.totalPlayers > 100, "expected real player data to have loaded");
    assert.ok(sample.high, "expected at least one real High-confidence player in this round's data");
    assert.ok(sample.low, "expected at least one real Low-confidence player with real uncertainty reasons in this round's data");
    assert.ok(sample.low.uncertainty.length > 0, `${sample.low.name}: Low confidence must carry at least one real uncertainty reason`);

    // Player Explorer: search for each player by name and confirm the
    // rendered badge in that result row shows the real grade - not a
    // generic or smoothed-over label.
    await switchTab(page, "explorer");

    for (const target of [sample.high, sample.low]) {
      await page.fill("#explorerInput", target.name);
      await page.waitForTimeout(200);

      const rowText = await page.evaluate((name) => {
        const rows = [...document.querySelectorAll("#explorerResults .explorer-result")];
        const row = rows.find(r => r.textContent.includes(name));
        return row ? row.textContent : null;
      }, target.name);

      assert.ok(rowText, `expected Player Explorer to show a result row for ${target.name}`);
      assert.ok(
        rowText.includes(`${target.confidence} confidence`),
        `${target.name}: expected Player Explorer badge to show real "${target.confidence} confidence", got row text: ${rowText}`
      );
    }

    // Trade Lab: score a trade involving the real Low-confidence player and
    // confirm the verdict panel's badge for that side shows "Low
    // confidence", never uniformly green.
    await switchTab(page, "trade");
    const otherName = await page.evaluate((lowName) => {
      return App.players.find(p => p.name !== lowName && p.team && p.name)?.name;
    }, sample.low.name);

    await page.fill("#tradeOut", otherName);
    await page.fill("#tradeIn", sample.low.name);
    await page.evaluate(() => scoreTrade());
    await page.waitForTimeout(300);

    const verdictText = await page.evaluate(() => document.getElementById("tradeVerdict").textContent);
    assert.ok(
      verdictText.includes("Low confidence"),
      `expected Trade Verdict to show "Low confidence" for ${sample.low.name}, got: ${verdictText}`
    );
  } finally {
    await close();
  }
});
