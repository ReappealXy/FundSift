(function () {
  'use strict';

  // Annular scatter adapted from Hindsight v1.0.0 (MIT).
  // https://github.com/hindsightai/hindsight/blob/v1.0.0/hindsight-control-plane/src/components/constellation.tsx
  // License and copyright are included in assets/vendor/hindsight-MIT.txt.
  const palette = [[64, 129, 220], [151, 124, 208], [232, 112, 87]];
  const number = new Intl.NumberFormat('zh-CN');
  const label = node => node?.label || '账户待核';
  const shortLabel = node => node?.tail ? `尾号 ${node.tail}` : label(node).replace(/ · /g, ' ').slice(0, 19);

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function action(text, handler, className = 'btn') {
    const button = element('button', text, className);
    button.type = 'button';
    button.addEventListener('click', handler);
    return button;
  }

  function accountSeed(key) {
    let seed = 0;
    for (const character of key) seed = (Math.imul(31, seed) + character.charCodeAt(0)) | 0;
    return seed;
  }

  function arrange(nodes) {
    const ordered = [...nodes].sort((a, b) => (a.latestDate || '').localeCompare(b.latestDate || '') || a.key.localeCompare(b.key));
    const spread = ordered.length <= 12;
    const radius = Math.sqrt(ordered.length) * 30;
    return ordered.map((node, index) => {
      const seed = accountSeed(node.key);
      const angle = index / ordered.length * Math.PI * 2 + (spread ? 0 : seed % 100 / 200) + Math.PI * .76;
      const ring = spread ? 1 : .30 + .70 * (Math.abs(seed) % 1000) / 1000;
      return { ...node, x: Math.cos(angle) * ring + (spread ? 0 : (seed % 200 - 100) * .5 / radius),
        y: Math.sin(angle) * ring + (spread ? 0 : ((seed >> 8) % 200 - 100) * .5 / radius) };
    });
  }

  function dayColor(date, firstDate, lastDate) {
    const start = Date.parse(firstDate);
    const end = Date.parse(lastDate);
    const timestamp = Date.parse(date);
    if (!Number.isFinite(timestamp) || !(end > start)) return '64,129,220';
    const position = Math.max(0, Math.min(2, (timestamp - start) / (end - start) * 2));
    const offset = Math.min(1, Math.floor(position));
    return palette[offset].map((component, index) => Math.round(component + (palette[offset + 1][index] - component) * (position - offset))).join(',');
  }

  function mount(root, overview, options) {
    const { anchor, anchorNodes, findCycles, findNeighbors, openSource, money } = options;
    const nodes = arrange(overview.nodes);
    const byKey = new Map([...(anchorNodes || []), ...nodes].map(node => [node.key, node]));
    const relationships = new Map(nodes.map(node => [node.key, []]));
    const edges = overview.edges.filter(edge => relationships.has(edge.from) && relationships.has(edge.to));
    for (const edge of edges) {
      relationships.get(edge.from).push(edge);
      if (edge.from !== edge.to) relationships.get(edge.to).push(edge);
    }
    const colors = new Map(nodes.map(node => [node.key, dayColor(node.latestDate, overview.firstDate, overview.lastDate)]));
    const camera = { x: 0, y: 0, scale: 1 };
    let overviewCamera;
    let focused;
    let focusRequest = 0;
    let coordinates = new Map();
    let selected = null;
    let hovered = null;
    let drag;
    let animation = 0;
    let cycles = [];
    let cycleNodes = new Map();
    let cycleIndex = -1;
    let stepIndex = 0;
    let labels = [];
    let disposed = false;
    let request = 0;
    let detailOpener;
    const extent = nodes.reduce((bounds, node) => ({
      left: Math.min(bounds.left, node.x), right: Math.max(bounds.right, node.x),
      top: Math.min(bounds.top, node.y), bottom: Math.max(bounds.bottom, node.y),
    }), { left: 0, right: 0, top: 0, bottom: 0 });
    const origin = { x: (extent.right + extent.left) / 2, y: (extent.top + extent.bottom) / 2 };

    root.innerHTML = `
      <div class="constellation-toolbar">
        <form class="constellation-search" role="search">
          <input class="text-input" type="search" placeholder="查找账户或尾号" aria-label="查找画布中的账户" maxlength="80" autocomplete="off">
          <button type="submit" class="btn">查找</button>
          <ul class="constellation-matches" aria-label="匹配账户" hidden></ul>
        </form>
        <form class="constellation-filter">
          <label>最多 <select class="select" aria-label="回流路径最多交易笔数"></select> 笔</label>
          <label><input class="text-input" type="number" min="1" max="365" value="30" required aria-label="回流路径最长天数"> 天内</label>
          <button type="submit" class="btn">查找回流</button>
        </form>
      </div>
      <p class="constellation-notice" aria-live="polite" hidden></p>
      <section class="constellation-workspace" aria-label="资金关系网">
        <div class="constellation-stage" tabindex="0" aria-label="可拖动缩放的资金关系网">
          <canvas aria-hidden="true"></canvas>
          <div class="constellation-legend" hidden><strong>最近一笔展示交易</strong><span></span><small></small></div>
          <div class="constellation-direction-legend" hidden><span>收款</span><span>付款</span></div>
          <div class="constellation-tools">
            <button type="button" class="btn" data-command="back" hidden>返回关系网</button>
            <button type="button" class="btn" data-command="fit">适应</button>
            <button type="button" class="btn" data-command="fullscreen" aria-pressed="false">全屏</button>
          </div>
          <div class="constellation-arrows"></div>
          <div class="constellation-tooltip" hidden></div>
          <div class="constellation-caption"><span></span><span>滚轮缩放 · 拖拽平移 · 悬停看关系</span></div>
          <p class="constellation-empty" hidden>当前案件暂无可用于绘图的交易关系。</p>
        </div>
        <aside class="constellation-detail" aria-label="图谱详情" hidden></aside>
      </section>`;
    const $ = selector => root.querySelector(selector);
    const workspace = $('.constellation-workspace');
    const stage = $('.constellation-stage');
    const canvas = $('canvas');
    const search = $('.constellation-search');
    const matches = $('.constellation-matches');
    const filters = $('.constellation-filter');
    const hops = filters.querySelector('select');
    const days = filters.querySelector('input');
    const query = filters.querySelector('button');
    const detail = $('.constellation-detail');
    const notice = $('.constellation-notice');
    const tooltip = $('.constellation-tooltip');
    const fullscreen = $('[data-command="fullscreen"]');
    const back = $('[data-command="back"]');
    const signal = new AbortController();
    const listen = (target, type, listener, flags) => target.addEventListener(type, listener, { ...flags, signal: signal.signal });
    const narrow = () => workspace.clientWidth < 710;
    for (const value of [2, 3, 4, 5, 6]) {
      const option = element('option', value);
      option.value = value;
      option.selected = value === 4;
      hops.append(option);
    }
    const legend = $('.constellation-legend');
    const caption = $('.constellation-caption');
    const hasDates = Boolean(overview.firstDate && overview.lastDate);
    if (hasDates) {
      legend.hidden = false;
      legend.querySelector('small').textContent = `${overview.firstDate.slice(0, 7)} – ${overview.lastDate.slice(0, 7)}`;
    }
    $('.constellation-empty').hidden = nodes.length > 0;
    const countLabel = `${number.format(nodes.length)} 个账户 · ${number.format(edges.length)} 条转账关系${overview.truncated ? '（选取部分展示）' : ''}`;
    fullscreen.disabled = !document.fullscreenEnabled;
    const context = typeof ResizeObserver === 'function' ? canvas.getContext('2d') : null;

    function updateLegend() {
      legend.hidden = !hasDates || Boolean(focused);
      $('.constellation-direction-legend').hidden = !focused;
      caption.lastElementChild.textContent = focused ? '滚轮缩放 · 拖拽平移 · Esc 退出聚焦' : '滚轮缩放 · 拖拽平移 · 悬停看关系';
    }

    function status(text) {
      notice.textContent = text;
      notice.hidden = !text;
    }

    function circle(point, radius, color) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(point.x, point.y, radius, 0, 2 * Math.PI);
      context.fill();
    }

    function arc(from, to, bend, style, width) {
      if (from.x === to.x && from.y === to.y) return null;
      const mid = { x: (from.x + to.x) / 2 - (to.y - from.y) * bend, y: (from.y + to.y) / 2 + (to.x - from.x) * bend };
      context.strokeStyle = style;
      context.lineWidth = width;
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.quadraticCurveTo(mid.x, mid.y, to.x, to.y);
      context.stroke();
      return mid;
    }

    function drawNetwork(centerX, centerY, zoom) {
      const project = point => ({ x: centerX + (point.x - origin.x) * zoom, y: centerY + (point.y - origin.y) * zoom });
      coordinates = new Map(nodes.map(node => [node.key, project(node)]));
      if (focused) {
        for (const [key, point] of focused.positions) {
          if (!coordinates.has(key)) coordinates.set(key, project(point));
        }
      }
      const focus = cycleIndex < 0 && !focused ? hovered : null;
      const adjacent = new Set((relationships.get(focus) || []).flatMap(edge => [edge.from, edge.to]));
      for (const edge of edges) {
        if (focused && (edge.from === focused.key || edge.to === focused.key)) continue;
        const related = focus === edge.from || focus === edge.to;
        arc(coordinates.get(edge.from), coordinates.get(edge.to), .07, related ? '#2f7ac1a0'
          : focused || cycleIndex >= 0 || focus ? '#77abc618' : `rgba(61,157,182,${Math.min(.24, .10 + Math.log1p(edge.count) * .025)})`, related ? 1.25 : .65);
      }
      for (const node of nodes) {
        if (focused?.positions.has(node.key)) continue;
        const point = coordinates.get(node.key);
        const color = colors.get(node.key);
        const radius = nodes.length <= 12 ? (node.key === focus ? 7 : 5) : Math.min(3.2, 1.25 + Math.log1p(relationships.get(node.key).length) * .37);
        const strong = !focused && cycleIndex < 0 && (!focus || node.key === focus || adjacent.has(node.key));
        circle(point, radius + 2, `rgba(${color},${strong ? .16 : .05})`);
        circle(point, radius, node.key === focus ? '#155dc7' : `rgba(${color},${strong ? .90 : .18})`);
      }
      if (focused) drawAccountFocus();
    }

    function arrowhead(tip, control, color, size) {
      const tangent = Math.atan2(tip.y - control.y, tip.x - control.x);
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(tip.x, tip.y);
      for (const side of [-.5, .5]) {
        context.lineTo(tip.x - size * Math.cos(tangent + side), tip.y - size * Math.sin(tangent + side));
      }
      context.closePath();
      context.fill();
    }

    function drawAccountFocus() {
      const { key, positions, links, accounts } = focused;
      const dense = positions.size > 41;
      for (const { from, to } of links) {
        const start = coordinates.get(from);
        const end = coordinates.get(to);
        const outgoing = from === key;
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const vector = Math.atan2(dy, dx);
        const inset = Math.min(Math.hypot(dx, dy) * .4, outgoing ? 9 : 13);
        const tip = { x: end.x - Math.cos(vector) * inset, y: end.y - Math.sin(vector) * inset };
        const color = outgoing ? '#2865ba' : '#087b76';
        const control = arc(start, tip, dense ? .075 : .13, color, dense ? 1.3 : 1.95);
        if (control) arrowhead(tip, control, color, dense ? 5 : 8);
      }
      for (const nodeKey of positions.keys()) {
        const point = coordinates.get(nodeKey);
        const center = nodeKey === key;
        circle(point, center ? 12 : 7, center ? '#d6e9ff' : '#f0f6fc');
        circle(point, center ? 6 : 4, center ? '#195cba' : '#537ba8');
        if (center || positions.size <= 23 || nodeKey === hovered) {
          const text = shortLabel(accounts.get(nodeKey));
          context.font = '600 12px "Segoe UI", sans-serif';
          context.textAlign = 'center';
          context.strokeStyle = '#fff';
          context.lineWidth = 5;
          context.strokeText(text, point.x, point.y + (center ? 27 : 22));
          context.fillStyle = '#254365';
          context.fillText(text, point.x, point.y + (center ? 27 : 22));
        }
      }
    }

    function accountPosition(key) {
      const node = byKey.get(key);
      if (node?.x !== undefined) return node;
      // Add accounts omitted from a large overview without moving any existing nodes.
      const seed = accountSeed(key) >>> 0;
      const angle = (seed & 0xfffff) / 0x100000 * Math.PI * 2;
      const radius = .34 + .58 * (seed >>> 20) / 0xfff;
      return { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
    }

    function drawCycle(width, height, centerX, centerY) {
      const cycle = cycles[cycleIndex];
      const keys = cycle.steps.map(step => step.from);
      const radius = Math.max(24, Math.min(width * .30, height * .31, 218)) * camera.scale;
      const path = keys.map((_, index) => {
        const angle = -Math.PI * .75 + 2 * Math.PI * index / keys.length;
        return { x: centerX + Math.cos(angle) * radius, y: centerY + Math.sin(angle) * radius * .83 };
      });
      const labelOffset = keys.length === 2 ? .4 : .13;
      for (const [index, point] of path.entries()) {
        const to = path[(index + 1) % path.length];
        const vector = Math.atan2(to.y - point.y, to.x - point.x);
        const tip = { x: to.x - Math.cos(vector) * 11, y: to.y - Math.sin(vector) * 11 };
        const active = index === stepIndex;
        const color = active ? '#155dc7' : '#6997ca';
        const mid = arc(point, tip, -labelOffset, color, active ? 2.5 : 1.6);
        if (!mid) continue;
        arrowhead(tip, mid, color, 9);
        labels[index].style.left = `${(point.x + 2 * mid.x + tip.x) / 4}px`;
        labels[index].style.top = `${(point.y + 2 * mid.y + tip.y) / 4}px`;
      }
      for (const [index, point] of path.entries()) {
        circle(point, 9, '#e1edfc');
        circle(point, 5, index === 0 ? '#155dc7' : '#7298cb');
        context.font = '600 12px "Segoe UI", sans-serif';
        context.textAlign = 'center';
        context.lineWidth = 5;
        context.strokeStyle = '#fff';
        context.fillStyle = '#254365';
        const text = shortLabel(cycleNodes.get(keys[index]) || byKey.get(keys[index]));
        const y = point.y + (point.y < centerY ? -15 : 24);
        context.strokeText(text, point.x, y);
        context.fillText(text, point.x, y);
      }
    }

    function draw() {
      animation = 0;
      if (!root.isConnected || !context) return;
      const { clientWidth: width, clientHeight: height } = stage;
      if (!width || !height) return;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const centerX = width / 2 + camera.x;
      const centerY = height / 2 + camera.y;
      drawNetwork(centerX, centerY, networkFit(width, height) * camera.scale);
      if (cycleIndex >= 0) drawCycle(width, height, centerX, centerY);
      const count = focused ? `${number.format(focused.links.length)} 条直接关系` : countLabel;
      caption.firstElementChild.textContent = `${count} · ${Math.round(camera.scale * 100)}%`;
    }

    function schedule() {
      if (!disposed && context && !animation) animation = requestAnimationFrame(draw);
    }

    function networkFit(width, height) {
      return Math.max(18, Math.min((width - 65) / Math.max(1.8, extent.right - extent.left),
        (height - 87) / Math.max(1.8, extent.bottom - extent.top)));
    }

    function fit() {
      if (focused) {
        const { clientWidth: width, clientHeight: height } = stage;
        const available = narrow() && !detail.hidden ? width - detail.offsetWidth : width;
        const account = focused.positions.get(focused.key);
        let left = account.x, right = account.x, top = account.y, bottom = account.y;
        for (const point of focused.positions.values()) {
          left = Math.min(left, point.x);
          right = Math.max(right, point.x);
          top = Math.min(top, point.y);
          bottom = Math.max(bottom, point.y);
        }
        const base = networkFit(width, height);
        const zoom = Math.min(base * 3, Math.max(24, available - 108) / Math.max(.01, right - left),
          Math.max(24, height - 116) / Math.max(.01, bottom - top));
        camera.x = (available - width) / 2 + (origin.x - (left + right) / 2) * zoom;
        camera.y = (origin.y - (top + bottom) / 2) * zoom;
        camera.scale = zoom / base;
      } else {
        Object.assign(camera, { x: 0, y: 0, scale: 1 });
      }
      schedule();
    }

    function showDetail(title, content, opener) {
      if (opener) detailOpener = opener;
      const heading = element('h3', title);
      const close = action('关闭', () => closeDetail(true));
      const header = element('header');
      header.append(heading, close);
      detail.replaceChildren(header, content);
      detail.hidden = false;
      workspace.classList.add('with-detail');
      schedule();
    }

    function closeDetail(returnFocus = false) {
      detail.hidden = true;
      workspace.classList.remove('with-detail');
      if (returnFocus) (detailOpener?.isConnected ? detailOpener : stage).focus({ preventScroll: true });
      schedule();
    }

    function accountDetail(key, accounts, links, opener) {
      const body = element('div', null, 'constellation-detail-body');
      const incoming = links.filter(edge => edge.to === key).length;
      const outgoing = links.length - incoming;
      body.append(element('p', `收款关系 ${number.format(incoming)} 条 · 付款关系 ${number.format(outgoing)} 条`));
      if (!anchor) body.append(action('从此账户查回流', () => filters.requestSubmit(), 'btn constellation-account-query'));
      for (const edge of [...links].sort((a, b) => b.count - a.count).slice(0, 20)) {
        const other = edge.from === key ? edge.to : edge.from;
        const item = element('div', null, 'constellation-peer');
        const direction = edge.from === key ? '转给' : '收自';
        const peer = action(`${direction} ${shortLabel(accounts.get(other))} · ${number.format(edge.count)} 笔`,
          () => {
            stage.focus({ preventScroll: true });
            void showAccount(other, stage);
          }, 'constellation-peer-link');
        item.append(peer);
        if (edge.flowId && edge.sourceSha256 && edge.sourceLoc) item.append(action('最近一笔原文', () => openSource(edge), 'btn'));
        body.append(item);
      }
      if (links.length > 20) body.append(element('p', '这里列出交易笔数最多的 20 条，画布显示全部直接关系。', 'constellation-note'));
      showDetail(label(accounts.get(key)), body, opener);
    }

    async function showAccount(key, opener) {
      const serial = ++focusRequest;
      request++;
      if (cycleIndex < 0 && !focused && !overviewCamera) overviewCamera = { ...camera };
      const account = focused?.accounts.get(key) || byKey.get(key);
      if (cycleIndex >= 0) resetCycle();
      selected = key;
      hovered = null;
      tooltip.hidden = true;
      back.hidden = false;
      query.disabled = true;
      status('正在读取直接往来…');
      try {
        const result = findNeighbors ? await findNeighbors({ accountKey: key }) : {
          status: { state: 'ready' }, nodes: [...byKey.values()], edges: relationships.get(key) || [],
        };
        if (disposed || serial !== focusRequest) return;
        if (result.status?.state !== 'ready') throw new Error('当前图谱需要重新同步。');
        const accounts = new Map(result.nodes.map(node => [node.key, node]));
        if (account && !accounts.has(key)) accounts.set(key, account);
        const links = result.edges.filter(edge => (edge.from === key || edge.to === key) &&
          edge.from !== edge.to && accounts.has(edge.from) && accounts.has(edge.to));
        const neighbors = new Set([key]);
        for (const edge of links) neighbors.add(edge.from === key ? edge.to : edge.from);
        const positions = new Map([...neighbors].map(neighbor => [neighbor, accountPosition(neighbor)]));
        focused = { key, positions, links, accounts };
        updateLegend();
        status(links.length ? '' : '这个账户暂无可绘制的直接转账关系。');
        accountDetail(key, accounts, links, opener);
        fit();
      } catch (error) {
        if (!disposed && serial === focusRequest) {
          selected = focused?.key ?? null;
          if (!focused) overviewCamera = undefined;
          back.hidden = !focused;
          status(error.message || '读取账户往来失败，请重试。');
        }
      } finally {
        if (!disposed && serial === focusRequest) {
          query.disabled = false;
          updateQueryLabel();
        }
      }
    }

    function resetAccountFocus(restoreCamera = false, returnFocus = false) {
      focusRequest++;
      focused = null;
      selected = null;
      hovered = null;
      tooltip.hidden = true;
      stage.classList.remove('is-hovering');
      updateLegend();
      if (restoreCamera && overviewCamera) Object.assign(camera, overviewCamera);
      overviewCamera = undefined;
      if (cycleIndex < 0) back.hidden = true;
      closeDetail(returnFocus);
      query.disabled = false;
      updateQueryLabel();
    }

    function showStep(index, opener) {
      stepIndex = index;
      const cycle = cycles[cycleIndex];
      const step = cycle.steps[index];
      labels.forEach((button, position) => button.setAttribute('aria-pressed', String(position === index)));
      const body = element('div', null, 'constellation-detail-body');
      const paths = element('select', null, 'select');
      paths.setAttribute('aria-label', '选择回流路径');
      cycles.forEach((item, position) => {
        const option = element('option', `路径 ${position + 1} · ${item.steps.length} 笔`);
        option.value = position;
        option.selected = position === cycleIndex;
        paths.append(option);
      });
      paths.addEventListener('change', () => {
        showCycle(Number(paths.value), true);
        detail.querySelector('select')?.focus();
      });
      const timeline = element('ol', null, 'constellation-timeline');
      cycle.steps.forEach((item, position) => {
        const line = element('li');
        const from = shortLabel(cycleNodes.get(item.from) || byKey.get(item.from));
        const to = shortLabel(cycleNodes.get(item.to) || byKey.get(item.to));
        const button = action(`${position + 1}. ${from} → ${to} · ${money(item)}`, () => {
          showStep(position);
          detail.querySelectorAll('.constellation-timeline button')[position]?.focus();
        }, '');
        button.setAttribute('aria-pressed', String(position === index));
        line.append(button);
        timeline.append(line);
      });
      const proof = element('div', null, 'constellation-proof');
      proof.append(element('strong', `第 ${index + 1} 笔 · ${money(step)}`), element('p', step.time || '交易时间待核'),
        element('p', [step.platform, step.sourceLoc].filter(Boolean).join(' · ')),
        action('查看流水原文', () => openSource(step)));
      body.append(paths, timeline, proof, element('p', '资金是否同源，需结合中间账户收支和余额核对。', 'constellation-note'));
      showDetail('回流路径', body, opener);
    }

    function showCycle(index, openDetail) {
      cycleIndex = index;
      stepIndex = 0;
      selected = null;
      hovered = null;
      tooltip.hidden = true;
      const container = $('.constellation-arrows');
      labels = cycles[index].steps.map((step, position) => {
        const button = action('', () => showStep(position, button), 'constellation-arrow-label');
        const amount = element('span');
        amount.append(element('strong', money(step)), element('small', (step.time || '').replace(/^\d{4}-/, '').replace(/T/u, ' ').slice(0, 14)));
        button.append(element('b', position + 1), amount);
        button.setAttribute('aria-label', `第 ${position + 1} 笔，${money(step)}，${step.time || '时间待核'}`);
        button.setAttribute('aria-pressed', String(position === 0));
        return button;
      });
      container.replaceChildren(...labels);
      back.hidden = false;
      if (openDetail) showStep(0, query);
      else closeDetail();
      fit();
    }

    function resetCycle() {
      cycleIndex = -1;
      labels = [];
      $('.constellation-arrows').replaceChildren();
      back.hidden = !focused;
      if (!detail.hidden) closeDetail();
      fit();
    }

    function local(event) {
      const rect = stage.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function hit(point) {
      let closest = null;
      let distance = 100;
      for (const [key, current] of coordinates) {
        const delta = (point.x - current.x) ** 2 + (point.y - current.y) ** 2;
        if (delta >= distance) continue;
        closest = key;
        distance = delta;
      }
      return closest;
    }

    function zoom(factor, point) {
      const next = Math.max(.5, Math.min(7, camera.scale * factor));
      const delta = 1 - next / camera.scale;
      camera.x += (point.x - stage.clientWidth / 2 - camera.x) * delta;
      camera.y += (point.y - stage.clientHeight / 2 - camera.y) * delta;
      camera.scale = next;
      tooltip.hidden = true;
      schedule();
    }

    listen(canvas, 'pointerdown', event => {
      if (event.button !== 0) return;
      stage.focus({ preventScroll: true });
      drag = { id: event.pointerId, start: local(event), x: camera.x, y: camera.y, moved: false };
      canvas.setPointerCapture(event.pointerId);
    });
    listen(canvas, 'pointermove', event => {
      const point = local(event);
      if (drag?.id === event.pointerId) {
        const dx = point.x - drag.start.x;
        const dy = point.y - drag.start.y;
        if (Math.hypot(dx, dy) > 3) drag.moved = true;
        if (drag.moved) {
          camera.x = drag.x + dx;
          camera.y = drag.y + dy;
          tooltip.hidden = true;
          hovered = null;
          stage.classList.add('is-dragging');
          schedule();
        }
        return;
      }
      if (cycleIndex >= 0) return;
      const key = hit(point);
      if (hovered !== key) schedule();
      hovered = key;
      tooltip.hidden = !key;
      stage.classList.toggle('is-hovering', Boolean(key));
      if (!key) return;
      tooltip.textContent = label(focused?.accounts.get(key) || byKey.get(key));
      tooltip.style.left = `${Math.max(4, Math.min(point.x + 12, stage.clientWidth - tooltip.offsetWidth - 5))}px`;
      tooltip.style.top = `${Math.min(point.y + 14, stage.clientHeight - tooltip.offsetHeight - 5)}px`;
    });
    listen(canvas, 'pointerup', event => {
      if (!drag || drag.moved || cycleIndex >= 0) return;
      const key = hit(local(event));
      if (key) void showAccount(key, stage);
      else if (!detail.hidden) closeDetail();
    });
    listen(canvas, 'lostpointercapture', () => {
      drag = null;
      stage.classList.remove('is-dragging');
    });
    listen(canvas, 'pointerleave', () => {
      tooltip.hidden = true;
      hovered = null;
      stage.classList.remove('is-hovering');
      schedule();
    });
    listen(canvas, 'wheel', event => {
      if (!event.deltaY) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, local(event));
    }, { passive: false });
    listen(stage, 'keydown', event => {
      if (event.target !== stage) return;
      const moves = { ArrowLeft: [24, 0], ArrowRight: [-24, 0], ArrowUp: [0, 24], ArrowDown: [0, -24] };
      if (Object.hasOwn(moves, event.key)) {
        event.preventDefault();
        camera.x += moves[event.key][0];
        camera.y += moves[event.key][1];
        schedule();
      } else if (['=', '+', '-'].includes(event.key)) {
        zoom(event.key === '-' ? 1 / 1.15 : 1.15, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 });
      } else if (event.key === '0') fit();
    });
    listen(search, 'submit', event => {
      event.preventDefault();
      const input = search.querySelector('input');
      const term = input.value.normalize('NFKC').trim().toLowerCase();
      matches.replaceChildren();
      if (!term) return;
      for (const node of nodes.filter(node => label(node).normalize('NFKC').toLowerCase().includes(term) ||
        node.tail?.includes(term)).slice(0, 15)) {
        const result = element('li');
        result.append(action(label(node), () => {
          matches.hidden = true;
          void showAccount(node.key, input).then(() => {
            if (!detail.hidden && focused?.key === node.key) detail.querySelector('button')?.focus();
          });
        }, ''));
        matches.append(result);
      }
      if (!matches.children.length) matches.append(element('li', '当前画布未找到匹配账户。'));
      matches.hidden = false;
    });
    listen(search, 'input', () => { matches.hidden = true; });
    listen(document, 'pointerdown', event => { if (!search.contains(event.target)) matches.hidden = true; });
    listen(root, 'keydown', event => {
      if (event.key !== 'Escape') return;
      if (selected || focused) {
        event.preventDefault();
        matches.hidden = true;
        request++;
        resetAccountFocus(true, true);
        status('');
      } else if (!matches.hidden) matches.hidden = true;
      else if (!detail.hidden) closeDetail(true);
    });
    function updateQueryLabel() {
      query.textContent = anchor ? '从所选流水查回流' : selected ? '从此账户查回流' : '查找回流';
    }
    updateQueryLabel();
    listen(filters, 'submit', async event => {
      event.preventDefault();
      const serial = ++request;
      const params = { maxHops: Number(hops.value), days: Number(days.value) };
      if (anchor?.flowId) params.flowId = anchor.flowId;
      else if (selected) params.accountKey = selected;
      if (cycleIndex >= 0) resetCycle();
      query.disabled = true;
      query.textContent = '正在查找…';
      status('');
      try {
        const result = await findCycles(params);
        if (disposed || serial !== request) return;
        if (result.status?.state !== 'ready') {
          status('当前图谱需重新同步，更新后可继续查找。');
          return;
        }
        cycles = result.cycles;
        cycleNodes = new Map(result.nodes.map(node => [node.key, node]));
        if (result.anchorAvailable === false) status('所选流水缺少可用于回流查询的账户或时间依据。');
        else if (!cycles.length) status(result.truncated ? '已查范围内未找到闭环。可缩短时间或指定起点后重试。' : '当前条件下未找到按时间回到起始账户的路径。');
        else status(result.truncated ? `已找到 ${cycles.length} 条路径，结果达到查询上限。` : `找到 ${cycles.length} 条回流路径。`);
        if (cycles.length) {
          resetAccountFocus();
          showCycle(0, !narrow());
        }
      } catch (error) {
        if (!disposed && serial === request) status(error.message);
      } finally {
        if (!disposed && serial === request) {
          query.disabled = false;
          updateQueryLabel();
        }
      }
    });
    listen(back, 'click', () => {
      request++;
      if (cycleIndex >= 0) resetCycle();
      else resetAccountFocus(true);
      status('');
      query.focus();
    });
    listen($('[data-command="fit"]'), 'click', fit);
    listen(fullscreen, 'click', async () => {
      try {
        if (document.fullscreenElement === workspace) await document.exitFullscreen();
        else await workspace.requestFullscreen();
      } catch { status('当前窗口无法进入全屏。'); }
    });
    listen(document, 'fullscreenchange', () => {
      const active = document.fullscreenElement === workspace;
      fullscreen.textContent = active ? '退出全屏' : '全屏';
      fullscreen.setAttribute('aria-pressed', String(active));
      schedule();
    });
    if (anchor && byKey.has(anchor.focus)) void showAccount(anchor.focus);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      workspace.classList.toggle('constellation-narrow', narrow());
      schedule();
    }) : null;
    observer?.observe(stage);
    observer?.observe(workspace);
    schedule();
    return { dispose() {
      disposed = true;
      signal.abort();
      observer?.disconnect();
      if (animation) cancelAnimationFrame(animation);
    } };
  }

  window.FUNDS_CONSTELLATION = { mount };
}());
