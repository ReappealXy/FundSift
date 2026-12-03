'use strict';

const { createHash } = require('node:crypto');
const { FORMAT_KEY: ALIPAY, HEADERS: ALIPAY_HEADERS } = require('./alipay-account.cjs');
const { FORMAT_KEY: WECHAT, HEADERS: WECHAT_HEADERS } = require('./wechat-trades.cjs');
const { FORMAT_KEY: CCB, HEADERS: CCB_HEADERS } = require('./ccb-account.cjs');
const { effectiveFlowFrom, withCaseReadSnapshot } = require('./hardening.cjs');
const { assertInt64 } = require('./money.cjs');

const formats = new Map([[ALIPAY, ALIPAY_HEADERS], [WECHAT, WECHAT_HEADERS], [CCB, CCB_HEADERS]]);
const platformNames = new Map([[ALIPAY, '支付宝'], [WECHAT, '微信'], [CCB, '建设银行']]);
const placeholderIds = new Set(['unknown', 'missing', 'undefined', 'null', 'wechat', 'weixin']);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function versionFor(db, caseId) {
  const state = db.prepare('SELECT case_uuid,data_version FROM case_data_state WHERE id=1').safeIntegers().get();
  if (!state || state.case_uuid !== caseId) fail('FS_CASE_IDENTITY', '图谱查询与当前案件不符。');
  return state.data_version.toString();
}

function idValue(value, minimum) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,18})(?![\s\S])/u.test(value)) {
    fail('FS_GRAPH_INPUT', '图谱页码或数据版本无效。');
  }
  try {
    const parsed = assertInt64(value);
    if (parsed >= minimum) return parsed;
  } catch (_) { /* Keep validation errors on the graph interface consistent. */ }
  fail('FS_GRAPH_INPUT', '图谱页码或数据版本无效。');
}

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function bankAccount(value) {
  return typeof value === 'string' && /^\d{8,34}(?![\s\S])/u.test(value) && !/^(\d)\1+$/.test(value) ? value : null;
}

function wechatId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}(?![\s\S])/u.test(value) ||
      placeholderIds.has(value.toLowerCase())) return null;
  return /^\d+$/.test(value) ? bankAccount(value) : value;
}

function alipayId(value) {
  const match = typeof value === 'string' && /^\t?(\d{8,32})\([^()\r\n\t]+\)(?![\s\S])/u.exec(value);
  return match && bankAccount(match[1]) ? match[1] : null;
}

function ccbPeerIsCcb(name, code) {
  const knownName = /^(?:中国建设银行(?:股份有限公司)?|建设银行)(?:[\p{Script=Han}0-9（）()·]{1,60}(?:分行|支行|营业部))?$/u.test(name?.trim() ?? '');
  return knownName && (!/^\d{12}$/.test(code) || code.startsWith('105'));
}

function savedEvidence(row) {
  const headers = formats.get(row.format_key);
  if (!headers || !row.raw_record) return null;
  let raw;
  try { raw = JSON.parse(row.raw_record); } catch (_) { return null; }
  if (raw?.format_key !== row.format_key || raw.source_loc !== row.source_loc || !Array.isArray(raw.values) ||
      raw.values.length !== headers.length || raw.values.some(value => typeof value !== 'string')) return null;
  return { field: label => raw.values[headers.indexOf(label)], derivation: raw.derivation };
}

function endpoints(row, raw, caseId, platform) {
  const endpoint = (role, value, tail) => {
    if (!value) {
      const label = role === 'own' ? '本方账户待核' : '对方账户待核';
      return { key: digest([caseId, 'unresolved', row.id.toString(), role]), label, resolved: false };
    }
    const key = digest([caseId, row.format_key, value]);
    const label = `${platform}账户 · ${tail ? `尾号 ${tail.slice(-4)} · ` : ''}识别码 ${key.slice(0, 6)}`;
    return { key, label, resolved: true };
  };
  let own, peer, ownTail, peerTail;
  const identity = raw?.derivation?.account_identity_type;
  if (row.format_key === WECHAT && identity === 'platform_user_id_raw' && raw.field('用户ID') === row.acct_no) {
    own = wechatId(row.acct_no);
    peer = wechatId(raw.field('对手方ID'));
    ownTail = bankAccount(own);
    peerTail = bankAccount(peer);
  }
  if (row.format_key === ALIPAY && identity === 'platform_user_info_raw' && raw.field('用户信息') === row.acct_no) {
    ownTail = alipayId(row.acct_no);
    peerTail = alipayId(raw.field('交易对方信息'));
    own = ownTail ? row.acct_no : null;
    peer = peerTail ? raw.field('交易对方信息') : null;
  }
  if (row.format_key === CCB && identity === 'bank_account_raw' && raw.field('账号') === row.acct_no) {
    own = ownTail = bankAccount(row.acct_no);
    if (raw.field('对方账号') === row.peer_acct && ccbPeerIsCcb(raw.field('对方行名'), raw.field('对方行号'))) {
      peer = peerTail = bankAccount(row.peer_acct);
    }
  }
  return { own: endpoint('own', own, ownTail), peer: endpoint('peer', peer, peerTail) };
}

function graphRow(row, caseId) {
  const raw = savedEvidence(row);
  const platform = platformNames.get(row.format_key) ?? '其他渠道';
  const { own, peer } = endpoints(row, raw, caseId, platform);
  const transfer = raw?.derivation?.internal_transfer;
  const isInternal = row.format_key === ALIPAY && row.rule_version === 2n && raw?.derivation?.business_status_policy === 'exact_v2' &&
    transfer?.kind === 'balance_to_yuebao' && transfer.account_change === true && transfer.economic_inclusion === false;
  const direction = row.direction === '出' || row.direction === '进' ? row.direction : null;
  const knownMovement = direction === '出' && row.amount < 0n || direction === '进' && row.amount > 0n;
  const hasEvidence = row.status === 'confirmed' && row.txn_time !== null && row.currency !== null && own.resolved && peer.resolved && knownMovement;
  const kind = isInternal ? 'internal' : hasEvidence ? 'transfer' : 'candidate';
  return { flowId: row.id.toString(), sourceSha256: row.source_sha256, sourceLoc: row.source_loc, platform,
    time: row.txn_time, amount: row.amount?.toString() ?? null, currency: row.currency, direction,
    status: row.status, kind, own, peer };
}

function getGraphVersion(db, caseId) {
  return { dataVersion: versionFor(db, caseId) };
}

function queryGraphPage(db, caseId, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !['cursor', 'limit', 'dataVersion'].includes(key))) {
    fail('FS_GRAPH_INPUT', '图谱查询参数无效。');
  }
  const { cursor = null, limit = 500, dataVersion = null } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || cursor !== null && dataVersion === null) {
    fail('FS_GRAPH_INPUT', '图谱每页最多读取 1000 条，继续读取需要原数据版本。');
  }
  const after = cursor === null ? 0n : idValue(cursor, 1n);
  if (dataVersion !== null) idValue(dataVersion, 0n);
  return withCaseReadSnapshot(db, () => {
    const version = versionFor(db, caseId);
    if (dataVersion !== null && dataVersion !== version) fail('FS_GRAPH_STALE', '案件流水已更新，请重新同步资金图谱。');
    const from = effectiveFlowFrom(db);
    const total = cursor === null ? db.prepare(`SELECT count(*) AS total ${from}`).safeIntegers().get().total.toString() : null;
    // Seek and order by the rowid instead of rescanning the case/time index on each page.
    const seekFrom = from.replace('fund_flow f', 'fund_flow f NOT INDEXED');
    const statement = db.prepare(`SELECT f.id,f.source_loc,f.acct_no,f.peer_acct,f.txn_time,f.amount,f.currency,f.direction,
      f.status,f.raw_record,f.rule_version,s.file_sha256 AS source_sha256,
      (SELECT format_key FROM format_rule WHERE id=f.format_rule_id AND rule_version=f.rule_version) AS format_key
      ${seekFrom} AND f.id>? ORDER BY f.id LIMIT ?`).safeIntegers();
    const rows = [];
    let nextCursor = null;
    for (const row of statement.iterate(after, limit + 1)) {
      if (rows.length === limit) {
        nextCursor = rows.at(-1).flowId;
        break;
      }
      rows.push(graphRow(row, caseId));
    }
    return { caseId, dataVersion: version, total, rows, nextCursor };
  });
}

module.exports = { getGraphVersion, queryGraphPage };
