(function () {
  'use strict';

  const bridge = window.fundsiftDesktop;
  const directions = { both: '收支两向', incoming: '只看收入', outgoing: '只看支出' };
  const states = { unconfigured: '连接未配置', missing: '尚未同步', stale: '需要更新', ready: '已同步' };
  let root;
  let view;
  let openSource;
  let settings;
  let settingsOpen = false;

  const escape = value => String(value ?? '').replace(/[&<>"']/g,
    character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const icon = name => window.icon(name, 16);

  async function call(method, ...params) {
    const result = await bridge[method](...params);
    if (!result?.ok) throw new Error(result?.error?.message || '操作未完成，请重试。');
    return result.data;
  }

  function money(edge) {
    if (typeof edge.amount !== 'string' || !/^-?[0-9]+$/.test(edge.amount)) return '金额待核';
    const value = BigInt(edge.amount);
    const digits = (value < 0n ? -value : value).toString().padStart(3, '0');
    const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${whole}.${digits.slice(-2)} ${edge.currency === 'CNY' ? '元' : edge.currency || '币种待核'}`;
  }

  function button(action, label, { symbol, primary, disabled, expanded } = {}) {
    return `<button type="button" class="btn${primary ? ' primary' : ''}" data-graph-action="${action}"
      ${disabled ? 'disabled' : ''}${expanded === undefined ? '' : ` aria-expanded="${expanded}"`}>${symbol ? icon(symbol) : ''}${label}</button>`;
  }

  function statusMarkup() {
    const info = view.status;
    const state = info?.state;
    const label = view.busy === 'sync' ? '正在同步' : view.busy === 'clear' ? '正在清除'
      : view.busy === 'status' ? '正在检查' : view.error ? '图谱暂不可用' : states[state] || '待检查';
    const summary = state === 'ready' ? `已同步 ${escape(info.count)} 笔流水，其中 ${escape(info.candidateCount)} 笔为待核线索。`
      : state === 'stale' ? '当前案件数据已更新。重新同步后可查看资金关系。'
      : state === 'missing' ? '同步当前案件后，可从任意一笔有效流水查看关系。'
      : state === 'unconfigured' ? '请先配置本机 Neo4j 连接。' : '';
    const detail = view.busy === 'sync' ? '正在将当前案件的流水同步到本机 Neo4j，请稍候。'
      : view.busy === 'clear' ? '正在清除当前案件的本机图谱副本。' : view.error ? '' : summary;
    const canClear = ['ready', 'stale'].includes(state) || (!!view.error && state !== 'unconfigured');
    return `<section class="panel funds-graph-status" aria-label="图谱同步状态">
      <div>
        <h2>当前案件图谱 <span class="funds-graph-state${state === 'ready' && !view.error && !view.busy ? ' is-ready' : ''}">${label}</span></h2>
        <p role="status">${detail}</p>
      </div>
      <div class="funds-graph-actions">
        ${canClear ? button('clear', '清除图谱副本', { disabled: !!view.busy, symbol: 'trash' }) : ''}
        ${button('status', '检查状态', { disabled: !!view.busy })}
        ${button('sync', state === 'ready' || state === 'stale' ? '重新同步当前案件' : '同步当前案件', {
          symbol: 'refresh', primary: state === 'missing' || state === 'stale', disabled: !!view.busy || !state || state === 'unconfigured'
        })}
      </div>
    </section>`;
  }

  function transferMarkup(edge, nodes, focus) {
    const node = key => nodes.get(key) || { label: '账户待核' };
    const account = key => `<span class="funds-graph-account${key === focus ? ' is-focus' : ''}">${escape(node(key).label)}</span>`;
    const candidate = edge.kind === 'candidate' || edge.candidate;
    const internal = edge.kind === 'internal';
    const directed = !!edge.direction;
    const badge = candidate ? '待核线索' : internal ? '内部划转' : '';
    const from = node(edge.from).label;
    const to = node(edge.to).label;
    const briefAmount = money(edge);
    const loc = [edge.platform, edge.time || '时间待核', edge.sourceLoc].filter(Boolean).map(escape).join(' · ');
    return `<li class="funds-graph-transfer${candidate ? ' is-candidate' : ''}">
      <div class="funds-graph-relation">
        ${account(edge.from)}
        <button type="button" class="funds-graph-edge" data-graph-action="source" data-graph-value="${escape(edge.flowId)}"
          aria-label="${directed ? '从 ' : ''}${escape(from)} ${directed ? '到' : '与'} ${escape(to)}，${escape(briefAmount)}，查看原文">
          <strong>${escape(briefAmount)}</strong>
          <span class="funds-graph-arrow${directed ? ' is-directed' : ''}" aria-hidden="true"></span>
          <span>${directed ? '查看原文' : '方向待核 · 查看原文'}</span>
        </button>
        ${account(edge.to)}
      </div>
      <p class="funds-graph-meta">${badge ? `<span class="funds-graph-kind">${badge}</span>` : ''}${loc}
      </p>
    </li>`;
  }

  function groupMarkup(title, edges, nodes, focus, empty = '') {
    return `<section class="panel funds-graph-group"><h3>${title}</h3>
      ${edges.length ? `<ul aria-label="${title}">${edges.map(edge => transferMarkup(edge, nodes, focus)).join('')}</ul>` : `<p class="muted">${empty}</p>`}
    </section>`;
  }

  function resultMarkup() {
    if (view.busy) {
      return view.flowId && view.busy === 'query' ? '<section class="panel funds-graph-empty" role="status"><h2>正在查询流水关系…</h2></section>' : '';
    }
    if (view.status?.state !== 'ready' || view.error) return '';
    if (!view.flowId) return `<section class="panel funds-graph-empty"><h2>选择一笔流水开始</h2>
      <p>在流水明细或异常复核中，点「查看资金关系」。</p>
      <button type="button" class="btn" data-action="nav" data-route="flows">${icon('table')}前往流水明细</button>
    </section>`;
    if (!view.result) return '';
    const { center, nodes, edges, truncated } = view.result;
    if (!center) return '<section class="panel funds-graph-empty"><h2>这笔流水已不可用</h2><p>请回到流水明细选择当前记录。</p></section>';
    const byKey = new Map(nodes.map(node => [node.key, node]));
    const candidates = edges.filter(edge => edge.level !== 0 && (edge.kind === 'candidate' || edge.candidate));
    const direct = edges.filter(edge => edge.level === 1 && edge.kind !== 'candidate' && !edge.candidate);
    const second = edges.filter(edge => edge.level === 2 && edge.kind !== 'candidate' && !edge.candidate);
    return `<section class="funds-graph-results" aria-labelledby="funds-graph-results-title">
      <div class="funds-graph-results-head">
        <div><h2 id="funds-graph-results-title" tabindex="-1">资金关系</h2>
          <p>以 <b>${escape(byKey.get(center.focus)?.label || '所选流水的本方账户')}</b> 为起点，箭头指向收款方，虚线表示待核线索。</p></div>
        <div class="funds-graph-actions" aria-label="查看方向与层级">
          <label for="funds-graph-direction">关系方向</label>
          <select class="select" id="funds-graph-direction">${Object.entries(directions).map(([key, label]) =>
            `<option value="${key}" ${key === view.direction ? 'selected' : ''}>${label}</option>`).join('')}</select>
          ${button('hops', view.hops === 1 ? '展开第二层' : '收起第二层', { expanded: view.hops === 2 })}
        </div>
      </div>
      ${groupMarkup('所选流水', [center], byKey, center.focus)}
      ${groupMarkup('第一层 · 直接交易', direct, byKey, center.focus, '当前方向下没有其他可核验的直接交易。')}
      ${view.hops === 2 ? groupMarkup('第二层 · 经由直接往来账户', second, byKey, center.focus, '当前方向下没有更多可核验关系。') : ''}
      ${candidates.length ? groupMarkup('待核线索', candidates, byKey, center.focus) : ''}
      <p class="funds-graph-foot" role="status">${truncated ? '结果已达到展示上限。' : ''}图中每条连线对应一笔流水，资金是否连续流转仍需结合时间和原文核对。</p>
    </section>`;
  }

  function settingsMarkup() {
    if (!settings) return '<section class="panel funds-graph-empty" role="status"><h2>正在读取连接设置…</h2></section>';
    if (settings.error) return `<section class="panel funds-graph-empty"><p role="alert">${escape(settings.error)}</p>${button('settings', '重试')}</section>`;
    return `<section class="panel funds-graph-settings" aria-labelledby="funds-graph-settings-title">
      <h2 id="funds-graph-settings-title">Neo4j 连接</h2>
      <p>请在本机启动 Neo4j，再填写 Bolt 地址、用户名和密码。</p>
      <form id="funds-graph-settings-form">
        <div class="funds-graph-fields">
          <label>连接地址<input class="text-input" name="uri" required spellcheck="false" autocomplete="off"
            maxlength="180" value="${escape(settings.uri)}" aria-describedby="funds-graph-uri-help">
            <small id="funds-graph-uri-help">示例 bolt://127.0.0.1:7687</small></label>
          <label>数据库<input class="text-input" name="database" required spellcheck="false" autocomplete="off"
            maxlength="64" value="${escape(settings.database)}"></label>
          <label>用户名<input class="text-input" name="user" required autocomplete="username" maxlength="128" value="${escape(settings.user)}"></label>
          <label>密码<input class="text-input" name="password" type="password" autocomplete="current-password" maxlength="1024"
            ${settings.passwordSet ? 'placeholder="已保存，留空沿用"' : ''} aria-describedby="funds-graph-password-help">
            <small id="funds-graph-password-help">${settings.passwordSet ? '修改连接地址或用户名时，请重新填写密码。' : '使用启动 Neo4j 时设置的密码。'}</small></label>
        </div>
        <p id="funds-graph-settings-feedback" role="status" aria-live="polite"></p>
        <div class="funds-graph-actions">
          ${button('test', '测试连接')}
          <button type="submit" class="btn primary">保存连接</button>
        </div>
      </form>
    </section>`;
  }

  function render(focusSelector) {
    if (!root?.isConnected) return;
    root.innerHTML = `<header class="funds-graph-title">
      <div><h1>资金图谱</h1>${view.caseId ? `<p>${escape(view.caseName)} <span>${escape(view.caseNumber)}</span></p>` : ''}</div>
      ${button(settingsOpen ? 'settings-back' : 'settings', settingsOpen ? '返回图谱' : '连接设置', {
        symbol: settingsOpen ? 'arrowLeft' : 'settings', disabled: !!view.busy && !settingsOpen
      })}
    </header>
    ${settingsOpen ? settingsMarkup() : `
      ${view.error ? `<p class="funds-graph-error" role="alert">${escape(view.error)}</p>` : ''}
      ${view.caseId ? statusMarkup() + resultMarkup()
        : '<section class="panel funds-graph-empty"><h2>请先打开案件</h2><p>打开案件后，可将当前流水同步到本机 Neo4j。</p><button type="button" class="btn" data-action="nav" data-route="home">前往案件工作台</button></section>'}
    `}`;
    if (focusSelector) root.querySelector(focusSelector)?.focus({ preventScroll: true });
  }

  async function runCaseOperation(task, options = {}) {
    if (!view.caseId) return;
    const current = view;
    const serial = ++current.serial;
    const active = () => view === current && current.serial === serial;
    const params = { flowId: current.flowId, hops: current.hops, direction: current.direction };
    current.busy = task;
    current.error = '';
    current.result = null;
    render();
    try {
      if (task === 'sync') {
        const status = await call('syncGraph', current.caseId);
        if (!active()) return;
        current.status = status;
      }
      if (task === 'clear') {
        const status = await call('clearGraph', current.caseId);
        if (!active()) return;
        current.status = status;
        if (current.status?.state !== 'ready') return;
      }
      if (params.flowId && task !== 'status') {
        const result = await call('queryGraph', current.caseId, params);
        if (!active()) return;
        current.status = result.status;
        current.result = result;
      } else if (task !== 'sync') {
        const status = await call('getGraphStatus', current.caseId);
        if (!active()) return;
        current.status = status;
        if (status.state === 'ready' && params.flowId) {
          const result = await call('queryGraph', current.caseId, params);
          if (!active()) return;
          current.status = result.status;
          current.result = result;
        }
      }
    } catch (error) {
      if (!active()) return;
      current.error = error.message;
      if (task === 'status') current.status = null;
    } finally {
      if (active()) {
        current.busy = '';
        render(options.focus);
      }
    }
  }

  async function openSettings() {
    settingsOpen = true;
    settings = null;
    render();
    try {
      settings = await call('getGraphSettings');
    } catch (error) {
      settings = { error: error.message };
    }
    if (settingsOpen) render('[name="uri"]');
  }

  async function submitSettings(form, test) {
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    const feedback = form.querySelector('#funds-graph-settings-feedback');
    const controls = [...form.querySelectorAll('button,input'), root.querySelector('[data-graph-action="settings-back"]')];
    controls.forEach(control => { control.disabled = true; });
    feedback.classList.remove('is-error');
    feedback.textContent = test ? '正在测试连接…' : '正在保存连接…';
    try {
      if (test) {
        await call('testGraphConnection', values);
        feedback.textContent = '连接成功。';
      } else {
        const saved = await call('saveGraphSettings', values);
        if (!form.isConnected || !settingsOpen) return;
        settings = saved;
        settingsOpen = false;
        view.status = null;
        view.result = null;
        if (view.caseId) await runCaseOperation('status', { focus: '[data-graph-action="status"]' });
        else render('[data-graph-action="settings"]');
      }
    } catch (error) {
      feedback.classList.add('is-error');
      feedback.textContent = error.message;
      feedback.setAttribute('tabindex', '-1');
      feedback.focus();
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  }

  function onClick(event) {
    const control = event.target.closest('[data-graph-action]');
    if (!control || control.disabled) return;
    const { graphAction, graphValue } = control.dataset;
    switch (graphAction) {
      case 'settings': void openSettings(); break;
      case 'settings-back': settingsOpen = false; render('[data-graph-action="settings"]'); break;
      case 'test': void submitSettings(control.form, true); break;
      case 'status': void runCaseOperation('status', { focus: '[data-graph-action="status"]' }); break;
      case 'sync': void runCaseOperation('sync', { focus: '[data-graph-action="sync"]' }); break;
      case 'clear': void runCaseOperation('clear', { focus: '[data-graph-action="status"]' }); break;
      case 'hops':
        view.hops = view.hops === 1 ? 2 : 1;
        void runCaseOperation('query', { focus: '[data-graph-action="hops"]' });
        break;
      case 'source': {
        const edge = view.result?.edges.find(item => String(item.flowId) === graphValue);
        if (edge) void openSource?.(view.caseId, edge);
        break;
      }
    }
  }

  function mount(container, context, onFlowSource) {
    if (root !== container) {
      root = container;
      root.addEventListener('click', onClick);
      root.addEventListener('submit', event => {
        if (event.target.id !== 'funds-graph-settings-form') return;
        event.preventDefault();
        void submitSettings(event.target, false);
      });
      root.addEventListener('change', event => {
        if (event.target.id !== 'funds-graph-direction') return;
        view.direction = event.target.value;
        void runCaseOperation('query', { focus: '#funds-graph-direction' });
      });
      root.addEventListener('input', event => {
        if (event.target.form?.id !== 'funds-graph-settings-form') return;
        const feedback = root.querySelector('#funds-graph-settings-feedback');
        feedback.textContent = '';
      });
    }
    openSource = onFlowSource;
    if (!view || view.caseId !== context.caseId) {
      view = { ...context, busy: '', error: '', status: null, flowId: null, hops: 1, direction: 'both', serial: 0 };
      settingsOpen = false;
    }
    Object.assign(view, context);
    if (!view.busy && view.caseId) void runCaseOperation('status');
    else render();
  }

  function openFlow(flowId) {
    if (!view?.caseId) return;
    settingsOpen = false;
    view.flowId = String(flowId);
    view.hops = 1;
    view.direction = 'both';
    void runCaseOperation('query', { focus: '#funds-graph-results-title' });
  }

  window.FUND_GRAPH = { mount, openFlow };
}());
