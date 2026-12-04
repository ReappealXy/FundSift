'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createGraphService } = require('../graph-service.cjs');

const secret = 'isolated-test-secret';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from([...text].reverse().join('')),
  decryptString: buffer => [...buffer.toString()].reverse().join(''),
};

async function workingDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fundsift-graph-check-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('graph settings validate the complete loopback address before opening a driver, then reuse encrypted credentials', async t => {
  const directory = await workingDirectory(t);
  const connected = [];
  let sessionsClosed = 0;
  let driversClosed = 0;
  const driverFactory = (uri, auth) => ({
    session({ database }) {
      connected.push({ uri, auth, database });
      return {
        executeRead: async cb => cb({ run: async statement => assert.equal(statement, 'RETURN 1 AS ready') }),
        close: async () => { sessionsClosed++; },
      };
    },
    close: async () => { driversClosed++; },
  });
  const graph = createGraphService({ directory, safeStorage, driverFactory });
  const caseId = randomUUID();
  const params = { caseId, dataVersion: '0', flowId: '1' };
  assert.equal((await graph.query(params)).status.state, 'unconfigured');
  assert.equal((await graph.overview(params)).status.state, 'unconfigured');
  assert.equal((await graph.cycles(params)).status.state, 'unconfigured');
  const neighborhoodParams = { ...params, accountKey: '1'.repeat(64) };
  assert.equal((await graph.neighbors(neighborhoodParams)).status.state, 'unconfigured');
  await assert.rejects(graph.neighbors({ ...params, accountKey: 'unknown' }), { code: 'FS_GRAPH_INPUT' });
  await assert.rejects(graph.cycles({ ...params, accountKey: '0'.repeat(64) }), { code: 'FS_GRAPH_INPUT' });
  await graph.purge([caseId]);
  for (const uri of ['neo4j://localhost:7687','bolt://example.org','bolt://127.0.0.1@outside','bolt://127.0.0.1:99999','bolt://localhost?a=1']) {
    await assert.rejects(graph.test({ uri, user: 'neo4j', database: 'neo4j', password: secret }), { code: 'FS_GRAPH_CONFIG' });
  }
  assert.equal(connected.length, 0);
  const input = { uri: 'bolt://localhost:7689', user: 'neo4j', database: 'neo4j', password: secret };
  assert.deepEqual(await graph.save(input), { uri: 'bolt://127.0.0.1:7689', user: 'neo4j', database: 'neo4j', passwordSet: true });
  const stored = await fs.readFile(path.join(directory, 'graph-settings.json'), 'utf8');
  assert.ok(!stored.includes(secret));
  assert.deepEqual(await graph.test({ ...input, password: '' }), { connected: true });
  assert.equal(connected.at(-1).auth.credentials, secret);
  assert.equal((await graph.query(params)).status.state, 'missing');
  assert.equal((await graph.overview(params)).status.state, 'missing');
  assert.equal((await graph.neighbors(neighborhoodParams)).status.state, 'missing');
  await graph.purge([caseId]);
  assert.equal(connected.length, 2);
  assert.equal(sessionsClosed, 2);
  assert.equal(driversClosed, 2);
});

test('isolated Neo4j sync publishes verified generations and direction-scoped paths, and clears only the requested case', {
  skip: !process.env.FUNDSIFT_GRAPH_TEST_URI || !process.env.FUNDSIFT_GRAPH_TEST_PASSWORD,
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fundsift-graph-live-check-'));
  const graph = createGraphService({ directory, safeStorage });
  const settings = { uri: process.env.FUNDSIFT_GRAPH_TEST_URI, user: 'neo4j', database: 'neo4j',
    password: process.env.FUNDSIFT_GRAPH_TEST_PASSWORD };
  const caseId = randomUUID();
  const second = randomUUID();
  t.after(async () => {
    try { await graph.purge([caseId, second]); }
    finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
  await graph.save(settings);

  const node = key => ({ key, label: key, resolved: key !== 'unknown' });
  const row = (flowId, own, peer, direction = '出', kind = 'transfer') => ({
    flowId: String(flowId), own: node(own), peer: node(peer), direction, kind, status: 'confirmed',
    sourceSha256: 'a'.repeat(64), sourceLoc: String(flowId), platform: '建设银行',
    time: '2026-11-25 17:30:00', amount: direction === '进' ? '9223372036854775807' : direction === '出' ? '-10' : null, currency: 'CNY',
  });
  const rows = [
    row(1, 'a', 'b'),
    row(2, 'b', 'c'),
    row(3, 'a', 'd', '进'),
    row(4, 'd', 'e', '进'),
    row(5, 'a', 'f', null, 'candidate'),
    row(6, 'f', 'g'),
    row(7, 'a', 'unknown', '出', 'internal'),
  ];
  function sync(target, dataVersion, source, valid = dataVersion) {
    return graph.sync({
      caseId: target, dataVersion,
      readPage: async ({ cursor, limit, dataVersion: version }) => {
        assert.equal(version, dataVersion);
        assert.ok(limit <= 1000);
        const offset = cursor === null ? 0 : 3;
        const hasNext = !offset && source.length > 3;
        return { caseId: target, dataVersion, total: offset ? null : String(source.length),
          rows: hasNext ? source.slice(0, 3) : source.slice(offset), nextCursor: hasNext ? source[2].flowId : null };
      },
      readVersion: async () => valid,
    });
  }
  const initial = await sync(caseId, '1', rows);
  assert.equal(initial.count, 7);
  assert.equal(initial.candidateCount, 1);
  assert.equal(initial.internalCount, 1);
  await sync(second, '1', [row(99, 'a', 'h')]);
  await assert.rejects(graph.save({ ...settings, database: 'other' }), { code: 'FS_GRAPH_DESTINATION' });
  assert.equal((await graph.status({ caseId, dataVersion: '2' })).state, 'stale');
  const query = (hops, direction, dataVersion = '1', flowId = '1') => graph.query({ caseId, dataVersion, flowId, hops, direction });
  const direct = await query(1, 'both');
  assert.deepEqual(direct.edges.map(edge => edge.flowId).sort(), ['1','3','5','7']);
  assert.equal(direct.center.focus, 'a');
  assert.deepEqual(direct.edges.find(edge => edge.flowId === '3'),
    { ...direct.edges.find(edge => edge.flowId === '3'), from: 'd', to: 'a', amount: '9223372036854775807', level: 1 });
  assert.deepEqual((await query(2, 'both')).edges.map(edge => edge.flowId).sort(), ['1','2','3','4','5','7']);
  assert.deepEqual((await query(2, 'incoming')).edges.map(edge => edge.flowId).sort(), ['1','3','4']);
  assert.deepEqual((await query(2, 'outgoing')).edges.map(edge => edge.flowId).sort(), ['1','2','7']);
  assert.equal((await query(2, 'both', '2')).edges.length, 0);
  const overview = dataVersion => graph.overview({ caseId, dataVersion });
  const network = await overview('1');
  assert.equal(network.totalNodes, 7);
  assert.equal(network.totalEdges, 5);
  assert.equal(network.totalTransfers, 5);
  assert.deepEqual(network.edges.map(edge => edge.flowId).sort(), ['1','2','3','4','6']);
  assert.equal(network.edges.find(edge => edge.flowId === '3').amount, '9223372036854775807');
  assert.equal(network.truncated, false);
  assert.equal((await overview('2')).status.state, 'stale');
  await assert.rejects(sync(caseId, '2', rows.slice(0, 2), '3'), { code: 'FS_GRAPH_STALE' });
  assert.equal((await query(1, 'both')).status.count, rows.length);
  await sync(caseId, '2', rows.slice(0, 2));
  assert.equal((await query(2, 'both', '2')).status.count, 2);
  const nearbyLeads = Array.from({ length: 80 }, (_, index) => row(101 + index, 'a', 'unknown', null, 'candidate'));
  await sync(caseId, '3', [...rows.slice(0, 2), ...nearbyLeads]);
  const dense = await query(2, 'both', '3');
  assert.equal(dense.truncated, true);
  assert.equal(dense.edges.length, 60);
  assert.equal(dense.edges.find(edge => edge.flowId === '2')?.level, 2);
  const encoded = letter => letter.repeat(64);
  const cycleRows = [
    { ...row(12, encoded('a'), encoded('b')), time: '2026-11-25 09:30:00' },
    { ...row(13, encoded('a'), encoded('b')), time: '2026-11-25 09:30:01' },
    { ...row(14, encoded('b'), encoded('c')), time: '2026-11-25 09:30:02' },
    { ...row(15, encoded('c'), encoded('a')), time: '2026-11-25 09:30:03' },
    { ...row(16, encoded('b'), encoded('a')), time: '2026-11-25 09:30:01' },
    { ...row(17, encoded('c'), encoded('b'), '出', 'candidate'), time: '2026-11-25 09:30:03' },
  ];
  await sync(caseId, '4', cycleRows);
  const aggregate = await overview('4');
  assert.equal(aggregate.totalEdges, 4);
  assert.equal(aggregate.totalNodes, 3);
  assert.equal(aggregate.totalTransfers, 5);
  const pair = aggregate.edges.find(edge => edge.from === encoded('a') && edge.to === encoded('b'));
  assert.deepEqual([pair.flowId, pair.count, pair.sourceLoc, pair.time], ['13', 2, '13', '2026-11-25 09:30:01']);
  const neighbors = (accountKey, dataVersion = '4') => graph.neighbors({ caseId, dataVersion, accountKey });
  const nearby = await neighbors(encoded('b'));
  assert.equal(nearby.accountKey, encoded('b'));
  assert.equal(nearby.status.state, 'ready');
  assert.deepEqual([nearby.totalNodes, nearby.totalEdges, nearby.totalTransfers], [3, 3, 4]);
  assert.deepEqual(nearby.edges.map(edge => edge.flowId).sort(), ['13', '14', '16']);
  assert.deepEqual(nearby.edges.find(edge => edge.flowId === '13'), pair);
  assert.equal((await neighbors(encoded('b'), '3')).status.state, 'stale');
  assert.deepEqual((await neighbors(encoded('f'))).nodes, []);
  const cycles = options => graph.cycles({ caseId, dataVersion: '4', ...options });
  const anchored = await cycles({ flowId: '13' });
  assert.deepEqual(anchored.cycles.map(cycle => cycle.steps.map(step => step.flowId)), [['13','14','15']]);
  assert.deepEqual(anchored.cycles[0].steps.map(step => step.sourceLoc), ['13','14','15']);
  assert.equal(anchored.cycles[0].maximumSpanMs, 2999);
  assert.equal(anchored.nodes.length, 3);
  assert.equal((await cycles({ accountKey: encoded('a') })).cycles.length, 3);
  assert.equal((await cycles({ flowId: '17' })).anchorAvailable, false);
  assert.equal((await cycles({ limit: 1 })).truncated, true);

  const accountAt = index => index.toString(16).padStart(64, '0');
  const broadNetwork = Array.from({ length: 780 }, (_, index) => row(300 + index, accountAt(0), accountAt(index + 1)));
  await sync(caseId, '5', broadNetwork);
  const bounded = await overview('5');
  assert.equal(bounded.truncated, true);
  assert.deepEqual([bounded.totalNodes, bounded.totalEdges, bounded.nodes.length], [781, 780, 750]);
  const shown = new Set(bounded.nodes.map(node => node.key));
  assert.ok(bounded.edges.every(edge => shown.has(edge.from) && shown.has(edge.to)));
  const focused = await neighbors(accountAt(0), '5');
  assert.deepEqual([focused.totalNodes, focused.totalEdges, focused.totalTransfers], [781, 780, 780]);
  assert.equal(focused.truncated, false);
  assert.ok(focused.edges.some(edge => !shown.has(edge.to)));
  await graph.purge([caseId]);
  assert.equal((await graph.status({ caseId, dataVersion: '3' })).state, 'missing');
  assert.equal((await overview('4')).status.state, 'missing');
  assert.equal((await graph.status({ caseId: second, dataVersion: '1' })).count, 1);
  assert.equal((await graph.overview({ caseId: second, dataVersion: '1' })).totalEdges, 1);
  await graph.purge([caseId]);
});
