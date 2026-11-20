// Create a B1 API key with "doing" scope, needed to import PCO workflows.
// Run this once before running import-workflows.mjs.
//
//   node scripts/create-doing-key.mjs
//
// Prompts for your B1 admin email + password, logs in, creates the
// key, and writes B1_DOING_KEY= into .env.local automatically. If the
// login has access to more than one church, prompts you to pick one.

import fs from "fs";
import readline from "readline";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dir = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = join(__dir, "../.env.local");
const BASE = "https://api.churchapps.org";

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const onData = (char) => {
        if (!["\n", "\r", ""].includes(char.toString())) {
          readline.moveCursor(process.stdout, -1, 0);
          process.stdout.write("*");
        }
      };
      process.stdin.on("data", onData);
      rl.question(question, (answer) => {
        process.stdin.off("data", onData);
        process.stdout.write("\n");
        rl.close();
        resolve(answer);
      });
    } else {
      rl.question(question, (answer) => { rl.close(); resolve(answer); });
    }
  });
}

console.log(`\nThis creates a B1 API key with the "doing" scope for workflow import.`);
const EMAIL = await ask("B1 admin email: ");
const password = await ask("B1 password (hidden): ", { hidden: true });

console.log("\nLogging in...");
const loginRes = await fetch(`${BASE}/membership/users/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password }),
});
if (!loginRes.ok) {
  console.error(`Login failed (${loginRes.status}). Check the password.`);
  process.exit(1);
}
const login = await loginRes.json();
const churches = (login.userChurches ?? []).filter((uc) => uc?.church?.id);
if (churches.length === 0) {
  console.error("No church access on this account.");
  process.exit(1);
}

let chosen = churches[0];
if (churches.length > 1) {
  console.log("\nMultiple churches on this login:");
  churches.forEach((uc, i) => console.log(`  ${i + 1}. ${uc.church.name} (${uc.church.id})`));
  const pick = await ask(`Pick a church [1-${churches.length}]: `);
  chosen = churches[Number(pick) - 1] ?? churches[0];
}
const jwt = chosen.jwt || chosen.apiJwt;
if (!jwt) {
  console.error("No church JWT in the login response.");
  process.exit(1);
}
console.log(`Church: ${chosen.church.name} (${chosen.church.id})`);

console.log('\nCreating "Workflow Import" API key...');
const keyRes = await fetch(`${BASE}/membership/apiKeys`, {
  method: "POST",
  headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Workflow Import", scopes: "doing" }),
});
if (!keyRes.ok) {
  const txt = await keyRes.text();
  console.error(`Key creation failed (${keyRes.status}): ${txt}`);
  process.exit(1);
}
const created = await keyRes.json();
const key = created.key;
if (!key) {
  console.error("No key in response:", JSON.stringify(created).slice(0, 200));
  process.exit(1);
}

let envText = fs.readFileSync(ENV_PATH, "utf8");
if (/^B1_DOING_KEY=.*$/m.test(envText)) {
  envText = envText.replace(/^B1_DOING_KEY=.*$/m, `B1_DOING_KEY=${key}`);
} else {
  envText += `\n# B1 API key with "doing" scope — created by create-doing-key.mjs\nB1_DOING_KEY=${key}\n`;
}
fs.writeFileSync(ENV_PATH, envText);

console.log(`\n✅ Done. Key ${key.slice(0, 12)}… written to .env.local as B1_DOING_KEY.`);
console.log("   You can now run: node scripts/import-workflows.mjs");
console.log("   Or for a trial:  node scripts/import-workflows.mjs --trial");
console.log("   To apply:        node scripts/import-workflows.mjs --trial --apply");
