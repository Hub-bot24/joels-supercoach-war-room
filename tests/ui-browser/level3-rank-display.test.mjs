import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// Level 3 lists the real top 100 by expected score. The rank number and the
// relative expected-score bar are both pure display derived from that same
// already-sorted real list - this just checks the DOM reflects it correctly,
// never that any new number is invented.
test("Level 3 shows a real, correctly-ordered rank for every row with top-3 highlighted", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "level3");

    const result = await page.evaluate(() => {
      const rankCells = [...document.querySelectorAll("#level3 .l3-rank-badge")].map(el => Number(el.textContent));
      const expectedCells = [...document.querySelectorAll("#level3 tbody tr")].map(tr => {
        const b = tr.querySelector(".l3-expected-cell b");
        return b ? Number(b.textContent) : null;
      });
      const topRows = [...document.querySelectorAll("#level3 tbody tr")].slice(0, 3);
      const topRanksHaveBadgeClass = topRows.every(tr => tr.querySelector(".l3-rank-top"));
      const bars = [...document.querySelectorAll("#level3 .l3-expected-bar")].map(el => parseFloat(el.style.width));

      return { rankCells, expectedCells, topRanksHaveBadgeClass, bars };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
    assert.ok(result.rankCells.length > 0, "expected at least one ranked row");

    // Ranks must be exactly 1..N in order, matching the real sorted list.
    result.rankCells.forEach((rank, i) => assert.equal(rank, i + 1, `row ${i} should be rank ${i + 1}, got ${rank}`));

    assert.ok(result.topRanksHaveBadgeClass, "the real top 3 rows should carry the top-rank highlight class");

    // Expected scores must be real and non-increasing (the list is sorted
    // by expected score descending) - this is the same real numbers already
    // shown, just re-read from the DOM to make sure nothing was reordered.
    for (let i = 1; i < result.expectedCells.length; i++) {
      assert.ok(
        result.expectedCells[i] <= result.expectedCells[i - 1],
        `expected scores must stay sorted descending: row ${i - 1}=${result.expectedCells[i - 1]}, row ${i}=${result.expectedCells[i]}`
      );
    }

    // Every bar width must be a real, finite percentage derived from the
    // real max in the visible rows, never zero/NaN/missing.
    assert.ok(result.bars.length === result.expectedCells.length, "every row should have an expected-score bar");
    result.bars.forEach(pct => assert.ok(Number.isFinite(pct) && pct > 0 && pct <= 100, `bar width should be a real 0-100% value, got ${pct}`));
  } finally {
    await close();
  }
});
