import test from "node:test";
import assert from "node:assert/strict";

import {
  detectSourceSeasonRollover,
  SourceSeasonRolloverError
} from "../../scripts/update-players.mjs";

// Real failure mode, found via a live forced run of update-supercoach-data.yml
// on 2026-12-22: TeamPricesAndBEs.php and TeamBEs.php carry no ?year=
// support and no per-season URL variant (confirmed via a live diagnostic -
// the query param is silently ignored, and a per-season URL guess 404s).
// Once a real NRL season's trading period ends, the source rolls these two
// pages' default content over to the NEXT season - this is the source's
// own real end-of-season behaviour, not a parse failure, so it needs its
// own detection rather than surfacing as "matched 0 canonical identities".

test("detectSourceSeasonRollover recognises the real observed rollover HTML", () => {
  const html =
    '<html><head><meta name="description" content="2027 Team Prices & BEs, ' +
    'NRL Supercoach Statistics, Scores, Averages, Minutes and PPMs."></head></html>';

  const detected = detectSourceSeasonRollover(html, 2026);
  assert.equal(detected, 2027);
});

test("detectSourceSeasonRollover returns null when the source season matches - no false positive", () => {
  const html =
    '<html><head><meta name="description" content="2026 Team Prices & BEs, ' +
    'NRL Supercoach Statistics, Scores, Averages, Minutes and PPMs."></head></html>';

  assert.equal(detectSourceSeasonRollover(html, 2026), null);
});

test("detectSourceSeasonRollover returns null (never throws) when the page has no description meta", () => {
  const html = "<html><head><title>Some other page</title></head></html>";
  assert.equal(detectSourceSeasonRollover(html, 2026), null);
});

test("detectSourceSeasonRollover returns null on empty/missing HTML rather than crashing", () => {
  assert.equal(detectSourceSeasonRollover("", 2026), null);
  assert.equal(detectSourceSeasonRollover(null, 2026), null);
  assert.equal(detectSourceSeasonRollover(undefined, 2026), null);
});

test("detectSourceSeasonRollover works for the real TeamBEs.php description format too", () => {
  const html =
    '<html><head><meta name="description" content="2027 Team BEs, ' +
    'NRL Supercoach Statistics, Scores, Averages, Minutes and PPMs. ' +
    'Sort and filter lists based on player name, position or round."></head></html>';

  assert.equal(detectSourceSeasonRollover(html, 2026), 2027);
});

test("SourceSeasonRolloverError carries the real detected season for the caller to log", () => {
  const err = new SourceSeasonRolloverError("rolled over", 2027);
  assert.equal(err.name, "SourceSeasonRolloverError");
  assert.equal(err.detectedSeason, 2027);
  assert.ok(err instanceof Error);
});
