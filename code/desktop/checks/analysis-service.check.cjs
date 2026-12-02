'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { PROTOCOLS } = require('../analysis-protocols.cjs');
const { createAnalysisService } = require('../analysis-service.cjs');

const encryptionKey = randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', encryptionKey, iv);
    return Buffer.concat([iv, cipher.update(value), cipher.final()]);
  },
  decryptString(value) {
    const decipher = createDecipheriv('aes-256-cbc', encryptionKey, value.subarray(0, 16));
    return Buffer.concat([decipher.update(value.subarray(16)), decipher.final()]).toString();
  },
};

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fundsift-analysis-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dependencies = { directory, safeStorage, ...options };
  return { service: createAnalysisService(dependencies), directory, dependencies };
}

async function serve(t, handle) {
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function stream(res, ...packets) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.end(packets.map(packet => `data: ${typeof packet === 'string' ? packet : JSON.stringify(packet)}\r\n\r\n`).join(''));
}

async function body(request) {
  const parts = [];
  for await (const part of request) parts.push(part);
  return JSON.parse(Buffer.concat(parts));
}

function provider(url, protocol, model, apiKey = '') {
  return { name: '测试服务', url, protocol, models: model ? [model] : [], apiKey };
}

function chat(saved, effort = 'auto') {
  return {
    providerId: saved.id, modelId: saved.models[0], effort,
    messages: [{ role: 'user', content: '测试问题' }],
  };
}

test('AI provider settings persist without returning or storing plaintext keys', t => {
  const { service, directory, dependencies } = fixture(t);
  const builtIn = service.list()[0];
  assert.deepEqual(builtIn.models, ['deepseek-flash', 'deepseek-v4-pro']);
  assert.deepEqual(builtIn.reasoning['deepseek-flash'], ['off', 'low', 'high', 'max']);
  assert.throws(() => service.remove(builtIn.id), /无法移除/);
  assert.throws(() => service.save(provider('https://bad@example.com/v1', PROTOCOLS.CHAT)), /API Key/);
  assert.throws(() => service.save(provider('https://example.com?api_key=bad', PROTOCOLS.CHAT)), /API Key/);

  const apiKey = 'local-verification-secret';
  const saved = service.save(provider('http://127.0.0.1:11434/v1/', PROTOCOLS.CHAT, 'local-chat', apiKey));
  assert.equal(saved.url, 'http://127.0.0.1:11434/v1');
  assert.equal(saved.keySet, true);
  assert.equal(saved.apiKey, undefined);
  assert.equal(saved.encryptedKey, undefined);
  const config = fs.readFileSync(path.join(directory, 'analysis-providers.json'), 'utf8');
  assert.equal(config.includes(apiKey), false);
  assert.ok(JSON.parse(config).providers[1].encryptedKey);

  const restarted = createAnalysisService(dependencies);
  assert.deepEqual(restarted.list()[1], saved);
  assert.equal(restarted.save({ id: saved.id, name: '新名称' }).keySet, true);
  assert.equal(restarted.save({ id: saved.id, url: 'http://127.0.0.1:11435/v1' }).keySet, false);
  assert.deepEqual(restarted.remove(saved.id), { id: saved.id });
  assert.equal(restarted.list().length, 1);
});

test('OpenAI-compatible Chat streams reasoning and Markdown, with credential reuse limited to the saved endpoint', async t => {
  const { service } = fixture(t);
  const calls = [];
  const url = await serve(t, async (req, res) => {
    const requestBody = req.method === 'POST' ? await body(req) : undefined;
    calls.push({ path: req.url, key: req.headers.authorization, body: requestBody });
    if (req.url.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-a' }, { id: 'model-b' }] }));
      return;
    }
    const sse = Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"# 正文"}}]}\r\n\r\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\n');
    const split = sse.indexOf(Buffer.from('思')) + 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse.subarray(0, split));
    setImmediate(() => res.end(sse.subarray(split)));
  });
  const saved = service.save(provider(`${url}/v1/chat/completions`, PROTOCOLS.CHAT, 'model-a', 'local-secret'));
  assert.deepEqual(await service.test({ id: saved.id }), { models: ['model-a', 'model-b'] });
  assert.deepEqual(await service.discover({ id: saved.id, url: `${url}/alternative` }), { models: ['model-a', 'model-b'] });
  const deltas = [];
  await service.send(chat(saved), { onDelta: event => deltas.push(event) });
  assert.deepEqual(deltas, [{ kind: 'reasoning', text: '思考' }, { kind: 'text', text: '# 正文' }]);
  assert.deepEqual(calls, [
    { path: '/v1/models', key: 'Bearer local-secret', body: undefined },
    { path: '/alternative/models', key: undefined, body: undefined },
    { path: '/v1/chat/completions', key: 'Bearer local-secret', body: { model: 'model-a', stream: true, messages: chat(saved).messages } },
  ]);
});

test('Official DeepSeek passes ordinary chat history and uses protocol-specific thinking parameters', async t => {
  const requests = [];
  const { service } = fixture(t, { fetchImpl: async (url, options) => {
    const data = JSON.parse(options.body);
    requests.push({ url, data });
    const events = url.endsWith('/responses')
      ? [{ type: 'response.output_text.delta', delta: '答复' }, { type: 'response.completed' }]
      : [{ choices: [{ delta: { content: '答复' }, finish_reason: 'stop' }] }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  } });
  let saved = service.save({ id: 'deepseek', apiKey: 'local-test-key' });
  const messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答', reasoning_content: 'previous reasoning' },
    { role: 'user', content: '继续' },
  ];
  await service.send({ ...chat(saved, 'max'), messages });
  await service.send({ ...chat(saved, 'off'), messages });
  saved = service.save({ id: 'deepseek', protocol: PROTOCOLS.RESPONSES });
  await service.send({ ...chat(saved, 'off'), messages });
  const history = messages.map(({ role, content }) => ({ role, content }));
  assert.deepEqual(requests, [
    { url: 'https://api.deepseek.com/chat/completions', data: { model: 'deepseek-flash', stream: true, messages: history, thinking: { type: 'enabled' }, reasoning_effort: 'max' } },
    { url: 'https://api.deepseek.com/chat/completions', data: { model: 'deepseek-flash', stream: true, messages: history, thinking: { type: 'disabled' } } },
    { url: 'https://api.deepseek.com/responses', data: { model: 'deepseek-flash', stream: true, input: history, reasoning: { effort: 'none' } } },
  ]);
});

test('Provider-specific adapters send and receive their own formats', async t => {
  const examples = [
    { protocol: PROTOCOLS.RESPONSES, model: 'gpt-5-mini', root: '/openai/v1', endpoint: '/openai/v1/responses', key: 'authorization', value: 'Bearer demo-key',
      deltas: [{ type: 'response.reasoning_summary_text.delta', delta: '思考' }, { type: 'response.output_text.delta', delta: '回答' }, { type: 'response.completed' }],
      check(data) { assert.equal(data.store, false); assert.deepEqual(data.reasoning, { effort: 'high', summary: 'auto' }); } },
    { protocol: PROTOCOLS.ANTHROPIC, model: 'claude-sonnet-4-5', root: '/anthropic', endpoint: '/anthropic/v1/messages', key: 'x-api-key', value: 'demo-key',
      deltas: [{ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } }, { type: 'content_block_delta', delta: { type: 'text_delta', text: '回答' } }, { type: 'message_stop' }],
      check(data) { assert.deepEqual(data.thinking, { type: 'enabled', budget_tokens: 4096 }); } },
    { protocol: PROTOCOLS.GEMINI, model: 'gemini-2.5-flash', root: '/gemini', endpoint: '/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', key: 'x-goog-api-key', value: 'demo-key',
      deltas: [{ candidates: [{ content: { parts: [{ text: '思考', thought: true }, { text: '回答' }] }, finishReason: 'STOP' }] }],
      check(data) { assert.deepEqual(data.generationConfig.thinkingConfig, { includeThoughts: true, thinkingBudget: 4096 }); } },
  ];
  for (const example of examples) {
    await t.test(example.protocol, async t => {
      const { service } = fixture(t);
      let received;
      const url = await serve(t, async (req, res) => {
        if (req.method === 'GET') {
          const list = example.protocol === PROTOCOLS.GEMINI
            ? { models: [{ name: `models/${example.model}`, supportedGenerationMethods: ['generateContent'] }, { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] }] }
            : { data: [{ id: example.model }] };
          res.end(JSON.stringify(list));
          return;
        }
        received = { url: req.url, key: req.headers[example.key], body: await body(req) };
        stream(res, ...example.deltas);
      });
      const config = provider(url + example.root, example.protocol, example.model, 'demo-key');
      const saved = service.save(config);
      assert.deepEqual(await service.discover(config), { models: [example.model] });
      const deltas = [];
      await service.send(chat(saved, 'high'), { onDelta: event => deltas.push(event) });
      assert.deepEqual(deltas, [{ kind: 'reasoning', text: '思考' }, { kind: 'text', text: '回答' }]);
      assert.equal(received.url, example.endpoint);
      assert.equal(received.key, example.value);
      example.check(received.body);
    });
  }
});

test('Connection testing falls back when model listing is unavailable and never follows redirects', async t => {
  const { service } = fixture(t);
  let redirected = false;
  let fallback;
  const url = await serve(t, async (req, res) => {
    if (req.url === '/redirect/models') {
      res.writeHead(302, { Location: '/other/models' }).end();
    } else if (req.url === '/other/models') {
      redirected = true;
      res.end('{}');
    } else if (req.method === 'GET') {
      res.writeHead(404).end();
    } else {
      fallback = await body(req);
      stream(res, { choices: [{ delta: { content: 'OK' } }] });
    }
  });
  const config = provider(`${url}/v1`, PROTOCOLS.CHAT, 'local-chat');
  await assert.rejects(service.discover(config), /找不到模型服务接口/);
  assert.deepEqual(await service.test(config), { models: [] });
  assert.deepEqual(fallback.messages, [{ role: 'user', content: 'Reply OK.' }]);
  await assert.rejects(service.test(provider(`${url}/redirect`, PROTOCOLS.CHAT, 'local-chat', 'local-secret')), /重定向/);
  assert.equal(redirected, false);
});

test('AI streaming can be cancelled and rejects prematurely closed streams', async t => {
  const { service } = fixture(t);
  const url = await serve(t, (req, res) => {
    if (req.url.startsWith('/truncated')) {
      stream(res, { choices: [{ delta: { content: 'partial' } }] });
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"wait"}}]}\n\n');
    }
  });
  const truncated = service.save(provider(`${url}/truncated`, PROTOCOLS.CHAT, 'local-test'));
  await assert.rejects(service.send(chat(truncated)), /中途断开/);

  const saved = service.save(provider(url, PROTOCOLS.CHAT, 'local-test'));
  const controller = new AbortController();
  await assert.rejects(service.send(chat(saved), {
    signal: controller.signal,
    onDelta() { controller.abort(); },
  }), { name: 'AbortError' });
});
