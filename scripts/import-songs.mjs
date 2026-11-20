// Import PCO Services song library → B1 /content/songs
// Writes data/song-mapping.json (pcoSongId → b1SongId) for import-plans.mjs.
//
//   node scripts/import-songs.mjs           # DRY RUN — shows count + sample
//   node scripts/import-songs.mjs --apply   # Create songs in B1

import fs from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dir = dirname(fileURLToPath(import.meta.url));
const envText = fs.readFileSync(join(__dir, "../.env.local"), "utf8");
const env = {};
for (const line of envText.split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].trim();
}

const PCO_BASE = env.PCO_API_BASE || "https://api.planningcenteronline.com";
const B1_BASE = env.B1_API_BASE || "https://api.churchapps.org";
const PCO_AUTH = "Basic " + Buffer.from(`${env.PCO_APP_ID}:${env.PCO_SECRET}`).toString("base64");
const B1_CONTENT_KEY = env.B1_CONTENT_KEY;
const CHURCH_ID = env.CHURCH_ID; // this church's B1 churchId — set it in .env.local
if (!CHURCH_ID) {
  console.error("❌  CHURCH_ID not set in .env.local.");
  process.exit(1);
}
const APPLY = process.argv.includes("--apply");

async function pco(path) {
  const res = await fetch(PCO_BASE + path, { headers: { Authorization: PCO_AUTH } });
  if (res.status === 429) {
    const wait = (Number(res.headers.get("retry-after")) || 20) * 1000;
    console.log(`  Rate limited — waiting ${wait / 1000}s...`);
    await new Promise((r) => setTimeout(r, wait));
    return pco(path);
  }
  if (!res.ok) throw new Error(`PCO ${path} -> ${res.status}`);
  return res.json();
}

async function pcoAll(path) {
  const out = [];
  let url = path;
  while (url) {
    const page = await pco(url);
    out.push(...page.data);
    url = page.links?.next ? page.links.next.replace(PCO_BASE, "") : null;
    if (out.length % 200 === 0 && out.length > 0) process.stdout.write(`  Fetched ${out.length}...\r`);
  }
  return out;
}

// B1 content endpoints expect an array body and return an array
async function b1ContentGet(path) {
  const res = await fetch(B1_BASE + path, {
    headers: { Authorization: `Bearer ${B1_CONTENT_KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 GET ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function b1ContentPost(path, body) {
  const res = await fetch(B1_BASE + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${B1_CONTENT_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify([body]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 POST ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text);
  // Response is an array; return the first element
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

const dataDir = join(__dir, "../data");
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

console.log(APPLY ? "\nAPPLY MODE — creating songs in B1\n" : "\nDRY RUN — no changes (use --apply to import)\n");

// Load or init song mapping (idempotent — survives restarts)
const mappingPath = join(dataDir, "song-mapping.json");
const mapping = fs.existsSync(mappingPath) ? JSON.parse(fs.readFileSync(mappingPath, "utf8")) : {};
const alreadyMapped = Object.keys(mapping).length;
if (alreadyMapped > 0) console.log(`Resuming: ${alreadyMapped} songs already mapped\n`);

// Fetch existing B1 songs for dedup by title
console.log("Checking existing B1 songs...");
const existingB1 = await b1ContentGet(`/content/songs?churchId=${CHURCH_ID}`);
const existingByTitle = {};
if (Array.isArray(existingB1)) {
  for (const s of existingB1) {
    if (s.title) existingByTitle[s.title.toLowerCase().trim()] = s.id;
  }
}
console.log(`  ${Object.keys(existingByTitle).length} songs already in B1`);

// Fetch all PCO songs
console.log("\nFetching PCO song library...");
const songs = await pcoAll("/services/v2/songs?per_page=100");
console.log(`\nTotal: ${songs.length} songs from PCO\n`);

// Show sample
console.log("Sample songs:");
for (const s of songs.slice(0, 8)) {
  const a = s.attributes;
  console.log(`  [${s.id}] "${a.title}" — ${a.author || "(unknown)"} ${a.ccli_number ? `CCLI#${a.ccli_number}` : ""}`);
}

if (!APPLY) {
  const newCount = songs.filter(
    (s) => !mapping[s.id] && !existingByTitle[s.attributes.title?.toLowerCase().trim()]
  ).length;
  console.log(`\n✅ Dry run: ${songs.length} songs in PCO, ~${newCount} would be created in B1.`);
  console.log("   Run with --apply to import.");
  process.exit(0);
}

// Import to B1
console.log("\nImporting songs to B1...");
let created = 0, skipped = 0, failed = 0;

for (const song of songs) {
  const a = song.attributes;
  const titleKey = a.title?.toLowerCase().trim();

  if (mapping[song.id]) { skipped++; continue; }

  const existingId = existingByTitle[titleKey];
  if (existingId) {
    mapping[song.id] = existingId;
    skipped++;
    continue;
  }

  try {
    const b1Song = await b1ContentPost("/content/songs", {
      churchId: CHURCH_ID,
      title: a.title,
      artist: a.author || "",
      ccliNumber: a.ccli_number ? String(a.ccli_number) : "",
      copyright: a.copyright || "",
      notes: [a.themes, a.notes].filter(Boolean).join(" | ") || "",
    });
    if (!b1Song?.id) throw new Error(`No id in response: ${JSON.stringify(b1Song)}`);
    mapping[song.id] = b1Song.id;
    existingByTitle[titleKey] = b1Song.id;
    created++;
    if (created % 50 === 0) {
      fs.writeFileSync(mappingPath, JSON.stringify(mapping, null, 2));
      console.log(`  ${created} created, ${skipped} skipped, ${failed} failed...`);
    }
  } catch (err) {
    console.error(`  FAILED [${song.id}] "${a.title}": ${err.message}`);
    failed++;
  }
}

fs.writeFileSync(mappingPath, JSON.stringify(mapping, null, 2));
console.log(`\n✅ Songs: ${created} created, ${skipped} skipped (already in B1), ${failed} failed`);
console.log(`   Mapping saved to data/song-mapping.json (${Object.keys(mapping).length} total entries)`);
