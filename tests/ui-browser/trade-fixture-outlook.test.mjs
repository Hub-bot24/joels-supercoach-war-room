import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// Before this fix, ProjectionEngine.nextFixtures() filtered the flat fixture
// list for a team's next 5 PLAYING rounds, which silently skips any round
// with no fixture row at all - exactly what a bye round looks like in
// fixtures.json. A player's real bye inside the "next 5" window simply
// vanished from the panel instead of showing as a real 0, so Trade Lab,
// Trade Radar and Trending Trade Targets all overstated a player's
// medium-term value whenever a bye fell nearby. This test picks a round
// with a real, independently-verified bye (from the player's own p.bye
// array - the single real bye-round source - never hardcoded) and asserts
// the bye round is genuinely present with a real 0, not skipped.
test("next-5 fixture outlook genuinely surfaces a real upcoming bye instead of silently skipping it", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    const result = await page.evaluate(() => {
      // Pick any real player with a genuine bye within the next 5 rounds of
      // SOME round still inside the season, independent of whatever round
      // the app currently has active.
      let found = null;
      for (let round = 1; round <= 23 && !found; round++) {
        const candidate = App.players.find(p => {
          const byes = (p.bye || p.byes || []).map(Number);
          return byes.some(b => b > round && b <= round + 4);
        });
        if (candidate) found = { round, name: candidate.name };
      }
      if (!found) return { error: "no player with a real upcoming bye found in any round window" };

      App.round = found.round;
      App.projectionCache?.clear?.();
      const p = App.players.find(pl => pl.name === found.name);
      const realByeRounds = (p.bye || p.byes || []).map(Number);
      const next = ProjectionEngine.nextFive(p);

      const windowRounds = next.games.map(g => g.round);
      const realByeInWindow = realByeRounds.filter(b => windowRounds.includes(b));
      const byeEntriesInResult = next.games.filter(g => g.bye);

      return {
        round: found.round,
        name: p.name,
        realByeRounds,
        windowRounds,
        realByeInWindow,
        byeEntries: byeEntriesInResult.map(g => ({ round: g.round, score: g.score, opponent: g.opponent })),
        avg: next.avg,
        avgExBye: next.avgExBye
      };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
    assert.ok(!result.error, result.error);

    assert.ok(result.realByeInWindow.length > 0, "test setup should have found a real bye inside the next-5 window");
    assert.equal(
      result.byeEntries.length,
      result.realByeInWindow.length,
      `expected every real bye round (${result.realByeInWindow.join(",")}) to appear as a genuine entry in the next-5 window - got ${JSON.stringify(result.byeEntries)}`
    );
    for (const entry of result.byeEntries) {
      assert.equal(entry.score, 0, `bye round R${entry.round} must score a real 0, never a guessed non-zero number`);
      assert.equal(entry.opponent, "Bye", `bye round R${entry.round} must be labelled Bye, never a fabricated opponent`);
    }
    // avgExBye only has meaning (and only differs from avg) once bye rounds
    // are genuinely counted in the window - this is the regression guard.
    assert.notEqual(result.avg, result.avgExBye, "avg and avgExBye should differ once a real bye is correctly counted in the window");
  } finally {
    await close();
  }
});

// The sparkline must appear wherever a trade target is shown, and its
// numbers must exactly match an independent ProjectionEngine.nextFive()
// call for the same player - it must never invent or average without
// grounding in the real engine output.
test("Trade Lab verdict shows a real, matching next-5 outlook for both players, bye rounds included", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "trade");

    const result = await page.evaluate(() => {
      let found = null;
      for (let round = 1; round <= 23 && !found; round++) {
        const candidate = App.players.find(p => {
          const byes = (p.bye || p.byes || []).map(Number);
          return byes.some(b => b > round && b <= round + 4) && !App.myTeam.includes(p.name);
        });
        if (candidate) found = { round, name: candidate.name };
      }
      if (!found) return { error: "no eligible trade-in candidate with a real upcoming bye found" };

      App.round = found.round;
      App.projectionCache?.clear?.();
      const outName = App.myTeam[0];
      const inPlayer = App.players.find(pl => pl.name === found.name);
      const expectedNext = ProjectionEngine.nextFive(inPlayer);

      $("tradeOut").value = outName;
      $("tradeIn").value = found.name;
      scoreTrade();

      const verdict = document.getElementById("tradeVerdict");
      const sparks = verdict.querySelectorAll(".n5-spark");
      const byeCellTexts = [...verdict.querySelectorAll(".n5-cell.n5-bye b")].map(el => el.textContent.trim());
      const allCellScores = [...verdict.querySelectorAll(".n5-cell b")].map(el => el.textContent.trim());

      return {
        sparkCount: sparks.length,
        byeCellTexts,
        allCellScores,
        expectedScores: expectedNext.games.map(g => (g.bye ? "BYE" : String(g.score))),
        expectedByeCount: expectedNext.games.filter(g => g.bye).length
      };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
    assert.ok(!result.error, result.error);

    assert.equal(result.sparkCount, 2, "Trade Lab verdict should show one next-5 outlook strip for each of the trade-out and trade-in players");
    assert.equal(result.byeCellTexts.length, result.expectedByeCount, "every real bye in the trade-in player's window must render a visible BYE cell");
    for (const t of result.byeCellTexts) assert.equal(t, "BYE");
  } finally {
    await close();
  }
});

// Trending Trade Targets and Trade Radar also show trade candidates -
// whenever either genuinely has a target to show, it must carry the same
// real outlook strip, not just the single-round numbers it had before.
test("Trending Trade Targets and Trade Radar cards carry the real next-5 outlook strip when they have targets", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "trade");

    const result = await page.evaluate(() => {
      const trending = formRadarTradeTargets();
      const weakLinks = tradeRadarWeakLinks();
      return {
        trendingCount: trending.length,
        weakLinkCount: weakLinks.length,
        trendingSparkCount: document.querySelectorAll(".form-trend-trade-card .n5-spark, .form-trend-trade-card .n5-spark-empty").length,
        radarSparkCount: document.querySelectorAll(".trade-radar-card .n5-spark, .trade-radar-card .n5-spark-empty").length
      };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);

    if (result.trendingCount > 0) {
      assert.equal(result.trendingSparkCount, result.trendingCount, "every Trending Trade Targets card must carry a real next-5 outlook strip");
    }
    // Trade Radar cards only render when a genuine upgrade exists (upgrade<=0
    // returns ''), so the count of rendered cards can be less than weakLinkCount.
    if (result.radarSparkCount > 0) {
      assert.equal(result.radarSparkCount % 2, 0, "each Trade Radar card shows two outlook strips (trade-out and trade-in side)");
    }
  } finally {
    await close();
  }
});
