'use strict';

const { repairText } = require('./text-repair.cjs');

// Desktop-only adapter. Renderer input never supplies paths, rules or approval
// identities; the main process selects one file and confirms its currency.
const { importSourceFile, readFlowSource } = require('./import-service.cjs');
const { queryFlowPage } = require('./flow-query.cjs');
const { effectiveFlowFrom, runCaseTransaction, withCaseReadSnapshot } = require('./hardening.cjs');
const { assertInt64 } = require('./money.cjs');
const { queryRelationCandidates } = require('./relation-candidates.cjs');
const { getGraphVersion, queryGraphPage } = require('./graph-data.cjs');
const { getReviewContext, saveReview, listMaterialReviewHistory } = require('./manual-review.cjs');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function keys(value, allowed) { return object(value) && Object.keys(value).every(key => allowed.includes(key)); }
function wire(row) { return Object.fromEntries(Object.entries(row).map(([key,value]) => [key, typeof value === 'bigint' ? value.toString() : value])); }
function version(value) { return typeof value === 'string' && /^(?:0|[1-9]\d{0,18})$/.test(value); }

const FORMATS = Object.freeze({
  'alipay-account-17col-v1': { platform: '支付宝', unit: '元', scale: 100, direction: {收入:'进',支出:'出'} },
  'wechat-trades-27col-v1': { platform: '微信', unit: '分', scale: 1, direction: {入:'进',出:'出'} },
  'ccb-account-32col-v1': { platform: '建设银行', unit: '元', scale: 100, direction: {借:'出',贷:'进'} }
});
const ALIPAY = 'alipay-account-17col-v1';
function approvedRule(formatKey) {
  const format = FORMATS[formatKey], bank = formatKey === 'ccb-account-32col-v1', alipay = formatKey === ALIPAY;
  return { platform: format.platform, format_key: formatKey, rule_version: alipay ? 2 : 1,
    ...(alipay ? { business_status_policy: 'exact_v2' } : {}),
    config_version: 1, amount_expr: 'E', rounding_rule: 'ROUND_HALF_UP',
    source_unit: format.unit, unit_scale: format.scale, direction_map: format.direction,
    negative_policy: 'pending', zero_policy: 'pending', zero_direction: null,
    currency_policy: bank ? 'explicit' : 'verified_cny', currency_map: bank ? {'人民币元':'CNY'} : {},
    balance_scope: 'unknown', balance_same_direction: formatKey === 'alipay-account-17col-v1',
    reversal_note: '负额、零额、未知方向及不支持的状态保留待核；不推断冲正。',
    source_evidence: alipay ? '项目对话批准的支付宝账户规则 v2。明确同主体余额转余额宝的划转保留账户变动，排除经济收支。规则与证据见 docs/19-支付宝内部划转规则v2.md。'
      : `已批准的${formatKey}技术预览规则；缺少币种列的材料须逐次由本机操作人核实人民币来源证据。`,
    review: { status: 'approved', by: '项目规则批准人', at: '2026-11-19',
      reason: bank ? '用户批准元转分、借出贷进、负数待核、人民币元映射CNY、账号卡号分开、交易日期加交易时间、余额保留未知口径。'
        : formatKey === 'wechat-trades-27col-v1' ? '用户批准主金额按分、入进出出、完整平台用户ID、收款金额不符待核、余额保留未知口径；无币种列须逐次确认人民币来源证据。'
        : '用户批准沿用账户原始金额口径，新增明确同主体余额转余额宝的划转。保留账户变动，排除经济收支。标准方向证据不足时保留待核。' } };
}
function approvedPolicy(formatKey, confirmedAt) {
  const policy = formatKey === 'ccb-account-32col-v1' ? {
    timeColumn: '交易日期+交易时间', accountIdentityPolicy: 'raw_bank_account', balancePolicy: 'preserve_unknown'
  } : formatKey === 'wechat-trades-27col-v1' ? {
    timeColumn: '交易时间', accountIdentityPolicy: 'raw_platform_user_id', receiverAmountPolicy: 'mismatch_pending', balancePolicy: 'preserve_unknown'
  } : { timeColumn: '付款时间', accountIdentityPolicy: 'raw_platform_info', businessStatusPolicy: 'exact_v2' };
  return { ...policy,
    review: { status: 'approved', by: '本机操作人', at: confirmedAt,
      reason: formatKey === 'ccb-account-32col-v1'
        ? '已确认采用建行保守规则；币种仅按原始人民币元及批准映射确认，账号卡号不合并，负额待核，余额仅保留。技术预览，完整G0未完成。'
        : '已根据本次所选协查材料来源确认金额均为人民币，采用已批准格式规则。技术预览，完整G0未完成。' } };
}

class DesktopData {
  constructor(store, { onProgress = () => {} } = {}) { this.store = store; this.onProgress = onProgress; }
  context(caseId) {
    const store = this.store;
    if (typeof caseId !== 'string' || !caseId || !store.caseDb || caseId !== store.currentCaseId) {
      fail('FS_CASE_CONTEXT', '当前案件已变化，请重新打开案件后操作。');
    }
    const record = store._caseRecord(caseId);
    return { db: store.caseDb, record, caseDirectory: store._casePath(caseId) };
  }
  listMaterials(caseId) {
    return this._listMaterials(caseId, false);
  }
  listRemovedMaterials(caseId) {
    return this._listMaterials(caseId, true);
  }
  _listMaterials(caseId, removed) {
    const {db} = this.context(caseId);
    return withCaseReadSnapshot(db, () => {
      const state = db.prepare('SELECT case_uuid,data_version FROM case_data_state WHERE id=1').safeIntegers().get();
      if (!state || state.case_uuid !== caseId) fail('FS_CASE_IDENTITY', '案件身份与数据库不符。');
      const materials = db.prepare(`SELECT s.id,s.file_name AS fileName,s.file_size AS sizeBytes,s.file_sha256 AS sha256,
        s.removed_at AS removedAt,
        s.status,s.perspective,s.encoding_observed AS encoding,s.format_observed AS formatKey,
        s.data_rows AS observedRows,s.coverage_complete AS coverageComplete,s.current_batch_id AS currentBatchId,
        b.status AS batchStatus,b.imported_rows AS importedRows,b.parser_version AS parserVersion,b.finished_at AS importedAt,
        CASE WHEN b.id IS NOT NULL THEN (SELECT count(*) FROM fund_flow f WHERE f.source_file_id=s.id AND f.batch_id=b.id AND f.status='pending') END AS pendingRows,
        CASE WHEN b.id IS NOT NULL THEN (SELECT count(*) FROM fund_flow f WHERE f.source_file_id=s.id AND f.batch_id=b.id AND f.amount IS NULL) END AS unquantifiableRows,
        (SELECT count(DISTINCT e.fund_flow_id) FROM review_event e WHERE e.source_file_id=s.id AND e.batch_id=b.id) AS reviewedRows,
        (SELECT count(*) FROM (SELECT e.source_loc,e.raw_sha256 FROM review_event e WHERE e.source_file_id=s.id AND e.batch_id IS NOT b.id GROUP BY e.source_loc,e.raw_sha256)) AS previousReviewedRows,
        rule.rule_version AS ruleVersion,
        (s.format_observed='alipay-account-17col-v1' AND b.archive_entry_id IS NOT NULL AND rule.rule_version=1) AS canReimport,
        latest.id AS latestBatchId,latest.status AS latestBatchStatus,latest.error_code AS latestErrorCode,
        (s.status='failed' AND s.current_batch_id IS NULL AND latest.status='failed' AND latest.archive_entry_id IS NOT NULL) AS canRetry,
        (SELECT count(*) FROM fund_flow f WHERE f.case_id=s.case_id AND f.source_file_id=s.id AND f.batch_id=b.id
          AND CASE WHEN json_valid(f.raw_record) THEN coalesce(json_array_length(f.raw_record,'$.derivation.supplementary_diagnostics'),0)>0 ELSE 0 END) AS diagnosticRows
        FROM source_file s LEFT JOIN import_batch b ON b.id=s.current_batch_id AND b.source_file_id=s.id AND b.status='done'
        LEFT JOIN format_rule rule ON rule.id=s.format_rule_id
        LEFT JOIN import_batch latest ON latest.id=(SELECT max(id) FROM import_batch WHERE source_file_id=s.id)
        WHERE s.case_id=1 AND s.removed_at IS ${removed ? 'NOT NULL' : 'NULL'}
        ORDER BY ${removed ? 's.removed_at DESC, ' : ''}s.id`).safeIntegers().all().map(row => ({
          ...wire(row), canRetry: !removed && row.canRetry === 1n, canReimport: !removed && row.canReimport === 1n
        }));
      return { caseId, dataVersion: state.data_version.toString(), materials };
    });
  }
  removeMaterial(caseId, sourceFileId) {
    return this._setMaterialRemoval(caseId, sourceFileId, true);
  }
  restoreMaterial(caseId, sourceFileId) {
    return this._setMaterialRemoval(caseId, sourceFileId, false);
  }
  _setMaterialRemoval(caseId, sourceFileId, removed) {
    const { db, record } = this.context(caseId);
    if (typeof sourceFileId !== 'string' || !/^[1-9]\d{0,18}$/.test(sourceFileId)) {
      fail('FS_MATERIAL_INPUT', '请选择当前案件的一份材料。');
    }
    const id = Number(sourceFileId);
    if (!Number.isSafeInteger(id)) fail('FS_MATERIAL_INPUT', '材料编号超出范围，请重新选择。');
    const preflight = () => {
      const source = db.prepare('SELECT removed_at FROM source_file WHERE id=? AND case_id=1').get(id);
      if (!source) fail('FS_MATERIAL_NOT_FOUND', '未找到该材料，请刷新列表。');
      if (removed === (source.removed_at !== null)) return false;
      if (db.prepare("SELECT 1 FROM import_batch WHERE source_file_id=? AND status IN ('pending','parsing','importing')").get(id)) {
        fail('FS_MATERIAL_BUSY', '该材料仍在处理，请等待处理结果后再操作。');
      }
    };
    runCaseTransaction(db, record, { sourceFileIds: [id] }, () => {
      db.prepare('UPDATE source_file SET removed_at=? WHERE id=? AND case_id=1').run(removed ? new Date().toISOString() : null, id);
    }, { preflight });
    return { materials: this.listMaterials(caseId), removedMaterials: this.listRemovedMaterials(caseId), case: this.store._dto(record, db) };
  }
  async setRecycleMaterials(caseId, fileIds, restore) {
    if (!Array.isArray(fileIds) || !fileIds.length || fileIds.length > 10000 ||
        new Set(fileIds).size !== fileIds.length || fileIds.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
      fail('FS_MATERIAL_INPUT', '请重新选择要处理的材料。');
    }
    const record = this.store._caseRecord(caseId);
    const db = caseId === this.store.currentCaseId && this.store.caseDb
      ? this.store.caseDb : await this.store._openCaseDatabase(record);
    const ids = fileIds.map(Number);
    try {
      runCaseTransaction(db, record, { sourceFileIds: ids }, () => {
        const get = db.prepare('SELECT removed_at FROM source_file WHERE id=? AND case_id=1');
        const pending = db.prepare("SELECT 1 FROM import_batch WHERE source_file_id=? AND status IN ('pending','parsing','importing')");
        const set = db.prepare('UPDATE source_file SET removed_at=? WHERE id=? AND case_id=1');
        const now = new Date().toISOString();
        for (const id of ids) {
          const row = get.get(id);
          if (!row || (row.removed_at !== null) !== Boolean(restore)) fail('FS_TRASH_STALE', '材料状态已变化，请刷新后重新选择。');
          if (pending.get(id)) fail('FS_MATERIAL_BUSY', '该材料仍在处理，请等待处理结果后再操作。');
          set.run(restore ? null : now, id);
        }
      });
      return { case: this.store._dto(record, db), materials: caseId === this.store.currentCaseId ? this.listMaterials(caseId) : null };
    } finally {
      if (db !== this.store.caseDb) db.close();
    }
  }
  queryFlows(caseId, options = {}) {
    const {db} = this.context(caseId);
    if (!keys(options, ['limit','cursor','filters'])) fail('FS_QUERY_INPUT', '流水查询参数无效。');
    return queryFlowPage(db, { ...options, caseId });
  }
  queryRelations(caseId, options = {}) {
    const {db} = this.context(caseId);
    if (!keys(options, ['limit'])) fail('FS_QUERY_INPUT', '关系候选查询参数无效。');
    return queryRelationCandidates(db,{...options,caseId});
  }
  getGraphVersion(caseId) {
    return getGraphVersion(this.context(caseId).db, caseId);
  }
  queryGraphPage(caseId, options) {
    return queryGraphPage(this.context(caseId).db, caseId, options);
  }
  async getReview(caseId, flowId) {
    const { db, record } = this.context(caseId);
    const { legacyWithoutArchive, ...review } = getReviewContext(db, record, flowId);
    const source = legacyWithoutArchive ? null : await this.readFlowSource(caseId, { flowId, dataVersion: review.dataVersion });
    return { ...review, source };
  }
  saveReview(caseId, payload) {
    const { db, record } = this.context(caseId);
    const review = saveReview(db, record, payload);
    return { review, materials: this.listMaterials(caseId), case: this.store._dto(record, db) };
  }
  listReviewHistory(caseId, sourceFileId) {
    const { db, record } = this.context(caseId);
    return listMaterialReviewHistory(db, record, sourceFileId);
  }
  async importFileReceipt(caseId, input, expectedSourceIdentity = null) {
    const context = this.context(caseId);
    const formatKey = input?.formatKey ?? 'alipay-account-17col-v1';
    if (!keys(input, ['filePath','formatKey','confirmedCny','confirmedAt']) || !Object.hasOwn(FORMATS,formatKey) || typeof input.filePath !== 'string' ||
      input.confirmedCny !== (formatKey !== 'ccb-account-32col-v1') || typeof input.confirmedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.confirmedAt) ||
      !Number.isFinite(Date.parse(input.confirmedAt))) {
      fail('FS_IMPORT_APPROVAL', '需要先确认本次材料的币种与技术预览范围。');
    }
    return importSourceFile({ ...context, filePath: input.filePath, rule: approvedRule(formatKey),
      policy: approvedPolicy(formatKey, input.confirmedAt), expectedSourceIdentity, onProgress: event => this.onProgress(event) });
  }
  getBatchImportState(caseId) {
    const { record, db } = this.context(caseId);
    return { materials: this.listMaterials(caseId), case: this.store._dto(record, db) };
  }
  async importFile(caseId, input) {
    const receipt = await this.importFileReceipt(caseId, input);
    return { receipt, ...this.getBatchImportState(caseId) };
  }
  async retryImport(caseId, sourceFileId) {
    const context = this.context(caseId);
    if (typeof sourceFileId !== 'string' || !/^[1-9]\d{0,18}$/.test(sourceFileId)) {
      fail('FS_IMPORT_INPUT', '请选择一份导入失败的材料。');
    }
    const { retryFailedImport } = require('./import-service.cjs');
    const receipt = await retryFailedImport({ ...context, sourceFileId, onProgress: event => this.onProgress(event) });
    return { receipt, materials: this.listMaterials(caseId), case: this.store._dto(context.record, context.db) };
  }
  async reimportMaterial(caseId, sourceFileId, expectedBatchId) {
    const context = this.context(caseId);
    if (![sourceFileId, expectedBatchId].every(value => typeof value === 'string' && /^[1-9]\d{0,18}(?![\s\S])/u.test(value))) {
      fail('FS_IMPORT_INPUT', '请选择当前批次的支付宝账户材料。');
    }
    const { reimportApprovedSource } = require('./import-service.cjs');
    const receipt = await reimportApprovedSource({ ...context, sourceFileId, expectedBatchId, rule: approvedRule(ALIPAY),
      onProgress: event => this.onProgress(event) });
    return { receipt, materials: this.listMaterials(caseId), case: this.store._dto(context.record, context.db) };
  }
  getWorkpaperContext(caseId) {
    const { getWorkpaperContext } = require('./workpaper.cjs');
    return getWorkpaperContext(this.context(caseId));
  }
  exportWorkpaper(caseId, filePath, expectedDataVersion, highlightRepairs = true) {
    const { exportWorkpaper } = require('./workpaper.cjs');
    return exportWorkpaper({ ...this.context(caseId), filePath, expectedDataVersion, highlightRepairs, onProgress: event => this.onProgress(event) });
  }
  async readFlowSource(caseId, input) {
    const context = this.context(caseId);
    if (!keys(input, ['flowId','dataVersion','reference'])) fail('FS_QUERY_INPUT', '回源参数无效。');
    const { reference } = input;
    if (reference !== undefined) {
      if (input.dataVersion !== undefined || !keys(reference, ['sourceSha256','sourceLoc']) ||
          typeof reference.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reference.sourceSha256) ||
          typeof reference.sourceLoc !== 'string' || !reference.sourceLoc || reference.sourceLoc.length > 2048) {
        fail('FS_QUERY_INPUT', '回源引用无效。');
      }
    } else if (!version(input.dataVersion)) fail('FS_QUERY_INPUT', '回源需要当前列表版本。');
    let flowId;
    try { flowId = assertInt64(input.flowId); } catch (_) { fail('FS_QUERY_INPUT', '流水编号无效。'); }
    if (flowId < 1n) fail('FS_QUERY_INPUT', '流水编号无效。');
    let dataVersion = input.dataVersion;
    const readCurrent = () => withCaseReadSnapshot(context.db, () => {
      const state = context.db.prepare('SELECT case_uuid,data_version FROM case_data_state WHERE id=1').safeIntegers().get();
      if (state?.case_uuid !== caseId) fail('FS_CASE_IDENTITY', '案件身份与数据库不符。');
      const currentVersion = state.data_version.toString();
      if (dataVersion !== undefined && currentVersion !== dataVersion) fail('FS_QUERY_STALE', '数据已更新，请重新查看原文。');
      const row = context.db.prepare(`SELECT f.*,s.file_name AS source_file_name,s.file_sha256 AS source_sha256,b.parser_version
        ${effectiveFlowFrom(context.db)} AND f.id=?`).safeIntegers().get(flowId);
      if (reference && (!row || row.source_sha256 !== reference.sourceSha256 || row.source_loc !== reference.sourceLoc)) {
        fail('FS_IMPORT_SOURCE', '此引用的流水已移除或被重导替换，请从当前流水明细重新选择。');
      }
      if (!row) fail('FS_IMPORT_SOURCE', '此流水不属于当前已发布批次，请刷新列表。');
      dataVersion = currentVersion;
      const baseline = context.db.prepare(`SELECT before_amount AS amount,before_direction AS direction,before_status AS status
        FROM review_event WHERE fund_flow_id=? AND action='resolve' ORDER BY id LIMIT 1`).safeIntegers().get(flowId);
      return { ...wire(row), initialRule: baseline ? wire(baseline) : null, pendingReasons: context.db.prepare(`SELECT reason_code,detail FROM pending_reason
        WHERE fund_flow_id=? AND resolved_at IS NULL ORDER BY reason_code`).all(flowId) };
    });
    readCurrent();
    this.onProgress({ phase: 'reading-source' });
    const source = await readFlowSource({ ...context, flowId });
    // Hashing yields; recheck version/current membership before showing evidence.
    this.context(caseId);
    const standard = readCurrent();
    const entries = source.fieldEntries ?? Object.entries(source.fields ?? {}).map(([header, value], index) => ({
      column: index + 1, header, value
    }));
    return { ...source, caseId, dataVersion, standard,
      fieldEntries: entries.map(entry => ({ ...entry, repair: repairText(entry.value) })) };
  }
}

module.exports = { DesktopData };
