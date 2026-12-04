'use strict';

const DAY = 24 * 60 * 60 * 1000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const dateTimePattern = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/u;

// Source timestamps without an offset use the Shanghai clock. Date and minute
// precision become intervals, so overlapping clock values never imply order.
function clockInterval(value) {
  if (Number.isSafeInteger(value)) return { start: value, end: value };
  if (typeof value !== 'string') return null;
  const clock = dateTimePattern.exec(value);
  const date = clock?.[1] || (datePattern.test(value) ? value : null);
  if (!date) return null;
  const midnight = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  if (!clock) {
    const start = midnight - 8 * 60 * 60 * 1000;
    return { start, end: start + DAY - 1 };
  }
  const [, , hour, minute, second, fraction, zone] = clock;
  const start = Date.parse(`${date}T${hour}:${minute}:${second ?? '00'}${fraction ?? ''}${zone ?? '+08:00'}`);
  if (!Number.isFinite(start)) return null;
  const uncertainty = second === undefined ? 59999 : fraction === undefined ? 999 : 10 ** (4 - fraction.length) - 1;
  return { start, end: start + uncertainty };
}

function minorAmount(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : -value;
  if (Number.isSafeInteger(value)) return BigInt(Math.abs(value));
  if (typeof value !== 'string' || !/^-?\d{1,19}$/u.test(value)) return null;
  return BigInt(value.startsWith('-') ? value.slice(1) : value);
}

function validatedCount(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function appendIndex(index, key, edge) {
  const bucket = index.get(key);
  if (bucket) bucket.push(edge);
  else index.set(key, [edge]);
}

function firstAfter(edges, time) {
  let low = 0;
  let high = edges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (edges[mid].start <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}

function sortByClock(left, right) {
  return left.start - right.start || left.end - right.end || left.transfer.id.localeCompare(right.transfer.id);
}

function createCycleSearch(transfers, { subjectByAccount = new Map() } = {}) {
  const byId = new Map();
  const byPayer = new Map();
  const skipped = { account: 0, time: 0, amount: 0, currency: 0 };
  const seenIds = new Set();
  for (const transfer of transfers) {
    const { id, from, to, currency } = transfer;
    if (typeof id !== 'string' || !id || seenIds.has(id)) throw new Error('Transfer IDs must be unique non-empty strings.');
    seenIds.add(id);
    if (typeof from !== 'string' || !from || typeof to !== 'string' || !to || from === to) {
      skipped.account++;
      continue;
    }
    // Unknown currency is deliberately excluded, including from mixed-currency trails.
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
      skipped.currency++;
      continue;
    }
    const amount = minorAmount(transfer.amountMinor);
    if (amount === null || amount === 0n) {
      skipped.amount++;
      continue;
    }
    const start = clockInterval(transfer.timeStart);
    const end = transfer.timeEnd === undefined || transfer.timeEnd === null ? start : clockInterval(transfer.timeEnd);
    if (!start || !end || start.start > end.end) {
      skipped.time++;
      continue;
    }
    const edge = { transfer, start: start.start, end: end.end, amount };
    byId.set(id, edge);
    appendIndex(byPayer, from, edge);
  }
  for (const edges of byPayer.values()) edges.sort(sortByClock);
  // Global searches visit large initiations first so the examination cap does
  // not depend on arbitrary source-file or account order.
  const priority = [...byId.values()].sort((left, right) =>
    left.amount === right.amount ? sortByClock(left, right) : left.amount > right.amount ? -1 : 1);

  function find({
    startAccount, startTransfer, maxHops = 4, maxDays = 30, limit = 30,
    minAmountMinor = '1', includeCandidates = false, maxExamined = 1000000,
    startAfter, endBefore, currency, returnMode = 'account',
  } = {}) {
    validatedCount(maxHops, 'maxHops', 2, 6);
    validatedCount(maxDays, 'maxDays', 1, 3660);
    validatedCount(limit, 'limit', 1, 1000);
    validatedCount(maxExamined, 'maxExamined', 1, 10000000);
    const minimum = minorAmount(minAmountMinor);
    if (minimum === null) throw new TypeError('minAmountMinor must be an exact integer.');
    const lower = startAfter == null ? -Infinity : clockInterval(startAfter)?.start;
    const upper = endBefore == null ? Infinity : clockInterval(endBefore)?.end;
    if (lower === undefined || upper === undefined || lower > upper) throw new TypeError('Search dates are invalid.');
    if (currency !== undefined && !/^[A-Z]{3}$/u.test(currency)) throw new TypeError('currency must use a 3-letter ISO code.');
    if (!['account', 'subject'].includes(returnMode)) throw new TypeError('Unknown return mode.');
    const subjectMode = returnMode === 'subject';
    if (subjectMode && startAccount === undefined && startTransfer === undefined) {
      throw new TypeError('Subject return search needs a start account or transfer.');
    }
    const cycles = [];
    let examined = 0;
    let anchorsExamined = 0;
    let truncated = false;
    let reason = null;
    const start = startTransfer === undefined ? null : byId.get(startTransfer);
    const anchors = startTransfer !== undefined ? (start ? [start] : [])
      : startAccount !== undefined ? byPayer.get(startAccount) ?? [] : priority;
    const sourceSubject = subjectMode ? subjectByAccount.get(start?.transfer.from ?? startAccount) : null;

    function spend() {
      if (examined >= maxExamined) {
        truncated = true;
        reason = 'examination-limit';
        return false;
      }
      examined++;
      return true;
    }

    function eligible(edge) {
      return edge.amount >= minimum && (includeCandidates || !edge.transfer.candidate);
    }

    function follow(first, path, visited, cutoff, smallest, candidate, leftSubject) {
      const previous = path.at(-1);
      const origin = first.transfer.from;
      const outgoing = byPayer.get(previous.transfer.to) ?? [];
      for (let index = firstAfter(outgoing, previous.end); index < outgoing.length; index++) {
        const next = outgoing[index];
        if (next.start > cutoff) break;
        if (!spend()) return;
        if (next.end > cutoff || next.transfer.currency !== first.transfer.currency || !eligible(next)) continue;
        const destination = next.transfer.to;
        const smallestLeg = next.amount < smallest ? next.amount : smallest;
        const includeAsCandidate = candidate || Boolean(next.transfer.candidate);
        const toSubject = subjectMode ? subjectByAccount.get(destination) : null;
        const closes = subjectMode
          ? leftSubject && !visited.has(destination) && toSubject === sourceSubject
          : destination === origin;
        if (closes) {
          if (cycles.length === limit) {
            truncated = true;
            reason = 'result-limit';
            return;
          }
          const cycle = [...path.map(edge => edge.transfer), next.transfer];
          cycles.push({
            accounts: [origin, ...cycle.map(transfer => transfer.to)],
            transfers: cycle,
            currency: first.transfer.currency,
            spanMs: next.start - first.start,
            maximumSpanMs: next.end - first.start,
            smallestLegMinor: smallestLeg.toString(),
            candidate: includeAsCandidate || subjectMode,
            returnMode,
          });
        } else if (path.length + 1 < maxHops && !visited.has(destination)) {
          visited.add(destination);
          path.push(next);
          follow(first, path, visited, cutoff, smallestLeg, includeAsCandidate, leftSubject || toSubject !== sourceSubject);
          path.pop();
          visited.delete(destination);
          if (truncated) return;
        }
      }
    }

    const startSubjectKnown = !subjectMode || (typeof sourceSubject === 'string' && sourceSubject.length > 0);
    for (const anchor of startSubjectKnown ? anchors : []) {
      if (!spend()) break;
      anchorsExamined++;
      const { from, to } = anchor.transfer;
      if (startAccount !== undefined && from !== startAccount || currency !== undefined && anchor.transfer.currency !== currency ||
          anchor.start < lower || anchor.end > upper || !eligible(anchor)) continue;
      const cutoff = Math.min(anchor.start + maxDays * DAY, upper);
      if (anchor.end >= cutoff) continue;
      const leftSubject = subjectMode && subjectByAccount.get(to) !== sourceSubject;
      follow(anchor, [anchor], new Set([from, to]), cutoff, anchor.amount, Boolean(anchor.transfer.candidate), leftSubject);
      if (truncated) break;
    }
    return { cycles, examined, anchorsExamined, truncated, reason, returnMode, startSubjectKnown,
      anchorAvailable: startTransfer === undefined || Boolean(start) };
  }

  return { find, indexedTransfers: byId.size, skipped: Object.freeze(skipped) };
}

module.exports = { createCycleSearch, clockInterval };
