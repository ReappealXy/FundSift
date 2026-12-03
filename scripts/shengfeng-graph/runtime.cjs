const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');

const DIRECTORY_MARKER = '.fundsift-shengfeng-neo4j';
const NEO4J_VERSION = '5.26.34';
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;

async function prepareStore(storeDir) {
  if (typeof storeDir !== 'string' || !storeDir.trim()) {
    throw new Error('请为圣丰 Neo4j 图谱指定独立的数据目录。');
  }
  await fs.mkdir(storeDir, { recursive: true });
  const directory = await fs.realpath(storeDir);
  const entries = await fs.readdir(directory);
  if (entries.includes(DIRECTORY_MARKER)) return directory;
  if (entries.length) {
    throw new Error(`图库目录已有其他数据，请指定一个新的子目录。${directory}`);
  }
  await fs.writeFile(path.join(directory, DIRECTORY_MARKER), `${NEO4J_VERSION}\n`, { flag: 'wx' });
  return directory;
}

async function startGraph({ storeDir }) {
  const neo4jHome = process.env.FUNDSIFT_NEO4J_HOME || process.env.NEO4J_HOME ||
    `D:/Environment/neo4j-community-${NEO4J_VERSION}`;
  const java = process.env.JAVA_HOME
    ? path.resolve(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java';
  const lib = path.resolve(neo4jHome, 'lib');
  try {
    await fs.access(path.join(lib, `neo4j-${NEO4J_VERSION}.jar`));
  } catch {
    throw new Error(`找不到 Neo4j Community ${NEO4J_VERSION}。请设置 FUNDSIFT_NEO4J_HOME 指向对应安装目录。`);
  }

  const directory = await prepareStore(storeDir);
  const password = randomBytes(32).toString('base64url');
  const child = spawn(java, [
    '-Xms128m', '-Xmx768m', '-cp', path.join(lib, '*'), path.join(__dirname, 'GraphServer.java'), directory,
  ], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-8_000);
  });
  child.stdin.on('error', () => {});
  const closed = new Promise((resolve) => child.once('close', resolve));
  let stopping;
  function stop() {
    if (stopping) return stopping;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS).unref();
    stopping = closed.finally(() => clearTimeout(timer));
    return stopping;
  }

  const lines = createInterface({ input: child.stdout });
  let port;
  try {
    port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('启动独立 Neo4j 图谱超时。')), START_TIMEOUT_MS);
      lines.on('line', (line) => {
        const result = /^FUNDSIFT_GRAPH_READY:(\d+)$/.exec(line);
        if (result) resolve(Number(result[1]));
      });
      child.once('error', reject);
      closed.then((code) => reject(new Error(`独立 Neo4j 进程提前退出（${code}）。`)))
        .finally(() => clearTimeout(timer));
      lines.once('close', () => clearTimeout(timer));
      child.stdin.write(`${password}\n`, (error) => {
        if (error) reject(error);
      });
    });
  } catch (error) {
    await stop();
    const detail = diagnostics.trim();
    throw new Error(detail ? `${error.message}\n${detail}` : error.message, { cause: error });
  } finally {
    lines.close();
    child.stdout.resume();
  }

  return { uri: `bolt://127.0.0.1:${port}`, username: 'neo4j', password, stop };
}

module.exports = { startGraph };
