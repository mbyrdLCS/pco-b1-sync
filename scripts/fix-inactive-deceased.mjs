// One-time remediation: set optedOut=true for all PCO-inactive people already in B1,
// and set membershipStatus="Deceased" for those with inactived_reason="Deceased".
// Run with --dry-run to preview; omit flag to execute.

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env.local
const envText = readFileSync(resolve(__dirname, '../.env.local'), 'utf8');
for (const line of envText.split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.+)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}

const PCO_BASE = 'https://api.planningcenteronline.com';
const B1_BASE  = 'https://api.churchapps.org';
const B1_KEY   = process.env.B1_API_KEY;
const pcoAuth  = () => 'Basic ' + Buffer.from(`${process.env.PCO_APP_ID}:${process.env.PCO_SECRET}`).toString('base64');

const _mappingFile = JSON.parse(readFileSync(resolve(__dirname, '../data/mapping.json'), 'utf8'));
const mapping = _mappingFile.people ?? _mappingFile;

async function pcoFetch(url) {
  const fullUrl = url.startsWith('http') ? url : `${PCO_BASE}${url}`;
  let lastErr = '';
  for (let i = 0; i < 4; i++) {
    const res = await fetch(fullUrl, { headers: { Authorization: pcoAuth() } });
    if (res.ok) return res.json();
    lastErr = `PCO ${res.status}: ${await res.text()}`;
    if (res.status === 429) await sleep(20000);
    else if (res.status >= 500) await sleep(2000 * (i + 1));
    else break;
  }
  throw new Error(lastErr);
}

async function b1Post(body) {
  const res = await fetch(`${B1_BASE}/membership/people`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${B1_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`B1 POST -> ${res.status}: ${await res.text()}`);
  return res.json();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function asArray(v) { return !v ? [] : Array.isArray(v) ? v : [v]; }

function pickPrimary(refs, byId) {
  const items = refs.map(r => byId.get(r.id)).filter(Boolean);
  return items.find(i => i.primary === true) ?? items[0];
}

function buildMaps(included) {
  const em = new Map(), ph = new Map(), ad = new Map();
  for (const inc of included ?? []) {
    if (inc.type === 'Email')       em.set(inc.id, inc.attributes);
    if (inc.type === 'PhoneNumber') ph.set(inc.id, inc.attributes);
    if (inc.type === 'Address')     ad.set(inc.id, inc.attributes);
  }
  return { em, ph, ad };
}

function normalize(p, em, ph, ad) {
  const a = p.attributes;
  const email   = pickPrimary(asArray(p.relationships?.emails?.data), em)?.address ?? null;
  const addr    = pickPrimary(asArray(p.relationships?.addresses?.data), ad);
  const phones  = asArray(p.relationships?.phone_numbers?.data).map(r => ph.get(r.id)).filter(Boolean);
  const phoneOf = loc => { const hit = phones.filter(x => x.location === loc); return (hit.find(x => x.primary) ?? hit[0])?.number ?? null; };

  return {
    pcoId:          p.id,
    firstName:      a.first_name ?? '',
    lastName:       a.last_name  ?? '',
    middleName:     a.middle_name ?? null,
    nickName:       a.nickname    ?? null,
    birthdate:      a.birthdate  ? `${a.birthdate}T00:00:00.000Z` : null,
    anniversary:    a.anniversary ? `${a.anniversary}T00:00:00.000Z` : null,
    gender:         a.gender      ?? null,
    email,
    mobilePhone:    phoneOf('Mobile') ?? phoneOf('Other'),
    homePhone:      phoneOf('Home'),
    workPhone:      phoneOf('Work'),
    address:        addr ? { line1: addr.street_line_1 ?? addr.street ?? null, line2: addr.street_line_2 ?? null, city: addr.city ?? null, state: addr.state ?? null, zip: addr.zip ?? null } : null,
    medicalNotes:   a.medical_notes ?? null,
    membershipStatus: a.membership  ?? null,
    inactivedReason:  a.inactived_reason ?? null,
    campusPcoId:    (() => { const r = p.relationships?.primary_campus?.data; return r && !Array.isArray(r) ? r.id : null; })(),
  };
}

function toB1Payload(n, b1Id, campusMap) {
  return {
    id: b1Id,
    name: { first: n.firstName, last: n.lastName, middle: n.middleName, nick: n.nickName },
    contactInfo: {
      email: n.email, mobilePhone: n.mobilePhone, homePhone: n.homePhone, workPhone: n.workPhone,
      address1: n.address?.line1 ?? null, address2: n.address?.line2 ?? null,
      city: n.address?.city ?? null, state: n.address?.state ?? null, zip: n.address?.zip ?? null,
    },
    birthDate:        n.birthdate,
    anniversary:      n.anniversary,
    gender:           n.gender,
    membershipStatus: n.inactivedReason === 'Deceased' ? 'Deceased' : (n.membershipStatus ?? null),
    nametagNotes:     n.medicalNotes,
    campusId:         n.campusPcoId ? (campusMap[n.campusPcoId] ?? null) : null,
    // photo and householdId intentionally omitted — B1 leaves omitted fields unchanged
    optedOut:         true,
  };
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function fetchCampusMap() {
  // Fetch B1 campuses and PCO campuses, match by name for campusId resolution
  const [b1Res, pcoRes] = await Promise.all([
    fetch(`${B1_BASE}/membership/campuses`, { headers: { Authorization: `Bearer ${B1_KEY}` } }).then(r => r.json()),
    pcoFetch('/people/v2/campuses?per_page=100'),
  ]);
  const b1Map = new Map((Array.isArray(b1Res) ? b1Res : []).map(c => [c.name?.toLowerCase(), c.id]));
  const out = {};
  for (const c of asArray(pcoRes.data)) {
    const b1Id = b1Map.get(String(c.attributes.name ?? '').toLowerCase());
    if (b1Id) out[c.id] = b1Id;
  }
  return out;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (dryRun) console.log('DRY RUN — no B1 writes\n');

  console.log('Fetching inactive people from PCO...');
  const people = [];
  let url = '/people/v2/people?where[status]=inactive&per_page=100&include=emails,phone_numbers,addresses';
  while (url) {
    const page = await pcoFetch(url);
    const { em, ph, ad } = buildMaps(page.included);
    for (const p of asArray(page.data)) people.push(normalize(p, em, ph, ad));
    url = page.links?.next ?? null;
    process.stdout.write(`\r  ${people.length} fetched...`);
  }
  console.log(`\n  Total inactive in PCO: ${people.length}`);

  const toUpdate  = people.filter(p => mapping[p.pcoId]);
  const deceased  = toUpdate.filter(p => p.inactivedReason === 'Deceased');
  const unmapped  = people.filter(p => !mapping[p.pcoId]);

  console.log(`  Have B1 mapping:        ${toUpdate.length}`);
  console.log(`  Of which deceased:      ${deceased.length}`);
  console.log(`  No B1 record (skipped): ${unmapped.length}`);

  if (dryRun || toUpdate.length === 0) {
    if (toUpdate.length > 0) {
      console.log('\nSample (first 10):');
      toUpdate.slice(0, 10).forEach(p => {
        const b1Id = mapping[p.pcoId].b1Id;
        console.log(`  ${p.firstName} ${p.lastName} | reason: ${p.inactivedReason ?? '—'} | B1: ${b1Id}`);
      });
    }
    if (!dryRun) console.log('\nNothing to do.');
    return;
  }

  console.log('\nFetching campus map...');
  const campusMap = await fetchCampusMap();
  console.log(`  ${Object.keys(campusMap).length} campuses mapped`);

  const payloads = toUpdate.map(p => toB1Payload(p, mapping[p.pcoId].b1Id, campusMap));

  console.log('\nUpdating B1...');
  let updated = 0, failed = 0;
  for (const batch of chunk(payloads, 100)) {
    try {
      await b1Post(batch);
      updated += batch.length;
    } catch (e) {
      failed += batch.length;
      console.error(`\nBatch error: ${e.message}`);
    }
    process.stdout.write(`\r  ${updated + failed}/${payloads.length} processed (${updated} ok, ${failed} failed)...`);
  }
  console.log(`\n\nDone: ${updated} updated, ${failed} failed`);
}

main().catch(e => { console.error(e); process.exit(1); });
