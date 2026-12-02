'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PROTOCOLS, createModelClient, reasonLevels } = require('./analysis-protocols.cjs');

const deepseek = {
  id: 'deepseek', kind: 'built-in', name: 'DeepSeek', url: 'https://api.deepseek.com',
  protocol: PROTOCOLS.CHAT, models: ['deepseek-flash', 'deepseek-v4-pro'],
};

function field(value, max, label, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) {
    throw new Error(`${label}无效。`);
  }
  return value.trim();
}

function baseUrl(value) {
  let url;
  try {
    url = new URL(field(value, 2048, '接口地址'));
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS 接口地址。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('接口地址应使用 HTTP 或 HTTPS，密钥请填写在 API Key 一栏。');
  }
  return url.href.replace(/\/+$/, '');
}

function modelId(value) {
  const id = field(value, 240, '模型 ID');
  if (/[\s\p{Cc}]/u.test(id)) throw new Error('模型 ID 无效。');
  return id;
}

function modelList(input) {
  if (!Array.isArray(input) || input.length > 1000) throw new Error('模型列表无效。');
  return [...new Set(input.map(modelId))];
}

function publicProvider({ encryptedKey, ...provider }) {
  return {
    ...provider,
    keySet: Boolean(encryptedKey),
    reasoning: Object.fromEntries(provider.models.map(id => [id, reasonLevels(provider, id)])),
  };
}

function createAnalysisService({ directory, safeStorage, fetchImpl = globalThis.fetch }) {
  const file = path.join(directory, 'analysis-providers.json');
  const client = createModelClient(fetchImpl);

  function records() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [deepseek];
      throw new Error('无法读取本地模型配置。');
    }
    try {
      const data = JSON.parse(text);
      if (data.version !== 1 || !Array.isArray(data.providers)) throw new Error();
      return data.providers;
    } catch {
      throw new Error('本地模型配置无法识别。');
    }
  }

  function write(providers) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, providers }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch {
      throw new Error('无法保存本地模型配置。');
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* Temporary cleanup is best effort. */ }
    }
  }

  function validate(config, current) {
    if (!config || typeof config !== 'object') throw new Error('请填写模型提供方设置。');
    const previous = config.id ? current.find(provider => provider.id === config.id) : undefined;
    if (config.id && !previous) throw new Error('该模型提供方已不存在。');
    const kind = previous?.kind ?? config.kind ?? 'custom';
    if (!['preset', 'custom'].includes(kind) && previous?.kind !== 'built-in') {
      throw new Error('模型提供方类型无效。');
    }
    const protocol = config.protocol ?? previous?.protocol;
    if (!Object.values(PROTOCOLS).includes(protocol)) throw new Error('请选择支持的接口协议。');
    const url = baseUrl(config.url ?? previous?.url);
    const key = config.apiKey == null ? '' : field(config.apiKey, 8192, 'API Key', true);
    if (key && /[^\x21-\x7e]/.test(key)) throw new Error('API Key 格式无效。');
    // A blank field keeps the saved key only for the same API destination and protocol.
    const keepKey = !config.clearKey && previous?.url === url && previous?.protocol === protocol;
    const preset = kind === 'preset' ? field(config.preset ?? previous?.preset ?? '', 80, '提供方预设', true) : '';
    const provider = {
      id: previous?.id ?? randomUUID(), kind, name: field(config.name ?? previous?.name, 100, '提供方名称'),
      url, protocol, models: modelList(config.models ?? previous?.models ?? []),
      ...(preset ? { preset } : {}),
      ...(keepKey && previous.encryptedKey ? { encryptedKey: previous.encryptedKey } : {}),
    };
    return { provider, key };
  }

  function encrypt(key) {
    if (!safeStorage?.isEncryptionAvailable()) throw new Error('系统凭据加密服务不可用，无法保存 API Key。');
    try {
      return safeStorage.encryptString(key).toString('base64');
    } catch {
      throw new Error('无法保存 API Key，请检查系统凭据加密服务。');
    }
  }

  function decrypt(provider) {
    if (!provider.encryptedKey) return '';
    try {
      return safeStorage.decryptString(Buffer.from(provider.encryptedKey, 'base64'));
    } catch {
      throw new Error('无法读取已保存的 API Key，请重新填写。');
    }
  }

  async function queryModels(config, verify) {
    const { provider, key } = validate(config, records());
    const credentials = key || decrypt(provider);
    try {
      return { models: await client.discover(provider, credentials) };
    } catch (error) {
      if (!verify || ![404, 405, 501].includes(error.status) || !provider.models.length) throw error;
      await client.verifyModel(provider, credentials, provider.models[0]);
      return { models: [] };
    }
  }

  return {
    list() {
      return records().map(publicProvider);
    },
    save(config) {
      const current = records();
      const { provider, key } = validate(config, current);
      if (key) provider.encryptedKey = encrypt(key);
      const index = current.findIndex(item => item.id === provider.id);
      if (index < 0) current.push(provider);
      else current[index] = provider;
      write(current);
      return publicProvider(provider);
    },
    remove(id) {
      const current = records();
      const provider = current.find(item => item.id === id);
      if (!provider || provider.kind === 'built-in') throw new Error('无法移除该模型提供方。');
      write(current.filter(item => item.id !== id));
      return { id };
    },
    test(config) { return queryModels(config, true); },
    discover(config) { return queryModels(config, false); },
    async send(input, options) {
      const provider = records().find(item => item.id === input?.providerId);
      if (!provider) throw new Error('请先选择已配置的模型。');
      const model = modelId(input.modelId);
      if (!provider.models.includes(model)) throw new Error('所选模型已移除，请重新选择模型。');
      const effort = field(input.effort ?? 'auto', 16, '推理等级').toLowerCase();
      if (!['auto', 'default', 'off', 'low', 'medium', 'high', 'max'].includes(effort)) throw new Error('所选推理等级无效。');
      if (!Array.isArray(input.messages) || !input.messages.length || input.messages.length > 300) throw new Error('对话消息无效。');
      let length = 0;
      const messages = input.messages.map(item => {
        if (!['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string' || !item.content.trim()) {
          throw new Error('对话消息内容无效。');
        }
        length += item.content.length;
        return { role: item.role, content: item.content };
      });
      if (length > 256 * 1024) throw new Error('对话内容过长，请缩短消息或新建对话。');
      if (messages.at(-1).role !== 'user') throw new Error('请先输入消息。');
      await client.send(provider, decrypt(provider), { model, effort, messages }, options);
    },
  };
}

module.exports = { createAnalysisService };
