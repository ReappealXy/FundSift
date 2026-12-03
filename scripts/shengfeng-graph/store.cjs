'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parse } = require('@fast-csv/parse');
const neo4j = require('neo4j-driver');

const evidenceFile = 'evidence.sqlite';
const readyFile = 'graph-summary.json';
const batchSize = 2000;
const idPattern = /^[a-f0-9]{64}$/u;

function readSummary(directory, filename = readyFile) {
  const summary = JSON.parse(fs.readFileSync(path.join(directory, filename), 'utf8'));
  for (const field of ['fullRows', 'analysisRows', 'accounts', 'transferRows']) {
    if (!Number.isSafeInteger(summary[field]) || summary[field] < 0) throw new Error(`Invalid ${field} in ${filename}.`);
  }
  return summary;
}

function csv(file) {
  return fs.createReadStream(file).compose(parse({ headers: true, strictColumnHandling: false }));
}

async function* batches(file, convert) {
  let rows = [];
  for await (const record of csv(file)) {
    rows.push(convert(record));
    if (rows.length === batchSize) {
      yield rows;
      rows = [];
    }
  }
  if (rows.length) yield rows;
}

async function importEvidence(input, directory, summary) {
  const database = new DatabaseSync(path.join(directory, evidenceFile));
  try {
    database.exec(`
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        canonical_id TEXT,
        retained INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      BEGIN;
    `);
    const insert = database.prepare('INSERT INTO evidence VALUES (?, ?, ?, ?)');
    let total = 0;
    let retained = 0;
    for await (const row of csv(path.join(input, 'evidence.csv'))) {
      if (!idPattern.test(row.id) || row.canonicalId && !idPattern.test(row.canonicalId)) throw new Error('Invalid evidence identifier.');
      const included = row.analysisIncluded === 'true' ? 1 : 0;
      insert.run(row.id, row.canonicalId || null, included, JSON.stringify(row));
      total++;
      retained += included;
    }
    if (total !== summary.fullRows || retained !== summary.analysisRows) throw new Error('Evidence counts differ from the input summary.');
    database.exec('CREATE INDEX evidence_canonical ON evidence (canonical_id, retained DESC, id); COMMIT;');
    const orphaned = database.prepare(`
      SELECT count(*) AS total FROM evidence e
      WHERE canonical_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM evidence c WHERE c.id = e.canonical_id)
    `).get().total;
    if (orphaned) throw new Error(`Found ${orphaned} evidence rows without their canonical record.`);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

async function insertBatches(session, query, input, convert) {
  let total = 0;
  for await (const rows of batches(input, convert)) {
    const count = await session.executeWrite(async transaction => {
      const result = await transaction.run(query, { rows });
      return result.records[0].get('total').toNumber();
    });
    if (count !== rows.length) throw new Error('A graph batch contains missing endpoints.');
    total += count;
  }
  return total;
}

function toAccount(row) {
  if (!idPattern.test(row.key)) throw new Error('Invalid account identifier.');
  return {
    id: row.key,
    bank: row.bank,
    tail: row.masked.replace(/^尾号\s*/u, ''),
    label: row.subjectLabel || row.label,
    hasOwnEvidence: row.hasOwnEvidence === 'true',
    subjectKey: row.subjectKey || null,
  };
}

function toTransfer(row, evidenceLookup) {
  const timeStart = Number(row.timeStart);
  const timeEnd = Number(row.timeEnd);
  if (![row.id, row.from, row.to, row.evidenceId].every(id => idPattern.test(id)) || row.from === row.to ||
      !row.timeStart || !row.timeEnd || !Number.isSafeInteger(timeStart) || !Number.isSafeInteger(timeEnd) ||
      timeStart > timeEnd || !/^\d{4}-\d{2}-\d{2}$/u.test(row.date) || !/^[A-Z]{3}$/u.test(row.currency) ||
      !/^[1-9]\d*$/u.test(row.amountMinor) || BigInt(row.amountMinor) > 9223372036854775807n ||
      !['single', 'paired', 'candidate'].includes(row.status)) throw new Error('Invalid transfer fields.');
  const evidence = evidenceLookup.get(row.evidenceId);
  if (evidence?.canonical_id !== row.id || evidence.retained !== 1) throw new Error('A transfer lacks a retained canonical evidence record.');
  return { ...row, timeStart: neo4j.int(timeStart), timeEnd: neo4j.int(timeEnd), amountMinor: neo4j.int(row.amountMinor) };
}

async function importGraph(driver, input, directory, onProgress = () => {}) {
  const summary = readSummary(input, 'summary.json');
  const evidence = await importEvidence(input, directory, summary);
  const session = driver.session({ database: 'neo4j' });
  try {
    onProgress(`已索引 ${summary.fullRows} 条原始证据记录`);
    await session.run('CREATE CONSTRAINT account_id IF NOT EXISTS FOR (a:Account) REQUIRE a.id IS UNIQUE');
    await session.run('CREATE CONSTRAINT transfer_id IF NOT EXISTS FOR ()-[t:TRANSFER]-() REQUIRE t.id IS UNIQUE');
    const accounts = await insertBatches(session, `
      UNWIND $rows AS row
      CREATE (a:Account) SET a = row
      RETURN count(a) AS total
    `, path.join(input, 'accounts.csv'), toAccount);
    if (accounts !== summary.accounts) throw new Error('Account count differs from the input summary.');
    onProgress(`Neo4j 已写入 ${accounts} 个账户`);
    const lookup = evidence.prepare('SELECT canonical_id, retained FROM evidence WHERE id = ?');
    const transfers = await insertBatches(session, `
      UNWIND $rows AS row
      MATCH (payer:Account {id: row.from}), (payee:Account {id: row.to})
      CREATE (payer)-[t:TRANSFER]->(payee)
      SET t.id = row.id, t.date = row.date, t.time = row.time, t.timeStart = row.timeStart, t.timeEnd = row.timeEnd,
          t.timePrecision = row.timePrecision, t.currency = row.currency, t.amountMinor = row.amountMinor,
          t.status = row.status, t.evidenceId = row.evidenceId
      RETURN count(t) AS total
    `, path.join(input, 'transfers.csv'), row => toTransfer(row, lookup));
    if (transfers !== summary.transferRows) throw new Error('Transfer count differs from the input summary.');
    const { records } = await session.run('MATCH ()-[t:TRANSFER]->() RETURN t.status AS status, count(t) AS total');
    const byStatus = Object.fromEntries(records.map(row => [row.get('status'), row.get('total').toNumber()]));
    for (const status of ['paired', 'single', 'candidate']) {
      if ((byStatus[status] || 0) !== (summary.byStatus[status] || 0)) throw new Error('Transfer counts by evidence strength differ.');
    }
    const result = { ...summary, byStatus, updatedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(directory, readyFile), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    onProgress(`Neo4j 已校验 ${transfers} 笔交易关系`);
    return result;
  } finally {
    evidence.close();
    await session.close();
  }
}

async function readGraph(driver, summary) {
  const session = driver.session({ database: 'neo4j', defaultAccessMode: neo4j.session.READ });
  const accounts = new Map();
  const subjectByAccount = new Map();
  const transfers = [];
  try {
    for await (const row of session.run('MATCH (a:Account) RETURN properties(a) AS account')) {
      const account = row.get('account');
      account.transactionCount = 0;
      accounts.set(account.id, account);
      if (account.subjectKey) subjectByAccount.set(account.id, account.subjectKey);
    }
    for await (const row of session.run('MATCH (a:Account)-[t:TRANSFER]->(b:Account) RETURN a.id AS payer, b.id AS payee, properties(t) AS transfer')) {
      const from = row.get('payer');
      const to = row.get('payee');
      const transfer = row.get('transfer');
      accounts.get(from).transactionCount++;
      accounts.get(to).transactionCount++;
      transfers.push({ ...transfer, from, to, timeStart: transfer.timeStart.toNumber(), timeEnd: transfer.timeEnd.toNumber(),
        amountMinor: transfer.amountMinor.toString(), candidate: transfer.status === 'candidate' });
    }
  } finally {
    await session.close();
  }
  if (accounts.size !== summary.accounts || transfers.length !== summary.transferRows) throw new Error('Stored graph is incomplete.');
  return { accounts, subjectByAccount, transfers };
}

function openEvidence(directory, summary) {
  const db = new DatabaseSync(path.join(directory, evidenceFile), { readOnly: true });
  if (db.prepare('SELECT count(*) AS total FROM evidence').get().total !== summary.fullRows) {
    db.close();
    throw new Error('Stored evidence ledger is incomplete.');
  }
  const find = db.prepare('SELECT payload FROM evidence WHERE id = ?');
  const related = db.prepare(`
    SELECT payload FROM evidence WHERE canonical_id = ? AND retained = 1 AND id <> ? ORDER BY id
  `);
  const history = db.prepare('SELECT count(*) AS total FROM evidence WHERE canonical_id = ? AND retained = 0');
  return {
    get(id) {
      const row = find.get(id);
      return row ? JSON.parse(row.payload) : null;
    },
    retained(id, primary) { return related.all(id, primary).map(row => JSON.parse(row.payload)); },
    historyCount(id) { return history.get(id).total; },
    close() { db.close(); },
  };
}

module.exports = { importGraph, openEvidence, readGraph, readSummary, idPattern };
