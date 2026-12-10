// Builds the Scholar Jabbi paper library from OpenAlex (CC0 data).
// Runs in GitHub Actions. The API key comes from the OPENALEX_API_KEY secret
// and is never written to any output file.
//
// Usage: node scripts/build-library.mjs <output-folder>

import fs from "node:fs/promises";
import path from "node:path";

const KEY = process.env.OPENALEX_API_KEY;
if (!KEY) {
  console.error("Missing OPENALEX_API_KEY secret.");
  process.exit(1);
}

const OUT = process.argv[2] || "library";
const profiles = JSON.parse(await fs.readFile(new URL("./profiles.json", import.meta.url), "utf8"));
await fs.mkdir(OUT, { recursive: true });

// Pages per subject: most cited first, then the newest papers.
const PLAN = [["cited_by_count:desc", 4], ["publication_date:desc", 2]];
const PER_PAGE = 200;
// A search costs $0.001. New accounts may spend up to $0.10 every 5 minutes,
// so one request every 3.2 seconds stays under that pace.
const PAUSE_MS = Number(process.env.PAUSE_MS || 3200);

const PUBLISHERS = { P4310320990: "e", P4310319965: "s", P4310319808: "i", P4310320547: "t" };
const SELECT = [
  "id", "doi", "display_name", "publication_year", "cited_by_count", "authorships",
  "primary_location", "best_oa_location", "open_access", "citation_normalized_percentile",
  "language", "ids",
].join(",");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let spent = 0;
let calls = 0;

async function getWorks(params) {
  const url = "https://api.openalex.org/works?" + new URLSearchParams({ ...params, select: SELECT, api_key: KEY });
  for (let attempt = 1; attempt <= 6; attempt++) {
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      await sleep(10000 * attempt);
      continue;
    }
    if (res.status === 429) {
      console.log("  rate limited, waiting");
      await sleep(60000 * attempt);
      continue;
    }
    if (!res.ok) {
      if (res.status >= 500 && attempt < 4) { await sleep(10000 * attempt); continue; }
      throw new Error("HTTP " + res.status);
    }
    const json = await res.json();
    calls++;
    spent += Number(json.meta && json.meta.cost_usd) || 0;
    return json;
  }
  throw new Error("gave up after repeated rate limits");
}

const clean = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");
const https = (u) => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : "");

function toRecord(w) {
  const title = clean(w.display_name);
  if (!title) return null;
  const prim = w.primary_location || {};
  const src = prim.source || {};
  const best = w.best_oa_location || {};
  const cp = w.citation_normalized_percentile || {};
  const names = (w.authorships || []).map((a) => clean(a.author && a.author.display_name)).filter(Boolean);
  const lineage = src.host_organization_lineage || [];
  let pub = "";
  for (const id of lineage) {
    const short = String(id).split("/").pop();
    if (PUBLISHERS[short]) { pub = PUBLISHERS[short]; break; }
  }
  let flags = 0;
  if (cp.is_in_top_1_percent) flags |= 1;
  if (cp.is_in_top_10_percent) flags |= 2;
  if (src.is_in_doaj) flags |= 4;
  if (src.is_core) flags |= 8;
  if (w.ids && w.ids.pmid) flags |= 16;
  return {
    i: String(w.id || "").split("/").pop(),
    t: title,
    a: names.slice(0, 5),
    m: Math.max(0, names.length - 5),
    v: clean(src.display_name),
    y: w.publication_year || 0,
    c: w.cited_by_count || 0,
    d: String(w.doi || "").replace("https://doi.org/", ""),
    p: https(best.pdf_url),
    u: https(best.landing_page_url) || https(w.open_access && w.open_access.oa_url),
    o: (w.open_access && w.open_access.oa_status) || "",
    l: best.license || "",
    g: w.language || "",
    f: flags,
    h: pub,
  };
}

const index = { built: new Date().toISOString(), profiles: {} };
const keys = Object.keys(profiles);
let total = 0;

for (const [n, key] of keys.entries()) {
  const [fields, q] = profiles[key];
  const filter = [
    "open_access.is_oa:true",
    "type:article|review",
    "citation_normalized_percentile.is_in_top_10_percent:true",
  ];
  if (fields) filter.push("primary_topic.field.id:" + fields.split(",").map((f) => "fields/" + f.trim()).join("|"));
  const seen = new Map();
  let available = 0;
  let ok = true;
  try {
    for (const [sort, pages] of PLAN) {
      for (let page = 1; page <= pages; page++) {
        const json = await getWorks({ search: q, filter: filter.join(","), sort, per_page: String(PER_PAGE), page: String(page) });
        if (sort === PLAN[0][0] && page === 1) available = (json.meta && json.meta.count) || 0;
        for (const w of json.results || []) {
          const r = toRecord(w);
          if (r && !seen.has(r.i)) seen.set(r.i, r);
        }
        await sleep(PAUSE_MS);
        if ((json.results || []).length < PER_PAGE) break;
      }
    }
  } catch (e) {
    ok = false;
    console.log(`${key}: ${e.message}`);
  }
  if (seen.size > 0) {
    const records = [...seen.values()].sort((a, b) => b.c - a.c);
    await fs.writeFile(path.join(OUT, key + ".json"), JSON.stringify({ k: key, built: index.built, total: available, r: records }));
    index.profiles[key] = { n: records.length, total: available };
    total += records.length;
  } else {
    // Keep yesterday's file if today's fetch failed.
    try {
      const old = JSON.parse(await fs.readFile(path.join(OUT, key + ".json"), "utf8"));
      index.profiles[key] = { n: old.r.length, total: old.total, stale: true };
      total += old.r.length;
    } catch {}
  }
  console.log(`[${n + 1}/${keys.length}] ${key}: ${seen.size} papers${ok ? "" : " (incomplete)"}`);
}

index.papers = total;
index.calls = calls;
index.cost_usd = Number(spent.toFixed(4));
await fs.writeFile(path.join(OUT, "index.json"), JSON.stringify(index));
console.log(`Done: ${total} papers, ${calls} calls, $${index.cost_usd}`);
