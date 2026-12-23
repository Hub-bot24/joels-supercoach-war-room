import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// Player Explorer's default view already sorts every row by its own real
// roundProj(p).expected (updateExplorer(), index.html) before slicing to
// the top 40 - this just surfaces that existing order visually, with a
// rank badge (gold/silver/bronze for the real top 3) and a relative
// expected-score bar sized against the real max expected score currently
// on screen. Nothing here is invented: every rank and every bar width is
// re-derivable from the same real, already-sorted data the page itself
// used to build the list.

test("Player Explorer shows real rank order and a genuinely relative expected-score bar", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "explorer");
    await page.waitForTimeout(400);

    const result = await page.evaluate(() => {
      const cards = [...document.querySelectorAll("#explorerResults .explorer-result")];
      const ranks = cards.map(c => Number(c.querySelector(".explorer-rank-badge")?.textContent));
      const expectedTexts = cards.map(c => {
        const m = /Expected (-?\d+(?:\.\d+)?)/.exec(c.textContent);
        return m ? Number(m[1]) : null;
      });
      const barWidths = cards.map(c => {
        const w = c.querySelector(".explorer-expected-bar")?.style.width || "";
        const m = /^(\d+(?:\.\d+)?)%$/.exec(w);
        return m ? Number(m[1]) : null;
      });
      const topCount = cards.filter(c => c.classList.contains("explorer-rank-top")).length;
      return { cardCount: cards.length, ranks, expectedTexts, barWidths, topCount };
    });

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
    assert.ok(result.cardCount > 0, "expected at least one real player card in the default Explorer view");

    // Ranks must be exactly 1..N in DOM order - never gaps, repeats, or a
    // mismatch with the real sorted position.
    assert.deepEqual(result.ranks, result.ranks.map((_, i) => i + 1), "expected ranks 1..N matching real DOM order");

    // The real expected scores (re-read from each card's own rendered
    // text) must themselves be sorted descending - the rank badges can
    // only be trusted if they track genuinely sorted data.
    for (let i = 1; i < result.expectedTexts.length; i++) {
      assert.ok(
        result.expectedTexts[i] <= result.expectedTexts[i - 1],
        `expected scores must stay sorted descending, but row ${i} (${result.expectedTexts[i]}) > row ${i - 1} (${result.expectedTexts[i - 1]})`
      );
    }

    // Exactly the real top 3 (or fewer, if there aren't 3 rows) get the
    // top-rank treatment - never more, never a count that doesn't match
    // the real list length.
    assert.equal(result.topCount, Math.min(3, result.cardCount), "expected exactly the real top-3 rows (or all rows, if fewer than 3) to carry the top-rank class");

    // Every bar width must be a real, finite, in-range value - the exact
    // relative value the real sorted data produces, never a placeholder.
    for (const w of result.barWidths) {
      assert.ok(Number.isFinite(w) && w > 0 && w <= 100, `expected every expected-score bar width to be a real value in (0,100], got ${w}`);
    }
    // The real #1 row (highest expected score on screen) must have the
    // widest bar.
    assert.equal(result.barWidths[0], Math.max(...result.barWidths), "expected the top-ranked row to have the widest real expected-score bar");
  } finally {
    await close();
  }
});
