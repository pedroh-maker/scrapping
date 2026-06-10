// One-time (and re-run when the session expires) login capture for the
// clarity-session-insights Apify Actor.
//
// Opens a visible Chromium window on the Clarity sign-in page. Log in with the
// dedicated bot account, wait until you can see your projects, then come back
// to this terminal and press Enter. The script saves the Playwright
// storageState locally and uploads it to the Apify key-value store
// "clarity-auth" under the key "storageState".
//
// Usage:
//   npm install playwright            (once, anywhere — or run from actor/ which has it)
//   set APIFY_TOKEN=apify_api_...     (PowerShell: $env:APIFY_TOKEN = "apify_api_...")
//   node scripts/capture-login.mjs
//
// Without APIFY_TOKEN the state is only saved to ./storageState.json and you
// can upload it manually in the Apify console (Storage -> Key-value stores).

import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';

const APIFY_TOKEN = process.env.APIFY_TOKEN;
const STORE_NAME = 'clarity-auth';
const KEY = 'storageState';
const LOCAL_FILE = 'storageState.json';

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext({ locale: 'pt-BR' });
const page = await context.newPage();
await page.goto('https://clarity.microsoft.com/');

console.log('\n1. Faça login na janela do navegador com a CONTA BOT do Clarity.');
console.log('2. Espere a lista de projetos carregar.');
const rl = createInterface({ input: process.stdin, output: process.stdout });
await rl.question('3. Volte aqui e pressione Enter para capturar a sessão... ');
rl.close();

const state = await context.storageState();
await browser.close();

await writeFile(LOCAL_FILE, JSON.stringify(state, null, 2));
console.log(`Sessão salva em ./${LOCAL_FILE}`);

if (!APIFY_TOKEN) {
  console.log('\nAPIFY_TOKEN não definido — suba o arquivo manualmente no console do Apify:');
  console.log(`  Storage -> Key-value stores -> "${STORE_NAME}" -> key "${KEY}"`);
  process.exit(0);
}

// Get-or-create the named store, then PUT the record.
const storeRes = await fetch(
  `https://api.apify.com/v2/key-value-stores?name=${STORE_NAME}&token=${APIFY_TOKEN}`,
  { method: 'POST' },
);
if (!storeRes.ok) throw new Error(`Apify store create failed: ${storeRes.status} ${await storeRes.text()}`);
const storeId = (await storeRes.json()).data.id;

const putRes = await fetch(
  `https://api.apify.com/v2/key-value-stores/${storeId}/records/${KEY}?token=${APIFY_TOKEN}`,
  { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) },
);
if (!putRes.ok) throw new Error(`Apify upload failed: ${putRes.status} ${await putRes.text()}`);

console.log(`Sessão enviada ao KV store "${STORE_NAME}" (id ${storeId}), key "${KEY}".`);
console.log('Pronto — o Actor já consegue autenticar.');
