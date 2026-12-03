'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCcbFixture } = require('../../../scripts/import-smoke-fixtures.cjs');
const alipay = require('../alipay-account.cjs');
const wechat = require('../wechat-trades.cjs');
const ccb = require('../ccb-account.cjs');
const { DesktopData } = require('../desktop-data.cjs');
const { WorkspaceStore } = require('../storage.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fundsift-graph-data-'));
  const store = new WorkspaceStore({ schemaPath: path.resolve(__dirname, '../../ddl_extract_check.sql') });
  t.after(async () => { store.close(); await fs.rm(root, { recursive: true, force: true }); });
  await store.openWorkspace(path.join(root, 'workspace'));
  const { id } = await store.createCase({ name: '图谱合成案', number: 'GRAPH-DATA' });
  return { root, store, id, data: new DesktopData(store) };
}

function cells(headers, fields) {
  return headers.map(header => fields[header] ?? '');
}

function importInput(filePath, formatKey) {
  return { filePath, formatKey, confirmedCny: formatKey !== ccb.FORMAT_KEY, confirmedAt: '2026-11-19T00:00:00.000Z' };
}

test('图谱同步按案件与版本分页，保留精确金额及来源坐标，移除材料后拒绝旧页', async t => {
  const { root, store, id, data } = await fixture(t);
  assert.deepEqual(data.getGraphVersion(id), { dataVersion: '0' });
  assert.equal(data.queryGraphPage(id).total, '0');

  const source = 'wxid_identity_source';
  const middle = 'wxid_identity_middle';
  const target = 'wxid_identity_target';
  const accounts = [[source, middle], [middle, target], [source, 'same-tail-1234'],
    [source, 'another-tail-1234'], [source, '1234'], [source, '1234']];
  const wechatRows = accounts.map(([own, peer], index) => cells(wechat.HEADERS, {
    用户ID: own, 交易单号: `ORDER-${index}`, 借贷类型: index === 1 ? '入' : '出', 交易时间: '2026-02-28 12:34:56',
    '交易金额(分)': index === 0 ? '9223372036854775807' : '100', 对手方ID: peer, 对手侧账户名称: '同名合成对方',
  }));
  const filePath = path.join(root, 'synthetic-wechat.txt');
  await fs.writeFile(filePath, [wechat.HEADERS, ...wechatRows].map(row => row.join('\t')).join('\r\n') + '\r\n');
  const imported = await data.importFile(id, importInput(filePath, wechat.FORMAT_KEY));
  const first = data.queryGraphPage(id, { limit: 2 });
  assert.equal(first.total, '6');
  assert.equal(first.nextCursor, first.rows[1].flowId);
  assert.equal(first.rows[0].amount, '-9223372036854775807');
  assert.equal(first.rows[0].kind, 'transfer');
  assert.equal(first.rows[0].direction, '出');
  assert.equal(first.rows[1].direction, '进');
  assert.equal(first.rows[0].peer.key, first.rows[1].own.key);
  assert.equal(first.rows[0].sourceSha256, imported.materials.materials[0].sha256);
  assert.equal(first.rows[0].sourceLoc, '2');
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
  assert.doesNotMatch(JSON.stringify(first), /wxid_|同名合成对方|synthetic-wechat\.txt/);

  assert.throws(() => data.queryGraphPage(id, { cursor: first.nextCursor }), { code: 'FS_GRAPH_INPUT' });
  assert.throws(() => data.queryGraphPage(id, { limit: 1001 }), { code: 'FS_GRAPH_INPUT' });
  assert.throws(() => data.queryGraphPage(id, { dataVersion: '0\n' }), { code: 'FS_GRAPH_INPUT' });
  const second = data.queryGraphPage(id, { cursor: first.nextCursor, dataVersion: first.dataVersion });
  assert.equal(second.total, null);
  assert.equal(second.rows.length, 4);
  assert.equal(second.nextCursor, null);
  assert.notEqual(second.rows[0].peer.key, second.rows[1].peer.key);
  assert.notEqual(second.rows[2].peer.key, second.rows[3].peer.key);
  assert.ok(second.rows.slice(2).every(row => row.kind === 'candidate' && !row.peer.resolved));

  const row = first.rows[0];
  const original = await data.readFlowSource(id, { flowId: row.flowId,
    reference: { sourceLoc: row.sourceLoc, sourceSha256: row.sourceSha256 } });
  assert.equal(original.values[0], source);

  data.removeMaterial(id, imported.materials.materials[0].id);
  assert.notEqual(data.getGraphVersion(id).dataVersion, first.dataVersion);
  assert.throws(() => data.queryGraphPage(id, { cursor: first.nextCursor, dataVersion: first.dataVersion }), { code: 'FS_GRAPH_STALE' });
  assert.equal(data.queryGraphPage(id).total, '0');
  await store.createCase({ name: '另一图谱案', number: 'GRAPH-OTHER' });
  assert.throws(() => data.getGraphVersion(id), { code: 'FS_CASE_CONTEXT' });
  assert.throws(() => data.queryGraphPage(id), { code: 'FS_CASE_CONTEXT' });
});

test('建行只按已识别开户行加完整账号连接，跨平台或银行证据缺失时保留待核关系', async t => {
  const { root, id, data } = await fixture(t);
  const first = '000000000000100005';
  const second = '000000001111100005';
  const bankRow = (owner, peer, bankName, bankCode) => cells(ccb.HEADERS, {
    客户名称: '同名合成主体', 账号: owner, 对方户名: '同名合成主体', 对方账号: peer,
    对方行名: bankName, 对方行号: bankCode, 币种: '人民币元', 交易日期: '2026-02-28', 交易时间: '12:34:56', 借贷方向: '借', 交易金额: '50.25',
  });
  const ccbPath = path.join(root, 'synthetic-bank.xlsx');
  createCcbFixture(ccbPath, [
    bankRow(first, second, '中国建设银行股份有限公司合成支行', '105123456789'),
    bankRow(second, first, '中国建设银行', ''),
    bankRow(first, second, '中国工商银行', '102123456789'),
    bankRow(first, second, '中国建设银行', '102123456789'),
  ]);
  await data.importFile(id, importInput(ccbPath, ccb.FORMAT_KEY));

  const alipayPath = path.join(root, 'synthetic-alipay.csv');
  const account = `${first}(同名合成主体)`;
  const alipayRow = cells(alipay.HEADERS, {
    交易号: 'ALI-1', 付款时间: '2026-02-28 12:34:56', 类型: '即时到账交易', 用户信息: account, 交易对方信息: account,
    消费名称: '余额宝-自动转入', '金额（元）': '4.28', '收/支': '其它', 交易状态: '交换产品-余额实时转余额宝成功', 支付方式: '余额',
  });
  await fs.writeFile(alipayPath, '\ufeff' + [alipay.HEADERS, alipayRow].map(row => row.join(',')).join('\r\n') + '\r\n');
  await data.importFile(id, importInput(alipayPath, alipay.FORMAT_KEY));

  const [bankA, bankB, unknownBank, conflictingBank, internal] = data.queryGraphPage(id).rows;
  assert.equal(bankA.kind, 'transfer');
  assert.equal(bankA.peer.key, bankB.own.key);
  assert.equal(bankB.peer.key, bankA.own.key);
  assert.notEqual(bankA.own.key, bankA.peer.key);
  assert.equal(bankA.amount, '-5025');
  assert.match(bankA.own.label, /尾号 0005/);
  for (const row of [unknownBank, conflictingBank]) {
    assert.equal(row.kind, 'candidate');
    assert.equal(row.peer.resolved, false);
  }
  assert.notEqual(unknownBank.peer.key, conflictingBank.peer.key);
  assert.equal(internal.kind, 'internal');
  assert.equal(internal.direction, null);
  assert.equal(internal.amount, null);
  assert.notEqual(internal.own.key, bankA.own.key);
});
