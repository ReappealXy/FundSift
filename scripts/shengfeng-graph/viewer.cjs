'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createCycleSearch } = require('./cycle-search.cjs');
const { idPattern } = require('./store.cjs');

const staticFiles = new Map([
  ['/', ['view.html', 'text/html; charset=utf-8']],
  ['/view.css', ['view.css', 'text/css; charset=utf-8']],
  ['/view.js', ['view.js', 'text/javascript; charset=utf-8']],
]);
const filesByRole = new Map([['book', 'sourcePath'], ['pdf', 'pdfPath'], ['supplement', 'counterpartyPath']]);
const sourceStates = { matched: '与登记哈希一致', changed: '与登记哈希不同', missing: '登记文件缺失', unregistered: '未登记' };
const serveable = new Set(['.pdf', '.xlsx', '.xls', '.csv', '.txt', '.et', '.tsv']);

function presentAccount(account) {
  const { id, label, bank, tail, transactionCount } = account;
  return { id, label, bank, tail, transactionCount };
}

function sourceLinks(record, primary) {
  const base = `/evidence/${record.id}`;
  const sources = [{ label: record.sourcePath || '底账记录', sheet: record.sourceSheet, row: record.sourceRow,
    state: record.sourceHashState, role: primary ? '主凭证' : '对照账页', url: base }];
  if (record.pdfPath) sources.push({ label: record.pdfPath, page: record.pdfPage, row: record.pdfRow, role: '原始 PDF', url: `${base}?part=pdf` });
  if (record.counterpartyPath) sources.push({ label: record.counterpartyPath, sheet: record.counterpartySheet,
    row: record.counterpartyRow, role: '账号补录依据', url: `${base}?part=supplement` });
  return sources;
}

function boundedInteger(query, field, fallback, minimum, maximum) {
  const raw = query.get(field);
  if (raw === null) return fallback;
  if (!/^\d{1,8}$/u.test(raw) || Number(raw) < minimum || Number(raw) > maximum) {
    throw new RangeError(`${field} 超出可查询范围。`);
  }
  return Number(raw);
}

function option(query, field, fallback, accepted) {
  const result = query.get(field) ?? fallback;
  if (!accepted.includes(result)) throw new RangeError(`不支持的 ${field}。`);
  return result;
}

function verifiedId(query, key) {
  const value = query.get(key);
  if (value !== null && !idPattern.test(value)) throw new RangeError(`无效的 ${key}。`);
  return value ?? undefined;
}

function makeApi(graph, summary, evidence) {
  const { accounts, transfers, subjectByAccount } = graph;
  const search = createCycleSearch(transfers, { subjectByAccount });
  if (search.indexedTransfers !== summary.transferRows) throw new Error('The search index excludes stored transfers.');
  const orderedAccounts = [...accounts.values()].sort((a, b) => b.transactionCount - a.transactionCount || a.id.localeCompare(b.id));
  const byId = new Map(transfers.map(transfer => [transfer.id, transfer]));
  const topics = [];
  // The time-stamped edge comes from the recipient's ledger. The payer-side
  // worksheet gives supporting context and did not qualify as a paired edge.
  const tianDu = transfers.filter(transfer => transfer.date === '2012-11-20' && transfer.currency === 'CNY' &&
    transfer.amountMinor === '1920000000' && accounts.get(transfer.from).tail === '9050' && accounts.get(transfer.to).tail === '3801' &&
    [evidence.get(transfer.evidenceId), ...evidence.retained(transfer.id, transfer.evidenceId)]
      .some(row => row?.bank === '兴业银行' && row.recordNo === '1662' && row.sourceRow === '6' && row.direction === '收'));
  if (tianDu.length === 1) topics.push({ transferId: tianDu[0].id, account: presentAccount(accounts.get(tianDu[0].from)), label: '圣丰投资付天都 1,920 万元' });
  const overview = {
    accounts: summary.accounts,
    transfers: summary.transferRows,
    sourceRows: summary.fullRows,
    analysisRows: summary.analysisRows,
    ambiguous: summary.byStatus.candidate ?? 0,
    paired: summary.byStatus.paired ?? 0,
    single: summary.byStatus.single ?? 0,
    subjectAccounts: summary.subjectAccounts,
    updatedAt: summary.updatedAt,
    scope: '查询以去重修复版为基础。证据底账保留全库行，身份、方向、金额或时间无法用于连边的行仍可凭原工作簿复核。',
    topics,
  };

  function cycles(query) {
    const startAccount = verifiedId(query, 'accountId');
    const startTransfer = verifiedId(query, 'transferId');
    const returnMode = option(query, 'returnMode', 'account', ['account', 'subject']);
    if (startAccount && !accounts.has(startAccount)) throw new RangeError('起始账户不存在。');
    const includeCandidates = option(query, 'evidence', 'confirmed', ['confirmed', 'all']) === 'all';
    const parameters = {
      startAccount, startTransfer, returnMode, includeCandidates,
      maxHops: boundedInteger(query, 'maxHops', 4, 2, 6),
      maxDays: boundedInteger(query, 'days', 30, 1, 365),
      limit: boundedInteger(query, 'limit', 20, 1, 50),
    };
    if (startTransfer && byId.get(startTransfer)?.candidate && !includeCandidates) {
      return { cycles: [], truncated: false, anchorAvailable: true, reason: 'anchor-candidate' };
    }
    const result = search.find(parameters);
    result.cycles = result.cycles.map(cycle => {
      const stepIds = cycle.transfers.map(step => step.id);
      return {
        id: crypto.createHash('sha256').update(stepIds.join(':')).digest('hex'),
        label: cycle.accounts.map(id => {
          const account = accounts.get(id);
          return account.subjectKey ? `${account.label} #${account.tail}` : account.label;
        }).join(' → '),
        status: cycle.candidate ? 'candidate' : cycle.transfers.every(step => step.status === 'paired') ? 'paired' : 'single',
        currency: cycle.currency, returnMode: cycle.returnMode, maximumSpanMs: cycle.maximumSpanMs,
        steps: cycle.transfers.map(step => {
          const primary = evidence.get(step.evidenceId);
          const related = evidence.retained(step.id, step.evidenceId);
          return { id: step.id, from: presentAccount(accounts.get(step.from)), to: presentAccount(accounts.get(step.to)),
            date: step.date, time: step.time, timePrecision: step.timePrecision, timeStart: step.timeStart, timeEnd: step.timeEnd,
            amountMinor: step.amountMinor, currency: step.currency, evidenceStatus: step.status,
            sources: [primary, ...related].flatMap((record, index) => sourceLinks(record, index === 0)) };
        }),
      };
    });
    return result;
  }

  return {
    overview,
    accounts(query) {
      const q = (query.get('q') ?? '').trim().normalize('NFKC').toLowerCase();
      if (q.length > 100) throw new RangeError('账户关键词过长。');
      const limit = boundedInteger(query, 'limit', 25, 1, 50);
      return { accounts: orderedAccounts.filter(account => account.transactionCount > 0 &&
        `${account.label} ${account.bank} ${account.tail}`.normalize('NFKC').toLowerCase().includes(q)).slice(0, limit).map(presentAccount) };
    },
    cycles,
  };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function resolveOriginal(root, relative) {
  if (!relative || path.isAbsolute(relative) || relative.includes(':') || relative.startsWith('\\')) return null;
  const target = path.resolve(root, relative);
  const extension = path.extname(target).toLowerCase();
  if (!serveable.has(extension)) return null;
  try {
    const real = fs.realpathSync(target);
    const within = path.relative(root, real);
    return within && !path.isAbsolute(within) && within.split(path.sep)[0] !== '..' && fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function evidenceHtml(record, part, original, historyCount) {
  const book = filesByRole.get(part);
  const attributes = [
    ['原件相对路径', record[book]],
    ['工作表', part === 'book' ? record.sourceSheet : part === 'supplement' ? record.counterpartySheet : ''],
    ['原始行号', part === 'book' ? record.sourceRow : part === 'supplement' ? record.counterpartyRow : record.pdfRow],
    ['PDF 页码', part === 'pdf' ? record.pdfPage : ''],
    ['记录编号', record.recordNo], ['银行', record.bank],
    ['交易时间', [record.date, record.time].filter(Boolean).join(' ')],
    ['原金额', record.rawAmount], ['币种', record.currency], ['底账收付方向', record.direction],
    ['底账汇总状态', record.summaryStatus], ['方向依据', record.directionBasis], ['对手账号依据', record.counterpartyBasis],
    ['同一底稿中关联的未保留记录', historyCount ? `${historyCount} 行` : ''],
    ['主账页导入时的校验状态', sourceStates[record.sourceHashState]],
  ];
  const originalLink = original ? `<p><a href="/evidence/${record.id}/original?part=${part}">打开或下载本机源文件</a></p>`
    : '<p>当前路径未找到可打开的源文件。可依据以下位置查阅底稿。</p>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/view.css"><title>流水凭证 · 圣丰国际</title></head>
    <body><main><article class="panel"><h1>流水凭证定位</h1>${originalLink}<dl>${attributes.filter(([, value]) => value).map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl></article></main></body></html>`;
}

async function startViewer({ graph, summary, evidence, caseRoot, port = 0 }) {
  const originals = fs.realpathSync(path.join(caseRoot, 'B解析后的数据'));
  const api = makeApi(graph, summary, evidence);
  const assets = new Map([...staticFiles].map(([route, [file, type]]) => [route, { body: fs.readFileSync(path.join(__dirname, file)), type }]));
  let origin;
  let host;
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");

    function send(status, body, type = 'application/json; charset=utf-8') {
      response.writeHead(status, { 'Content-Type': type });
      response.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
    }

    if (request.headers.host !== host || request.headers.origin && request.headers.origin !== origin ||
        ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) return send(403, { error: '仅允许此本机图谱页面访问。' });
    if (request.method !== 'GET' || !request.url?.startsWith('/') || request.url.startsWith('//')) return send(405, { error: '仅支持本机只读请求。' });
    try {
      const url = new URL(request.url, origin);
      const asset = assets.get(url.pathname);
      if (asset) return send(200, asset.body, asset.type);
      if (url.pathname === '/api/overview') return send(200, api.overview);
      if (url.pathname === '/api/accounts') return send(200, api.accounts(url.searchParams));
      if (url.pathname === '/api/cycles') return send(200, api.cycles(url.searchParams));
      const match = /^\/evidence\/([a-f0-9]{64})(\/original)?$/u.exec(url.pathname);
      if (!match) return send(404, { error: '页面不存在。' });
      const record = evidence.get(match[1]);
      if (!record) return send(404, { error: '凭证位置未登记。' });
      const part = option(url.searchParams, 'part', 'book', [...filesByRole.keys()]);
      const file = resolveOriginal(originals, record[filesByRole.get(part)]);
      if (!match[2]) return send(200, evidenceHtml(record, part, file, record.canonicalId ? evidence.historyCount(record.canonicalId) : 0), 'text/html; charset=utf-8');
      if (!file) return send(404, { error: '源文件未找到。' });
      const pdf = part === 'pdf' && path.extname(file).toLowerCase() === '.pdf';
      const fileName = encodeURIComponent(path.basename(file)).replace(/['()*]/gu, character => `%${character.charCodeAt(0).toString(16)}`);
      response.writeHead(200, { 'Content-Type': pdf ? 'application/pdf' : 'application/octet-stream',
        'Content-Length': fs.statSync(file).size, 'Content-Disposition': `${pdf ? 'inline' : 'attachment'}; filename*=UTF-8''${fileName}` });
      await pipeline(fs.createReadStream(file), response);
    } catch (error) {
      if (response.headersSent || response.destroyed) return response.destroy();
      if (error instanceof RangeError || error instanceof TypeError) return send(400, { error: error.message });
      send(500, { error: '图谱暂时无法读取这条记录。' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      host = `127.0.0.1:${server.address().port}`;
      origin = `http://${host}`;
      resolve();
    });
  });
  return { url: `${origin}/`, close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

module.exports = { startViewer };
