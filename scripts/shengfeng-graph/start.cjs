'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const neo4j = require('neo4j-driver');
const { startGraph } = require('./runtime.cjs');
const { importGraph, openEvidence, readGraph, readSummary } = require('./store.cjs');
const { startViewer } = require('./viewer.cjs');

function writePointer(file, value) {
  const pending = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(pending, value, { flag: 'wx' });
  fs.renameSync(pending, file);
}

async function launch() {
  const { values } = parseArgs({ options: { 'case-root': { type: 'string' }, input: { type: 'string' }, port: { type: 'string' } } });
  if (!values['case-root'] || values.port !== undefined && (!/^\d{1,5}$/u.test(values.port) || Number(values.port) > 65535)) {
    throw new Error('使用方法 node start.cjs --case-root <案件目录> [--input <已提取的底稿目录>] [--port <0–65535>]');
  }
  const caseRoot = fs.realpathSync(values['case-root']);
  const base = path.join(caseRoot, 'C中间件', '资金回流图谱');
  const pointer = path.join(base, 'current.json');
  const urlFile = path.join(base, 'viewer-url.txt');
  const input = values.input && fs.realpathSync(values.input);
  let build;
  if (input) {
    readSummary(input, 'summary.json');
    fs.mkdirSync(base, { recursive: true });
    build = `graph-${randomUUID()}`;
    fs.mkdirSync(path.join(base, build));
  } else {
    if (!fs.existsSync(pointer)) throw new Error('此案件尚未生成回流图谱。首次启动时请提供 --input。');
    build = JSON.parse(fs.readFileSync(pointer, 'utf8')).build;
    if (typeof build !== 'string' || !/^graph-[a-f0-9-]{36}$/u.test(build)) throw new Error('图谱目录索引格式无效。');
  }
  const directory = path.join(base, build);
  let runtime;
  let driver;
  let evidence;
  let viewer;
  let shutdown;
  let stopped = false;
  const stopRequested = new Promise(resolve => { shutdown = resolve; });
  const requestStop = () => { stopped = true; shutdown(); };
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  try {
    runtime = await startGraph({ storeDir: path.join(directory, 'neo4j-data') });
    driver = neo4j.driver(runtime.uri, neo4j.auth.basic(runtime.username, runtime.password), { maxConnectionPoolSize: 5 });
    await driver.verifyConnectivity();
    const summary = input ? await importGraph(driver, input, directory, message => console.log(message)) : readSummary(directory);
    if (stopped) return;
    const graph = await readGraph(driver, summary);
    evidence = openEvidence(directory, summary);
    viewer = await startViewer({ graph, summary, evidence, caseRoot, port: Number(values.port ?? 0) });
    if (input) writePointer(pointer, JSON.stringify({ build, updatedAt: summary.updatedAt }) + '\n');
    writePointer(urlFile, viewer.url + '\n');
    console.log(`资金回流查询 ${viewer.url}`);
    await stopRequested;
  } finally {
    if (viewer) {
      await viewer.close();
      if (fs.existsSync(urlFile) && fs.readFileSync(urlFile, 'utf8').trim() === viewer.url) fs.rmSync(urlFile);
    }
    evidence?.close();
    await driver?.close();
    await runtime?.stop();
    process.removeListener('SIGINT', requestStop);
    process.removeListener('SIGTERM', requestStop);
  }
}

launch().catch(error => {
  console.error(`图谱启动失败。${error.message}`);
  process.exitCode = 1;
});
