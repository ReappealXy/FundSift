'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { createConnection } = require('node:net');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const host = '127.0.0.1';
const defaultPort = 7687;
const version = '5.26.34';
const windows = process.platform === 'win32';

function runtimeError(code, message) {
  return Object.assign(new Error(message), { code: `FS_GRAPH_${code}` });
}

function portIsOpen(port) {
  return new Promise(resolve => {
    const connection = createConnection({ host, port });
    function complete(isOpen) {
      connection.destroy();
      resolve(isOpen);
    }
    connection.setTimeout(400);
    connection.once('connect', () => complete(true));
    connection.once('error', () => complete(false));
    connection.once('timeout', () => complete(false));
  });
}

function verifyConfig(contents, root, port) {
  const settings = new Map();
  for (const line of contents.split(/\r?\n/u)) {
    const entry = /^\s*([A-Za-z][\w.]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!entry) continue;
    const [, key, value] = entry;
    if (settings.has(key)) return false;
    settings.set(key, value);
  }
  const endpoint = `${host}:${port}`;
  if (settings.get('dbms.security.auth_enabled') !== 'true' ||
      settings.get('server.default_listen_address') !== host ||
      settings.get('server.bolt.enabled') !== 'true' ||
      settings.get('server.bolt.listen_address') !== endpoint ||
      settings.get('server.http.enabled') !== 'false' ||
      settings.get('server.https.enabled') !== 'false') return false;
  return ['data', 'logs', 'run', 'plugins', 'import'].every(name =>
    path.normalize(settings.get(`server.directories.${name}`) || '') === path.join(root, name));
}

function createLocalNeo4jRuntime({
  root = windows && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'FundSift-Neo4j') : null,
  installation = process.env.FUNDSIFT_NEO4J_HOME || `D:/Environment/neo4j-community-${version}`,
  java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java.exe')
    : windows ? 'D:/Environment/jdk-21/bin/java.exe' : 'java',
  port = defaultPort,
} = {}) {
  let startup;

  async function launch() {
    const conf = path.join(root, 'conf');
    let settings;
    try {
      settings = await fs.readFile(path.join(conf, 'neo4j.conf'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw runtimeError('START', '无法读取东启勘流专用 Neo4j 的本机配置。');
    }
    if (!verifyConfig(settings, root, port)) {
      throw runtimeError('START', '东启勘流专用 Neo4j 的本机配置与默认连接不匹配。');
    }
    const home = path.resolve(installation);
    const lib = path.join(home, 'lib');
    try {
      await fs.access(path.join(lib, `neo4j-server-${version}.jar`));
    } catch {
      throw runtimeError('START', `找不到本机 Neo4j Community ${version} 运行库。`);
    }
    const log = await fs.open(path.join(root, 'app-startup.log'), 'a').catch(() => {
      throw runtimeError('START', '无法写入东启勘流专用 Neo4j 的启动日志。');
    });
    let failed = false;
    let child;
    try {
      child = spawn(java, [
        '-cp', path.join(lib, '*'), `-Dbasedir=${home}`,
        'org.neo4j.server.startup.Neo4jCommand', 'console',
      ], {
        cwd: home,
        env: { ...process.env, NEO4J_HOME: home, NEO4J_CONF: conf },
        detached: true,
        windowsHide: true,
        stdio: ['ignore', log.fd, log.fd],
      });
      child.once('error', () => { failed = true; });
      child.once('exit', () => { failed = true; });
      child.unref();
    } finally {
      await log.close();
    }

    const expires = Date.now() + 45000;
    while (Date.now() < expires) {
      if (await portIsOpen(port)) return;
      if (failed) throw runtimeError('START', '东启勘流专用 Neo4j 启动失败。请检查本机 Java 和 Neo4j 的启动日志。');
      await pause(300);
    }
    throw runtimeError('TIMEOUT', '等待东启勘流专用 Neo4j 启动超时。请稍后重新连接。');
  }

  return async function ensureLocalNeo4j(profile) {
    if (!root || profile.uri !== `bolt://${host}:${port}` || profile.database !== 'neo4j') return;
    if (startup) return startup;
    if (await portIsOpen(port)) return;
    if (!startup) startup = launch().finally(() => { startup = null; });
    return startup;
  };
}

module.exports = { createLocalNeo4jRuntime, ensureLocalNeo4j: createLocalNeo4jRuntime() };
