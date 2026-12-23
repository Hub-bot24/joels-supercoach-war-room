#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveSeason } from "./lib/season.mjs";

import {
  buildIdentityIndex,
  normaliseIdentityName,
  resolveIdentity
} from "./lib/player-identity.mjs";

const ROOT = process.cwd();

const PLAYERS_FILE = path.join(ROOT, "players.json");

const SOURCE_URL =
  "https://www.nrlsupercoachstats.com/TeamPricesAndBEs.php";

const SEASON = resolveSeason();

const DPP_URL =
  `https://www.nrlsupercoachstats.com/dualposngrid.php?year=${SEASON}`;

// TeamPricesAndBEs.php's static HTML is only a small per-team highlights
// table (~18 rows, one per team) - confirmed by comparing to this source,
// which lists every player (581 rows) with a real structured table.
const PLAYERLIST_URL =
  "https://www.nrlsupercoachstats.com/playerlist.php";

// Full-league breakeven list (476 players, confirmed via index.php?player=
// link count). Its HTML is malformed (unbalanced <td>/<tr> nesting) so it
// can't be parsed as a normal table - each player is a
// name-link-then-breakeven-number pair in a flat repeating sequence.
const TEAM_BES_URL =
  "https://www.nrlsupercoachstats.com/TeamBEs.php";

// Per-player stats card (price, BE, season avg, minutes, 3/5-round avg,
// PPM) - the real source behind the site's own player profile pages.
// Confirmed via the page's inline JS: it loads this same URL on page load
// and injects the response directly. One request per player, not a bulk
// file, since that's how the site itself serves this data.
function avgStatsUrl(sourceName) {
  return `https://www.nrlsupercoachstats.com/updatedatatable${SEASON}.php?q=${encodeURIComponent(sourceName)}`;
}

const USER_AGENT =
  "Mozilla/5.0 (compatible; SuperCoachWarRoomBot/1.0)";

const FIXTURES_FILE = path.join(ROOT, "fixtures.json");
const CURRENT_ROUND_FILE = path.join(ROOT, "data/current_round.json");
const PRICE_UPDATE_STATE_FILE = path.join(ROOT, "data/price_update_state.json");

// The real nrlsupercoachstats.com/SuperCoach price recalculation lands once
// per round, once final scores are released: normally Monday around noon
// Sydney time, but if the round has a game played on the Monday itself, the
// scores for that round can't be finalised until the next day, so it lands
// Tuesday instead. This is real, user-confirmed domain knowledge about the
// source's own cadence, not something to guess at - fixtures.json already
// carries real kickoff times per round, so the target day/time is computed
// from that instead of a hardcoded date.
const SYDNEY_TZ = "Australia/Sydney";

async function readJson(file, fallback = {}) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, data) {
  await fs.writeFile(
    file,
    JSON.stringify(data, null, 2) + "\n"
  );
}

function stripTags(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Source rows are name is formatted "Surname, Given"; canonical identities
// expect "Given Surname". Shared by every source parser so there is one
// place that owns this conversion, not a copy per source.
function sourceNameToAppName(value) {
  const clean = stripTags(value);

  if (clean.includes(",")) {
    const [surname, given] = clean.split(",").map(part => part.trim()).filter(Boolean);
    if (surname && given) return `${given} ${surname}`;
  }

  return clean;
}

// Inverse of sourceNameToAppName, for querying per-player endpoints that
// expect the source's own "Surname, Given" format.
function appNameToSourceName(name) {
  const spaceIndex = name.indexOf(" ");

  if (spaceIndex === -1) return name;

  const given = name.slice(0, spaceIndex);
  const surname = name.slice(spaceIndex + 1);

  return `${surname}, ${given}`;
}

const DEBUG_DIR = path.join(ROOT, "debug");

// TEST ONLY: captures the raw source response so a parse failure (e.g. a
// source site changing its HTML) can be diagnosed from the workflow logs
// and artifact instead of guessing. Never read by app logic.
async function saveDebugSnapshot(label, response, text) {
  await fs.mkdir(DEBUG_DIR, { recursive: true });

  const snapshotPath = path.join(DEBUG_DIR, `${label}.html`);
  await fs.writeFile(snapshotPath, text);

  console.log(
    `[debug] ${label}: status=${response.status} ` +
    `bytes=${text.length} url=${response.url}`
  );
  console.log(
    `[debug] ${label} snippet: ${text.slice(0, 300).replace(/\s+/g, " ")}`
  );
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Real, observed failure mode (2026-12-22, see a live forced run of
// update-supercoach-data.yml): TeamPricesAndBEs.php and TeamBEs.php carry
// no ?year= support and no per-season URL variant (both confirmed via a
// live diagnostic - the query param is silently ignored, and
// TeamPricesAndBEs2026.php/TeamBEs2026.php both 404). Once the real NRL
// season's trading period ends, the source rolls these two pages' default
// content over to the NEXT season - its own <meta description> read
// "2027 Team Prices & BEs" while this app was still correctly tracking
// season 2026. That's the source's own real end-of-season behaviour, not
// a parse failure, so it gets its own named error instead of surfacing as
// "matched 0 canonical identities", which reads like a scraper bug.
class SourceSeasonRolloverError extends Error {
  constructor(message, detectedSeason) {
    super(message);
    this.name = "SourceSeasonRolloverError";
    this.detectedSeason = detectedSeason;
  }
}

function detectSourceSeasonRollover(html, expectedSeason) {
  const match = /<meta name="description" content="(\d{4}) /i.exec(html || "");
  if (!match) return null;
  const sourceSeason = Number(match[1]);
  if (!Number.isFinite(sourceSeason) || sourceSeason === expectedSeason) return null;
  return sourceSeason;
}

const FETCH_RETRY_DELAYS_MS = [2000, 5000, 10000];

async function fetchOnce(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT
    }
  });

  const text = await response.text();

  return { response, text };
}

// Retries transient network/server failures (timeouts, 5xx, connection
// resets) so a single flaky request doesn't fail the whole daily run.
// Does not retry 4xx - a bad URL or blocked request won't fix itself.
async function fetchText(url, debugLabel) {
  let lastError;

  for (let attempt = 0; attempt <= FETCH_RETRY_DELAYS_MS.length; attempt++) {
    let response;
    let text;

    try {
      ({ response, text } = await fetchOnce(url));
    } catch (err) {
      lastError = err;
      console.log(`[fetch] ${url} attempt ${attempt + 1} failed: ${err.message}`);
      if (attempt < FETCH_RETRY_DELAYS_MS.length) {
        await sleep(FETCH_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw lastError;
    }

    if (debugLabel) {
      await saveDebugSnapshot(debugLabel, response, text);
    }

    if (response.status >= 500 && attempt < FETCH_RETRY_DELAYS_MS.length) {
      console.log(`[fetch] ${url} attempt ${attempt + 1} got ${response.status}, retrying`);
      await sleep(FETCH_RETRY_DELAYS_MS[attempt]);
      continue;
    }

    if (!response.ok) {
      throw new Error(`${response.status} ${url}`);
    }

    return text;
  }

  throw lastError;
}

function parseRowsFromHtml(html) {
  const rows = [];

  const matches = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];

  for (const row of matches) {
    const text = row
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!text) continue;

    // Source formats real player rows as "Surname, Given $price ... BE",
    // so the name capture must include the comma or it silently truncates
    // to the surname alone (which then fails identity matching).
    const nameMatch = text.match(/^([A-Za-z .'-]+(?:,\s*[A-Za-z .'-]+)?)/);

    if (!nameMatch) continue;

    const name = sourceNameToAppName(nameMatch[1]);

    const { price, breakeven } = parsePriceBeText(text);

    if (price === null && breakeven === null) continue;

    rows.push({
      name,
      norm: normaliseIdentityName(name),
      price,
      breakeven
    });
  }

  return rows;
}

async function fetchDppPlayers() {
  const html = await fetchText(DPP_URL, "dpp-source");

  const players = {};
  const validPositions = new Set(["HOK", "FRF", "2RF", "HFB", "5/8", "CTW", "FLB"]);

  function addDppPlayer(rawName, positions) {
    const name = sourceNameToAppName(rawName);
    const cleanPositions = [...new Set(positions)].filter(pos => validPositions.has(pos));

    if (!name || cleanPositions.length < 2) return;

    players[normaliseIdentityName(name)] = {
      name,
      positions: cleanPositions
    };
  }

  const rows = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  let columnHeaders = [];

  for (const row of rows) {
    const ths = [...row.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)]
      .map(match => stripTags(match[1]))
      .filter(Boolean)
      .filter(value => validPositions.has(value));

    if (ths.length) {
      columnHeaders = ths;
      continue;
    }

    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
      .map(match => match[1]);

    if (cells.length < 2 || !columnHeaders.length) continue;

    const rowPosition = stripTags(cells[0]);

    if (!validPositions.has(rowPosition)) continue;

    for (let index = 1; index < cells.length; index++) {
      const columnPosition = columnHeaders[index - 1];

      if (!validPositions.has(columnPosition)) continue;
      if (columnPosition === rowPosition) continue;

      const names = [...cells[index].matchAll(/<div[^>]*>([\s\S]*?)<\/div>/gi)]
        .map(match => stripTags(match[1]))
        .filter(Boolean);

      for (const rawName of names) {
        addDppPlayer(rawName, [rowPosition, columnPosition]);
      }
    }
  }

  console.log(`DPP source players: ${Object.keys(players).length}`);

  return players;
}


function toNumber(value) {
  const match = String(value ?? "").replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function toMoney(value) {
  const match = String(value ?? "").match(/\$[\d,]+/);
  return match ? Number(match[0].replace(/[$,]/g, "")) : null;
}

function parsePriceBeText(value) {
  const text = String(value || "");

  let price = null;
  let breakeven = null;

  const money = text.match(/\$[\d,]+/);

  if (money) {
    price = Number(money[0].replace(/[$,]/g, ""));
  }

  const numbers = text
    .replace(/,/g, "")
    .match(/\d+(\.\d+)?/g);

  if (numbers?.length) {
    breakeven = Number(numbers[numbers.length - 1]);
  }

  return { price, breakeven };
}

async function fetchSourceRows() {
  console.log(`Fetching ${SOURCE_URL}`);

  const html = await fetchText(SOURCE_URL, "price-be-source");

  const rolloverSeason = detectSourceSeasonRollover(html, SEASON);
  if (rolloverSeason) {
    throw new SourceSeasonRolloverError(
      `${SOURCE_URL} is now showing ${rolloverSeason} data instead of ${SEASON} - the source has rolled over to next season (no ?year= or per-season URL variant exists for this page). Expected once this season's real trading period ends, not a parse failure.`,
      rolloverSeason
    );
  }

  const rows = parseRowsFromHtml(html);

  console.log(`Parsed ${rows.length} player rows`);

  return rows;
}
async function mergePlayers(sourceRows, dppPlayers, playerListRows, teamBEsRows) {
  const existing = await readJson(PLAYERS_FILE, { players: [] });
  const players = existing.players || [];
  const identityIndex = buildIdentityIndex(players);

  let updated = 0;
  let dppApplied = 0;
  let dppMatchedExisting = 0;
  let teamBEsUpdated = 0;
  let playerListUpdated = 0;
  let avgStatsUpdated = 0;

  const unmatched = [];
  const ambiguous = [];

  const avgStatsResults = await fetchAllPlayerAvgStats(players);
  const avgStatsByNorm = new Map(
    avgStatsResults.map(entry => [entry.norm, entry.stats])
  );

  for (const player of players) {
    const stats = avgStatsByNorm.get(normaliseIdentityName(player.name));

    if (!stats) continue;

    if (stats.avg !== null && stats.avg !== undefined) player.avg = stats.avg;
    if (stats.last3Avg !== null && stats.last3Avg !== undefined) {
      player.last3Avg = stats.last3Avg;
      player.threeRoundAvg = stats.last3Avg;
    }
    if (stats.last5Avg !== null && stats.last5Avg !== undefined) {
      player.last5Avg = stats.last5Avg;
      player.fiveRoundAvg = stats.last5Avg;
    }
    if (stats.minutes !== null && stats.minutes !== undefined) {
      player.minutes = stats.minutes;
      player.expectedMinutes = stats.minutes;
    }
    if (stats.ppm !== null && stats.ppm !== undefined) player.ppm = stats.ppm;

    player.enrichmentSources = {
      ...(player.enrichmentSources || {}),
      avgStats: {
        source: "nrlsupercoachstats-updatedatatable",
        updatedAt: new Date().toISOString()
      }
    };

    player.lastDataUpdate = new Date().toISOString();

    avgStatsUpdated++;
  }

  for (const dpp of Object.values(dppPlayers)) {
    const resolution = resolveIdentity(
      identityIndex,
      dpp.name
    );

    if (resolution.status === "unmatched") {
      unmatched.push({
        source: "dual-position",
        sourceName: dpp.name,
        reason: "No canonical identity"
      });

      continue;
    }

    if (resolution.status === "ambiguous") {
      ambiguous.push({
        source: "dual-position",
        sourceName: dpp.name,
        candidates: resolution.candidates.map(
          player => player.name
        )
      });

      continue;
    }

    const player = resolution.player;
    const nextPositions = [...new Set(dpp.positions)];

    player.dualPositions = nextPositions;
    player.positions = nextPositions;
    player.eligiblePositions = nextPositions;

    dppMatchedExisting++;

    if (nextPositions.length >= 2) {
      dppApplied++;
    }
  }

  for (const src of sourceRows) {
    if (!src.name) continue;

    const resolution = resolveIdentity(
      identityIndex,
      src.name
    );

    if (resolution.status === "unmatched") {
      unmatched.push({
        source: "price-breakeven",
        sourceName: src.name,
        reason:
          "Enrichment sources cannot create canonical players"
      });

      continue;
    }

    if (resolution.status === "ambiguous") {
      ambiguous.push({
        source: "price-breakeven",
        sourceName: src.name,
        candidates: resolution.candidates.map(
          player => player.name
        )
      });

      continue;
    }

    const player = resolution.player;

    if (src.price !== null) {
      player.price = src.price;
    }

    if (src.breakeven !== null) {
      player.breakeven = src.breakeven;
      player.breakevenStatus = "updated";
    }

    player.enrichmentSources = {
      ...(player.enrichmentSources || {}),
      priceAndBreakeven: {
        source:
          "nrlsupercoachstats-public",
        updatedAt:
          new Date().toISOString()
      }
    };

    player.lastDataUpdate =
      new Date().toISOString();

    updated++;
  }

  for (const entry of playerListRows) {
    if (!entry.name) continue;

    const resolution = resolveIdentity(identityIndex, entry.name);

    if (resolution.status === "unmatched") {
      unmatched.push({
        source: "player-list",
        sourceName: entry.name,
        reason: "Enrichment sources cannot create canonical players"
      });

      continue;
    }

    if (resolution.status === "ambiguous") {
      ambiguous.push({
        source: "player-list",
        sourceName: entry.name,
        candidates: resolution.candidates.map(player => player.name)
      });

      continue;
    }

    const player = resolution.player;

    player.price = entry.price;

    player.enrichmentSources = {
      ...(player.enrichmentSources || {}),
      price: {
        source: "nrlsupercoachstats-playerlist",
        updatedAt: new Date().toISOString()
      }
    };

    player.lastDataUpdate = new Date().toISOString();

    playerListUpdated++;
  }

  for (const entry of teamBEsRows) {
    if (!entry.name) continue;

    const resolution = resolveIdentity(identityIndex, entry.name);

    if (resolution.status === "unmatched") {
      unmatched.push({
        source: "team-bes",
        sourceName: entry.name,
        reason: "Enrichment sources cannot create canonical players"
      });

      continue;
    }

    if (resolution.status === "ambiguous") {
      ambiguous.push({
        source: "team-bes",
        sourceName: entry.name,
        candidates: resolution.candidates.map(player => player.name)
      });

      continue;
    }

    const player = resolution.player;

    player.breakeven = entry.breakeven;
    player.breakevenStatus = "updated";

    player.enrichmentSources = {
      ...(player.enrichmentSources || {}),
      breakeven: {
        source: "nrlsupercoachstats-teambes",
        updatedAt: new Date().toISOString()
      }
    };

    player.lastDataUpdate = new Date().toISOString();

    teamBEsUpdated++;
  }

  if (ambiguous.length > 0) {
    const details = ambiguous
      .map(item =>
        `${item.sourceName}: ${item.candidates.join(" | ")}`
      )
      .join("\n");

    throw new Error(
      "Ambiguous player identities detected:\n" +
      details
    );
  }

  if (
    Object.keys(dppPlayers).length > 0 &&
    dppMatchedExisting === 0
  ) {
    throw new Error(
      `DPP parser found ${
        Object.keys(dppPlayers).length
      } players, but matched 0 canonical identities.`
    );
  }

  if (
    Object.keys(dppPlayers).length > 0 &&
    dppApplied === 0
  ) {
    throw new Error(
      `DPP parser found ${
        Object.keys(dppPlayers).length
      } players, but applied 0 DPP updates.`
    );
  }

  if (sourceRows.length > 0 && updated === 0) {
    throw new Error(
      `Price/BE source returned ${sourceRows.length} rows, but matched 0 ` +
      "canonical identities. This almost always means the source's row " +
      "format changed (e.g. name formatting) - check the job log's " +
      "[debug] price-be-source lines before assuming this is a real " +
      "zero-update day."
    );
  }

  if (playerListRows.length > 0 && playerListUpdated === 0) {
    throw new Error(
      `Player-list source returned ${playerListRows.length} rows, but ` +
      "matched 0 canonical identities. Check the job log's " +
      "[debug] playerlist-source lines before assuming this is a real " +
      "zero-update day."
    );
  }

  if (teamBEsRows.length > 0 && teamBEsUpdated === 0) {
    throw new Error(
      `TeamBEs source returned ${teamBEsRows.length} rows, but matched 0 ` +
      "canonical identities. Check the job log's [debug] team-bes-source " +
      "lines before assuming this is a real zero-update day."
    );
  }

  if (players.length > 0 && avgStatsUpdated === 0) {
    throw new Error(
      `Per-player avg-stats endpoint returned usable data for 0 of ` +
      `${players.length} players. Check the job log's [avg-stats] lines ` +
      "before assuming this is a real zero-update day."
    );
  }

  existing.players = players;
  existing.updated = new Date().toISOString();
  existing.dataPipeline = {
    version: "v7-full-league-price-be-and-avg-stats",
    source: SOURCE_URL,
    rowsFound: sourceRows.length,
    playersUpdated: updated,
    playersAdded: 0,
    unmatchedEnrichmentRows: unmatched.length,
    ambiguousEnrichmentRows: ambiguous.length,
    dppSourcePlayers:
      Object.keys(dppPlayers).length,
    dppMatchedExisting,
    dppApplied,
    playerListSource: PLAYERLIST_URL,
    playerListRowsFound: playerListRows.length,
    playerListUpdated,
    teamBEsSource: TEAM_BES_URL,
    teamBEsRowsFound: teamBEsRows.length,
    teamBEsUpdated,
    avgStatsUpdated
  };

  await writeJson(PLAYERS_FILE, existing);

  console.log(`Players updated: ${updated}`);
  console.log("Players added: 0");
  console.log(
    `Unmatched enrichment rows: ${unmatched.length}`
  );
  // TEST ONLY: print exactly which rows failed to match, so a "why not
  // 100%" question can be answered with evidence instead of speculation.
  for (const item of unmatched) {
    console.log(`[unmatched] source=${item.source} name="${item.sourceName}"`);
  }
  console.log(
    `Ambiguous enrichment rows: ${ambiguous.length}`
  );
  console.log(
    `Player-list rows found: ${playerListRows.length}`
  );
  console.log(
    `Player-list players updated: ${playerListUpdated}`
  );
  console.log(
    `TeamBEs rows found: ${teamBEsRows.length}`
  );
  console.log(
    `TeamBEs players updated: ${teamBEsUpdated}`
  );
  console.log(
    `Avg-stats players updated: ${avgStatsUpdated}`
  );
  console.log(
    `DPP matched existing players: ${dppMatchedExisting}`
  );
  console.log(
    `DPP applied to existing players: ${dppApplied}`
  );
}
// playerlist.php is the actual full-league player table (confirmed: 581
// rows vs. TeamPricesAndBEs.php's ~18-row per-team highlights table).
// Header-driven, like the DPP parser, rather than the fragile
// regex-over-flattened-text approach - so column order changes don't
// silently break it.
function parsePlayerListRows(html) {
  const trBlocks = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];

  const headerRow = trBlocks.find(row => /<th/i.test(row));

  if (!headerRow) return [];

  const headers = [...headerRow.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)]
    .map(match => stripTags(match[1]));

  const nameIndex = headers.indexOf("Name");
  const priceIndex = headers.indexOf("Price");

  if (nameIndex === -1 || priceIndex === -1) return [];

  const rows = [];

  for (const row of trBlocks) {
    if (row === headerRow) continue;

    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
      .map(match => stripTags(match[1]));

    if (cells.length <= Math.max(nameIndex, priceIndex)) continue;

    const rawName = cells[nameIndex];
    const price = toNumber(cells[priceIndex]);

    if (!rawName || price === null) continue;

    const name = sourceNameToAppName(rawName);

    if (!name) continue;

    rows.push({
      name,
      norm: normaliseIdentityName(name),
      price
    });
  }

  return rows;
}

async function fetchPlayerListRows() {
  console.log(`Fetching ${PLAYERLIST_URL}`);

  const html = await fetchText(PLAYERLIST_URL, "playerlist-source");

  const rows = parsePlayerListRows(html);

  console.log(`Parsed ${rows.length} player-list rows`);

  return rows;
}

// TeamBEs.php's HTML is malformed (unbalanced <td>/<tr> nesting, confirmed
// by inspecting the raw source), so it can't be walked as a normal table.
// Each player is a flat, reliably repeating sequence instead: a name link
// immediately followed by its breakeven number. Match that sequence
// directly rather than trying to parse it as row/column structure.
function parseTeamBEsRows(html) {
  const rows = [];
  const pattern = /<a href="\.\/index\.php\?player=[^"]*"[^>]*>([^<]+)<\/a>[\s\S]{0,150}?>(\d+)<\/td>/g;

  let match;

  while ((match = pattern.exec(html)) !== null) {
    const name = sourceNameToAppName(match[1]);
    const breakeven = Number(match[2]);

    if (!name || Number.isNaN(breakeven)) continue;

    rows.push({
      name,
      norm: normaliseIdentityName(name),
      breakeven
    });
  }

  return rows;
}

async function fetchTeamBEsRows() {
  console.log(`Fetching ${TEAM_BES_URL}`);

  const html = await fetchText(TEAM_BES_URL, "team-bes-source");

  const rolloverSeason = detectSourceSeasonRollover(html, SEASON);
  if (rolloverSeason) {
    throw new SourceSeasonRolloverError(
      `${TEAM_BES_URL} is now showing ${rolloverSeason} data instead of ${SEASON} - the source has rolled over to next season (no ?year= or per-season URL variant exists for this page). Expected once this season's real trading period ends, not a parse failure.`,
      rolloverSeason
    );
  }

  const rows = parseTeamBEsRows(html);

  console.log(`Parsed ${rows.length} team-BEs rows`);

  return rows;
}

// Parses the per-player stats card: a table of <h2> column headers
// (Price, ~BE, Pts, Mins, 3/5Rd, PPM, $/Pt) followed by one data row.
// Header-driven so column reordering doesn't silently break it.
//
// Headers and cells are read from the one table that holds the "Pts"
// header, not the whole page: since 2026-09 the source page also carries a
// separate Team/Posn/Other Year Profiles table with its own <h2> headers,
// plus a trailing blank header+cell pair in the stats table itself. Reading
// page-wide mixed those extra headers in and failed every player. Blank
// headers are kept (not filtered) so they stay index-aligned with their
// blank cells.
function parseAvgStatsHtml(html) {
  const innermostTables = [...String(html || "").matchAll(/<table\b[^>]*>((?:(?!<table\b)[\s\S])*?)<\/table>/gi)]
    .map(match => match[1]);

  const statsTable = innermostTables.find(table => /<h2>\s*Pts\s*<\/h2>/i.test(table));

  if (!statsTable) return null;

  const headers = [...statsTable.matchAll(/<h2>([^<]*)<\/h2>/gi)]
    .map(match => match[1].trim());

  const cells = [...statsTable.matchAll(/<td[^>]*font-size:1\.6em;"[^>]*>([\s\S]*?)<\/td>/gi)]
    .map(match => stripTags(match[1]));

  if (!headers.length || !cells.length) return null;

  // headers and cells are matched by two independent regex passes over the
  // same HTML, then paired up purely by array index below (cells[ptsIndex]
  // etc). If the page ever has a different number of data cells than
  // headers - a formatting quirk, an extra/missing column for one player -
  // every index after the mismatch silently points at the wrong column
  // instead of the one its header name says it should. Rather than guess
  // at a corrupted alignment, refuse to report any stat for this player and
  // say why, so a real page-layout change surfaces as a loud, visible gap
  // instead of silently-wrong numbers (e.g. a "5 Rd Avg" that's actually
  // some other column's value).
  if (headers.length !== cells.length) {
    console.warn(
      `[update-players] avgStats header/cell count mismatch (${headers.length} headers, ${cells.length} cells) - ` +
      `skipping this player's avg stats rather than risk misaligned columns. Headers: ${headers.join(", ")}`
    );
    return null;
  }

  const ptsIndex = headers.indexOf("Pts");
  const minsIndex = headers.indexOf("Mins");
  const roundsIndex = headers.indexOf("3/5Rd");
  const ppmIndex = headers.indexOf("PPM");

  const result = {};

  if (ptsIndex !== -1) result.avg = toNumber(cells[ptsIndex]);
  if (minsIndex !== -1) result.minutes = toNumber(cells[minsIndex]);
  if (ppmIndex !== -1) result.ppm = toNumber(cells[ppmIndex]);

  if (roundsIndex !== -1 && cells[roundsIndex]?.includes("/")) {
    const [last3, last5] = cells[roundsIndex].split("/").map(part => toNumber(part));
    result.last3Avg = last3;
    result.last5Avg = last5;
  }

  return result;
}

async function fetchPlayerAvgStats(sourceName) {
  const url = avgStatsUrl(sourceName);
  const html = await fetchText(url, null);
  return parseAvgStatsHtml(html);
}

// One request per canonical player - this endpoint is per-player, not a
// bulk file (confirmed: the site's own player pages load it the same way).
// Runs sequentially with a small delay to stay a reasonable citizen of a
// free community site, not a bulk scrape hammering it in parallel.
async function fetchAllPlayerAvgStats(players) {
  const results = [];
  let failures = 0;

  for (const player of players) {
    if (!player.name) continue;

    const sourceName = appNameToSourceName(player.name);

    try {
      const stats = await fetchPlayerAvgStats(sourceName);

      if (stats) {
        results.push({ norm: normaliseIdentityName(player.name), name: player.name, stats });
      }
    } catch (err) {
      failures++;
      console.log(`[avg-stats] ${player.name} failed: ${err.message}`);
    }

    await sleep(150);
  }

  console.log(`[avg-stats] fetched ${results.length}/${players.length} players (${failures} failures)`);

  return results;
}

// How far a given IANA time zone is ahead of/behind UTC (in minutes) at a
// specific instant - computed live via Intl so daylight saving is handled
// automatically instead of a hardcoded offset that would drift wrong twice
// a year.
function getTimeZoneOffsetMinutes(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  })
    .formatToParts(date)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});

  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );

  return (asUtc - date.getTime()) / 60000;
}

// Interprets a naive wall-clock datetime string (no zone attached, e.g.
// "2026-08-03T12:00:00") as if it were local time in `timeZone`, returning
// the real UTC instant. Standard two-pass technique: guess it's UTC, then
// correct by that zone's actual offset at the guessed instant.
function zonedWallTimeToUtc(isoLocal, timeZone) {
  const guess = new Date(`${isoLocal}Z`);
  const offsetMin = getTimeZoneOffsetMinutes(guess, timeZone);
  return new Date(guess.getTime() - offsetMin * 60000);
}

// fixtures.json's kickoffLocal is already the venue's own wall-clock time,
// so its date portion IS the local calendar day - no zone conversion needed
// to find which weekday a game falls on.
function localWeekdayOf(isoLocal) {
  const [datePart] = String(isoLocal).split("T");
  return new Date(`${datePart}T00:00:00Z`).getUTCDay(); // 0=Sun .. 6=Sat
}

// Works out when the real SuperCoach site is expected to post new prices
// for a given completed round: the next Monday noon (Sydney time) after the
// round's last game, unless the round itself has a Monday-night game - final
// scores for that round can't be released until the next day, so the site
// pushes it to Tuesday noon instead.
function computeNextPriceUpdateTarget(fixtures, round) {
  const roundFixtures = fixtures.filter(
    f => Number(f.round) === Number(round) && f.kickoffLocal
  );
  if (!roundFixtures.length) return null;

  let latestDatePart = null;
  let hasMondayGame = false;
  for (const f of roundFixtures) {
    const [datePart] = String(f.kickoffLocal).split("T");
    if (!latestDatePart || datePart > latestDatePart) latestDatePart = datePart;
    if (localWeekdayOf(f.kickoffLocal) === 1) hasMondayGame = true;
  }

  const targetWeekdayNum = hasMondayGame ? 2 : 1; // Tuesday : Monday
  const cursor = new Date(`${latestDatePart}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor.getUTCDay() !== targetWeekdayNum) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const targetDatePart = cursor.toISOString().slice(0, 10);
  return {
    targetUtc: zonedWallTimeToUtc(`${targetDatePart}T12:00:00`, SYDNEY_TZ),
    targetWeekdayLabel: hasMondayGame ? "Tuesday" : "Monday",
    hasMondayGame,
    round
  };
}

// Decides whether this run should actually scrape prices, or skip until the
// real source's next expected update window. Local file reads only (no
// network) so the workflow can be scheduled often without hammering the
// source site - most firings will just check and skip.
async function shouldFetchPricesNow(now = new Date(), files = {}) {
  const {
    currentRoundFile = CURRENT_ROUND_FILE,
    fixturesFile = FIXTURES_FILE,
    stateFile = PRICE_UPDATE_STATE_FILE,
    season = SEASON
  } = files;

  const currentRoundMeta = await readJson(currentRoundFile, {});
  const round = currentRoundMeta.detectedRound ?? currentRoundMeta.round;

  if (!round) {
    console.log("[update-players] No detected round yet - proceeding (nothing to gate against).");
    return { proceed: true, round: null };
  }

  const fixturesRaw = await readJson(fixturesFile, []);
  const fixtures = Array.isArray(fixturesRaw)
    ? fixturesRaw
    : fixturesRaw.fixtures || fixturesRaw.matches || [];

  const target = computeNextPriceUpdateTarget(fixtures, round);
  if (!target) {
    console.log(`[update-players] No fixtures found for round ${round} - proceeding (nothing to gate against).`);
    return { proceed: true, round };
  }

  const state = await readJson(stateFile, {});
  // Round numbers repeat every season - only a round priced in this same
  // season counts, or last season's final round would block this one's.
  if (state.lastPricedRound === round && state.season === season) {
    console.log(`[update-players] Prices already fetched for round ${round} - skipping until round ${round + 1} completes.`);
    return { proceed: false, round };
  }

  if (now < target.targetUtc) {
    console.log(
      `[update-players] Round ${round}'s real price update isn't expected until ` +
      `${target.targetWeekdayLabel} ${target.targetUtc.toISOString()} ` +
      `(round has a Monday game: ${target.hasMondayGame}) - skipping until then.`
    );
    return { proceed: false, round };
  }

  console.log(`[update-players] Past round ${round}'s expected ${target.targetWeekdayLabel} price-update window - fetching now.`);
  return { proceed: true, round };
}

// Exposes whether this run actually fetched prices as a GitHub Actions step
// output (when running in CI), so the workflow can skip its downstream
// history/matchup-building and commit steps on the many runs that just
// check-and-skip, instead of generating redundant snapshots every firing.
async function reportProceeded(proceeded) {
  if (!process.env.GITHUB_OUTPUT) return;
  await fs.appendFile(process.env.GITHUB_OUTPUT, `proceeded=${proceeded}\n`);
}

async function main() {
  const forced = process.env.FORCE_PRICE_UPDATE === "true";
  const gate = forced
    ? { proceed: true, round: (await readJson(CURRENT_ROUND_FILE, {})).detectedRound ?? null }
    : await shouldFetchPricesNow();

  if (!gate.proceed) {
    console.log("Node player updater skipped this run - not yet the expected price-update window.");
    await reportProceeded(false);
    return;
  }

  let rows, dppPlayers, playerListRows, teamBEsRows;
  try {
    rows = await fetchSourceRows();
    dppPlayers = await fetchDppPlayers();
    playerListRows = await fetchPlayerListRows();
    teamBEsRows = await fetchTeamBEsRows();
  } catch (err) {
    if (err instanceof SourceSeasonRolloverError) {
      console.log(`Node player updater skipped this run - ${err.message}`);
      await reportProceeded(false);
      return;
    }
    throw err;
  }

  if (!rows.length) {
    throw new Error("No usable player rows found");
  }

  await mergePlayers(rows, dppPlayers, playerListRows, teamBEsRows);

  if (gate.round != null) {
    await writeJson(PRICE_UPDATE_STATE_FILE, {
      season: SEASON,
      lastPricedRound: gate.round,
      updatedAt: new Date().toISOString()
    });
  }

  await reportProceeded(true);
  console.log("Node player updater complete");
}

export {
  parseAvgStatsHtml,
  computeNextPriceUpdateTarget,
  shouldFetchPricesNow,
  appNameToSourceName,
  detectSourceSeasonRollover,
  SourceSeasonRolloverError
};

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}