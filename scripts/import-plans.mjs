// Import PCO Service Types + Plans → B1 planTypes, plans, planItems
// Requires B1_PLANS_KEY in .env.local — run create-plans-key.mjs first.
// Run import-songs.mjs --apply first so songs link correctly in plan items.
//
//   node scripts/import-plans.mjs                    # DRY RUN — shows service types + plan counts
//   node scripts/import-plans.mjs --apply            # Import last 2 years + all future
//   node scripts/import-plans.mjs --apply --all      # Import ALL plans back to 2014
//   node scripts/import-plans.mjs --apply --since 2025-01-01   # Custom cutoff date
//
// Idempotent: already-mapped service types / plans are skipped.
// Progress checkpointed to data/plan-mapping.json every 20 plans.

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
const B1_KEY = env.B1_API_KEY;       // sync key — used for groups (membership)
const B1_PLANS_KEY = env.B1_PLANS_KEY; // plans-scope key — used for planTypes, plans, planItems
const CHURCH_ID = env.CHURCH_ID; // this church's B1 churchId — set it in .env.local
if (!CHURCH_ID) {
  console.error("❌  CHURCH_ID not set in .env.local.");
  process.exit(1);
}
const APPLY = process.argv.includes("--apply");
const ALL_PLANS = process.argv.includes("--all");

const sinceIdx = process.argv.indexOf("--since");
const SINCE = sinceIdx !== -1
  ? process.argv[sinceIdx + 1]
  : ALL_PLANS
  ? null
  : new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

if (APPLY && !B1_PLANS_KEY) {
  console.error("❌ B1_PLANS_KEY not set in .env.local.");
  console.error("   Run: node scripts/create-plans-key.mjs");
  process.exit(1);
}

// PCO Service Type names that are volunteer-scheduling-only (ushers, parking,
// counting teams, etc.) rather than actual worship/service plans — skip these.
// ⚠️ EDIT THIS PER CHURCH: every church names its service types differently.
// Run the dry run first, read the "Included"/"Skipped" lists it prints, and
// add any volunteer-only service types you see into this list (lowercase,
// substring match) before running --apply.
const SKIP_PATTERNS = [
  "counting",
  "hospitality",
  "ushers",
  "parking",
  "volunteer",
];

function isVolunteerOnly(name) {
  const n = name.toLowerCase();
  return SKIP_PATTERNS.some((p) => n.includes(p));
}

// ── helpers ─────────────────────────────────────────────────────────────────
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

// Fetch plans newest-first, stopping when plans fall before SINCE cutoff
async function pcoPlans(serviceTypeId) {
  const out = [];
  let url = `/services/v2/service_types/${serviceTypeId}/plans?per_page=100&order=-sort_date`;
  while (url) {
    const page = await pco(url);
    for (const plan of page.data) {
      const dateStr = plan.attributes.sort_date?.slice(0, 10);
      if (SINCE && dateStr && dateStr < SINCE) {
        // All subsequent plans will be older — stop pagination
        return out;
      }
      out.push(plan);
    }
    url = page.links?.next ? page.links.next.replace(PCO_BASE, "") : null;
  }
  return out;
}

async function pcoAll(path) {
  const out = [];
  let url = path;
  while (url) {
    const page = await pco(url);
    out.push(...page.data);
    url = page.links?.next ? page.links.next.replace(PCO_BASE, "") : null;
  }
  return out;
}

// B1 membership/groups — uses sync key
async function b1Get(path) {
  const res = await fetch(B1_BASE + path, { headers: { Authorization: `Bearer ${B1_KEY}` } });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 GET ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function b1Post(path, body) {
  const res = await fetch(B1_BASE + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${B1_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify([body]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 POST ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

// B1 doing/* — uses plans key
async function b1Plans(path, body) {
  const res = await fetch(B1_BASE + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${B1_PLANS_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify([body]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 POST ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

// ── setup ────────────────────────────────────────────────────────────────────
const dataDir = join(__dir, "../data");
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

const songMappingPath = join(dataDir, "song-mapping.json");
const songMap = fs.existsSync(songMappingPath)
  ? JSON.parse(fs.readFileSync(songMappingPath, "utf8"))
  : {};

const planMappingPath = join(dataDir, "plan-mapping.json");
const planMap = fs.existsSync(planMappingPath)
  ? JSON.parse(fs.readFileSync(planMappingPath, "utf8"))
  : { ministryId: null, serviceTypes: {}, plans: {} };

console.log(APPLY ? "\nAPPLY MODE — importing to B1\n" : "\nDRY RUN — no changes (use --apply to import)\n");

if (Object.keys(songMap).length === 0) {
  console.warn("⚠️  data/song-mapping.json not found — songs in plans won't link to B1 song records.");
  console.warn("   Run: node scripts/import-songs.mjs --apply\n");
} else {
  console.log(`Song mapping loaded: ${Object.keys(songMap).length} songs mapped`);
}

const alreadyMappedPlans = Object.keys(planMap.plans ?? {}).length;
if (alreadyMappedPlans > 0) console.log(`Resuming: ${alreadyMappedPlans} plans already mapped`);

if (SINCE) console.log(`Date filter: plans since ${SINCE} and future`);
else console.log("Date filter: ALL plans (--all mode)");

// ── 1. Fetch and filter service types ────────────────────────────────────────
console.log("\n── Service Types ────────────────────────────────────────────────");
const allTypes = await pcoAll("/services/v2/service_types?per_page=100");
const worshipTypes = allTypes.filter((t) => !isVolunteerOnly(t.attributes.name));
const skippedTypes = allTypes.filter((t) => isVolunteerOnly(t.attributes.name));

console.log(`${allTypes.length} total → ${worshipTypes.length} included, ${skippedTypes.length} skipped\n`);
console.log("Included:");
for (const t of worshipTypes) {
  const already = planMap.serviceTypes[t.id] ? " ✓" : "";
  console.log(`  [${t.id}] ${t.attributes.name}${already}`);
}
console.log("\nSkipped (volunteer-only):");
for (const t of skippedTypes) console.log(`  [${t.id}] ${t.attributes.name}`);

// ── 2. Ministry group in B1 ──────────────────────────────────────────────────
console.log("\n── Ministry ────────────────────────────────────────────────────");
let ministryId = planMap.ministryId;

if (!ministryId) {
  const groups = await b1Get(`/membership/groups?churchId=${CHURCH_ID}&per_page=500`);
  const existing = Array.isArray(groups)
    ? groups.find((g) => g.tags === "ministry" && g.name === "Services")
    : null;

  if (existing) {
    ministryId = existing.id;
    console.log(`Found existing "Services" ministry: ${ministryId}`);
  } else if (APPLY) {
    const m = await b1Post("/membership/groups", {
      churchId: CHURCH_ID,
      name: "Services",
      categoryName: "Ministry",
      tags: "ministry",
      trackAttendance: false,
      joinPolicy: "open",
    });
    if (!m?.id) throw new Error(`Ministry creation returned no id: ${JSON.stringify(m)}`);
    ministryId = m.id;
    console.log(`Created "Services" ministry: ${ministryId}`);
    planMap.ministryId = ministryId;
    fs.writeFileSync(planMappingPath, JSON.stringify(planMap, null, 2));
  } else {
    console.log(`(dry-run) Would create "Services" ministry group`);
    ministryId = "DRY_RUN";
  }
} else {
  console.log(`Using saved ministry: ${ministryId}`);
}

// ── 3. Create plan types ─────────────────────────────────────────────────────
console.log(`\n── Plan Types (${worshipTypes.length} to create) ──────────────────────────`);
let planTypesCreated = 0, planTypesSkipped = 0;

for (const st of worshipTypes) {
  if (planMap.serviceTypes[st.id]) { planTypesSkipped++; continue; }
  if (APPLY) {
    try {
      const b1Pt = await b1Plans("/doing/planTypes", {
        churchId: CHURCH_ID,
        ministryId,
        name: st.attributes.name,
      });
      if (!b1Pt?.id) throw new Error(`No id in response: ${JSON.stringify(b1Pt)}`);
      planMap.serviceTypes[st.id] = b1Pt.id;
      planTypesCreated++;
    } catch (err) {
      console.error(`  FAILED planType [${st.id}] ${st.attributes.name}: ${err.message}`);
    }
  } else {
    planTypesCreated++;
  }
}
console.log(`  ${planTypesCreated} new, ${planTypesSkipped} already done`);

if (APPLY) {
  fs.writeFileSync(planMappingPath, JSON.stringify(planMap, null, 2));
}

// ── 4. Dry-run estimate (no --apply) ─────────────────────────────────────────
if (!APPLY) {
  console.log("\n── Plan Count Estimate ─────────────────────────────────────────");
  console.log("(Fetching newest page of each service type to estimate totals)\n");
  let totalPlans = 0;
  for (const st of worshipTypes) {
    try {
      const page = await pco(`/services/v2/service_types/${st.id}/plans?per_page=100&order=-sort_date`);
      let cnt = 0;
      for (const plan of page.data) {
        const dateStr = plan.attributes.sort_date?.slice(0, 10);
        if (!SINCE || !dateStr || dateStr >= SINCE) cnt++;
        else break;
      }
      // If the whole page matched, report full total (approximation)
      if (cnt === page.data.length && page.meta?.total_count) {
        cnt = SINCE ? cnt : page.meta.total_count;
      }
      if (cnt > 0) console.log(`  [${st.id}] ${st.attributes.name}: ${cnt}${cnt === page.data.length && page.links?.next ? "+" : ""} plans`);
      totalPlans += cnt;
    } catch (_) { /* skip on error */ }
  }
  console.log(`\n  Total: ~${totalPlans} plans across ${worshipTypes.length} service types`);
  console.log(`  Estimated items: ~${totalPlans * 12} (avg 12/plan)\n`);
  console.log("✅ Dry run complete. Run with --apply to import.");
  console.log("   Tip: use --since YYYY-MM-DD to limit date range, --all for everything back to 2014.");
  process.exit(0);
}

// ── 5. Import plans + items ──────────────────────────────────────────────────
console.log("\n── Plans + Items ───────────────────────────────────────────────");
let plansCreated = 0, plansSkipped = 0, plansFailed = 0;
let itemsCreated = 0, itemsFailed = 0;

for (const st of worshipTypes) {
  const b1PlanTypeId = planMap.serviceTypes[st.id];
  if (!b1PlanTypeId) continue;

  let plans;
  try {
    plans = await pcoPlans(st.id);
  } catch (err) {
    console.error(`\nFAILED fetching plans for [${st.id}] ${st.attributes.name}: ${err.message}`);
    continue;
  }

  if (plans.length === 0) continue;
  console.log(`\n[${st.id}] ${st.attributes.name}: ${plans.length} plans`);

  for (const plan of plans) {
    if (planMap.plans[plan.id]) { plansSkipped++; continue; }

    const pa = plan.attributes;
    const dateStr = pa.sort_date ? pa.sort_date.slice(0, 10) : null;
    const planName = [dateStr, pa.series_title || pa.title || null]
      .filter(Boolean).join(" — ") || dateStr || "Untitled";

    try {
      const b1Plan = await b1Plans("/doing/plans", {
        churchId: CHURCH_ID,
        ministryId,
        planTypeId: b1PlanTypeId,
        name: planName,
        serviceDate: dateStr ? `${dateStr}T00:00:00.000Z` : null,
        notes: pa.public_notes || "",
        serviceOrder: true,
        contentType: "custom",
      });
      if (!b1Plan?.id) throw new Error(`No id in plan response: ${JSON.stringify(b1Plan)}`);
      planMap.plans[plan.id] = b1Plan.id;
      plansCreated++;

      // Fetch and import plan items
      const items = await pcoAll(
        `/services/v2/service_types/${st.id}/plans/${plan.id}/items?per_page=100`
      );

      let sort = 1;
      for (const item of items) {
        const ia = item.attributes;
        const pcoSongId = item.relationships?.song?.data?.id ?? null;
        const b1SongId = pcoSongId ? (songMap[pcoSongId] ?? null) : null;
        const rawType = ia.item_type || "item";
        const itemType = rawType === "song" ? "song" : rawType === "header" ? "header" : "item";

        try {
          await b1Plans("/doing/planItems", {
            churchId: CHURCH_ID,
            planId: b1Plan.id,
            sort,
            itemType,
            relatedId: itemType === "song" ? b1SongId : null,
            label: ia.title || "",
            description: ia.description || "",
            seconds: ia.length ?? null,
          });
          sort++;
          itemsCreated++;
        } catch (_) {
          itemsFailed++;
        }
      }

      if (plansCreated % 20 === 0) {
        fs.writeFileSync(planMappingPath, JSON.stringify(planMap, null, 2));
        process.stdout.write(`  ✓ ${plansCreated} plans, ${itemsCreated} items (${plansFailed} failed)...\r`);
      }
    } catch (err) {
      console.error(`  FAILED plan [${plan.id}] "${planName}": ${err.message}`);
      plansFailed++;
    }
  }
}

fs.writeFileSync(planMappingPath, JSON.stringify(planMap, null, 2));
console.log(`\n\n✅ Plans:  ${plansCreated} created, ${plansSkipped} already mapped, ${plansFailed} failed`);
console.log(`   Items:  ${itemsCreated} created, ${itemsFailed} failed`);
console.log(`   Mapping saved to data/plan-mapping.json`);
