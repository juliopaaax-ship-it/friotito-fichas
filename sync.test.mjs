import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkImage, planCatalog } from './sync.mjs';

test('Reutiliza el original vigente, retira agentes ausentes y solo prepara los que cambiaron', () => {
  const time = Date.parse('2026-12-02T00:00:00Z');
  const agent = { key: 'corin', name: 'Corin', aliases: [], revision: 'a'.repeat(64) };
  const image = { sha256: 'c'.repeat(64), bytes: 150 };
  const old = { revision: 'd'.repeat(64), checkedAt: new Date(time).toISOString(),
    agents: [{ ...agent, image }, { ...agent, key: 'retirado', image }] };
  const source = { schema: 1, revision: 'e'.repeat(64), agents: [agent, { ...agent, key: 'ellen', revision: 'b'.repeat(64) }] };
  const { render, publish, catalog } = planCatalog(source, old, time);
  assert.ok(render && publish);
  assert.deepEqual(catalog.agents, [{ ...agent, image }, source.agents[1]]);
  assert.equal(planCatalog({ ...source, revision: old.revision, agents: [agent] }, old, time).publish, false);
  assert.equal(planCatalog({ ...source, revision: old.revision, agents: [agent] }, old, time + 4 * 3600000).publish, true);
  assert.throws(() => planCatalog({ ...source, agents: [agent, agent] }, old, time));
});

test('Rechaza imágenes ajenas al formato original', () => {
  const header = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
  header.write('IHDR', 12);
  header.writeUInt32BE(1800, 16);
  header.writeUInt32BE(1020, 20);
  assert.equal(checkImage(header).bytes, 33);
  header.writeUInt32BE(300, 20);
  assert.throws(() => checkImage(header));
});
