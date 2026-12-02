'use strict';

const PROTOCOLS = {
  CHAT: 'OpenAI Chat Completions',
  RESPONSES: 'OpenAI Responses',
  ANTHROPIC: 'Anthropic Messages',
  GEMINI: 'Gemini API',
};

function isDeepSeek(provider) {
  return new URL(provider.url).hostname === 'api.deepseek.com';
}

function isOpenAIReasoning(model) {
  return /^(?:gpt-5|o[134](?:-|$))/i.test(model);
}

function adaptiveClaude(model) {
  return /^claude-(?:opus|sonnet)-4-([6-9]|\d{2,})(?:-|$)/i.test(model);
}

function reasonLevels(provider, model) {
  if (isDeepSeek(provider) && /deepseek-(?:flash|v4|reasoner)/i.test(model)) return ['off', 'low', 'high', 'max'];
  if (provider.protocol === PROTOCOLS.ANTHROPIC) {
    if (adaptiveClaude(model)) return ['off', 'low', 'medium', 'high', 'max'];
    return /^claude-(?:(?:sonnet|opus|haiku)-4|3-7-sonnet)/i.test(model) ? ['off', 'low', 'medium', 'high'] : [];
  }
  if (provider.protocol === PROTOCOLS.GEMINI) {
    if (/^gemini-3[^/]*flash/i.test(model)) return ['low', 'medium', 'high'];
    if (/^gemini-3/i.test(model)) return ['low', 'high'];
    if (/^gemini-2\.5/i.test(model)) return /pro/i.test(model) ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'];
  }
  if (isOpenAIReasoning(model)) return ['low', 'medium', 'high'];
  return [];
}

function endpoints(provider, model) {
  const root = provider.url.replace(/\/(?:chat\/completions|responses|messages|models(?:\/[^/]+:streamGenerateContent)?)$/, '');
  const versioned = /\/v\d+(?:(?:alpha|beta)\d*)?$/.test(root);
  switch (provider.protocol) {
    case PROTOCOLS.RESPONSES: return { models: `${root}/models`, chat: `${root}/responses` };
    case PROTOCOLS.ANTHROPIC: {
      const base = versioned ? root : `${root}/v1`;
      return { models: `${base}/models`, chat: `${base}/messages` };
    }
    case PROTOCOLS.GEMINI: {
      const base = versioned ? root : `${root}/v1beta`;
      const id = (model || '').replace(/^models\//, '');
      return { models: `${base}/models`, chat: `${base}/models/${encodeURIComponent(id)}:streamGenerateContent?alt=sse` };
    }
    default: return { models: `${root}/models`, chat: `${root}/chat/completions` };
  }
}

function headersFor(provider, key) {
  if (provider.protocol === PROTOCOLS.ANTHROPIC) {
    return { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) };
  }
  if (provider.protocol === PROTOCOLS.GEMINI) return key ? { 'x-goog-api-key': key } : {};
  return key ? { authorization: `Bearer ${key}` } : {};
}

function payload(provider, { model, effort, messages }, verify) {
  const deepSeek = isDeepSeek(provider);
  const levels = reasonLevels(provider, model);
  const level = levels.includes(effort) ? effort : '';
  const thinking = Boolean(level && level !== 'off' && !verify);
  const budgets = { low: 1024, medium: 2048, high: 4096, max: 8192 };
  switch (provider.protocol) {
    case PROTOCOLS.RESPONSES: {
      const reasoning = deepSeek
        ? (thinking ? { effort: level } : (level === 'off' || verify ? { effort: 'none' } : undefined))
        : (thinking ? { effort: level, summary: 'auto' } : undefined);
      return {
        model, stream: true, input: messages,
        ...(deepSeek ? {} : { store: false }),
        ...(reasoning ? { reasoning } : {}),
        ...(verify ? { max_output_tokens: 32 } : {}),
      };
    }
    case PROTOCOLS.ANTHROPIC: {
      const body = { model, stream: true, messages, max_tokens: verify ? 32 : 8192 };
      if (adaptiveClaude(model) && thinking) {
        body.thinking = { type: 'adaptive', display: 'summarized' };
        body.output_config = { effort: level === 'max' && /sonnet/i.test(model) ? 'high' : level };
      } else if (thinking && !deepSeek) {
        body.thinking = { type: 'enabled', budget_tokens: budgets[level] };
      } else if (level === 'off' || (verify && levels.length)) {
        body.thinking = { type: 'disabled' };
      }
      if (deepSeek && thinking) {
        body.thinking = { type: 'enabled' };
        body.output_config = { effort: level };
      }
      return body;
    }
    case PROTOCOLS.GEMINI: {
      const generationConfig = verify ? { maxOutputTokens: 32 } : {};
      if (thinking || level === 'off') {
        generationConfig.thinkingConfig = /^gemini-3/i.test(model)
          ? { includeThoughts: true, thinkingLevel: level.toUpperCase() }
          : { includeThoughts: thinking, thinkingBudget: thinking ? budgets[level] : 0 };
      }
      return {
        contents: messages.map(({ role, content }) => ({ role: role === 'assistant' ? 'model' : role, parts: [{ text: content }] })),
        ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      };
    }
    default: {
      const body = { model, stream: true, messages };
      if (deepSeek && levels.length && (level || verify)) {
        body.thinking = { type: thinking ? 'enabled' : 'disabled' };
        if (thinking) body.reasoning_effort = level;
      } else if (thinking) {
        body.reasoning_effort = level;
      }
      if (verify) body[isOpenAIReasoning(model) ? 'max_completion_tokens' : 'max_tokens'] = 32;
      return body;
    }
  }
}

function statusError(status) {
  const hints = {
    400: '模型服务拒绝了请求，请检查模型 ID、接口协议或推理等级。',
    401: '模型服务认证失败，请核对 API Key。',
    403: '模型服务拒绝访问，请检查 API Key 权限或账号额度。',
    404: '找不到模型服务接口，请检查接口地址、协议或模型 ID。',
    405: '该模型服务未开放此接口。',
    429: '模型服务限流或额度不足，请稍后重试或检查账号额度。',
  };
  const hint = status >= 300 && status < 400 ? '模型服务返回了重定向，请填写最终接口地址。' : hints[status];
  return Object.assign(new Error(hint || `模型服务请求失败（HTTP ${status}）。`), { status });
}

async function* eventSource(body) {
  const decoder = new TextDecoder();
  let text = '';
  let data = [];
  let size = 0;
  let event = '';
  function* lines(atEnd) {
    while (text.length) {
      const lineEnd = text.search(/[\r\n]/);
      if (!atEnd && (lineEnd === -1 || (lineEnd === text.length - 1 && text.endsWith('\r')))) return;
      const length = lineEnd === -1 ? text.length : lineEnd;
      const line = text.slice(0, length);
      text = text.slice(length + (text.slice(length, length + 2) === '\r\n' ? 2 : 1));
      if (!line) {
        if (data.length) yield { type: event, data: data.join('\n') };
        data = [];
        size = 0;
        event = '';
        continue;
      }
      const colon = line.indexOf(':');
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      const name = colon < 0 ? line : line.slice(0, colon);
      if (name === 'event') event = value;
      if (name !== 'data') continue;
      size += value.length;
      if (size > 1024 * 1024) throw new Error('模型返回的单条消息过长。');
      data.push(value);
    }
  }
  for await (const chunk of body) {
    text += decoder.decode(chunk, { stream: true });
    yield* lines(false);
    if (text.length > 1024 * 1024) throw new Error('模型返回的单条消息过长。');
  }
  text += decoder.decode();
  yield* lines(true);
  if (data.length) yield { type: event, data: data.join('\n') };
}

function streamEvent(protocol, packet, eventType, emit) {
  const type = packet.type || eventType;
  if (packet.error || ['error', 'response.failed', 'response.incomplete'].includes(type)) {
    throw new Error(type === 'response.incomplete' ? '模型回复未完成，可能已达到输出上限。' : '模型服务返回错误，请检查模型、推理设置或账号额度。');
  }
  switch (protocol) {
    case PROTOCOLS.RESPONSES:
      if (['response.output_text.delta', 'response.refusal.delta'].includes(type)) emit('text', packet.delta);
      if (['response.reasoning_summary_text.delta', 'response.reasoning_text.delta'].includes(type)) emit('reasoning', packet.delta);
      return type === 'response.completed';
    case PROTOCOLS.ANTHROPIC: {
      const block = packet.delta ?? packet.content_block;
      if (['text_delta', 'text'].includes(block?.type)) emit('text', block.text);
      if (['thinking_delta', 'thinking'].includes(block?.type)) emit('reasoning', block.thinking);
      if (packet.delta?.stop_reason === 'max_tokens') throw new Error('模型回复已达到输出上限。');
      return type === 'message_stop';
    }
    case PROTOCOLS.GEMINI: {
      const candidate = packet.candidates?.[0];
      if (packet.promptFeedback?.blockReason) throw new Error('模型服务拒绝生成该消息。');
      for (const part of candidate?.content?.parts || []) emit(part.thought ? 'reasoning' : 'text', part.text);
      if (candidate?.finishReason && candidate.finishReason !== 'STOP') throw new Error('模型服务提前结束了回复。');
      return candidate?.finishReason === 'STOP';
    }
    default: {
      const choice = packet.choices?.[0];
      const delta = choice?.delta;
      emit('reasoning', delta?.reasoning_content ?? delta?.reasoning);
      emit('text', delta?.content ?? delta?.refusal);
      if (['length', 'content_filter'].includes(choice?.finish_reason)) throw new Error('模型服务提前结束了回复。');
      return Boolean(choice?.finish_reason);
    }
  }
}

function createModelClient(fetchImpl) {
  async function request(url, { signal: caller, timeout, ...options }, read) {
    const deadline = AbortSignal.timeout(timeout);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    try {
      const response = await fetchImpl(url, { ...options, signal, redirect: 'manual' });
      if (!response.ok) {
        await response.body?.cancel();
        throw statusError(response.status);
      }
      return await read(response);
    } catch (error) {
      if (caller?.aborted) throw caller.reason;
      if (deadline.aborted) throw new Error('等待模型服务超时，请稍后重试。');
      if (error instanceof TypeError) throw new Error('无法连接模型服务，请检查网络和接口地址。');
      throw error;
    }
  }

  async function discover(provider, key) {
    const ids = new Set();
    const url = new URL(endpoints(provider).models);
    const gemini = provider.protocol === PROTOCOLS.GEMINI;
    const anthropic = provider.protocol === PROTOCOLS.ANTHROPIC;
    const headers = { accept: 'application/json', ...headersFor(provider, key) };
    for (let page = 0; page < 10; page += 1) {
      const data = await request(url, { headers, timeout: 15000 }, async response => {
        try { return await response.json(); } catch { throw new Error('模型服务未返回有效的模型列表。'); }
      });
      const models = gemini ? data?.models : data?.data;
      if (!Array.isArray(models)) throw new Error('模型服务未返回有效的模型列表。');
      for (const item of models) {
        if (gemini && Array.isArray(item?.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) continue;
        const id = gemini ? item?.name?.replace(/^models\//, '') : item?.id;
        if (typeof id === 'string' && id.length > 0 && id.length <= 240 && !/[\s\p{Cc}]/u.test(id)) ids.add(id);
        if (ids.size >= 1000) return [...ids];
      }
      const token = gemini ? data.nextPageToken : anthropic && data.has_more ? data.last_id : '';
      if (typeof token !== 'string' || !token) break;
      url.searchParams.set(gemini ? 'pageToken' : 'after_id', token);
    }
    return [...ids];
  }

  async function send(provider, key, input, { signal, onDelta, verify = false } = {}) {
    let size = 0;
    let replyLength = 0;
    const emit = (kind, text) => {
      if (typeof text !== 'string' || !text) return;
      size += text.length;
      if (kind === 'text') replyLength += text.length;
      if (size > 1024 * 1024) throw new Error('模型回复过长，已停止接收。');
      onDelta?.({ kind, text });
    };
    const body = JSON.stringify(payload(provider, input, verify));
    const headers = { accept: 'text/event-stream', 'content-type': 'application/json', ...headersFor(provider, key) };
    await request(endpoints(provider, input.model).chat, { method: 'POST', headers, body, signal, timeout: verify ? 20000 : 300000 }, async response => {
      if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel();
        throw new Error('模型服务未返回流式回复，请检查接口协议。');
      }
      let finished = false;
      for await (const event of eventSource(response.body)) {
        if (!event.data) continue;
        if (event.data === '[DONE]') {
          finished = true;
          break;
        }
        let packet;
        try { packet = JSON.parse(event.data); } catch { throw new Error('模型服务返回了无法读取的流式数据。'); }
        if (!packet || typeof packet !== 'object') throw new Error('模型服务返回了无法读取的流式数据。');
        finished = streamEvent(provider.protocol, packet, event.type, emit) || finished;
        if (finished || (verify && size > 0)) break;
      }
      if (verify && size > 0) return;
      if (!finished) throw new Error('模型回复中途断开，请重试。');
      if (!replyLength) throw new Error('模型服务没有返回正文，请调整问题或模型后重试。');
    });
  }

  return {
    discover, send,
    verifyModel(provider, key, model) {
      return send(provider, key, { model, effort: 'off', messages: [{ role: 'user', content: 'Reply OK.' }] }, { verify: true });
    },
  };
}

module.exports = { PROTOCOLS, createModelClient, reasonLevels };
