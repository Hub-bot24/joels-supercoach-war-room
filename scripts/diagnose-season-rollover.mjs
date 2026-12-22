#!/usr/bin/env node
/*
  TEST ONLY - temporary diagnostic, not part of the real pipeline.

  Real problem found via a live forced run of update-supercoach-data.yml
  on 2026-12-22: TeamPricesAndBEs.php and TeamBEs.php (fetched with no
  year parameter) returned near-empty parses (1 row / 0 rows), while
  dualposngrid.php?year=2026 and updatedatatable2026.php?q=... (both
  real, season-pinned URLs) returned full real data. TeamPricesAndBEs.php's
  own <meta description> now reads "2027 Team Prices & BEs" - the source
  site appears to have rolled its default season-less pages over to next
  season already, while this app is still correctly tracking season 2026
  (real calendar year, not expired).

  This script does NOT guess at a fix. It tries several real candidate
  URL patterns against the live source and reports real HTTP status +
  a content snippet for each, so the real fix can be chosen from
  evidence - per this repo's own "source contract first" rule - rather
  than assumed. Deleted once its answer is captured; never part of the
  committed pipeline.
*/

const candidates = [
  "https://www.nrlsupercoachstats.com/TeamPricesAndBEs.php",
  "https://www.nrlsupercoachstats.com/TeamPricesAndBEs.php?year=2026",
  "https://www.nrlsupercoachstats.com/TeamPricesAndBEs2026.php",
  "https://www.nrlsupercoachstats.com/TeamBEs.php",
  "https://www.nrlsupercoachstats.com/TeamBEs.php?year=2026",
  "https://www.nrlsupercoachstats.com/TeamBEs2026.php",
  "https://www.nrlsupercoachstats.com/playerlist.php",
  "https://www.nrlsupercoachstats.com/playerlist.php?year=2026"
];

const USER_AGENT = "Mozilla/5.0 (compatible; SuperCoachWarRoomBot/1.0)";

function extractDescription(html) {
  const m = /<meta name="description" content="([^"]*)"/i.exec(html || "");
  return m ? m[1].slice(0, 140) : "(no description meta found)";
}

function countPlayerRows(html) {
  // Rough real-data signal: both real pages this session has confirmed
  // link to index.php?player=NAME for every real player row.
  const matches = (html || "").match(/index\.php\?player=/g);
  return matches ? matches.length : 0;
}

async function main() {
  for (const url of candidates) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      const html = await res.text();
      console.log(
        `URL: ${url}\n` +
        `  status: ${res.status}\n` +
        `  bytes: ${html.length}\n` +
        `  description: ${extractDescription(html)}\n` +
        `  player-link rows: ${countPlayerRows(html)}\n`
      );
    } catch (err) {
      console.log(`URL: ${url}\n  ERROR: ${err.message}\n`);
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
