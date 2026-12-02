(() => {
  'use strict';

  const bridge = window.fundsiftDesktop;
  const markdown = window.markdownit({ html: false, linkify: false });
  markdown.disable('image');
  markdown.renderer.rules.table_open = () => '<div class="analysis-markdown-table"><table>';
  markdown.renderer.rules.table_close = () => '</table></div>\n';
  // Keep model-authored links readable without navigating the application.
  markdown.renderer.rules.link_open = (tokens, index) => `<span class="analysis-markdown-link" title="${escapeHTML(tokens[index].attrGet('href'))}">`;
  markdown.renderer.rules.link_close = () => '</span>';
  markdown.inline.ruler.before('link', 'flow_reference', (parser, silent) => {
    if (parser.src[parser.pos] !== '[' || !parser.env.references?.length) return false;
    const match = /^\[流水 ([1-9]\d?)\]/.exec(parser.src.slice(parser.pos, parser.pos + 8));
    if (!match || !parser.env.references.some(record => record.number === Number(match[1])) ||
        ['(', '['].includes(parser.src[parser.pos + match[0].length]) || parser.linkLevel) return false;
    if (!silent) parser.push('flow_reference', '', 0).content = match[1];
    parser.pos += match[0].length;
    return true;
  });
  markdown.renderer.rules.flow_reference = (tokens, index) => {
    const number = tokens[index].content;
    return `<button type="button" class="analysis-reference" data-analysis="flow-source" data-entry="${number}" title="查看流水 ${number} 的原文">流水 ${number}</button>`;
  };

  const protocols = ['OpenAI Chat Completions', 'OpenAI Responses', 'Anthropic Messages', 'Gemini API'];
  const presets = {
    openai: { name: 'OpenAI', url: 'https://api.openai.com/v1', protocol: 'OpenAI Responses', models: ['gpt-5-mini'] },
    kimi: { name: 'Kimi', url: 'https://api.moonshot.cn/v1', protocol: 'OpenAI Chat Completions', models: ['kimi-k2-thinking'] },
    anthropic: { name: 'Anthropic', url: 'https://api.anthropic.com', protocol: 'Anthropic Messages', models: ['claude-sonnet-4-5'] },
    gemini: { name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'Gemini API', models: ['gemini-2.5-flash'] }
  };
  const effortLabels = { auto: '默认', off: 'Off', low: 'Low', medium: 'Medium', high: 'High', max: 'Max' };
  const starters = {
    payment: '我有两条金额相同的银行流水，需要核对哪些字段才能判断它们是否为同一笔交易？',
    coverage: '请列出一份检查银行流水材料覆盖范围和缺口的清单。'
  };
  const iconPaths = {
    plus: '<path d="M12 5v14M5 12h14"/>', send: '<path d="m5 12 7-7 7 7m-7-7v14"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="1"/>',
    analysis: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5M8 11l2 2 3-4"/>',
    chevron: '<path d="m9 6 6 6-6 6"/>', up: '<path d="m6 15 6-6 6 6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M5 16H4V4h12v1"/>',
    check: '<path d="m4 12 5 5L20 6"/>', close: '<path d="m6 6 12 12M18 6 6 18"/>'
  };

  const histories = new Map();
  const boundRoots = new WeakSet();
  const state = { tab: 'chat', view: 'chat', menu: '', notice: '', settingsMessage: '' };
  let root;
  let activeCase;
  let history;
  let providers = [];
  let providersLoading = null;
  let providersReady = false;
  let job = null;
  let editor = null;
  let dialog;
  let openFlowSource;

  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function icon(name) {
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name]}</svg>`;
  }

  function button(label, command, { id, tone = '', symbol = '', disabled = false } = {}) {
    return `<button type="button" class="btn ${tone}" data-analysis="${command}" ${id === undefined ? '' : `data-entry="${escapeHTML(id)}"`} ${disabled ? 'disabled' : ''}>${symbol ? icon(symbol) : ''}${label}</button>`;
  }

  function makeSession(previous) {
    return { id: crypto.randomUUID(), title: '新会话', model: previous?.model || '', effort: previous?.effort || 'auto', draft: '', turns: [] };
  }

  function loadHistory(caseId) {
    const key = `fundsift.analysis.v1:${caseId || 'unassigned'}`;
    if (histories.has(key)) return histories.get(key);
    let saved;
    let storageError = false;
    try {
      saved = JSON.parse(localStorage.getItem(key));
    } catch {
      storageError = true;
    }
    const sessions = saved?.sessions?.length ? saved.sessions : [makeSession()];
    for (const session of sessions) {
      for (const turn of session.turns) {
        if (turn.status === 'running') {
          turn.status = 'stopped';
          turn.error = '上次退出时回复尚未生成完毕。';
        }
      }
    }
    const record = { key, sessions, active: sessions.some(session => session.id === saved?.active) ? saved.active : sessions[0].id, storageError };
    histories.set(key, record);
    return record;
  }

  function saveHistory(record) {
    try {
      localStorage.setItem(record.key, JSON.stringify({ sessions: record.sessions, active: record.active }));
      record.storageError = false;
    } catch {
      record.storageError = true;
    }
  }

  function current() {
    return history.sessions.find(session => session.id === history.active);
  }

  async function invoke(method, ...args) {
    if (!bridge) throw new Error('请在 FundSift 桌面应用中使用研判工作台。');
    let result;
    try {
      result = await bridge[method](...args);
    } catch {
      throw new Error('无法连接桌面服务，请重试。');
    }
    if (!result?.ok) throw Object.assign(new Error(result?.error?.message || '操作失败，请重试。'), { code: result?.error?.code });
    return result.data;
  }

  function loadProviders() {
    if (providersReady || providersLoading) return;
    providersLoading = invoke('listAnalysisProviders').then(list => {
      providers = list;
      providersReady = true;
      state.settingsMessage = '';
      if (root?.isConnected && !dialog?.open) render();
    }).catch(error => {
      state.settingsMessage = error.message;
      if (root?.isConnected && !dialog?.open) render();
    }).finally(() => { providersLoading = null; });
  }

  function availableModels() {
    return providers.flatMap(provider => provider.models.map(id => ({
      id, key: provider.id + '/' + id, provider, label: provider.kind === 'built-in' ?
        ({ 'deepseek-flash': 'DeepSeek V4.1 Flash', 'deepseek-v4-flash': 'DeepSeek V4 Flash', 'deepseek-v4-pro': 'DeepSeek V4 Pro' }[id] || id) : `${provider.name} · ${id}`
    })));
  }

  function modelFor(session, models = availableModels()) {
    if (session.model) return models.find(model => model.key === session.model);
    return models.find(model => canSend(model)) || models[0];
  }

  function canSend(model) {
    return model && (model.provider.keySet || model.provider.kind === 'custom');
  }

  function effortsFor(model) {
    const supported = model?.provider.reasoning?.[model.id];
    return Array.isArray(supported) && supported.length ? ['auto', ...supported.filter(effort => effort !== 'auto' && Object.hasOwn(effortLabels, effort))] : [];
  }

  function effectiveEffort(session, model) {
    return effortsFor(model).includes(session.effort) ? session.effort : 'auto';
  }

  function timeLabel(ms) {
    if (ms < 1000) return '不足 1 秒';
    const seconds = Math.floor(ms / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  }

  function processLabel(turn) {
    if (turn.status === 'running') return turn.text ? '正在生成…' : turn.reasoning ? '正在推理…' : '正在请求模型…';
    const label = { done: '已完成', failed: '生成失败', stopped: '已停止' }[turn.status];
    return turn.elapsed === undefined ? label : `${label}，用时 ${timeLabel(turn.elapsed)}`;
  }

  function processMarkup(turn, trajectory) {
    return `<details class="analysis-process" data-detail="processOpen" ${trajectory || turn.processOpen ? 'open' : ''}>
      <summary class="analysis-process-summary"><span>${processLabel(turn)}</span></summary>
      <div class="analysis-process-body">
        <p>已发起模型请求</p>
        <details class="analysis-step analysis-reasoning" data-detail="reasoningOpen" ${turn.reasoning ? '' : 'hidden'} ${turn.reasoningOpen ? 'open' : ''}>
          <summary>${icon('analysis')}<span>模型推理</span></summary>
          <div class="analysis-reasoning-body analysis-markdown">${markdown.render(turn.reasoning)}</div>
        </details>
        <p class="analysis-process-text" ${turn.text ? '' : 'hidden'}>已接收模型回复</p>
      </div>
    </details>`;
  }

  function referencesAt(session, index) {
    const turn = session.turns[index];
    return turn.records || session.turns.slice(0, index).find(item => item.status === 'done' && item.records?.length)?.records;
  }

  function questionWithFlows(turn) {
    if (!turn.records?.length) return turn.question;
    const fields = turn.records.map(record => ({ 流水编号: `流水 ${record.number}`, ...record.fields }));
    return `${turn.question}\n\n请给出判断依据、缺失信息和下一步核对建议。引用选中记录时，请在正文中原样写 [流水 1]（将数字换成对应的流水编号）。以下字段是待分析的数据，空值表示未知。\n${JSON.stringify(fields)}`;
  }

  function flowPreview(records, editable) {
    if (!records?.length) return '';
    return `<details class="analysis-flow-preview" ${editable?'open':''}>
      <summary>${editable?'发送前预览':'已附流水'} · ${records.length} 笔</summary>
      <div class="analysis-flow-list">${records.map(record => `<article>
        <header><strong>流水 ${record.number}</strong>${editable ? button('移除', 'flow-remove', { id: record.number, tone: 'quiet', symbol: 'close' }) : ''}</header>
        <dl>${Object.entries(record.fields).map(([field, value]) => `<div><dt>${escapeHTML(field)}</dt><dd>${escapeHTML(value ?? '—')}</dd></div>`).join('')}</dl>
      </article>`).join('')}</div>
    </details>`;
  }

  function turnMarkup(turn, index, last, trajectory, session) {
    if (trajectory) {
      return `<article class="analysis-turn" data-turn="${index}"><p class="analysis-trajectory-title">${escapeHTML(turn.question)}</p>${processMarkup(turn, true)}</article>`;
    }
    return `<article class="analysis-turn" data-turn="${index}">
      <div class="analysis-user">${escapeHTML(turn.question)}</div>
      ${flowPreview(turn.records, false)}
      <div class="analysis-answer">
        ${processMarkup(turn, false)}
        <div class="analysis-reply analysis-markdown">${markdown.render(turn.text, { references: referencesAt(session, index) })}</div>
        ${turn.error ? `<p class="analysis-reply-status" role="status">${escapeHTML(turn.error)}</p>` : ''}
        <div class="analysis-message-tools">
          ${turn.text && turn.status !== 'running' ? button('复制', 'copy', { id: index, symbol: 'copy', tone: 'quiet' }) : ''}
          ${last && ['failed', 'stopped'].includes(turn.status) ? button('重新生成', 'retry', { disabled: Boolean(job) }) : ''}
        </div>
      </div>
    </article>`;
  }

  function composerMenu(session, model, models) {
    if (state.menu === 'case') return `<section class="composer-popover composer-case-popover" id="analysis-popover" aria-label="当前案件信息">
      ${activeCase.caseId ? `<strong>${escapeHTML(activeCase.caseName)}</strong><span>${escapeHTML(activeCase.caseNumber)}</span>` : '<span>当前未打开案件</span>'}
    </section>`;
    const back = name => `<button class="composer-back" type="button" data-analysis="menu" data-entry="overview">‹ ${name}</button>`;
    if (state.menu === 'models') return `<div class="composer-popover" id="analysis-popover" role="group" aria-label="模型">${back('模型')}
      <label class="composer-search"><input type="search" id="analysis-model-search" placeholder="搜索模型或提供商" aria-label="搜索模型或提供商"></label>
      <div class="composer-options">${models.map(item => `<button type="button" class="composer-option" data-analysis="select-model" data-entry="${escapeHTML(item.key)}" aria-pressed="${item === model}">
        <span>${escapeHTML(item.label)}<small>${escapeHTML(item.provider.name)}${canSend(item) ? '' : ' · 待配置'}</small></span><span>${item === model ? icon('check') : ''}</span></button>`).join('') || '<p class="composer-empty">在模型设置中添加一个提供商。</p>'}</div>
      ${button('模型设置', 'tab', { id: 'settings' })}</div>`;
    if (state.menu === 'efforts') return `<div class="composer-popover" id="analysis-popover" role="group" aria-label="推理等级">${back('推理等级')}
      ${effortsFor(model).map(effort => `<button type="button" class="composer-option" data-analysis="select-effort" data-entry="${effort}" aria-pressed="${effectiveEffort(session, model) === effort}">
        <span>${effortLabels[effort]}</span><span>${effectiveEffort(session, model) === effort ? icon('check') : ''}</span></button>`).join('')}</div>`;
    if (state.menu === 'add') return `<div class="composer-popover composer-popover-start" id="analysis-popover" role="group" aria-label="会话操作">
      <button class="composer-option" type="button" data-analysis="new"><span>新建会话</span>${icon('plus')}</button>
      <button class="composer-option" type="button" data-analysis="tab" data-entry="settings"><span>模型设置</span>${icon('chevron')}</button></div>`;
    if (state.menu === 'overview') return `<div class="composer-popover" id="analysis-popover" role="group" aria-label="模型和推理设置">
      <button class="composer-option" type="button" data-analysis="menu" data-entry="models"><span>模型</span><span>${escapeHTML(model?.label || '选择模型')}${icon('chevron')}</span></button>
      ${effortsFor(model).length ? `<button class="composer-option" type="button" data-analysis="menu" data-entry="efforts"><span>推理等级</span><span>${effortLabels[effectiveEffort(session, model)]}${icon('chevron')}</span></button>` : ''}</div>`;
    return '';
  }

  function chatMarkup() {
    const session = current();
    const models = availableModels();
    const model = modelFor(session, models);
    const activeJob = job?.session === session;
    const effort = effortsFor(model).length ? `<small>${effortLabels[effectiveEffort(session, model)]}</small>` : '';
    return `<div class="panel analysis-shell">
      <aside class="analysis-history" aria-label="研判会话">
        ${button('新建会话', 'new', { symbol: 'plus' })}
        <span class="analysis-history-label">会话记录</span>
        <div class="analysis-session-list">${history.sessions.map(item => `<button class="analysis-session" type="button" data-analysis="session" data-entry="${item.id}"
          ${item === session ? 'aria-current="true"' : ''} title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</button>`).join('')}</div>
      </aside>
      <section class="analysis-chat" aria-label="研判对话">
        <header class="analysis-chat-head"><h2>${escapeHTML(session.title)}</h2><div class="analysis-view-controls">
          <span class="analysis-case">${escapeHTML(activeCase.caseName || '未打开案件')}</span>
          <button type="button" class="btn" data-analysis="view" data-entry="chat" aria-pressed="${state.view === 'chat'}">对话</button>
          <button type="button" class="btn" data-analysis="view" data-entry="trajectory" aria-pressed="${state.view === 'trajectory'}">轨迹</button></div></header>
        <div class="analysis-transcript" tabindex="0" aria-label="会话消息">
          ${session.turns.length ? session.turns.map((turn, index) => turnMarkup(turn, index, index === session.turns.length - 1, state.view === 'trajectory', session)).join('') :
            `<div class="analysis-starters"><h2>开始研判</h2><p>可以从核对流水、解释待核原因或梳理材料缺口开始。</p><div class="analysis-starter-actions">
              ${button('核对跨渠道付款', 'suggest', { id: 'payment' })}${button('梳理材料缺口', 'suggest', { id: 'coverage' })}</div></div>`}
        </div>
        <form class="analysis-composer" id="analysis-composer">
          ${flowPreview(session.draftRecords, true)}
          <div class="composer-card">
            <div id="analysis-question" contenteditable="plaintext-only" role="textbox" aria-label="输入研判问题" aria-multiline="true" data-placeholder="输入研判问题">${escapeHTML(session.draft)}</div>
            <div class="analysis-composer-row">
              <button type="button" class="composer-add" data-analysis="menu" data-entry="add" aria-label="会话操作" aria-expanded="false">${icon('plus')}</button>
              <button type="button" class="composer-case" id="analysis-case-trigger" data-analysis="menu" data-entry="case" aria-expanded="false"><i aria-hidden="true"></i>当前案件${icon('up')}</button>
              <button type="button" class="composer-model" id="analysis-model-trigger" data-analysis="menu" data-entry="overview" aria-expanded="false" aria-label="模型和推理设置"><span>${escapeHTML(model?.label || '选择模型')}</span>${effort}${icon('up')}</button>
              ${activeJob ? `<button type="button" class="composer-send" data-analysis="stop" aria-label="停止生成" title="停止生成" ${job.stopping ? 'disabled' : ''}>${icon('stop')}</button>` :
                `<button type="submit" class="composer-send" id="analysis-send" aria-label="发送" title="发送" ${!session.draft.trim() || !canSend(model) || job ? 'disabled' : ''}>${icon('send')}</button>`}
            </div>
            ${composerMenu(session, model, models)}
          </div>
          <div class="composer-caption"><span>${session.draftRecords?.length ? '发送后，预览中保留的字段和问题会交给所选模型。' : session.turns.some(turn => turn.records?.length && turn.status === 'done') ? '后续提问会连同本会话已发送的流水一起交给所选模型。' : '对话内容发送至所选模型。案件和材料保存在本机。'}</span><span>Enter 发送 · Shift+Enter 换行</span><span role="status" id="analysis-notice">${escapeHTML(state.notice)}</span></div>
          ${state.settingsMessage && !providersReady ? `<p class="analysis-field-note">${escapeHTML(state.settingsMessage)}</p>` : ''}
          ${providersReady && !canSend(model) ? `<p class="analysis-field-note">${model ? '当前模型需要配置 API 密钥。' : '请选择一个已配置的模型。'} <button class="text-btn" type="button" data-analysis="tab" data-entry="settings">打开模型设置</button></p>` : ''}
          ${job && !activeJob ? '<p class="analysis-field-note">另一个会话正在生成回复。</p>' : ''}
          ${history.storageError ? '<p class="analysis-field-error">暂时无法保存会话记录。</p>' : ''}
        </form>
      </section>
    </div>`;
  }

  function providersMarkup() {
    return `<div class="analysis-settings">
      <div class="panel">
        <header class="analysis-settings-head">
          <div><h2>模型提供商</h2><p>配置 DeepSeek、第三方提供商或自定义 API。</p></div>
          ${button('添加模型提供商', 'provider-add', { tone: 'primary', symbol: 'plus', disabled: !providersReady })}
        </header>
        ${providers.map(provider => {
          const kind = { 'built-in': '内置', preset: '第三方', custom: '自定义' }[provider.kind];
          const status = provider.keySet ? '已设置密钥' : provider.kind === 'custom' ? '未设置密钥' : '待配置';
          return `<div class="analysis-provider">
            <div><h3>${escapeHTML(provider.name)} <span class="analysis-provider-state ${provider.keySet ? 'ready' : ''}">${status}</span></h3>
            <p>${kind} · ${escapeHTML(provider.protocol)} · ${provider.models.length} 个模型</p></div>
            <div class="analysis-provider-actions">${button('编辑', 'provider-edit', { id: provider.id })}
            ${provider.kind === 'built-in' ? '' : button('删除', 'provider-delete', { id: provider.id })}</div>
          </div>`;
        }).join('')}
        ${!providersReady ? `<p class="analysis-provider-loading">${state.settingsMessage ? button('重新加载', 'providers-reload') : '正在读取配置…'}</p>` : ''}
      </div>
      <p class="analysis-settings-feedback" role="status">${escapeHTML(state.settingsMessage)}</p>
    </div>`;
  }

  function render(scrollToBottom = false) {
    if (!root?.isConnected) return;
    const transcript = root.querySelector('.analysis-transcript');
    const scrollTop = transcript?.scrollTop || 0;
    const currentField = root.querySelector('#analysis-question');
    const editorFocused = currentField && document.activeElement === currentField;
    const selection = editorFocused ? window.getSelection() : null;
    const caretOffset = selection && selection.anchorNode === currentField.firstChild ? selection.anchorOffset : null;
    root.innerHTML = `<h1 class="analysis-workbench-heading">研判工作台</h1><div class="analysis-tabs" role="tablist" aria-label="研判工作台">
      <button class="analysis-tab" type="button" id="analysis-chat-tab" role="tab" aria-selected="${state.tab === 'chat'}" tabindex="${state.tab === 'chat' ? 0 : -1}" aria-controls="analysis-content" data-analysis="tab" data-entry="chat">研判对话</button>
      <button class="analysis-tab" type="button" id="analysis-settings-tab" role="tab" aria-selected="${state.tab === 'settings'}" tabindex="${state.tab === 'settings' ? 0 : -1}" aria-controls="analysis-content" data-analysis="tab" data-entry="settings">模型设置</button>
      </div><div id="analysis-content" role="tabpanel" aria-labelledby="analysis-${state.tab}-tab">${state.tab === 'chat' ? chatMarkup() : providersMarkup()}</div>`;
    if (state.tab !== 'chat') return;
    const newTranscript = root.querySelector('.analysis-transcript');
    newTranscript.scrollTop = scrollToBottom ? newTranscript.scrollHeight : scrollTop;
    updateMenuTriggers();
    if (editorFocused) {
      const field = root.querySelector('#analysis-question');
      field.focus();
      if (selection && field.firstChild) selection.collapse(field.firstChild, Math.min(caretOffset ?? field.textContent.length, field.textContent.length));
    }
  }

  function updateMenuTriggers() {
    for (const trigger of root.querySelectorAll('.analysis-composer-row [aria-expanded]')) {
      const expanded = trigger.dataset.entry === 'overview' ? ['overview', 'models', 'efforts'].includes(state.menu) : trigger.dataset.entry === state.menu;
      trigger.setAttribute('aria-expanded', String(expanded));
      if (expanded) trigger.setAttribute('aria-controls', 'analysis-popover');
      else trigger.removeAttribute('aria-controls');
    }
  }

  function setMenu(menu, focus = false) {
    const card = root?.querySelector('.composer-card');
    if (!card) return;
    state.menu = menu;
    card.querySelector('#analysis-popover')?.remove();
    const session = current();
    const models = availableModels();
    card.insertAdjacentHTML('beforeend', composerMenu(session, modelFor(session, models), models));
    updateMenuTriggers();
    if (focus) card.querySelector('#analysis-popover input, #analysis-popover button')?.focus();
  }

  function showNotice(message) {
    state.notice = message;
    const notice = root?.querySelector('#analysis-notice');
    if (notice) notice.textContent = message;
  }

  function changeSession(id) {
    history.active = id;
    state.view = 'chat';
    state.menu = '';
    showNotice('');
    saveHistory(history);
    render(true);
  }

  function newSession() {
    const previous = current();
    if (!previous.draft && !previous.draftRecords?.length && !previous.turns.length) {
      setMenu('');
      root.querySelector('#analysis-question')?.focus();
      return;
    }
    const session = makeSession(previous);
    history.sessions.unshift(session);
    changeSession(session.id);
    root.querySelector('#analysis-question')?.focus();
  }

  function startFromFlows(records) {
    if (!activeCase?.caseId || !records.length) return;
    const previous = current();
    const session = previous.draft || previous.draftRecords?.length || previous.turns.length ? makeSession(previous) : previous;
    if (session !== previous) history.sessions.unshift(session);
    session.title = '流水研判草稿';
    session.draftRecords = records;
    state.tab = 'chat';
    changeSession(session.id);
    root.querySelector('.analysis-flow-preview summary')?.focus();
  }

  function updateDraft(field) {
    const session = current();
    session.draft = field.innerText;
    if (!session.draft) field.replaceChildren();
    saveHistory(history);
    const send = root.querySelector('#analysis-send');
    if (send) send.disabled = !session.draft.trim() || !canSend(modelFor(session)) || Boolean(job);
  }

  function updateStream(run) {
    run.frame = 0;
    if (!root?.isConnected || state.tab !== 'chat' || current() !== run.session) return;
    const transcript = root.querySelector('.analysis-transcript');
    const row = transcript?.querySelector('.analysis-turn:last-child');
    if (!row) return;
    const keepBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 72;
    row.querySelector('.analysis-process-summary span').textContent = processLabel(run.turn);
    const reasoning = row.querySelector('.analysis-reasoning');
    reasoning.hidden = !run.turn.reasoning;
    if (reasoning.open) reasoning.querySelector('.analysis-reasoning-body').innerHTML = markdown.render(run.turn.reasoning);
    row.querySelector('.analysis-process-text').hidden = !run.turn.text;
    const reply = row.querySelector('.analysis-reply');
    if (reply) reply.innerHTML = markdown.render(run.turn.text, { references: referencesAt(run.session, run.session.turns.length - 1) });
    if (keepBottom) transcript.scrollTop = transcript.scrollHeight;
  }

  function receiveDelta(event) {
    if (!job || job.id !== event.requestId) return;
    const target = event.kind === 'reasoning' ? 'reasoning' : 'text';
    job.turn[target] += event.text;
    if (!job.frame) {
      const run = job;
      run.frame = requestAnimationFrame(() => updateStream(run));
    }
  }

  async function sendQuestion(retry = false) {
    if (job) return;
    const record = history;
    const session = current();
    const model = modelFor(session);
    const question = retry ? session.turns.at(-1)?.question : session.draft.trim();
    if (!question) return;
    if (!canSend(model)) return showNotice('请配置并选择一个模型。');
    const records = retry ? session.turns.at(-1)?.records : session.draftRecords;
    const turn = { question, text: '', reasoning: '', status: 'running', ...(records?.length ? { records } : {}) };
    session.model = model.key;
    if (retry) session.turns[session.turns.length - 1] = turn;
    else {
      session.turns.push(turn);
      session.draft = '';
      delete session.draftRecords;
    }
    if (session.turns.length === 1) session.title = Array.from(question.replace(/\s+/g, ' ')).slice(0, 26).join('');
    const run = { id: crypto.randomUUID(), session, turn, started: performance.now(), frame: 0, stopping: false };
    job = run;
    saveHistory(record);
    state.menu = '';
    state.view = 'chat';
    showNotice('');
    render(true);

    const messages = session.turns.slice(0, -1).filter(item => item.status === 'done' && item.text.trim()).flatMap(item => [
      { role: 'user', content: questionWithFlows(item) }, { role: 'assistant', content: item.text }
    ]);
    messages.push({ role: 'user', content: questionWithFlows(turn) });
    try {
      const result = await invoke('sendAnalysis', { requestId: run.id, providerId: model.provider.id, modelId: model.id,
        effort: effectiveEffort(session, model), messages });
      if (result?.status === 'stopped') {
        turn.status = 'stopped';
        turn.error = '已停止生成。';
      } else if (!turn.text.trim()) {
        turn.status = 'failed';
        turn.error = '模型未返回回复，请重试或更换模型。';
      } else turn.status = 'done';
    } catch (error) {
      turn.status = 'failed';
      turn.error = error.message;
    } finally {
      if (run.frame) cancelAnimationFrame(run.frame);
      turn.elapsed = performance.now() - run.started;
      job = null;
      saveHistory(record);
      const transcript = root?.querySelector('.analysis-transcript');
      const keepBottom = transcript && transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 72;
      render(Boolean(keepBottom));
    }
  }

  async function stopQuestion(control) {
    const run = job;
    if (!run || run.stopping) return;
    run.stopping = true;
    control.disabled = true;
    try {
      await invoke('stopAnalysis', run.id);
    } catch (error) {
      if (job !== run) return;
      run.stopping = false;
      control.disabled = false;
      showNotice(error.message);
    }
  }

  function providerForm() {
    return dialog.querySelector('form');
  }

  function providerStatus(message, failed = false) {
    const status = dialog.querySelector('#analysis-editor-message');
    status.className = failed ? 'analysis-field-error' : 'analysis-field-note';
    status.textContent = message;
  }

  function renderProviderModels() {
    dialog.querySelector('#analysis-model-list').innerHTML = editor.models.map(model => `<div class="analysis-model-setting">
      <span>${escapeHTML(model)}</span>${editor.kind === 'built-in' ? '' : `<button type="button" data-analysis="model-remove" data-entry="${escapeHTML(model)}" aria-label="移除模型 ${escapeHTML(model)}">${icon('close')}</button>`}</div>`).join('');
  }

  function renderProviderEditor(focusSelector) {
    const fixed = Boolean(editor.id);
    const builtin = editor.kind === 'built-in';
    const preset = editor.kind === 'preset';
    const secretHint = editor.keySet ? '已保存密钥' : editor.kind === 'custom' ? '服务允许时可留空' : '输入提供商的 API 密钥';
    dialog.innerHTML = `<form id="analysis-provider-form">
      <header class="modal-head"><h2 id="analysis-provider-title">${fixed ? '编辑模型提供商' : '添加模型提供商'}</h2></header>
      <div class="modal-body">
        ${fixed ? '' : `<fieldset class="analysis-provider-kind" aria-label="提供商类型">
          <label><input type="radio" name="kind" value="preset" ${preset ? 'checked' : ''}>第三方预设</label>
          <label><input type="radio" name="kind" value="custom" ${preset ? '' : 'checked'}>自定义 API</label></fieldset>`}
        <div class="analysis-fields">
          ${preset && !fixed ? `<label class="wide">选择提供商<select class="analysis-control" id="analysis-preset" name="preset">${Object.entries(presets).map(([id, value]) => `<option value="${id}" ${editor.preset === id ? 'selected' : ''}>${value.name}</option>`).join('')}</select></label>` : ''}
          <label>名称<input class="analysis-control" id="provider-name" name="name" value="${escapeHTML(editor.name)}" required maxlength="45" ${builtin ? 'readonly' : ''}></label>
          ${builtin ? `<label>接口协议<input class="analysis-control" name="protocol" value="${escapeHTML(editor.protocol)}" readonly></label>` :
          `<label>接口协议<select class="analysis-control" id="provider-protocol" name="protocol">${protocols.map(protocol => `<option ${protocol === editor.protocol ? 'selected' : ''}>${protocol}</option>`).join('')}</select></label>`}
          <label class="wide">API 地址<input class="analysis-control" id="provider-url" name="url" type="url" required placeholder="http://127.0.0.1:11434/v1" value="${escapeHTML(editor.url)}" ${builtin ? 'readonly' : ''}></label>
          <label class="wide">API 密钥<input class="analysis-control" id="provider-key" name="apiKey" type="password" autocomplete="new-password" placeholder="${secretHint}"></label>
          ${editor.keySet && !builtin ? '<p class="analysis-field-note wide">更改 API 地址或协议后，请重新输入密钥。</p>' : ''}
          ${editor.keySet ? '<label class="analysis-clear-key wide"><input type="checkbox" name="clearKey">移除已保存的密钥</label>' : ''}
        </div>
        <div class="analysis-form-actions">${button('测试连接', 'provider-test')}${button('获取可用模型', 'provider-discover')}</div>
        ${builtin ? '<p class="analysis-field-note">内置模型</p>' : `<div class="analysis-fields"><label class="wide">模型 ID<input class="analysis-control" name="modelId" id="provider-model-id" placeholder="输入模型 ID 后添加" maxlength="200"></label></div>
        <div class="analysis-form-actions">${button('手动添加模型', 'model-add')}</div>`}
        <div class="analysis-model-list" id="analysis-model-list"></div>
        <p id="analysis-editor-message" class="analysis-field-note" role="status"></p>
      </div>
      <footer class="modal-foot">${button('取消', 'provider-cancel')}<button type="submit" class="btn primary">保存</button></footer>
    </form>`;
    renderProviderModels();
    if (focusSelector) dialog.querySelector(focusSelector)?.focus();
  }

  function setProviderKind(kind, preset) {
    const initial = kind === 'preset' ? presets[preset] : { name: '', url: '', protocol: protocols[0], models: [] };
    editor = { kind, preset: kind === 'preset' ? preset : undefined, ...initial, models: [...initial.models] };
  }

  function openProviderEditor(id) {
    if (dialog?.open) return;
    const provider = providers.find(item => item.id === id);
    if (provider) editor = { ...provider, models: [...provider.models] };
    else setProviderKind('preset', 'openai');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'analysis-provider-dialog';
      dialog.setAttribute('aria-labelledby', 'analysis-provider-title');
      dialog.addEventListener('click', handleProviderClick);
      dialog.addEventListener('change', handleProviderChange);
      dialog.addEventListener('submit', event => { event.preventDefault(); void runProviderOperation('saveAnalysisProvider'); });
      dialog.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.target.name !== 'modelId') return;
        event.preventDefault();
        addModel();
      });
      dialog.addEventListener('cancel', event => { if (editor?.pending) event.preventDefault(); });
      dialog.addEventListener('close', () => { dialog.replaceChildren(); editor = null; });
      document.body.append(dialog);
    }
    renderProviderEditor();
    dialog.showModal();
    dialog.querySelector(provider?.kind === 'built-in' ? '#provider-key' : '#provider-name')?.focus();
  }

  function addModel() {
    const input = providerForm().elements.modelId;
    const model = input.value.trim();
    if (!model) return input.focus();
    if (!editor.models.includes(model)) editor.models.push(model);
    input.value = '';
    input.focus();
    renderProviderModels();
  }

  function showDiscoveredModels(models) {
    const oldPicker = dialog.querySelector('.analysis-discovery');
    oldPicker?.remove();
    const candidates = models.filter(model => !editor.models.includes(model));
    if (!candidates.length) return providerStatus('获取成功。提供商目录中没有待添加的模型。');
    const picker = document.createElement('fieldset');
    picker.className = 'analysis-discovery';
    picker.innerHTML = `<legend>选择要添加的模型</legend>
      <div class="analysis-discovery-list">${candidates.map(model => `<label><input type="checkbox" value="${escapeHTML(model)}">${escapeHTML(model)}</label>`).join('')}</div>
      ${button('加入所选模型', 'model-choose')}`;
    dialog.querySelector('#analysis-model-list').after(picker);
    providerStatus(`已查询到 ${models.length} 个模型。`);
  }

  async function runProviderOperation(method) {
    if (!editor || editor.pending) return;
    const form = providerForm();
    if (!form.reportValidity()) return;
    const config = { id: editor.id, kind: editor.kind, preset: editor.preset, models: [...editor.models] };
    for (const field of ['name', 'url', 'protocol']) config[field] = form.elements[field].value.trim();
    const apiKey = form.elements.apiKey.value.trim();
    if (apiKey) config.apiKey = apiKey;
    if (form.elements.clearKey?.checked) config.clearKey = true;
    if (config.apiKey && config.clearKey) return providerStatus('请选择更换密钥或移除密钥。', true);

    if (method === 'saveAnalysisProvider' && !config.models.length) return providerStatus('请先添加至少一个模型。', true);
    const controls = [...form.elements].filter(control => !control.disabled && !['FIELDSET', 'OUTPUT'].includes(control.tagName));
    for (const control of controls) control.disabled = true;
    editor.pending = true;
    providerStatus(method === 'saveAnalysisProvider' ? '正在保存…' : '正在连接提供商…');
    try {
      const result = await invoke(method, config);
      if (method === 'saveAnalysisProvider') {
        providers = [...providers.filter(provider => provider.id !== result.id), result].sort((left, right) => Number(right.kind === 'built-in') - Number(left.kind === 'built-in'));
        state.settingsMessage = `已保存 ${result.name}。`;
        dialog.close();
        render();
        root?.querySelector('[data-analysis="provider-add"]')?.focus();
      } else if (method === 'discoverAnalysisModels' && editor.kind !== 'built-in') showDiscoveredModels(result.models);
      else providerStatus(method === 'testAnalysisProvider' ? '连接成功。' : `已查询到 ${result.models.length} 个模型。`);
    } catch (error) {
      providerStatus(error.message, true);
    } finally {
      if (editor) editor.pending = false;
      for (const control of controls) control.disabled = false;
    }
  }

  function handleProviderChange(event) {
    const { name, value } = event.target;
    if (name === 'kind') {
      setProviderKind(value, 'openai');
      renderProviderEditor('[name="kind"]:checked');
    }
    if (name === 'preset') {
      setProviderKind('preset', value);
      renderProviderEditor('#analysis-preset');
    }
  }

  function handleProviderClick(event) {
    const control = event.target.closest('[data-analysis]');
    if (!control || editor.pending) return;
    switch (control.dataset.analysis) {
      case 'provider-cancel': dialog.close(); break;
      case 'provider-test': void runProviderOperation('testAnalysisProvider'); break;
      case 'provider-discover': void runProviderOperation('discoverAnalysisModels'); break;
      case 'model-add': addModel(); break;
      case 'model-remove':
        editor.models = editor.models.filter(model => model !== control.dataset.entry);
        renderProviderModels();
        providerForm().elements.modelId?.focus();
        break;
      case 'model-choose': {
        const picker = dialog.querySelector('.analysis-discovery');
        const selected = [...picker.querySelectorAll('input:checked')].map(input => input.value);
        if (!selected.length) return providerStatus('请勾选要添加的模型。', true);
        editor.models = [...new Set([...editor.models, ...selected])];
        picker.remove();
        renderProviderModels();
        providerForm().elements.modelId?.focus();
        providerStatus(`已添加 ${selected.length} 个模型。`);
        break;
      }
    }
  }

  async function removeProvider(id, control) {
    const provider = providers.find(item => item.id === id && item.kind !== 'built-in');
    if (!provider || !window.confirm(`删除模型提供商「${provider.name}」及其保存的密钥？`)) return;
    control.disabled = true;
    try {
      await invoke('deleteAnalysisProvider', id);
      providers = providers.filter(item => item !== provider);
      state.settingsMessage = `已删除 ${provider.name}。`;
      render();
      root?.querySelector('[data-analysis="provider-add"]')?.focus();
    } catch (error) {
      state.settingsMessage = error.message;
      render();
    }
  }

  function changeTab(tab) {
    state.tab = tab;
    state.menu = '';
    render(tab === 'chat');
    root.querySelector(`[data-analysis="tab"][data-entry="${tab}"]`)?.focus();
  }

  async function copyReply(index, control) {
    const text = current().turns[index]?.text;
    if (!text) return;
    try {
      await invoke('copyAnalysisText', text);
      if (!control.isConnected) return;
      control.textContent = '已复制';
      showNotice('已复制回复。');
      setTimeout(() => { if (control.isConnected) control.innerHTML = `${icon('copy')}复制`; }, 1400);
    } catch (error) { showNotice(error.message); }
  }

  function handleClick(event) {
    const control = event.target.closest('[data-analysis]');
    if (!control) return;
    const { analysis, entry } = control.dataset;
    switch (analysis) {
      case 'tab': changeTab(entry); break;
      case 'view': state.view = entry; render(true); root.querySelector(`[data-analysis="view"][data-entry="${entry}"]`)?.focus(); break;
      case 'new': newSession(); break;
      case 'session':
        changeSession(entry);
        root.querySelector('.analysis-session[aria-current]')?.focus();
        break;
      case 'menu': {
        const close = control.getAttribute('aria-expanded') === 'true';
        setMenu(close ? '' : entry, !close && entry !== 'case');
        break;
      }
      case 'select-model':
      case 'select-effort':
        current()[analysis === 'select-model' ? 'model' : 'effort'] = entry;
        state.menu = '';
        saveHistory(history);
        render();
        root.querySelector('#analysis-model-trigger')?.focus();
        break;
      case 'suggest': {
        const input = root.querySelector('#analysis-question');
        input.textContent = starters[entry];
        updateDraft(input);
        input.focus();
        window.getSelection().collapse(input.firstChild, input.textContent.length);
        break;
      }
      case 'stop': void stopQuestion(control); break;
      case 'retry': void sendQuestion(true); break;
      case 'copy': void copyReply(Number(entry), control); break;
      case 'flow-remove': {
        const session = current();
        session.draftRecords = session.draftRecords.filter(record => record.number !== Number(entry));
        saveHistory(history);
        render();
        (root.querySelector('[data-analysis="flow-remove"]') || root.querySelector('#analysis-question'))?.focus();
        break;
      }
      case 'flow-source': {
        const index = Number(control.closest('[data-turn]').dataset.turn);
        const record = referencesAt(current(), index)?.find(item => item.number === Number(entry));
        if (record) void openFlowSource?.(activeCase.caseId, record);
        break;
      }
      case 'provider-add': openProviderEditor(); break;
      case 'provider-edit': openProviderEditor(entry); break;
      case 'provider-delete': void removeProvider(entry, control); break;
      case 'providers-reload': loadProviders(); break;
    }
  }

  function bindRoot(container) {
    container.addEventListener('click', handleClick);
    container.addEventListener('submit', event => {
      if (event.target.id !== 'analysis-composer') return;
      event.preventDefault();
      void sendQuestion();
    });
    container.addEventListener('focusin', event => {
      if (event.target.id === 'analysis-question' && state.menu) setMenu('');
    });
    container.addEventListener('input', event => {
      if (event.target.id === 'analysis-question') updateDraft(event.target);
      if (event.target.id === 'analysis-model-search') {
        const term = event.target.value.trim().toLowerCase();
        for (const item of root.querySelectorAll('[data-analysis="select-model"]')) item.hidden = !item.textContent.toLowerCase().includes(term);
      }
    });
    container.addEventListener('keydown', event => {
      if (event.target.id === 'analysis-question' && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!root.querySelector('#analysis-send')?.disabled) void sendQuestion();
      }
      if (event.target.matches('[role="tab"]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        changeTab(event.key === 'Home' ? 'chat' : event.key === 'End' ? 'settings' : state.tab === 'chat' ? 'settings' : 'chat');
      }
    });
    container.addEventListener('toggle', event => {
      const { detail } = event.target.dataset;
      if (!detail || !event.target.isConnected) return;
      const index = Number(event.target.closest('[data-turn]').dataset.turn);
      const turn = current().turns[index];
      if (detail === 'reasoningOpen' && event.target.open) {
        event.target.querySelector('.analysis-reasoning-body').innerHTML = markdown.render(turn.reasoning);
      }
      if (state.view !== 'trajectory') turn[detail] = event.target.open;
    }, true);
  }

  document.addEventListener('pointerdown', event => {
    if (state.menu && !event.target.closest('#analysis-popover, .analysis-composer-row [data-analysis="menu"]')) setMenu('');
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !state.menu || !root?.isConnected) return;
    const trigger = root.querySelector('.analysis-composer-row [aria-expanded="true"]');
    setMenu('');
    trigger?.focus();
    event.stopPropagation();
  }, true);

  const unsubscribe = bridge?.onAnalysisDelta?.(receiveDelta);
  if (typeof unsubscribe === 'function') window.addEventListener('pagehide', unsubscribe, { once: true });

  function mount(container, caseInfo = {}, onFlowSource) {
    const caseChanged = root !== container || activeCase?.caseId !== caseInfo.caseId;
    root = container;
    activeCase = caseInfo;
    openFlowSource = onFlowSource;
    if (!boundRoots.has(root)) {
      bindRoot(root);
      boundRoots.add(root);
    }
    if (caseChanged) {
      state.menu = '';
      state.view = 'chat';
      state.notice = '';
    }
    history = loadHistory(caseInfo.caseId);
    render(caseChanged);
    loadProviders();
  }

  window.FUND_ANALYSIS = { mount, startFromFlows };
})();
