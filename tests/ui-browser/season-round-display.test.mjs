import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// Visual-polish pass on the Season tab's "Round By Round" list - a real
// relative score bar and a "Best" badge, both derived purely from the
// real App.seasonJournal entries already shown (never invented), plus a
// distinct "Tracking" indicator for a round that's genuinely been
// snapshotted but not yet finalized (never rendered the same as a real
// scored zero, per this app's Season Journey Golden Rule).

test("Season round rows show a real Best badge, relative score bars, and a distinct Tracking state", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await page.evaluate(() => {
      App.seasonJournal = [
        { round: 24, actualScore: 1680, captain: "Nathan Cleary", teamValue: 18450000, snapshotAt: new Date().toISOString() },
        { round: 25, actualScore: 1920, captain: "James Tedesco", teamValue: 18500000, snapshotAt: new Date().toISOString() },
        { round: 26, actualScore: null, captain: "Nathan Cleary", teamValue: 18600000, snapshotAt: new Date().toISOString() },
      ];
    });
    await switchTab(page, "season");

    const result = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#season .season-round-row")];
      const byRound = {};
      for (const row of rows) {
        const label = row.querySelector(".season-round-label")?.textContent || "";
        const m = /R(\d+)/.exec(label);
        if (!m) continue;
        byRound[m[1]] = {
          hasBestBadge: !!row.querySelector(".season-best-badge"),
          isBestRow: row.classList.contains("season-round-best"),
          scoreCell: row.querySelector(".season-score-cell"),
          barWidth: row.querySelector(".season-score-bar")?.style.width || null,
          tracking: !!row.querySelector(".season-round-tracking"),
        };
      }
      return byRound;
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);

    // Round 25 (1920 pts) is the real best - only it gets the badge.
    assert.equal(result["25"].hasBestBadge, true);
    assert.equal(result["25"].isBestRow, true);
    assert.equal(result["24"].hasBestBadge, false);
    assert.equal(result["26"].hasBestBadge, false);

    // Every scored round gets a real, non-zero relative bar width; the
    // real best round's bar must be the widest (100%).
    const pct = (v) => Number(String(v || "0").replace("%", ""));
    assert.ok(pct(result["25"].barWidth) === 100, `expected best round's bar at 100%, got ${result["25"].barWidth}`);
    assert.ok(pct(result["24"].barWidth) > 0 && pct(result["24"].barWidth) < 100, `expected R24's bar to be a real partial width, got ${result["24"].barWidth}`);

    // Round 26 has no real score yet - it must show the distinct
    // Tracking state, never a scored cell, and never a bare "0".
    assert.equal(result["26"].tracking, true);
    assert.equal(result["26"].scoreCell, null);
  } finally {
    await close();
  }
});
