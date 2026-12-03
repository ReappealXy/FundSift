'use strict';

const $ = id => document.getElementById(id);
const count = new Intl.NumberFormat('zh-CN');
const minuteMs = 60 * 1000;
const dayMinutes = 24 * 60;
const resultLimit = 20;
const state = { anchor: null, cycles: [], disposeDiagram: null };

const evidenceLabels = {
  paired: '双侧凭证',
  confirmed: '已核清收付',
  'single-source': '单侧凭证',
  single: '单侧凭证',
  candidate: '待核记录',
  ambiguous: '待核记录',
};
const sourceLabels = new Map([
  ['matched', '源文件已匹配'],
  ['changed', '源文件有变化'],
  ['missing', '源文件缺失'],
  ['unregistered', '源文件未登记'],
]);

function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

async function getJson(path, parameters = {}) {
  const url = new URL(path, location.origin);
  for (const [key, value] of Object.entries(parameters)) if (value != null && value !== '') url.searchParams.set(key, value);
  const response = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || result.message || `查询失败（${response.status}）`);
  return result;
}

function formatCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? count.format(value) : '—';
}

function formatMoney(value, currency) {
  let amount;
  try { amount = BigInt(value); } catch { return '金额待核'; }
  const sign = amount < 0n ? '−' : '';
  const absolute = amount < 0n ? -amount : amount;
  const prefix = currency === 'CNY' ? '¥' : currency ? `${currency} ` : '';
  const text = currency === 'JPY'
    ? count.format(absolute)
    : `${count.format(absolute / 100n)}.${String(absolute % 100n).padStart(2, '0')}`;
  return sign + prefix + text;
}

function accountName(account) {
  return account?.label || '户名待核';
}

function accountDetail(account) {
  return [account?.bank, account?.tail && `尾号 ${account.tail}`].filter(Boolean).join(' · ');
}

function accountText(account) {
  return [accountName(account), accountDetail(account)].filter(Boolean).join(' · ');
}

function isCandidate(status) {
  return ['candidate', 'ambiguous', 'pending', '待核', '待复核'].includes(status);
}

function statusText(status) {
  return evidenceLabels[status] || status || '证据状态待核';
}

function stepClock(step) {
  if (!step.date) return '交易时间待核';
  return step.time ? `${step.date} ${step.time}` : `${step.date}（仅日期）`;
}

function formatSpan(span) {
  const minutes = Math.ceil(span / minuteMs);
  const days = Math.floor(minutes / dayMinutes);
  const hours = Math.floor(minutes % dayMinutes / 60);
  const remainder = minutes % 60;
  const parts = [days && `${days} 天`, hours && `${hours} 小时`, remainder && `${remainder} 分钟`];
  return parts.filter(Boolean).join(' ') || '不足 1 分钟';
}

function clearDiagram() {
  state.disposeDiagram?.();
  state.disposeDiagram = null;
}

function showEmpty(title, message) {
  clearDiagram();
  $('cycle-content').hidden = true;
  $('cycle-detail').replaceChildren();
  $('empty-title').textContent = title;
  $('empty-message').textContent = message;
  $('empty-state').hidden = false;
}

function setNotice(message) {
  $('result-notice').textContent = message;
  $('result-notice').hidden = !message;
}

function clearAnchor() {
  state.anchor = null;
  $('anchor-note').textContent = '';
  $('anchor-note').hidden = true;
  $('clear-anchor').hidden = true;
}

function selectAnchor(topic) {
  state.anchor = topic;
  if (topic.account?.id) {
    addAccountOption(topic.account);
    $('account-id').value = topic.account.id;
  } else {
    $('account-id').value = '';
  }
  $('anchor-note').textContent = `起始付款：${topic.label || topic.title || '已选付款'}`;
  $('anchor-note').hidden = false;
  $('clear-anchor').hidden = false;
}

function addAccountOption(account) {
  if (!account?.id) return;
  const select = $('account-id');
  if ([...select.options].some(option => option.value === String(account.id))) return;
  const label = accountText(account);
  const size = typeof account.transactionCount === 'number' ? ` · ${count.format(account.transactionCount)} 笔` : '';
  const option = make('option', '', label + size);
  option.value = account.id;
  select.append(option);
}

function renderTopics(topics) {
  const list = $('topic-list');
  for (const topic of topics || []) {
    const label = topic.label || topic.title;
    if (!label) continue;
    const item = make('li');
    if (topic.transferId) {
      const button = make('button', 'text-button', label);
      button.type = 'button';
      button.addEventListener('click', () => {
        selectAnchor(topic);
        void runSearch();
      });
      item.append(button);
    } else {
      item.append(make('p', 'topic-context', label));
    }
    list.append(item);
  }
  $('topics').hidden = !list.children.length;
}

async function loadOverview() {
  const connection = $('connection');
  try {
    const overview = await getJson('/api/overview');
    for (const [id, value] of Object.entries({
      source: overview.sourceRows,
      transfers: overview.transfers,
      accounts: overview.accounts,
      ambiguous: overview.ambiguous,
    })) $(`overview-${id}`).textContent = formatCount(value);
    $('overview').hidden = false;
    if (typeof overview.scope === 'string' && overview.scope) {
      $('dataset-scope').textContent = overview.scope;
      $('dataset-scope').hidden = false;
    }
    renderTopics(overview.topics);
    connection.dataset.state = 'ready';
    connection.textContent = '图谱已连接';
    const transferId = new URLSearchParams(location.search).get('transferId');
    if (transferId) {
      const selectedTopic = overview.topics?.find(topic => topic.transferId === transferId);
      selectAnchor(selectedTopic || { transferId, label: '链接指定的付款' });
    }
    void runSearch(undefined, false);
  } catch (error) {
    connection.dataset.state = 'error';
    connection.textContent = '图谱暂不可用';
    setNotice(`读取案件图谱失败。${error.message}`);
  }
}

async function lookupAccounts(event) {
  event.preventDefault();
  const term = $('account-term').value.trim();
  const feedback = $('account-feedback');
  const button = $('lookup-button');
  if (button.disabled) return;
  if (!term) {
    feedback.dataset.error = '';
    feedback.textContent = '请输入户名、银行或账号尾号。';
    return;
  }
  delete feedback.dataset.error;
  feedback.textContent = '正在查找账户…';
  button.disabled = true;
  try {
    const { accounts } = await getJson('/api/accounts', { q: term, limit: 25 });
    const select = $('account-id');
    clearAnchor();
    select.replaceChildren(make('option', '', '全案可查询交易'));
    select.options[0].value = '';
    for (const account of accounts) addAccountOption(account);
    if (accounts.length === 1) select.selectedIndex = 1;
    feedback.textContent = accounts.length ? `显示 ${accounts.length} 个匹配账户。` : '没有查到匹配账户，试试其他户名或尾号。';
  } catch (error) {
    feedback.dataset.error = '';
    feedback.textContent = `查找失败。${error.message}`;
  } finally {
    button.disabled = false;
  }
}

function cycleTag(cycle) {
  if (cycle.returnMode === 'subject' || cycle.subjectReturn || cycle.steps[0]?.from?.id !== cycle.steps.at(-1)?.to?.id) {
    return { label: '回到同主体的另一账户', subject: true, candidate: true };
  }
  const candidate = isCandidate(cycle.status) || cycle.candidate || cycle.steps.some(step => isCandidate(step.evidenceStatus));
  return { label: candidate ? '待核回流线索' : '回到起始账户', subject: false, candidate };
}

function cycleOption(cycle, index) {
  const destination = cycle.steps.at(-1)?.to;
  const label = cycle.label || `${accountName(cycle.steps[0]?.from)} → ${accountName(destination)}`;
  return `${index + 1}. ${label} · ${cycle.steps.length} 笔`;
}

function showResults(result) {
  state.cycles = result.cycles || [];
  const total = state.cycles.length;
  $('result-count').textContent = `显示 ${formatCount(total)} 条路径`;
  setNotice(result.truncated ? `查询达到${result.reason === 'result-limit' ? '结果' : '遍历'}上限，画面仅含已找到的路径。可缩短时间、减少笔数或指定首笔付款。` : '');
  if (!total) {
    if (result.reason === 'anchor-candidate') {
      showEmpty('起始付款属于待核记录', '将交易范围改为「也纳入可查询的待核记录」，再查找这笔付款的路径。');
    } else if (result.anchorAvailable === false) {
      showEmpty('起始付款无法用于查找', '当前图谱没有可用于追踪这笔付款的交易记录。');
    } else if (result.startSubjectKnown === false) {
      showEmpty('缺少起始账户的归属依据', '切换回到起始账户，或选择主体身份可核实的其他账户。');
    } else {
      showEmpty('当前条件下未找到路径', result.truncated ? '搜索范围未覆盖完，可以缩小查询范围再试。' : '可以调整最长间隔、最多笔数或交易范围后再查一次。');
    }
    return;
  }
  $('cycle-list').replaceChildren(...state.cycles.map((cycle, index) => {
    const option = make('option', '', cycleOption(cycle, index));
    option.value = index;
    return option;
  }));
  $('empty-state').hidden = true;
  $('cycle-content').hidden = false;
  renderCycle(state.cycles[0], 0);
}

async function runSearch(event, focusResults = true) {
  event?.preventDefault();
  const button = $('run-search');
  if (button.disabled) return;
  const feedback = $('query-feedback');
  const transferId = state.anchor?.transferId;
  const accountId = $('account-id').value;
  if (!transferId && !accountId && $('return-mode').value === 'subject') {
    feedback.textContent = '按主体查找时，请选择起始账户或起始付款。';
    $('account-id').focus();
    return;
  }
  if (!$('days').reportValidity()) return;
  feedback.textContent = '';
  setNotice('');
  button.disabled = true;
  button.textContent = '正在查找…';
  $('result-count').textContent = '正在查找路径…';
  try {
    const result = await getJson('/api/cycles', {
      accountId: transferId ? null : accountId,
      transferId,
      maxHops: $('max-hops').value,
      days: $('days').value,
      evidence: $('evidence-mode').value,
      returnMode: $('return-mode').value,
      limit: resultLimit,
    });
    showResults(result);
    if (focusResults) $('result-title').focus();
  } catch (error) {
    feedback.textContent = `查询失败。${error.message}`;
    $('result-count').textContent = '';
    showEmpty('回流查询失败', '可检查案件图谱是否在线，再重新查询。');
  } finally {
    button.disabled = false;
    button.textContent = '查找回流路径';
  }
}

function makeBadge(status, extra) {
  return make('span', `badge${extra ? ` ${extra}` : ''}`, status);
}

function makeEvidence(step, index) {
  const panel = make('div', 'evidence-panel');
  panel.id = `evidence-${index}`;
  panel.hidden = true;
  panel.append(make('h4', '', '凭证位置'));
  const list = make('ul', 'evidence-list');
  for (const source of step.sources || []) {
    const item = make('li');
    const label = [source.label || '原始流水', source.sheet, source.page && `第 ${source.page} 页`,
      source.row && (source.page ? `页内第 ${source.row} 条` : `第 ${source.row} 行`)].filter(Boolean).join(' · ');
    const url = safeSourceUrl(source.url);
    if (source.role) item.append(makeBadge(source.role, 'source-role'));
    if (url) {
      const link = make('a', '', label);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      item.append(link);
    } else {
      item.append(make('span', '', label));
    }
    const sourceStatus = sourceLabels.get(source.state);
    if (sourceStatus) item.append(makeBadge(sourceStatus, `source-state ${source.state === 'matched' ? 'paired' : 'candidate'}`));
    list.append(item);
  }
  panel.append(list.children.length ? list : make('p', '', '图谱未记录凭证定位。'));
  if (step.id) {
    const trace = make('button', 'text-button trace-button', '从这笔付款继续查');
    trace.type = 'button';
    trace.addEventListener('click', () => {
      if ($('run-search').disabled) return;
      selectAnchor({ transferId: step.id, account: step.from, label: `${stepClock(step)} · ${accountName(step.from)} → ${accountName(step.to)}` });
      void runSearch();
    });
    panel.append(trace);
  }
  return panel;
}

function safeSourceUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

function renderCycle(cycle, index) {
  clearDiagram();
  const detail = $('cycle-detail');
  detail.replaceChildren();
  const { steps } = cycle;
  if (!steps?.length) return;
  const tag = cycleTag(cycle);
  const top = make('header', 'cycle-top');
  const metadata = make('div', 'cycle-meta');
  metadata.append(make('span', '', `${steps.length} 笔`));
  const span = cycle.maximumSpanMs ?? cycle.spanMs;
  if (typeof span === 'number' && span >= 0) {
    metadata.append(make('span', 'wait-label', `最长间隔 ${formatSpan(span)}`));
  }
  metadata.append(makeBadge(tag.label, tag.candidate ? 'candidate' : 'paired'));
  top.append(make('h3', '', `路径 ${index + 1}`), metadata);
  const timeline = make('ol', 'sequence');
  const entries = [];
  for (const [stepIndex, step] of steps.entries()) {
    const item = make('li');
    const button = make('button', 'step-select');
    const label = make('span', 'step-label', `${accountText(step.from)} → ${accountText(step.to)}`);
    const info = make('small', '', `${stepClock(step)} · ${statusText(step.evidenceStatus)}`);
    label.append(info);
    const evidence = makeEvidence(step, stepIndex);
    button.type = 'button';
    button.setAttribute('aria-controls', evidence.id);
    button.setAttribute('aria-expanded', 'false');
    button.append(make('span', 'step-number', stepIndex + 1), label, make('span', 'step-amount', formatMoney(step.amountMinor, step.currency || cycle.currency)));
    item.append(button, evidence);
    timeline.append(item);
    entries.push({ button, evidence });
  }
  let active = -1;
  const diagram = makeDiagram(cycle, tag, stepIndex => chooseStep(stepIndex, true));

  function chooseStep(stepIndex, fromDiagram) {
    active = active === stepIndex ? -1 : stepIndex;
    for (const [entryIndex, entry] of entries.entries()) {
      const selected = active === entryIndex;
      entry.button.setAttribute('aria-expanded', String(selected));
      entry.evidence.hidden = !selected;
    }
    diagram.select(active);
    if (fromDiagram && active !== -1) {
      entries[active].button.focus({ preventScroll: true });
      entries[active].button.scrollIntoView?.({ block: 'nearest' });
    }
  }

  for (const [stepIndex, entry] of entries.entries()) entry.button.addEventListener('click', () => chooseStep(stepIndex, false));
  detail.append(top, diagram.element);
  if (tag.subject) detail.append(make('p', 'diagram-note', '最后收款账户与起始付款账户归属同一主体。两个账户在图中分别显示。'));
  detail.append(make('h3', 'sequence-title', '交易顺序与凭证'), timeline);
  state.disposeDiagram = diagram.connect();
}

function makeDiagram(cycle, tag, onSelect) {
  const { steps } = cycle;
  const figure = make('figure', 'diagram');
  figure.setAttribute('aria-label', tag.subject ? '资金按箭头流向同主体的另一账户' : '资金按箭头依次回到起始账户');
  const canvas = make('canvas', 'diagram-lines');
  canvas.setAttribute('aria-hidden', 'true');
  figure.append(canvas);
  const accounts = [steps[0].from, ...steps.map(step => step.to)];
  if (!tag.subject) accounts.pop();
  const nodes = accounts.map((account, index) => {
    const origin = index === 0;
    const destination = tag.subject && index === accounts.length - 1;
    const node = make('div', `graph-node${origin ? ' origin' : destination ? ' destination' : ''}`);
    const descriptor = [origin ? '起始账户' : destination ? '回到同主体' : '', accountDetail(account)].filter(Boolean).join(' · ');
    node.append(make('strong', '', accountName(account)), make('span', '', descriptor || '中转账户'));
    node.title = accountText(account);
    figure.append(node);
    return node;
  });
  const edges = steps.map((step, index) => {
    const amount = formatMoney(step.amountMinor, step.currency || cycle.currency);
    const button = make('button', `graph-edge${isCandidate(step.evidenceStatus) ? ' candidate' : ''}`);
    button.type = 'button';
    const accessibleLabel = `第 ${index + 1} 笔，${amount}，${accountName(step.from)}转至${accountName(step.to)}，${stepClock(step)}，${statusText(step.evidenceStatus)}`;
    button.setAttribute('aria-label', accessibleLabel);
    button.setAttribute('aria-controls', `evidence-${index}`);
    button.setAttribute('aria-pressed', 'false');
    button.title = accessibleLabel;
    button.append(make('span', '', `第 ${index + 1} 笔`), make('strong', '', amount), make('time', '', stepClock(step)));
    button.addEventListener('click', () => onSelect(index));
    figure.append(button);
    return button;
  });
  let selected = -1;

  function layout() {
    const width = figure.clientWidth;
    if (!width) return;
    const compact = width < 565;
    figure.toggleAttribute('data-compact', compact);
    const height = figure.clientHeight;
    const horizontal = width / 2;
    const vertical = height / 2;
    const radiusX = Math.min(compact ? horizontal - 57 : horizontal - 79, 355);
    const radiusY = vertical - (compact ? 39 : 37);
    const points = nodes.map((node, index) => {
      const angle = -Math.PI / 2 + 2 * Math.PI * index / nodes.length;
      const point = { x: horizontal + radiusX * Math.cos(angle), y: vertical + radiusY * Math.sin(angle) };
      place(node, point);
      return { ...point, dx: node.offsetWidth / 2 + 3, dy: node.offsetHeight / 2 + 3 };
    });
    const context = canvas.getContext('2d');
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context?.setTransform(ratio, 0, 0, ratio, 0, 0);
    const style = getComputedStyle(figure);
    const occupied = [...points];
    for (const [index, edge] of edges.entries()) {
      const from = points[index];
      const to = points[(index + 1) % points.length];
      const elbow = points.length === 2 ? { x: horizontal + (index === 0 ? 1 : -1) * radiusX * 1.3, y: vertical } : midpoint(from, to);
      const start = boundary(from, elbow);
      const end = boundary(to, elbow);
      const position = midpoint(midpoint(start, elbow), midpoint(elbow, end));
      const label = badgePosition(edge, position, start, end, occupied, width, height);
      occupied.push(label);
      place(edge, label);
      if (context) {
        drawBadgeConnector(context, position, label, style);
        drawArrow(context, start, elbow, end, edge.classList.contains('candidate'), index === selected, style);
      }
    }
  }

  return {
    element: figure,
    connect() {
      layout();
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(layout);
        observer.observe(figure);
        return () => observer.disconnect();
      }
      window.addEventListener('resize', layout);
      return () => window.removeEventListener('resize', layout);
    },
    select(index) {
      selected = index;
      for (const [edgeIndex, edge] of edges.entries()) edge.setAttribute('aria-pressed', String(edgeIndex === selected));
      layout();
    },
  };
}

function place(element, point) {
  element.style.left = `${point.x}px`;
  element.style.top = `${point.y}px`;
}

function midpoint(left, right) {
  return { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
}

function boundary(node, toward) {
  const x = toward.x - node.x;
  const y = toward.y - node.y;
  const divisor = Math.max(Math.abs(x) / node.dx, Math.abs(y) / node.dy, 1);
  return { x: node.x + x / divisor, y: node.y + y / divisor };
}

function badgePosition(edge, position, start, end, occupied, width, height) {
  const dx = edge.offsetWidth / 2 + 3;
  const dy = edge.offsetHeight / 2 + 3;
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
  let best = null;
  let score = Infinity;
  for (const offset of [0, 17, -17, 32, -32, 46, -46, 62, -62, 78, -78]) {
    for (const along of [0, 18, -18, 34, -34]) {
      const x = clamp(position.x - Math.sin(angle) * offset + Math.cos(angle) * along, dx, width - dx);
      const y = clamp(position.y + Math.cos(angle) * offset + Math.sin(angle) * along, dy, height - dy);
      const overlap = occupied.reduce((area, item) => area + Math.max(0, item.dx + dx - Math.abs(item.x - x)) * Math.max(0, item.dy + dy - Math.abs(item.y - y)), 0);
      const candidate = overlap * 20 + Math.hypot(x - position.x, y - position.y);
      if (candidate < score) {
        best = { x, y, dx, dy };
        score = candidate;
      }
    }
  }
  return best;
}

function drawBadgeConnector(context, from, to, style) {
  if (Math.abs(from.x - to.x) <= to.dx && Math.abs(from.y - to.y) <= to.dy) return;
  context.strokeStyle = style.getPropertyValue('--line-strong').trim();
  context.lineWidth = 1;
  context.setLineDash([]);
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  context.stroke();
}

function drawArrow(context, from, elbow, to, candidate, selected, style) {
  const color = style.getPropertyValue(candidate ? '--warn' : '--accent').trim();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = selected ? 3 : 2;
  context.setLineDash(candidate ? [5, 4] : []);
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.quadraticCurveTo(elbow.x, elbow.y, to.x, to.y);
  context.stroke();
  const angle = Math.atan2(to.y - elbow.y, to.x - elbow.x);
  context.beginPath();
  context.moveTo(to.x, to.y);
  for (const offset of [-0.48, 0.48]) context.lineTo(to.x - 9 * Math.cos(angle + offset), to.y - 9 * Math.sin(angle + offset));
  context.closePath();
  context.fill();
}

$('account-search').addEventListener('submit', lookupAccounts);
$('account-id').addEventListener('change', clearAnchor);
$('clear-anchor').addEventListener('click', clearAnchor);
$('query-form').addEventListener('submit', runSearch);
$('query-form').noValidate = true;
$('cycle-list').addEventListener('change', event => {
  const index = Number(event.target.value);
  renderCycle(state.cycles[index], index);
});
$('return-mode').addEventListener('change', event => {
  $('return-help').textContent = event.target.value === 'subject'
    ? '根据已核实的起止账户归属，查找经其他账户后进入同一主体另一账户的路径。'
    : '首笔付款的付款账户与最后一笔的收款账户相同。';
});
void loadOverview();
