import assert from "node:assert/strict";
import test from "node:test";

import { openApp } from "./helpers.mjs";

// The C/VC star/VC badge on My Team's field cards carries its real
// reasoning (expected/floor/ceiling/confidence, loophole cover) only in a
// hover title attribute, which a touch screen can't trigger. This checks
// that opening the real Captain's own player card surfaces that exact,
// already-computed captainVicePicks() verdict as real tap-visible text -
// not a recomputed or invented summary - and that a non-captain player's
// card shows none of it.
test("player card surfaces the real Captain pick reasoning; a non-pick player's card shows none", async () => {
  const { page, pageErrors, close } = await openApp();

  try {
    const result = await page.evaluate(() => {
      const state = teamRenderState();
      const picks = captainVicePicks(state);
      const nonPick = state.fieldSlots.find(f => f.name !== picks.captain?.name && f.name !== picks.vice?.name);
      return {
        captainName: picks.captain?.name || null,
        captainTooltip: picks.captain?.tooltip || "",
        nonPickName: nonPick?.name || null
      };
    });
    assert.ok(result.captainName, "expected a real captain pick to exist");

    await page.evaluate(name => window.openPlayerCard(name), result.captainName);
    const overlay = page.locator("#wrPlayerCardOverlay");
    await assert.doesNotReject(overlay.waitFor({ state: "visible", timeout: 15000 }));
    const captainCardText = await overlay.innerText();
    assert.match(captainCardText, /Your Captain pick/);
    assert.ok(
      captainCardText.includes(result.captainTooltip),
      `expected the card to include the real captainVicePicks tooltip verbatim, got card text: ${captainCardText}`
    );

    if (result.nonPickName) {
      await page.evaluate(() => window.closePlayerCard());
      await page.evaluate(name => window.openPlayerCard(name), result.nonPickName);
      const overlay2 = page.locator("#wrPlayerCardOverlay");
      await assert.doesNotReject(overlay2.waitFor({ state: "visible", timeout: 15000 }));
      const nonPickCardText = await overlay2.innerText();
      assert.doesNotMatch(nonPickCardText, /Your Captain pick|Your Vice-Captain pick/);
    }

    assert.deepEqual(pageErrors, [], `expected zero uncaught JS exceptions, got: ${pageErrors.join(" | ")}`);
  } finally {
    await close();
  }
});
