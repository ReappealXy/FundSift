'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const neo4j = require('neo4j-driver');
const { createCycleSearch, clockInterval } = require('./graph-cycle-search.cjs');
const { ensureLocalNeo4j } = require('./local-runtime.cjs');

const defaults = Object.freeze({ uri: 'bolt://127.0.0.1:7687', user: 'neo4j', database: 'neo4j' });
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const VERSION = /^(?:0|[1-9]\d{0,18})(?![\s\S])/u;
const FLOW_ID = /^[1-9]\d{0,18}(?![\s\S])/u;
const ACCOUNT_KEY = /^[a-f0-9]{64}$/u;
const PAGE_SIZE = 500;
const EDGE_LIMIT = 60;
const OVERVIEW_NODES = 750;
const OVERVIEW_EDGES = 2500;
const OVERVIEW_POOL = 10000;
const CYCLE_TRANSFERS = 100000;
const DELETE_BATCH = 1000;
const TX_OPTIONS = { timeout: 30000 };

const TRANSFER_MATCH = `MATCH (payer:FundSiftAccount {scope: $scope, generation: $generation})
  -[e:FUNDSIFT_FLOW {scope: $scope, generation: $generation, kind: 'transfer'}]->
  (payee:FundSiftAccount {scope: $scope, generation: $generation})
  WHERE payer.certain = true AND payee.certain = true AND payer <> payee`;

const GROUP_TRANSFERS = `WITH payer, payee, count(e) AS transferCount, min(e.time) AS firstTime,
  max([e.time, e.flowId, e.amount, e.currency, e.platform, e.sourceLoc, e.sourceSha256, e.focus]) AS recent
  ORDER BY transferCount DESC, recent[0] DESC, payer.accountKey, payee.accountKey`;
const RETURN_TRANSFER_PAIRS = `RETURN payer.accountKey AS from, payer.displayLabel AS fromLabel,
  payee.accountKey AS to, payee.displayLabel AS toLabel, transferCount, firstTime, recent`;

const CYPHER = {
  ensureKey: 'CREATE CONSTRAINT fundsift_v1_account_key IF NOT EXISTS FOR (n:FundSiftAccount) REQUIRE n.key IS UNIQUE',
  ensureCase: 'CREATE CONSTRAINT fundsift_v1_case_key IF NOT EXISTS FOR (n:FundSiftGraph) REQUIRE n.scope IS UNIQUE',
  accountIndex: 'CREATE INDEX fundsift_v1_account_scope IF NOT EXISTS FOR (n:FundSiftAccount) ON (n.scope)',
  status: `MATCH (g:FundSiftGraph {scope: $scope})
    RETURN g.generation AS generation, g.dataVersion AS dataVersion, g.count AS count,
      g.candidateCount AS candidateCount, g.internalCount AS internalCount, g.syncedAt AS syncedAt`,
  deleteAccounts: `MATCH (n:FundSiftAccount {scope: $scope})
    WHERE $keep IS NULL OR n.generation <> $keep
    WITH n LIMIT $limit
    DETACH DELETE n
    RETURN count(*) AS removed`,
  deleteCase: 'MATCH (g:FundSiftGraph {scope: $scope}) DELETE g',
  insert: `UNWIND $rows AS row
    MERGE (own:FundSiftAccount {key: row.own.graphKey})
    ON CREATE SET own.scope = $scope, own.generation = $generation,
      own.accountKey = row.own.key, own.displayLabel = row.own.label, own.certain = row.own.resolved
    MERGE (peer:FundSiftAccount {key: row.peer.graphKey})
    ON CREATE SET peer.scope = $scope, peer.generation = $generation,
      peer.accountKey = row.peer.key, peer.displayLabel = row.peer.label, peer.certain = row.peer.resolved
    WITH row, CASE WHEN row.direction = '进' THEN peer ELSE own END AS payer,
      CASE WHEN row.direction = '进' THEN own ELSE peer END AS payee
    MERGE (payer)-[entry:FUNDSIFT_FLOW {scope: $scope, generation: $generation, flowId: row.flowId}]->(payee)
    SET entry += {focus: row.own.key, sourceSha256: row.sourceSha256, sourceLoc: row.sourceLoc,
      platform: row.platform, time: row.time, amount: row.amount, currency: row.currency,
      direction: row.direction, kind: row.kind, status: row.status}`,
  edgeIndex: 'CREATE INDEX fundsift_v1_flow_lookup IF NOT EXISTS FOR ()-[r:FUNDSIFT_FLOW]-() ON (r.scope, r.generation, r.flowId)',
  count: `MATCH ()-[e:FUNDSIFT_FLOW {scope: $scope, generation: $generation}]->()
    RETURN count(e) AS count, count(CASE WHEN e.kind = 'candidate' THEN 1 END) AS candidates,
      count(CASE WHEN e.kind = 'internal' THEN 1 END) AS internals`,
  publish: `MERGE (g:FundSiftGraph {scope: $scope})
    SET g.generation = $generation, g.dataVersion = $dataVersion, g.count = $count,
      g.candidateCount = $candidateCount, g.internalCount = $internalCount, g.syncedAt = $syncedAt`,
  center: `MATCH (payer:FundSiftAccount)-[e:FUNDSIFT_FLOW {scope: $scope, generation: $generation, flowId: $flowId}]->(payee:FundSiftAccount)
    RETURN e, payer, payee LIMIT 1`,
  adjacent: `UNWIND $anchors AS anchor
    MATCH (account:FundSiftAccount {key: anchor.key})
    CALL {
      WITH account, anchor
      MATCH (account)-[e:FUNDSIFT_FLOW {scope: $scope, generation: $generation}]-(other:FundSiftAccount)
      WHERE e.flowId <> $flowId
        AND (($transfers AND e.kind = 'transfer') OR (NOT $transfers AND e.kind <> 'transfer'))
        AND (anchor.direction = 'both' OR (e.direction IS NOT NULL AND
          ((anchor.direction = 'outgoing' AND startNode(e) = account)
            OR (anchor.direction = 'incoming' AND endNode(e) = account))))
      RETURN DISTINCT e
      ORDER BY e.time DESC, e.flowId
      LIMIT $limit
    }
    RETURN e, startNode(e) AS payer, endNode(e) AS payee`,
  overviewTotals: `${TRANSFER_MATCH}
    WITH payer, payee, count(e) AS transfers
    RETURN count(*) AS totalEdges, sum(transfers) AS totalTransfers`,
  overviewAccounts: `MATCH (n:FundSiftAccount {scope: $scope, generation: $generation, certain: true})
    WHERE EXISTS {
      MATCH (n)-[:FUNDSIFT_FLOW {scope: $scope, generation: $generation, kind: 'transfer'}]-
        (other:FundSiftAccount {scope: $scope, generation: $generation, certain: true})
      WHERE n <> other
    }
    RETURN count(n) AS totalNodes`,
  overview: `${TRANSFER_MATCH}
    ${GROUP_TRANSFERS}
    LIMIT $limit
    ${RETURN_TRANSFER_PAIRS}`,
  neighbors: `MATCH (account:FundSiftAccount {key: $key, scope: $scope, generation: $generation, certain: true})
    -[e:FUNDSIFT_FLOW {scope: $scope, generation: $generation, kind: 'transfer'}]-
    (other:FundSiftAccount {scope: $scope, generation: $generation, certain: true})
    WHERE account <> other
    WITH startNode(e) AS payer, endNode(e) AS payee, e
    ${GROUP_TRANSFERS}
    ${RETURN_TRANSFER_PAIRS}`,
  account: `MATCH (account:FundSiftAccount {key: $key, scope: $scope, generation: $generation})
    RETURN account.displayLabel AS label, account.certain AS certain`,
  cycles: `${TRANSFER_MATCH}
    AND ($firstDate IS NULL OR e.time >= $firstDate)
    AND ($lastDate IS NULL OR e.time < $lastDate)
    RETURN payer.accountKey AS from, payer.displayLabel AS fromLabel,
      payee.accountKey AS to, payee.displayLabel AS toLabel,
      e.flowId AS flowId, e.focus AS focus, e.time AS time, e.amount AS amount, e.currency AS currency,
      e.platform AS platform, e.sourceLoc AS sourceLoc, e.sourceSha256 AS sourceSha256, e.direction AS direction
    ORDER BY CASE WHEN e.flowId = $anchorId THEN 0 WHEN payer.accountKey = $accountKey THEN 1 ELSE 2 END, time DESC, flowId DESC
    LIMIT $limit`,
};

function fail(code, message) {
  throw Object.assign(new Error(message), { code: 'FS_GRAPH_' + code });
}

function normalizeUri(value) {
  if (typeof value !== 'string') fail('CONFIG', '请输入本机 Neo4j 的 Bolt 地址。');
  const match = /^bolt:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(value.trim());
  const port = match?.[2] ? Number(match[2]) : 7687;
  if (!match || port < 1 || port > 65535) {
    fail('CONFIG', '请使用本机 Bolt 地址，例如 bolt://127.0.0.1:7687。');
  }
  const host = match[1].toLowerCase() === 'localhost' ? '127.0.0.1' : match[1];
  return `bolt://${host}:${port}`;
}

function validateFields(value) {
  if (!value || Array.isArray(value) || typeof value.user !== 'string' || !value.user.trim() ||
      value.user.length > 128 || /[\p{Cc}]/u.test(value.user) ||
      typeof value.database !== 'string' || !/^[a-z\d][a-z\d.-]{0,62}$/i.test(value.database.trim())) {
    fail('CONFIG', '请填写 Neo4j 用户名及有效的数据库名。');
  }
  return { uri: normalizeUri(value.uri), user: value.user.trim(), database: value.database.trim().toLowerCase() };
}

function checkContext(caseId, dataVersion) {
  if (typeof caseId !== 'string' || !UUID.test(caseId) ||
      typeof dataVersion !== 'string' || !VERSION.test(dataVersion)) {
    fail('INPUT', '案件或数据版本无效。');
  }
}

function publicConfig(profile) {
  if (!profile) return { ...defaults, passwordSet: false };
  const { uri, user, database, encryptedPassword } = profile;
  return { uri, user, database, passwordSet: Boolean(encryptedPassword) };
}

function graphStatus(record, dataVersion) {
  if (!record) return { state: 'missing', dataVersion, count: 0, skipped: 0, candidateCount: 0, internalCount: 0, syncedAt: null };
  return {
    state: record.get('dataVersion') === dataVersion ? 'ready' : 'stale',
    dataVersion: record.get('dataVersion'), count: Number(record.get('count')),
    candidateCount: Number(record.get('candidateCount')), internalCount: Number(record.get('internalCount')),
    skipped: 0, syncedAt: record.get('syncedAt'),
  };
}

function graphRow(record, level, nodes) {
  const { properties: e } = record.get('e');
  const payer = record.get('payer').properties;
  const payee = record.get('payee').properties;
  for (const node of [payer, payee]) {
    nodes.set(node.accountKey, { key: node.accountKey, label: node.displayLabel, certain: node.certain });
  }
  return {
    flowId: e.flowId, from: payer.accountKey, to: payee.accountKey, focus: e.focus,
    sourceSha256: e.sourceSha256, sourceLoc: e.sourceLoc, platform: e.platform ?? null,
    time: e.time ?? null, amount: e.amount ?? null, currency: e.currency ?? null,
    direction: e.direction ?? null, kind: e.kind, candidate: e.kind === 'candidate', level,
  };
}

function overviewNode(key, label, latestDate, certain = true) {
  // Stored generations already encode the platform and optional tail in the
  // masked account label, so older synchronized cases can open immediately.
  const bank = /^(.+?)账户 · /u.exec(label)?.[1] ?? '';
  const tail = /(?:^| · )尾号 (\d{4}) · /u.exec(label)?.[1] ?? '';
  return { key, label, certain, bank, tail, latestDate };
}

function summaryNetwork(records, bounded = true) {
  const accounts = new Map();
  const peers = new Map();
  const pairs = records.map(record => {
    const from = record.get('from');
    const to = record.get('to');
    const [time, flowId, amount, currency, platform, sourceLoc, sourceSha256, focus] = record.get('recent');
    for (const [key, other, label] of [[from, to, record.get('fromLabel')], [to, from, record.get('toLabel')]]) {
      if (bounded) {
        if (!peers.has(key)) peers.set(key, new Set());
        peers.get(key).add(other);
      }
      accounts.set(key, label);
    }
    return {
      from, to, count: Number(record.get('transferCount')),
      firstDate: record.get('firstTime')?.slice(0, 10) ?? null, latestDate: time?.slice(0, 10) ?? null,
      flowId, time, amount, currency, platform, sourceLoc, sourceSha256, focus, kind: 'transfer',
    };
  });
  // Keep intersecting paths visible at high density. Within each group the
  // query's frequency, time and account order stays deterministic.
  if (bounded) {
    const core = edge => peers.get(edge.from).size > 1 && peers.get(edge.to).size > 1;
    pairs.sort((left, right) => Number(core(right)) - Number(core(left)));
  }
  const nodes = new Map();
  const edges = [];
  let firstDate = null;
  let lastDate = null;
  for (const edge of pairs) {
    const missing = Number(!nodes.has(edge.from)) + Number(!nodes.has(edge.to));
    if (bounded && nodes.size + missing > OVERVIEW_NODES) continue;
    for (const key of [edge.from, edge.to]) {
      const node = nodes.get(key);
      if (!node || (edge.latestDate ?? '') > (node.latestDate ?? '')) {
        nodes.set(key, overviewNode(key, accounts.get(key), edge.latestDate));
      }
    }
    edges.push(edge);
    if (edge.firstDate && (!firstDate || edge.firstDate < firstDate)) firstDate = edge.firstDate;
    if (edge.latestDate && (!lastDate || edge.latestDate > lastDate)) lastDate = edge.latestDate;
    if (bounded && edges.length === OVERVIEW_EDGES) break;
  }
  return { nodes: [...nodes.values()], edges, firstDate, lastDate };
}

function cycleWindow(time, days) {
  const interval = clockInterval(time);
  if (!interval) return null;
  const date = new Date(interval.start + 8 * 60 * 60 * 1000);
  const firstDate = date.toISOString().slice(0, 10);
  date.setUTCDate(date.getUTCDate() + days + 1);
  return { firstDate, lastDate: date.toISOString().slice(0, 10) };
}

function cycleTransfer(record) {
  const keys = ['from', 'to', 'flowId', 'focus', 'time', 'amount', 'currency', 'platform', 'sourceLoc', 'sourceSha256', 'direction'];
  const step = Object.fromEntries(keys.map(key => [key, record.get(key)]));
  const from = overviewNode(step.from, record.get('fromLabel'), null);
  const to = overviewNode(step.to, record.get('toLabel'), null);
  return { id: step.flowId, fromNode: from, toNode: to, timeStart: step.time, amountMinor: step.amount, ...step, kind: 'transfer' };
}

function boltError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code.startsWith('FS_')) throw error;
  if (code.includes('Unauthorized') || code.includes('CredentialsExpired')) {
    fail('AUTH', 'Neo4j 身份验证失败。请核对用户名和密码。');
  }
  if (code.includes('Forbidden')) fail('PERMISSION', '当前 Neo4j 用户缺少读写图谱或创建索引的权限。');
  if (code.includes('DatabaseNotFound')) fail('DATABASE', '指定的 Neo4j 数据库不存在。');
  if (code.includes('TimedOut') || code.includes('Timeout')) fail('TIMEOUT', 'Neo4j 操作超时，请稍后重试。');
  if (['ServiceUnavailable', 'SessionExpired', 'ECONNREFUSED', 'ECONNRESET'].includes(code)) {
    fail('OFFLINE', '无法连接本机 Neo4j，请确认服务已启动并核对端口。');
  }
  fail('OPERATION', 'Neo4j 操作失败，请检查本机服务和数据库配置后重试。');
}

function createGraphService({ directory, safeStorage, driverFactory = neo4j.driver,
  prepareConnection = driverFactory === neo4j.driver ? ensureLocalNeo4j : null }) {
  const configPath = path.join(directory, 'graph-settings.json');

  function readProfile() {
    try {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (data.version !== 1 || !UUID.test(data.namespace) || typeof data.encryptedPassword !== 'string' ||
          !data.encryptedPassword || !Array.isArray(data.indexedCases) ||
          data.indexedCases.some(id => typeof id !== 'string' || !UUID.test(id))) throw new Error('settings');
      return { ...data, ...validateFields(data) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      fail('SETTINGS', '无法读取本机 Neo4j 设置。');
    }
  }

  function writeProfile(profile) {
    const temporary = `${configPath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(profile, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, configPath);
    } catch {
      fail('SETTINGS', '无法保存本机 Neo4j 设置。');
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* Keep the original write error. */ }
    }
  }

  function decrypt(profile) {
    try {
      return safeStorage.decryptString(Buffer.from(profile.encryptedPassword, 'base64'));
    } catch {
      fail('AUTH', '无法读取保存的 Neo4j 密码，请重新输入。');
    }
  }

  function credentials(input, previous) {
    const fields = validateFields(input);
    const password = input.password ?? '';
    if (typeof password !== 'string' || password.length > 4096) fail('AUTH', 'Neo4j 密码格式无效。');
    const sameLogin = previous && fields.uri === previous.uri && fields.user === previous.user;
    if (!password && !sameLogin) fail('AUTH', '请输入 Neo4j 密码。');
    return { ...fields, password: password || decrypt(previous) };
  }

  async function connect(profile, fn, password = undefined) {
    let driver;
    let session;
    try {
      const auth = neo4j.auth.basic(profile.user, password ?? decrypt(profile));
      await prepareConnection?.(profile);
      driver = driverFactory(profile.uri, auth, {
        connectionTimeout: 5000, connectionAcquisitionTimeout: 8000, maxTransactionRetryTime: 10000,
        maxConnectionPoolSize: 3,
      });
      session = driver.session({ database: profile.database });
      return await fn(session);
    } catch (error) {
      boltError(error);
    } finally {
      await session?.close().catch(() => {});
      await driver?.close().catch(() => {});
    }
  }

  async function getGraph(session, scope) {
    const result = await session.executeRead(tx => tx.run(CYPHER.status, { scope }), TX_OPTIONS);
    return result.records[0];
  }

  async function clearAccounts(session, scope, keep = null) {
    const parameters = { scope, keep, limit: neo4j.int(DELETE_BATCH) };
    while (true) {
      const result = await session.executeWrite(tx => tx.run(CYPHER.deleteAccounts, parameters), TX_OPTIONS);
      if (Number(result.records[0].get('removed')) < DELETE_BATCH) return;
    }
  }

  const scopeKey = (profile, caseId) => `${profile.namespace}:${caseId}`;
  const nodeKey = (scope, generation, accountKey) => `${scope}:${generation}:${accountKey}`;

  async function connectTest(config) {
    await connect(config, session => session.executeRead(tx => tx.run('RETURN 1 AS ready'), TX_OPTIONS), config.password);
    return { connected: true };
  }

  async function readPublished(caseId, dataVersion, empty, read) {
    checkContext(caseId, dataVersion);
    const profile = readProfile();
    const missing = graphStatus(null, dataVersion);
    if (!profile) return { ...empty, status: { ...missing, state: 'unconfigured' } };
    if (!profile.indexedCases.includes(caseId)) return { ...empty, status: missing };
    const scope = scopeKey(profile, caseId);
    return connect(profile, session => session.executeRead(async tx => {
      const snapshot = (await tx.run(CYPHER.status, { scope })).records[0];
      const status = graphStatus(snapshot, dataVersion);
      if (status.state !== 'ready') return { ...empty, status };
      const generation = snapshot.get('generation');
      const result = await read(tx, { scope, generation });
      const current = (await tx.run(CYPHER.status, { scope })).records[0];
      if (current?.get('generation') !== generation) fail('STALE', '查询期间案件图谱已变化，请刷新后重试。');
      return { ...result, status };
    }, TX_OPTIONS));
  }

  return {
    configuration: () => publicConfig(readProfile()),

    async test(input) {
      return connectTest(credentials(input, readProfile()));
    },

    async save(input) {
      const previous = readProfile();
      const { password, ...fields } = credentials(input, previous);
      if (previous?.indexedCases.length && (fields.uri !== previous.uri || fields.database !== previous.database)) {
        fail('DESTINATION', '当前数据库仍保存案件图谱。请先清除已有图谱，再更改 Neo4j 地址或数据库。');
      }
      await connectTest({ ...fields, password });
      let encryptedPassword;
      try {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('encryption');
        encryptedPassword = safeStorage.encryptString(password).toString('base64');
      } catch {
        fail('SETTINGS', '系统凭据加密服务不可用，无法保存 Neo4j 密码。');
      }
      const profile = { version: 1, ...fields, encryptedPassword,
        namespace: previous?.namespace ?? randomUUID(), indexedCases: previous?.indexedCases ?? [] };
      writeProfile(profile);
      return publicConfig(profile);
    },

    async status({ caseId, dataVersion }) {
      checkContext(caseId, dataVersion);
      const profile = readProfile();
      const empty = graphStatus(null, dataVersion);
      if (!profile) return { ...empty, state: 'unconfigured' };
      if (!profile.indexedCases.includes(caseId)) return empty;
      return connect(profile, async session => graphStatus(await getGraph(session, scopeKey(profile, caseId)), dataVersion));
    },

    async overview({ caseId, dataVersion }) {
      const empty = { nodes: [], edges: [], totalNodes: 0, totalEdges: 0, totalTransfers: 0,
        firstDate: null, lastDate: null, truncated: false };
      return readPublished(caseId, dataVersion, empty, async (tx, params) => {
        const totals = (await tx.run(CYPHER.overviewTotals, params)).records[0];
        const accounts = (await tx.run(CYPHER.overviewAccounts, params)).records[0];
        const totalNodes = Number(accounts.get('totalNodes'));
        const totalEdges = Number(totals.get('totalEdges'));
        const totalTransfers = Number(totals.get('totalTransfers'));
        const result = await tx.run(CYPHER.overview, { ...params, limit: neo4j.int(OVERVIEW_POOL) });
        const network = summaryNetwork(result.records);
        return { ...network, totalNodes, totalEdges, totalTransfers, truncated: network.edges.length < totalEdges };
      });
    },

    async neighbors({ caseId, dataVersion, accountKey }) {
      if (typeof accountKey !== 'string' || !ACCOUNT_KEY.test(accountKey)) {
        fail('INPUT', '请选择有效的账户。');
      }
      const empty = { accountKey, nodes: [], edges: [], totalNodes: 0, totalEdges: 0, totalTransfers: 0,
        firstDate: null, lastDate: null, truncated: false };
      return readPublished(caseId, dataVersion, empty, async (tx, params) => {
        const query = { ...params, key: nodeKey(params.scope, params.generation, accountKey) };
        const { records } = await tx.run(CYPHER.neighbors, query);
        const network = summaryNetwork(records, false);
        if (!network.nodes.length) {
          const account = (await tx.run(CYPHER.account, query)).records[0];
          if (account) network.nodes.push(overviewNode(accountKey, account.get('label'), null, account.get('certain')));
        }
        return { ...empty, ...network, totalNodes: network.nodes.length, totalEdges: network.edges.length,
          totalTransfers: network.edges.reduce((total, edge) => total + edge.count, 0) };
      });
    },

    async cycles({ caseId, dataVersion, accountKey, flowId, maxHops = 4, days = 30, limit = 20 }) {
      if (accountKey !== undefined && (typeof accountKey !== 'string' || !ACCOUNT_KEY.test(accountKey)) ||
          flowId !== undefined && (typeof flowId !== 'string' || !FLOW_ID.test(flowId)) ||
          accountKey !== undefined && flowId !== undefined ||
          !Number.isSafeInteger(maxHops) || maxHops < 2 || maxHops > 6 ||
          !Number.isSafeInteger(days) || days < 1 || days > 365 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        fail('INPUT', '请选择有效的起点、交易笔数及时间范围。');
      }
      const empty = { nodes: [], cycles: [], truncated: false, reason: null, examined: 0, anchorAvailable: flowId === undefined };
      return readPublished(caseId, dataVersion, empty, async (tx, params) => {
        let range = { firstDate: null, lastDate: null };
        let payerKey = accountKey ?? null;
        if (flowId !== undefined) {
          const center = (await tx.run(CYPHER.center, { ...params, flowId })).records[0];
          const entry = center?.get('e')?.properties;
          if (entry?.kind !== 'transfer') return empty;
          range = cycleWindow(entry.time, days);
          if (!range) return empty;
          payerKey = center.get('payer').properties.accountKey;
        }
        const result = await tx.run(CYPHER.cycles, {
          ...params, ...range, accountKey: payerKey, anchorId: flowId ?? null, limit: neo4j.int(CYCLE_TRANSFERS + 1),
        });
        const scannedLimit = result.records.length > CYCLE_TRANSFERS;
        const transfers = result.records.slice(0, CYCLE_TRANSFERS).map(cycleTransfer);
        const found = createCycleSearch(transfers).find({
          startAccount: accountKey, startTransfer: flowId, maxHops, maxDays: days, limit,
        });
        const nodes = new Map();
        const cycles = found.cycles.map(({ transfers: steps, ...cycle }) => ({
          ...cycle,
          steps: steps.map(({ id, fromNode, toNode, timeStart, amountMinor, ...step }) => {
            nodes.set(fromNode.key, fromNode);
            nodes.set(toNode.key, toNode);
            return step;
          }),
        }));
        return { ...found, cycles, nodes: [...nodes.values()], truncated: found.truncated || scannedLimit,
          reason: found.reason ?? (scannedLimit ? 'data-limit' : null) };
      });
    },

    async sync({ caseId, dataVersion, readPage, readVersion, onProgress }) {
      checkContext(caseId, dataVersion);
      const profile = readProfile();
      if (!profile) fail('CONFIG', '请先连接本机 Neo4j。');
      const scope = scopeKey(profile, caseId);
      const generation = randomUUID();
      return connect(profile, async session => {
        for (const ddl of [CYPHER.ensureKey, CYPHER.ensureCase, CYPHER.accountIndex, CYPHER.edgeIndex]) {
          await session.executeWrite(tx => tx.run(ddl), TX_OPTIONS);
        }
        const previous = await getGraph(session, scope);
        const previousGeneration = previous?.get('generation') ?? null;
        if (!profile.indexedCases.includes(caseId)) {
          profile.indexedCases.push(caseId);
          writeProfile(profile);
        }
        await clearAccounts(session, scope, previousGeneration);

        let cursor = null;
        let total;
        let written = 0;
        do {
          const page = await readPage({ cursor, limit: PAGE_SIZE, dataVersion });
          if (page.caseId !== caseId || page.dataVersion !== dataVersion) fail('STALE', '案件流水已变化，请重新同步图谱。');
          if (cursor === null) total = page.total;
          const rows = page.rows.map(row => ({
            ...row,
            own: { ...row.own, graphKey: nodeKey(scope, generation, row.own.key) },
            peer: { ...row.peer, graphKey: nodeKey(scope, generation, row.peer.key) },
          }));
          if (rows.length) await session.executeWrite(tx => tx.run(CYPHER.insert, { scope, generation, rows }), TX_OPTIONS);
          written += rows.length;
          onProgress?.({ totalRows: Number(total), writtenRows: written });
          if (page.nextCursor && (!rows.length || page.nextCursor === cursor)) fail('SYNC', '流水同步进度无法核对，请重新同步。');
          cursor = page.nextCursor;
        } while (cursor);

        if (String(written) !== total) fail('SYNC', '流水数量与同步结果不符，请重新同步。');
        if (readVersion && await readVersion() !== dataVersion) fail('STALE', '案件流水已变化，请重新同步图谱。');
        const syncedAt = new Date().toISOString();
        const published = await session.executeWrite(async tx => {
          const result = await tx.run(CYPHER.count, { scope, generation });
          const counts = result.records[0];
          if (String(counts.get('count')) !== total) fail('SYNC', 'Neo4j 流水数量核对未通过，请重新同步。');
          const count = counts.get('count');
          const candidateCount = counts.get('candidates');
          const internalCount = counts.get('internals');
          await tx.run(CYPHER.publish, { scope, generation, dataVersion, count, candidateCount, internalCount, syncedAt });
          return { state: 'ready', dataVersion, count: written, skipped: 0, candidateCount: Number(candidateCount), internalCount: Number(internalCount), syncedAt };
        }, TX_OPTIONS);
        // A failed cleanup leaves the complete graph active and can be retried on the next sync or purge.
        await clearAccounts(session, scope, generation).catch(() => {});
        return published;
      });
    },

    async query({ caseId, dataVersion, flowId, depth, hops, direction = 'both' }) {
      checkContext(caseId, dataVersion);
      const levels = depth ?? hops ?? 1;
      if (typeof flowId !== 'string' || !FLOW_ID.test(flowId) ||
          ![1, 2].includes(levels) || !['both', 'incoming', 'outgoing'].includes(direction)) {
        fail('INPUT', '请选择有效的流水、查询方向和层级。');
      }
      const profile = readProfile();
      const empty = { center: null, nodes: [], edges: [], truncated: false };
      if (!profile) return { ...empty, status: { ...graphStatus(null, dataVersion), state: 'unconfigured' } };
      if (!profile.indexedCases.includes(caseId)) return { ...empty, status: graphStatus(null, dataVersion) };
      const scope = scopeKey(profile, caseId);
      return connect(profile, session => session.executeRead(async tx => {
        const snapshot = (await tx.run(CYPHER.status, { scope })).records[0];
        const status = graphStatus(snapshot, dataVersion);
        if (status.state !== 'ready') return { ...empty, status };
        const generation = snapshot.get('generation');
        const params = { scope, generation, flowId };
        const centerRecord = (await tx.run(CYPHER.center, params)).records[0];
        if (!centerRecord) return { ...empty, status };
        const nodes = new Map();
        const center = graphRow(centerRecord, 0, nodes);
        const edges = new Map([[flowId, center]]);
        let truncated = false;
        async function neighbors(accounts, level, transfers) {
          if (!accounts.length) return;
          const anchors = accounts.map(anchor => ({ key: nodeKey(scope, generation, anchor.account), direction: anchor.direction }));
          const result = await tx.run(CYPHER.adjacent, {
            ...params, anchors, transfers, limit: neo4j.int(EDGE_LIMIT + 1),
          });
          for (const record of result.records) {
            if (edges.has(record.get('e').properties.flowId)) continue;
            if (edges.size >= EDGE_LIMIT) {
              truncated = true;
              break;
            }
            const edge = graphRow(record, level, nodes);
            edges.set(edge.flowId, edge);
          }
        }

        const anchors = [{ account: center.focus, direction }];
        await neighbors(anchors, 1, true);
        if (levels === 2 && !truncated) {
          const next = new Map();
          for (const edge of edges.values()) {
            if (edge.kind !== 'transfer' || !edge.direction) continue;
            const outgoing = edge.from === center.focus;
            const step = outgoing ? 'outgoing' : 'incoming';
            const account = outgoing ? edge.to : edge.from;
            if (account !== center.focus && (direction === 'both' || direction === step)) {
              next.set(`${account}:${step}`, { account, direction: step });
            }
          }
          await neighbors([...next.values()], 2, true);
        }
        // Reserve the result limit for traceable paths before adding nearby leads.
        if (!truncated) await neighbors(anchors, 1, false);
        return { status, center, nodes: [...nodes.values()], edges: [...edges.values()], truncated };
      }, TX_OPTIONS));
    },

    async purge(caseIds) {
      if (!Array.isArray(caseIds) || caseIds.some(id => typeof id !== 'string' || !UUID.test(id))) {
        fail('INPUT', '要清除的案件编号无效。');
      }
      const profile = readProfile();
      const known = profile?.indexedCases.filter(id => caseIds.includes(id)) ?? [];
      if (!known.length) return;
      await connect(profile, async session => {
        for (const caseId of known) {
          const scope = scopeKey(profile, caseId);
          await session.executeWrite(tx => tx.run(CYPHER.deleteCase, { scope }), TX_OPTIONS);
          await clearAccounts(session, scope);
        }
      });
      profile.indexedCases = profile.indexedCases.filter(id => !known.includes(id));
      writeProfile(profile);
    },
  };
}

module.exports = { createGraphService };
