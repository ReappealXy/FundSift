'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const executable = process.argv[2] ? path.resolve(process.argv[2]) : require('electron');
const packaged = Boolean(process.argv[2]);
const version = require('../package.json').version;

async function startAnalysisFixture() {
  const fixture = {
    name: '本地验收模型', apiKey: 'fundsift-smoke-synthetic-key', model: 'smoke-chat',
    manualModel: 'manual-smoke-chat', question: '请核对这条合成记录', stopQuestion: '请生成一条可停止的回复',
    retryQuestion: '请生成一条可重试的回复', reasoning: '**核对步骤**',
    opening: '## 研判结果\n\n', replyTail: '**可核对**\n\n<div class="smoke-raw-html">原样显示</div>',
    partial: '已收到部分回复', retried: '重试成功',
    flowQuestion: '请比较我选中的流水', flowFollowup: '这笔还需要核对什么？',
    flowAnswer: '请核对 [流水 1]，对照 [流水 2]。代码示例 `[流水 1]`。',
  };
  const requests = [];
  let finishReply, stopDisconnected = false, retryCount = 0;
  function chunk(response, delta) {
    response.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  }
  function finish(response, content) {
    chunk(response, { content });
    response.end('data: [DONE]\n\n');
  }
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/finish-reply') {
      if (!finishReply) return response.writeHead(409).end();
      finishReply();
      finishReply = undefined;
      return response.writeHead(204).end();
    }
    if (request.headers.authorization !== 'Bearer ' + fixture.apiKey) return response.writeHead(401).end();
    if (request.method === 'GET' && request.url === '/v1/models') {
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: fixture.model }] }));
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    try {
      let raw = '';
      request.setEncoding('utf8');
      for await (const body of request) raw += body;
      const input = JSON.parse(raw);
      const question = input.messages.at(-1).content;
      requests.push(input);
      if (question === fixture.retryQuestion && ++retryCount === 1) {
        return response.writeHead(503).end('Synthetic transient failure');
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (question === fixture.question) {
        chunk(response, { reasoning_content: fixture.reasoning });
        chunk(response, { content: fixture.opening });
        finishReply = () => finish(response, fixture.replyTail);
      } else if (question === fixture.stopQuestion) {
        response.once('close', () => { stopDisconnected = !response.writableEnded; });
        chunk(response, { content: fixture.partial });
      } else if (question.startsWith(fixture.flowQuestion) || question === fixture.flowFollowup) {
        finish(response, fixture.flowAnswer);
      } else finish(response, fixture.retried);
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  fixture.url = origin + '/v1';
  fixture.finishUrl = origin + '/finish-reply';
  return {
    fixture,
    verify() {
      assert.equal(requests.length, 6, 'ordinary chat lifecycle and two explicit flow-analysis requests');
      assert.ok(stopDisconnected, 'stop disconnected the unfinished HTTP response');
      const [first, stopped, failed, retried] = requests;
      for (const request of requests) {
        assert.equal(request.model, fixture.model);
        assert.equal(request.stream, true);
        assert.doesNotMatch(JSON.stringify(request), /合成验收案|M0-SMOKE|核对步骤/);
      }
      assert.deepEqual(first.messages, [{ role: 'user', content: fixture.question }]);
      assert.deepEqual(stopped.messages, [...first.messages,
        { role: 'assistant', content: fixture.opening + fixture.replyTail },
        { role: 'user', content: fixture.stopQuestion },
      ]);
      assert.deepEqual(failed.messages, [...stopped.messages.slice(0, -1), { role: 'user', content: fixture.retryQuestion }]);
      assert.deepEqual(retried.messages, failed.messages);
      const [flow, followup] = requests.slice(4);
      assert.equal(flow.messages.length, 1, 'selected flows start a separate session');
      const content = flow.messages[0].content;
      assert.ok(content.startsWith(fixture.flowQuestion));
      assert.doesNotMatch(content, /0000000000000000000[12]|合成主体|合成对手|synthetic|sourceSha256|交易明细!|流水 2/);
      const [record] = JSON.parse(content.slice(content.lastIndexOf('\n') + 1));
      assert.equal(record.流水编号, '流水 1');
      assert.equal(record.本方账号尾号, '0001');
      assert.equal(record.本方银行卡尾号, '0002');
      assert.equal(record.金额, '-1.01');
      assert.equal(record.币种, 'CNY');
      assert.deepEqual(followup.messages, [...flow.messages, { role: 'assistant', content: fixture.flowAnswer },
        { role: 'user', content: fixture.flowFollowup }]);
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function launch(config, configPath) {
  await fs.writeFile(configPath, JSON.stringify(config));
  return new Promise((resolve, reject) => {
    const env = { ...process.env, FUNDSIFT_SMOKE_CONFIG: configPath };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(executable, packaged ? [] : ['.'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Smoke run timed out\n' + output.slice(-3000))); }, 55000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', async code => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(await fs.readFile(config.result, 'utf8'));
        if (!result.ok || code !== 0) throw new Error(JSON.stringify(result) + '\n' + output.slice(-3000));
        resolve(result);
      } catch (error) { reject(new Error(error.message + '\n' + output.slice(-3000))); }
    });
  });
}

async function seed(script, ...args) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/run-electron-node.cjs', script, ...args], {
      cwd: root, windowsHide: true, stdio: 'inherit'
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Smoke fixture failed: ' + code)));
  });
}

(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fundsift-m0-smoke-'));
  const profile = path.join(temp, 'profile');
  const workspace = path.join(temp, 'workspace');
  await fs.mkdir(profile);
  const output = path.join(root, 'artifacts', 'm0-hardening-' + version + (packaged ? '-packaged' : '-development'));
  await fs.mkdir(output, { recursive: true });
  const results = [];
  const { createImportFixtures, createFailedImportFixture, createCcbFixture } = require('./import-smoke-fixtures.cjs');
  const importDirectory = path.join(temp, 'import-fixtures');
  const importFixtures = createImportFixtures(importDirectory);
  const failedFixture = createFailedImportFixture(importDirectory);
  const graphUri = process.env.FUNDSIFT_GRAPH_TEST_URI;
  let graph;
  if (graphUri) {
    const password = process.env.FUNDSIFT_GRAPH_TEST_PASSWORD;
    if (!password) throw new Error('Set FUNDSIFT_GRAPH_TEST_PASSWORD for the isolated Neo4j instance.');
    const { HEADERS, FORMAT_KEY } = require('../code/desktop/ccb-account.cjs');
    const filePath = path.join(importDirectory, 'synthetic-graph.xlsx');
    const account = '100000000000000000';
    const row = (from, to, amount, bank = '中国建设银行') => {
      const fields = { 账号: account + from, 对方账号: account + to, 对方行名: bank, 币种: '人民币元',
        交易日期: '2026-02-28', 交易时间: '12:34:56', 借贷方向: '借', 交易金额: amount };
      return HEADERS.map(header => fields[header] ?? '');
    };
    createCcbFixture(filePath, [row(1, 2, '25.51'), row(2, 3, '10.00'), row(1, 4, '5.05', '中国工商银行')]);
    graph = { uri: graphUri, user: 'neo4j', database: 'neo4j', password, filePath, formatKey: FORMAT_KEY };
  }
  const batchFolder = path.join(temp, 'batch-fixtures');
  const batchNested = path.join(batchFolder, 'nested');
  await fs.mkdir(batchNested, { recursive: true });
  await fs.copyFile(importFixtures[1].filePath, path.join(batchFolder, 'first.txt'));
  await fs.copyFile(importFixtures[1].filePath, path.join(batchNested, 'duplicate.txt'));
  await fs.copyFile(failedFixture.filePath, path.join(batchNested, 'malformed.csv'));
  const exportFolder = path.join(temp, 'export-output');
  await fs.mkdir(exportFolder);
  const legacyWorkspace = path.join(temp, 'legacy-workspace'), legacyProfile = path.join(temp, 'legacy-profile');
  await seed('scripts/seed-v1-smoke.cjs', legacyWorkspace, legacyProfile);
  const upgrade = { phase: 'upgrade', profile: legacyProfile, workspace: legacyWorkspace, result: path.join(output, 'upgrade.json'), screenshot: path.join(output, 'upgrade.png') };
  results.push(await launch(upgrade, path.join(temp, 'upgrade.json')));
  console.log('PASS ' + (packaged ? 'packaged ' : '') + 'v1 upgrade');
  const analysis = await startAnalysisFixture();
  try {
    for (const phase of ['create', 'reopen']) {
      if (phase === 'reopen') await seed('scripts/import-smoke-fixtures.cjs', workspace, importDirectory);
      const config = { phase, profile, workspace, analysis: analysis.fixture, ...(phase === 'create' ? {
        graph,
        importFixtures: [...importFixtures, importFixtures[0], failedFixture], exportFolder
      } : {batchFolder}), result: path.join(output, phase + '.json'), screenshot: path.join(output, phase + '.png') };
      results.push(await launch(config, path.join(temp, phase + '.json')));
      console.log('PASS ' + (packaged ? 'packaged ' : '') + phase);
    }
    analysis.verify();
    console.log('PASS ' + (packaged ? 'packaged ' : '') + 'analysis workbench model request lifecycle');
    if (graph) console.log('PASS ' + (packaged ? 'packaged ' : '') + 'live Neo4j desktop graph lifecycle');
  } finally { await analysis.close(); }
  console.log('Screenshots and results:', output);
  console.log('Synthetic temporary workspace:', temp);
})().catch(error => { console.error(error); process.exitCode = 1; });
