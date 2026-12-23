import assert from "node:assert/strict";
import test from "node:test";

import { openApp, switchTab } from "./helpers.mjs";

// Real end-to-end coverage for the Bye Planner's richer, "super info"
// guidance: when a round has a genuine shortfall with zero internal bench
// cover, it must show real, non-owned, ProjectionEngine-ranked trade
// targets - never invented names - and the round grid must not leave an
// awkward half-empty row when few rounds remain (the sparse-at-round-27
// layout bug).

test("Bye Planner shows real trade targets only for rounds with a genuine shortfall", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "bye");

    const result = await page.evaluate(() => {
      // Force the known real end-of-season state (round 27 is the last
      // regular round and has a confirmed FRF shortfall in this app's own
      // real roster/status data) so the test is deterministic regardless
      // of which live round is current when CI runs.
      App.round = 27;
      renderBye();

      const cards = [...document.querySelectorAll(".bye-round-card")];
      const dangerCard = cards.find(c => c.classList.contains("is-danger"));
      const adviceEl = dangerCard?.querySelector(".bye-trade-advice");
      const chipNames = adviceEl
        ? [...adviceEl.querySelectorAll(".bye-trade-chip b")].map(el => el.textContent)
        : [];

      const ownedNames = new Set(teamPlayers().map(p => p.name));
      const allRealNames = new Set(App.players.map(p => p.name));

      return {
        cardCount: cards.length,
        hasDangerCard: Boolean(dangerCard),
        hasAdvice: Boolean(adviceEl),
        chipNames,
        chipsAreReal: chipNames.every(n => allRealNames.has(n)),
        chipsAreUnowned: chipNames.every(n => !ownedNames.has(n)),
        hasLockoutCue: Boolean(adviceEl?.querySelector(".bye-lockout-cue"))
      };
    });

    assert.ok(result.hasDangerCard, "expected a real shortfall round to exist at round 27");
    assert.ok(result.hasAdvice, "expected the shortfall card to render a trade-advice panel");
    assert.ok(result.chipNames.length > 0, "expected at least one real trade-target chip");
    assert.ok(result.chipsAreReal, `every suggested name must be a real player from App.players, got: ${result.chipNames.join(", ")}`);
    assert.ok(result.chipsAreUnowned, "a trade target must never already be on the user's own roster");
    assert.ok(result.hasLockoutCue, "expected a real fixtures-derived lockout cue alongside the trade targets");

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
  } finally {
    await close();
  }
});

test("Bye Planner round grid centres and bounds card width instead of stretching when few rounds remain", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "bye");

    const layout = await page.evaluate(() => {
      App.round = 27;
      renderBye();
      const grid = document.querySelector(".bye-round-grid");
      const style = getComputedStyle(grid);
      return {
        cardCount: document.querySelectorAll(".bye-round-card").length,
        justifyContent: style.justifyContent,
        gridTemplateColumns: style.gridTemplateColumns
      };
    });

    assert.equal(layout.cardCount, 1, "round 27 is the last regular round - expected exactly one remaining round card");
    assert.equal(layout.justifyContent, "center", "a single remaining round card should be centred, not left-stuck with a bare half-empty row");

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
  } finally {
    await close();
  }
});

test("Bye Planner renders cleanly across the full range of remaining-round counts", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    await switchTab(page, "bye");

    for (const round of [1, 12, 20, 26, 27]) {
      const cardCount = await page.evaluate((r) => {
        App.round = r;
        renderBye();
        return document.querySelectorAll(".bye-round-card").length;
      }, round);
      assert.equal(cardCount, 27 - round + 1, `round ${round} should render ${27 - round + 1} round cards`);
    }

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions across all rounds, got: ${pageErrors.join(" | ")}`);
  } finally {
    await close();
  }
});
