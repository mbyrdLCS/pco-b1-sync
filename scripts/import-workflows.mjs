// Import PCO People workflows into B1 as doing/workflows with steps and cards.
//
// PCO workflow → B1 workflow
// PCO workflow step → B1 workflowStep
// PCO workflow card (active) → B1 task (via /doing/tasks/bulkAddToWorkflow)
//
// REQUIRES: B1_DOING_KEY in .env.local (run create-doing-key.mjs first)
// REQUIRES: data/mapping.json from the people migration (PCO personId → B1 personId)
//
// Usage:
//   node scripts/import-workflows.mjs                          # dry run — all workflows
//   node scripts/import-workflows.mjs --trial --trial-id <id>  # dry run — one PCO workflow only
//   node scripts/import-workflows.mjs --trial --trial-id <id> --apply   # import that one workflow only
//   node scripts/import-workflows.mjs --apply                  # import ALL workflows
//
// Find a workflow's PCO id via GET /people/v2/workflows — use --trial first
// to validate the mapping on one real workflow before importing everything.
//
// Idempotent: workflows matched by name, existing ones skipped.
// Only active cards are imported (cards currently sitting in a step).
// Re-run before the final switchover to get fresh card positions.

import fs from "fs";

const envText = fs.readFileSync(new URL("../.env.local", import.meta.url), "utf8");
const env = {};
for (const line of envText.split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].trim();
}

const PCO_BASE = env.PCO_API_BASE || "https://api.planningcenteronline.com";
const B1_BASE = env.B1_API_BASE || "https://api.churchapps.org";
const PCO_AUTH = "Basic " + Buffer.from(`${env.PCO_APP_ID}:${env.PCO_SECRET}`).toString("base64");
const B1_KEY = env.B1_DOING_KEY;
const APPLY = process.argv.includes("--apply");
const TRIAL = process.argv.includes("--trial");
const trialIdIdx = process.argv.indexOf("--trial-id");
const TRIAL_PCO_ID = trialIdIdx !== -1 ? process.argv[trialIdIdx + 1] : null;

if (TRIAL && !TRIAL_PCO_ID) {
  console.error("❌  --trial requires --trial-id <pco workflow id>.");
  console.error("    Find one via: GET /people/v2/workflows");
  process.exit(1);
}
if (!B1_KEY && APPLY) {
  console.error("❌  B1_DOING_KEY not set in .env.local.");
  console.error("    Run: node scripts/create-doing-key.mjs");
  process.exit(1);
}
if (!B1_KEY) {
  console.log("ℹ️  B1_DOING_KEY not set — dry run only (PCO read-only).\n");
}

const mappingFile = new URL("../data/mapping.json", import.meta.url);
const peopleMap = fs.existsSync(mappingFile)
  ? JSON.parse(fs.readFileSync(mappingFile, "utf8")).people ?? {}
  : {};
if (Object.keys(peopleMap).length === 0) {
  console.warn("⚠️  data/mapping.json has no people entries — cards will be skipped. Run after the people migration.");
}

async function pco(path) {
  const res = await fetch(PCO_BASE + path, { headers: { Authorization: PCO_AUTH } });
  if (res.status === 429) {
    const wait = (Number(res.headers.get("retry-after")) || 20) * 1000;
    console.log(`  PCO rate-limited — waiting ${wait / 1000}s…`);
    await new Promise((r) => setTimeout(r, wait));
    return pco(path);
  }
  if (!res.ok) throw new Error(`PCO ${path} → ${res.status}`);
  return res.json();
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

async function b1(path, init = {}) {
  const res = await fetch(B1_BASE + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${B1_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`B1 ${init.method ?? "GET"} ${path} → ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// ── fetch PCO workflows ───────────────────────────────────────────────────────

console.log(APPLY ? "\nAPPLY MODE" : "\nDRY RUN (use --apply to create)");
console.log(TRIAL ? `TRIAL — PCO workflow ${TRIAL_PCO_ID} only\n` : "ALL workflows\n");

const allWorkflows = await pcoAll("/people/v2/workflows?per_page=100");
const workflows = TRIAL
  ? allWorkflows.filter((w) => w.id === TRIAL_PCO_ID)
  : allWorkflows;

if (workflows.length === 0) {
  console.error("No PCO workflows found (or trial ID not matched).");
  process.exit(1);
}
console.log(`Found ${workflows.length} PCO workflow(s) to process.\n`);

// ── fetch existing B1 workflows (to skip duplicates) ─────────────────────────

let existingB1 = {};
if (APPLY) {
  const existing = (await b1("/doing/workflows")) ?? {};
  // B1 may return {} for empty or [] for a list — normalise
  const list = Array.isArray(existing) ? existing : Object.values(existing);
  existingB1 = Object.fromEntries(list.map((w) => [w.name?.trim().toLowerCase(), w]));
  console.log(`Existing B1 workflows: ${Object.keys(existingB1).length}\n`);
}

// ── main import loop ──────────────────────────────────────────────────────────

let wfCreated = 0, stepsCreated = 0, cardsAdded = 0, cardsUnmapped = 0, skipped = 0;

for (const pcoWf of workflows) {
  const name = pcoWf.attributes.name.trim();
  console.log(`Workflow: ${name}`);

  // fetch steps
  const stepsData = await pco(`/people/v2/workflows/${pcoWf.id}?include=steps`);
  const pcoSteps = (stepsData.included ?? [])
    .filter((i) => i.type === "WorkflowStep")
    .sort((a, b) => (a.attributes.sequence ?? 0) - (b.attributes.sequence ?? 0));

  console.log(`  Steps: ${pcoSteps.map((s) => s.attributes.name).join(", ")}`);

  // fetch all cards for this workflow, group by their current step
  // PCO returns cards with a workflow_step relationship only when they are
  // currently sitting in a step (in-progress). Completed cards have no step.
  const allCards = await pcoAll(
    `/people/v2/workflows/${pcoWf.id}/cards?include=person,workflow_step&per_page=100`,
  );
  const stepCards = {}; // pcoStepId → [{pcoPersonId}]
  let totalCards = 0;
  for (const card of allCards) {
    const stepData = (card.relationships?.workflow_step?.data);
    const personId = card.relationships?.person?.data?.id;
    if (!stepData?.id || !personId) continue; // no current step = completed card
    if (!stepCards[stepData.id]) stepCards[stepData.id] = [];
    stepCards[stepData.id].push({ pcoPersonId: personId });
    totalCards++;
  }
  console.log(`  Active cards (currently in a step): ${totalCards}`);

  if (!APPLY) {
    const linked = Object.values(stepCards).flat().filter((c) => peopleMap[c.pcoPersonId]).length;
    console.log(`  Would create: 1 workflow, ${pcoSteps.length} steps, ${totalCards} cards (${linked} linked to B1 people)\n`);
    continue;
  }

  // create or find B1 workflow
  let b1Wf = existingB1[name.toLowerCase()];
  if (b1Wf) {
    console.log(`  ↩  Workflow already exists in B1 (id ${b1Wf.id}), skipping create`);
    skipped++;
  } else {
    const created = await b1("/doing/workflows", {
      method: "POST",
      body: JSON.stringify([{ name, active: true }]),
    });
    b1Wf = Array.isArray(created) ? created[0] : created;
    wfCreated++;
    console.log(`  ✅ Created B1 workflow id=${b1Wf.id}`);
  }

  // create steps
  const stepIdMap = {}; // pcoStepId → b1StepId
  for (let i = 0; i < pcoSteps.length; i++) {
    const ps = pcoSteps[i];
    try {
      const createdSteps = await b1("/doing/workflowSteps", {
        method: "POST",
        body: JSON.stringify([{
          workflowId: b1Wf.id,
          name: ps.attributes.name,
          sort: i,
        }]),
      });
      const b1Step = Array.isArray(createdSteps) ? createdSteps[0] : createdSteps;
      stepIdMap[ps.id] = b1Step.id;
      stepsCreated++;
    } catch (err) {
      console.error(`  ⚠️  Step "${ps.attributes.name}" failed: ${err.message}`);
    }
  }

  // add cards to workflow
  for (const pcoStep of pcoSteps) {
    const b1StepId = stepIdMap[pcoStep.id];
    if (!b1StepId) continue;
    const cards = stepCards[pcoStep.id] ?? [];
    const people = [];
    for (const c of cards) {
      const b1Person = peopleMap[c.pcoPersonId];
      if (!b1Person?.b1Id) { cardsUnmapped++; continue; }
      people.push({ id: b1Person.b1Id, label: b1Person.name ?? "" });
    }
    if (people.length === 0) continue;

    // bulk add in batches of 50
    for (let i = 0; i < people.length; i += 50) {
      const batch = people.slice(i, i + 50);
      try {
        await b1("/doing/tasks/bulkAddToWorkflow", {
          method: "POST",
          body: JSON.stringify({
            workflowId: b1Wf.id,
            stepId: b1StepId,
            people: batch,
          }),
        });
        cardsAdded += batch.length;
      } catch (err) {
        console.error(`  ⚠️  bulkAddToWorkflow step "${pcoStep.attributes.name}" batch failed: ${err.message}`);
      }
    }
    console.log(`  Step "${pcoStep.attributes.name}": ${people.length} cards added`);
  }
  console.log();
}

console.log("─".repeat(50));
if (APPLY) {
  console.log(`✅ ${wfCreated} workflows created (${skipped} already existed)`);
  console.log(`   ${stepsCreated} steps created`);
  console.log(`   ${cardsAdded} cards added, ${cardsUnmapped} unmapped (not in mapping.json)`);
} else {
  console.log("Dry run complete — no changes made. Add --apply to import.");
}
console.log("\nNOTE: Re-run before final switchover to pick up current card positions.");
