/* Sincroniza exclusivamente las fichas públicas con el renderizador de Jinni. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const official = 'https://jinni-data-base.juliopaaax.workers.dev';
const digest = /^[a-f0-9]{64}$/u;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const limit = 8 * 1024 * 1024;
const repo = process.env.GITHUB_REPOSITORY;
const directory = path.join(process.env.RUNNER_TEMP || tmpdir(), 'friotito-fichas');
const local = (name) => path.join(directory, name);
const json = async (name) => JSON.parse(await readFile(local(name), 'utf8'));
const save = (name, value) => writeFile(local(name), JSON.stringify(value));

export function planCatalog(source, old, now = Date.now()) {
  assert.ok(source?.schema === 1 && digest.test(source.revision) && Array.isArray(source.agents));
  const previous = new Map((old?.agents || []).map((agent) => [agent.key, agent]));
  const seen = new Set();
  const agents = source.agents.map(({ key, name, aliases, revision }) => {
    assert.ok(typeof key === 'string' && key.length <= 100 && !seen.has(key) &&
      typeof name === 'string' && Array.isArray(aliases) && aliases.every((alias) => typeof alias === 'string') &&
      digest.test(revision), 'El catálogo oficial tiene agentes sin revisión verificable.');
    seen.add(key);
    const saved = previous.get(key);
    const image = saved?.image;
    return { key, name, aliases, revision, ...(saved?.revision === revision && digest.test(image?.sha256) &&
      Number.isSafeInteger(image.bytes) && image.bytes >= 33 && image.bytes <= limit ? { image } : {}) };
  });
  const render = agents.some((agent) => !agent.image);
  const publish = render || old?.revision !== source.revision || !(now - Date.parse(old?.checkedAt) < 3 * 3600000);
  return { render, publish, catalog: { schema: 1, revision: source.revision, checkedAt: new Date(now).toISOString(), agents } };
}

export function checkImage(bytes) {
  assert.ok(bytes.length >= 33 && bytes.length <= limit && bytes.subarray(0, 8).equals(signature) &&
    bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(16) === 1800 && bytes.readUInt32BE(20) === 1020,
  'La imagen no corresponde al formato oficial de Jinni.');
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
}

function api(endpoint, ...args) {
  return JSON.parse(gh('api', 'repos/' + repo + '/' + endpoint, ...args));
}

function ifAbsent(action) {
  try { return action(); } catch (error) {
    if (!String(error.stderr).includes('HTTP 404')) throw error;
    return null;
  }
}

async function sourceCatalog() {
  const response = await fetch(official + '/jinni-share-cards.json', { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.ok(response.ok, 'No está disponible el catálogo público de Jinni. HTTP ' + response.status);
  return response.json();
}

async function plan() {
  const pointer = ifAbsent(() => api('contents/catalog.json?ref=main'));
  const old = pointer && JSON.parse(Buffer.from(pointer.content, 'base64').toString('utf8'));
  const outcome = planCatalog(await sourceCatalog(), old);
  await save('plan.json', { sha: pointer?.sha, catalog: outcome.catalog, render: outcome.render });
  await appendFile(process.env.GITHUB_OUTPUT, 'render=' + outcome.render + '\npublish=' + outcome.publish + '\n');
}

async function renderCatalog(catalog, maximum) {
  const { chromium } = await import('playwright');
  const browserEnv = { ...process.env };
  delete browserEnv.GH_TOKEN;
  delete browserEnv.GITHUB_TOKEN;
  const browser = await chromium.launch({ headless: true, env: browserEnv });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, serviceWorkers: 'block' });
    await page.goto(official, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => typeof window.jinniShareCards?.png === 'function', null, { timeout: 20000 });
    const originals = new Set(await page.evaluate(() => window.jinniShareCards.list().map(({ key }) => key)));
    const uploads = new Map();
    for (const agent of catalog.agents.filter((agent) => !agent.image).slice(0, maximum)) {
      if (!originals.has(agent.key)) continue;
      try {
        const encoded = await page.evaluate((key) => window.jinniShareCards.png(key), agent.key);
        assert.ok(encoded.startsWith('data:image/png;base64,'));
        const bytes = Buffer.from(encoded.slice(22), 'base64');
        const image = checkImage(bytes);
        const name = image.sha256 + '.png';
        await writeFile(local(name), bytes);
        uploads.set(name, local(name));
        agent.image = image;
      } catch {
        console.warn('Ficha pendiente: ' + JSON.stringify(agent.key));
      }
    }
    return uploads;
  } finally {
    await browser.close();
  }
}

async function publish() {
  const { sha, catalog, render } = await json('plan.json');
  const uploads = render ? await renderCatalog(catalog, process.env.FRIOTITO_BOOTSTRAP === 'true' ? 75 : 10) : new Map();
  const versions = await sourceCatalog();
  assert.equal(versions.revision, catalog.revision, 'La publicación cambió durante la generación. Se comprobará en el próximo lote.');
  for (const [name, file] of uploads) {
    const tag = 'fichas-' + name.slice(0, 4);
    const release = ifAbsent(() => api('releases/tags/' + tag));
    if (!release) gh('release', 'create', tag, '--repo', repo, '--target', 'main', '--title', 'Fichas públicas · ' + tag.slice(7), '--latest=false');
    if (!release?.assets?.some((asset) => asset.name === name)) {
      gh('release', 'upload', tag, '--repo', repo, file);
      await delay(1800);
    }
  }
  const current = await sourceCatalog();
  assert.equal(current.revision, catalog.revision, 'La publicación cambió durante la transferencia. El catálogo se conserva.');
  await save('commit.json', { message: 'Sincronizar fichas públicas', branch: 'main', sha,
    content: Buffer.from(JSON.stringify(catalog)).toString('base64') });
  api('contents/catalog.json', '--method', 'PUT', '--input', local('commit.json'));
  console.log('Fichas vigentes: ' + catalog.agents.filter(({ image }) => image).length + '/' + catalog.agents.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(repo?.toLowerCase(), 'juliopaaax-ship-it/friotito-fichas');
    assert.ok(process.env.GH_TOKEN);
    await mkdir(directory, { recursive: true });
    assert.ok(['plan', 'publish'].includes(process.argv[2]));
    await (process.argv[2] === 'plan' ? plan() : publish());
  } catch (error) {
    console.error(error.stderr ? 'No se pudo actualizar el repositorio de fichas.' : error.message);
    process.exitCode = 1;
  }
}
