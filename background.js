/* =========================================================================
 * background.js — MV3 Service Worker  (v1.7.0)
 * 职责：配置读取、Prompt 构建、多厂商翻译接口调用、LRU 缓存、统一错误码、消息路由、
 *       许可证校验（license.js）与语言闸门。
 *
 * 授权模型（v1.7.0 起）：
 *   免费版 — 英语 en、西班牙语 es，功能与触发方式完全开放
 *   Pro 版 — 追加法语 fr、阿拉伯语 ar（离线激活码解锁，见 license.js）
 *   闸门写在 handleTranslate 的执行路径里，不是只在 popup 隐藏按钮。
 *

 * 支持的接口类型：
 *   1) deepseek  — DeepSeek 官方，OpenAI 兼容（https://api.deepseek.com/v1）
 *   2) deepl     — DeepL 翻译接口（/v2/translate）
 *        a. 免费版 Key 以 :fx 结尾 → api-free.deepl.com，Key 不以 :fx 结尾 → api.deepl.com
 *        b. 支持 model_type（prefer_quality_optimized / quality_optimized / latency_optimized）
 *        c. 语气映射到 formality（仅 ES / FR 目标语言支持）
 *   3) baidu     — 百度千帆 ERNIE
 *        a. 新方式：千帆 v2 OpenAI 兼容（https://qianfan.baidubce.com/v2），只填 API Key
 *        b. 旧方式：AK/SK 换 access_token（aip.baidubce.com），需填写 Secret Key
 *   4) openai    — OpenAI 官方
 *   5) custom    — 任何 OpenAI 兼容网关（OneAPI / 自建 / 通义等）
 *
 * Content Script 绝不直接发跨域请求，一律通过 chrome.runtime.sendMessage 走这里。
 * ========================================================================= */

'use strict';

/* 许可证模块：离线验签、设备绑定、三处冗余校验、水印。
   Service Worker 是经典脚本，用 importScripts 引入，挂到 self.BossLicense。 */
importScripts('license.js');

const LIC = self.BossLicense;

/* ------------------------------ 默认配置 ------------------------------ */
const DEFAULTS = {
  provider: 'deepseek',                                  // deepseek | baidu | openai | custom
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  secretKey: '',                                         // 仅百度旧版 AK/SK 模式使用
  model: 'deepseek-chat',
  defaultLang: 'en',        // en | es | fr | ar
  enabledLangs: ['en', 'es', 'fr', 'ar'],   // 胶囊菜单 / 语言快捷键循环里出现的语言
  tone: 'casual',           // casual | business
  spaceEnabled: true,       // 空格触发（主推）
  suffixEnabled: false,     // //en //es //fr //ar 后缀触发
  hotkeyEnabled: true,
  hotkey: 'alt+t',
  langHotkeyEnabled: true,  // 语言切换快捷键（默认 Alt+L）
  langHotkey: 'alt+l',
  cacheEnabled: true
};

/* 各厂商预设（popup 里也有一份，保持一致） */
const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    base: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner']
  },
  deepl: {
    label: 'DeepL',
    base: 'https://api-free.deepl.com',
    model: 'prefer_quality_optimized',
    models: ['prefer_quality_optimized', 'quality_optimized', 'latency_optimized', 'classic']
  },
  baidu: {
    label: '百度千帆 ERNIE',
    base: 'https://qianfan.baidubce.com/v2',
    model: 'ernie-4.5-turbo-128k',
    models: ['ernie-4.5-turbo-128k', 'ernie-4.5-8k-preview', 'ernie-4.0-turbo-8k', 'ernie-speed-128k', 'ernie-4.0-8k']
  },
  openai: {
    label: 'OpenAI',
    base: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini']
  },
  custom: {
    label: '自定义 OpenAI 兼容',
    base: '',
    model: '',
    models: []
  }
};

const REQUEST_TIMEOUT_MS = 45000;
const CACHE_STORAGE_KEY = 'translateCacheV1';
const CACHE_LIMIT = 400;
const BAIDU_TOKEN_STORAGE_KEY = 'baiduTokenV1';
const BAIDU_TOKEN_URL = 'https://aip.baidubce.com/oauth/2.0/token';
const BAIDU_CHAT_BASE = 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/';

/* ------------------------------ 错误封装 ------------------------------ */
class TranslateError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'TranslateError';
    this.code = code;
    this.detail = detail || '';
  }
}

const ERR_MSG = {
  NO_API_KEY: '尚未配置 API Key，请点击扩展图标 → 填写接口配置',
  NO_SECRET: '百度旧版模式需要同时填写 API Key 与 Secret Key',
  NO_BASE: '尚未配置 Base URL，请点击扩展图标 → 填写接口配置',
  NO_MODEL: '尚未配置 Model Name，请点击扩展图标 → 填写接口配置',
  AUTH: 'API Key 无效或没有该模型的权限（401/403）',
  DEEPL_AUTH: 'DeepL 鉴权失败：免费版 Key 以「:fx」结尾并走 api-free.deepl.com，Pro Key 走 api.deepl.com，请检查 Key 与 Base URL',
  DEEPL_QUOTA: 'DeepL 字符额度已用尽（456），请等下月重置或升级套餐',
  BAIDU_AUTH: '百度鉴权失败：请检查 API Key / Secret Key 是否正确、是否已开通该模型',
  BAIDU_QUOTA: '百度接口额度不足或已到期（错误码 17/18）',
  NOT_FOUND: '接口路径或模型不存在（404），请检查 Base URL 与 Model',
  RATE: '接口限流或额度不足（429），请稍后再试',
  SERVER: '翻译服务暂时异常（5xx），请稍后再试',
  HTTP: '接口返回异常状态',
  TIMEOUT: '翻译超时，请检查网络或接口地址',
  NETWORK: '网络请求失败，请检查接口地址、网络，或重新授权接口域名',
  PERMISSION: '缺少接口域名的访问授权，请打开扩展设置重新保存以授权',
  BAD_JSON: '接口返回内容不是合法 JSON',
  EMPTY: '接口返回内容为空',
  TOO_LONG: '文本过长（超过 5000 字符），请分段翻译',
  BAD_RESP: '接口返回格式不符合预期',
  LICENSE_REQUIRED: '法语 / 阿拉伯语是 Pro 功能：请在扩展设置 →「授权」里输入激活码（免费版可用英语、西班牙语）'
};

function fail(code, detail) {
  throw new TranslateError(code, ERR_MSG[code] || '翻译失败', detail);
}

/* ------------------------------ 配置读取 ------------------------------ */
function inferProvider(base, model) {
  const b = String(base || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (/deepseek/.test(b) || /^deepseek/.test(m)) return 'deepseek';
  if (/deepl\.com/.test(b)) return 'deepl';
  if (/qianfan|baidubce|wenxin/.test(b) || /^ernie/.test(m)) return 'baidu';
  if (/openai\.com/.test(b) || /^gpt-/.test(m)) return 'openai';
  return 'custom';
}

async function getSettings() {
  let stored = {};
  try {
    // 读全量：需要判断 provider 是否真的存过（用默认值读法会被 DEFAULTS 填满，导致老配置推断失效）
    stored = (await chrome.storage.sync.get(null)) || {};
  } catch (e) {
    stored = {};
  }
  const s = Object.assign({}, DEFAULTS, stored);
  s.apiBase = String(s.apiBase || '').trim();
  s.apiKey = String(s.apiKey || '').trim();
  s.secretKey = String(s.secretKey || '').trim();
  s.model = String(s.model || '').trim();
  s.defaultLang = normalizeLang(s.defaultLang);
  s.enabledLangs = normalizeLangList(s.enabledLangs);
  s.tone = s.tone === 'business' ? 'business' : 'casual';

  // 老版本（v1.0.x）没有 provider 字段：按现有 Base URL / 模型推断，避免把百度/OpenAI 配置当成 DeepSeek
  if (!stored.provider) {
    s.provider = inferProvider(s.apiBase, s.model);
  }
  if (s.provider === 'deepseek' || s.provider === 'deepl' || s.provider === 'baidu' || s.provider === 'openai') {
    // 预设厂商但地址被清空时，补回默认地址
    if (!s.apiBase) s.apiBase = PROVIDERS[s.provider].base;
    if (!s.model) s.model = PROVIDERS[s.provider].model;
  }
  return s;
}

/* ------------------------------ 首次安装 / 升级 ------------------------------ */
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const current = (await chrome.storage.sync.get(null)) || {};
    const patch = {};
    for (const key of Object.keys(DEFAULTS)) {
      if (current[key] === undefined) patch[key] = DEFAULTS[key];
    }
    // 从 v1.0.x 升级：已有 apiBase 但无 provider，推断出真实厂商
    if (!current.provider && current.apiBase) {
      patch.provider = inferProvider(current.apiBase, current.model);
    }
    if (Object.keys(patch).length) await chrome.storage.sync.set(patch);
  } catch (e) {
    /* 忽略：不阻塞安装 */
  }

  // 安装 / 升级后立刻做一次许可证校验，把快照与镜像写好（校验点 ①）
  await refreshLicense();
});

/* --------------------------- LRU 缓存（local） --------------------------- */
let cacheMap = null;
let flushTimer = null;

async function loadCache() {
  if (cacheMap) return cacheMap;
  try {
    const data = await chrome.storage.local.get(CACHE_STORAGE_KEY);
    cacheMap = (data && data[CACHE_STORAGE_KEY]) || {};
  } catch (e) {
    cacheMap = {};
  }
  return cacheMap;
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    if (!cacheMap) return;
    try {
      await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: cacheMap });
    } catch (e) {
      /* 写失败不影响本次翻译 */
    }
  }, 800);
}

function hashText(str) {
  // FNV-1a 32bit，足够做缓存 key 的指纹
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(36) + '-' + str.length.toString(36);
}

function cacheKey(provider, text, target, tone, model, licTag) {
  // PROMPT_VERSION 参与指纹：Prompt 改版后老译文不会再被命中
  // licTag 参与指纹（水印）：不同许可证各有独立命名空间，泄露的码可对账
  return 'k' + hashText(`${PROMPT_VERSION}\u0000${provider}\u0000${target}\u0000${tone}\u0000${model}\u0000${licTag || 'F000000'}\u0000${text}`);
}

async function cacheGet(key) {
  const c = await loadCache();
  if (!Object.prototype.hasOwnProperty.call(c, key)) return null;
  const val = c[key];
  delete c[key];
  c[key] = val;            // 命中后移到队尾 → LRU
  scheduleFlush();
  return val;
}

async function cacheSet(key, value) {
  const c = await loadCache();
  if (!Object.prototype.hasOwnProperty.call(c, key)) {
    const keys = Object.keys(c);
    if (keys.length >= CACHE_LIMIT) {
      for (let i = 0; i < keys.length - CACHE_LIMIT + 1; i++) delete c[keys[i]];
    }
  }
  c[key] = value;
  scheduleFlush();
}

async function cacheClear() {
  cacheMap = {};
  try {
    await chrome.storage.local.remove(CACHE_STORAGE_KEY);
  } catch (e) {
    /* 忽略 */
  }
}

/* ------------------------------ Prompt ------------------------------ */
const LANG_SPEC = {
  en: {
    label: 'English',
    desc: 'natural modern English (prefer US spelling)',
    extra: ''
  },
  es: {
    label: 'Spanish',
    desc: 'neutral Latin American Spanish (español neutro), avoid region-specific slang',
    extra: ''
  },
  fr: {
    label: 'French',
    desc: 'natural idiomatic French as a native professional would write it, with correct accents and no anglicisms',
    extra: 'Write French, never English: avoid anglicisms (e.g. use "se rendre compte" not "réaliser" for to realise, "prendre en charge" not "supporter" for to support, "possibilité" not "opportunité" when meaning possibility). Keep accents and French punctuation correct (thin/non-breaking space before : ; ! ? is optional).'
  },
  ar: {
    label: 'Arabic',
    desc: 'business Arabic as used in the Gulf (Saudi Arabia / UAE): Modern Standard Arabic grammar and spelling (فصحى) with Gulf commercial vocabulary and courteous business phrasing',
    extra: 'Use Arabic script only, right-to-left, with proper hamza and tashkeel only where needed for clarity. Do not use Egyptian or Levantine dialect words. Keep Western digits (0-9) for quantities, prices and dates unless the input uses Arabic-Indic digits.'
  }
};

/* Prompt 结构变化时递增，让旧缓存自动失效，避免命中老风格的译文 */
const PROMPT_VERSION = 'p2';

const LANG_KEYS = ['en', 'es', 'fr', 'ar'];

function normalizeLang(code) {
  return LANG_KEYS.indexOf(code) >= 0 ? code : 'en';
}

function normalizeLangList(list) {
  const out = [];
  if (Array.isArray(list)) {
    for (const code of list) {
      const c = String(code || '').toLowerCase();
      if (LANG_KEYS.indexOf(c) >= 0 && out.indexOf(c) < 0) out.push(c);
    }
  }
  return out.length ? out : LANG_KEYS.slice();
}

function buildSystemPrompt(target, tone) {
  const lang = LANG_SPEC[normalizeLang(target)] || LANG_SPEC.en;
  const styleLine = tone === 'business'
    ? 'Style: formal, professional business register — suitable for client emails, quotations and contracts. Use complete, courteous sentences and precise business vocabulary.'
    : 'Style: natural everyday spoken/written language — the way a native speaker would casually say it in a chat or short message.';

  return [
    'You are a translation engine embedded inside a browser text field.',
    `Task: translate the user's text into ${lang.label} — ${lang.desc}.`,
    'Hard rules:',
    '1. Output ONLY the translated text. No quotes, no explanations, no labels, no markdown, no notes.',
    '2. Do not add, remove or explain information. Translate meaning, not words.',
    '3. Preserve numbers, dates, prices, e-mail addresses, URLs, file names, product codes and line breaks exactly.',
    '4. Technical terms, brand names, proper nouns and non-Chinese fragments stay unchanged unless a standard translation exists.',
    '5. Keep it as one natural sentence/paragraph of the same length class as the input. Never output multiple alternative versions.',
    `6. If the input is already valid ${lang.label} with no Chinese, return it unchanged.`,
    lang.extra ? 'Language note: ' + lang.extra : '',
    styleLine
  ].filter(Boolean).join('\n');
}

function buildMessages(text, target, tone) {
  return [
    { role: 'system', content: buildSystemPrompt(target, tone) },
    { role: 'user', content: text }
  ];
}

/* ------------------------------ 工具 ------------------------------ */
async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, init, { signal: controller.signal }));
  } catch (err) {
    if (err && err.name === 'AbortError') fail('TIMEOUT');
    fail('NETWORK', (err && err.message) || String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function readText(resp) {
  try {
    return await resp.text();
  } catch (e) {
    return '';
  }
}

function stripWrappingQuotes(s) {
  let out = String(s || '').trim();
  const pairs = [
    ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'],
    ['「', '」'], ['『', '』'], ['`', '`'], ['《', '》']
  ];
  for (const [a, b] of pairs) {
    if (out.length > 1 && out.startsWith(a) && out.endsWith(b)) {
      out = out.slice(a.length, out.length - b.length).trim();
    }
  }
  return out;
}

/* -------------------- OpenAI 兼容（DeepSeek / 千帆 v2 / OpenAI / 自定义） -------------------- */
function buildEndpoint(base) {
  let b = String(base || '').trim().replace(/\s+/g, '');
  if (!b) return '';
  if (/\/chat\/completions$/i.test(b)) return b;
  b = b.replace(/\/+$/, '');
  // 只填了域名（没有版本段）则补 /v1
  if (!/\/v\d+(?:beta)?$/i.test(b) && !/\/openai$/i.test(b) && !/\/compatible-mode\/v1$/i.test(b)) {
    if (/^https?:\/\/[^/]+$/i.test(b)) b += '/v1';
  }
  return b + '/chat/completions';
}

function extractContent(data) {
  if (!data || typeof data !== 'object') fail('BAD_JSON');
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (!choice) {
    if (data.error && (data.error.message || data.error.code)) {
      throw new TranslateError(
        'HTTP',
        '接口返回错误：' + String(data.error.message || data.error.code),
        JSON.stringify(data).slice(0, 200)
      );
    }
    fail('BAD_RESP', JSON.stringify(data).slice(0, 200));
  }
  let content = '';
  if (choice.message && typeof choice.message.content === 'string') {
    content = choice.message.content;
  } else if (typeof choice.text === 'string') {
    content = choice.text;
  } else if (choice.message && Array.isArray(choice.message.content)) {
    content = choice.message.content
      .map((p) => (typeof p === 'string' ? p : (p && p.text) || ''))
      .join('');
  }
  return String(content || '');
}

async function callOpenAICompatible(settings, text, target, tone) {
  const endpoint = buildEndpoint(settings.apiBase);
  if (!endpoint) fail('NO_BASE');
  if (!settings.apiKey) fail('NO_API_KEY');
  if (!settings.model) fail('NO_MODEL');

  const payload = {
    model: settings.model,
    stream: false,
    messages: buildMessages(text, target, tone)
  };
  // deepseek-reasoner 不接受 temperature，传了会 400
  if (!/reasoner/i.test(settings.model)) payload.temperature = 0.2;

  const resp = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.apiKey}`
    },
    body: JSON.stringify(payload)
  });

  const rawText = await readText(resp);

  if (!resp.ok) {
    let detail = rawText.slice(0, 300);
    try {
      const j = JSON.parse(rawText);
      const e = j && (j.error || j);
      if (e && (e.message || e.code || e.type)) detail = String(e.message || e.code || e.type);
    } catch (e) { /* 保持原文 */ }

    if (resp.status === 401 || resp.status === 403) fail('AUTH', detail);
    if (resp.status === 404) fail('NOT_FOUND', detail);
    if (resp.status === 429) fail('RATE', detail);
    if (resp.status >= 500) fail('SERVER', detail);
    throw new TranslateError('HTTP', `接口返回异常状态（${resp.status}）`, detail);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch (e) {
    fail('BAD_JSON', rawText.slice(0, 200));
  }

  const out = stripWrappingQuotes(extractContent(data));
  if (!out) fail('EMPTY');
  return out;
}

/* ------------------------------ 百度旧版 AK/SK ------------------------------ */
let baiduTokenMem = null;   // { token, exp, sign }

async function getBaiduAccessToken(settings, forceRefresh) {
  const ak = settings.apiKey;
  const sk = settings.secretKey;
  if (!ak || !sk) fail('NO_SECRET');

  const sign = hashText(ak + ':' + sk);
  const now = Date.now();

  if (!forceRefresh) {
    if (baiduTokenMem && baiduTokenMem.sign === sign && baiduTokenMem.exp > now) {
      return baiduTokenMem.token;
    }
    try {
      const data = await chrome.storage.local.get(BAIDU_TOKEN_STORAGE_KEY);
      const saved = data && data[BAIDU_TOKEN_STORAGE_KEY];
      if (saved && saved.sign === sign && saved.exp > now) {
        baiduTokenMem = saved;
        return saved.token;
      }
    } catch (e) { /* 读不到就重新申请 */ }
  }

  const url = `${BAIDU_TOKEN_URL}?grant_type=client_credentials` +
    `&client_id=${encodeURIComponent(ak)}&client_secret=${encodeURIComponent(sk)}`;

  const resp = await fetchWithTimeout(url, { method: 'POST' }, 20000);
  const raw = await readText(resp);

  let data = null;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    fail('BAD_JSON', raw.slice(0, 200));
  }

  if (!data || !data.access_token) {
    const msg = (data && (data.error_description || data.error)) || raw.slice(0, 120);
    throw new TranslateError('BAIDU_AUTH', ERR_MSG.BAIDU_AUTH, String(msg));
  }

  const ttlSec = Number(data.expires_in) > 0 ? Number(data.expires_in) : 2592000;
  const record = {
    token: data.access_token,
    exp: now + Math.max(60, ttlSec - 300) * 1000,
    sign
  };
  baiduTokenMem = record;
  try {
    await chrome.storage.local.set({ [BAIDU_TOKEN_STORAGE_KEY]: record });
  } catch (e) { /* 忽略 */ }

  return record.token;
}

function baiduErrorText(code, msg) {
  const c = Number(code);
  if (c === 110 || c === 111 || c === 336003) return 'access_token 失效';
  if (c === 6) return '没有该模型的访问权限（请先在百度智能云开通对应服务）';
  if (c === 17) return '当日调用量已达上限（免费额度用尽）';
  if (c === 18) return '请求过于频繁（QPS 超限）';
  if (c === 4) return '请求参数不合法';
  return msg || `百度接口错误（${code}）`;
}

async function callBaiduLegacy(settings, text, target, tone, retried) {
  if (!settings.model) fail('NO_MODEL');
  // 重试时不要强制再刷新，否则会白白多申请一次 token
  const token = await getBaiduAccessToken(settings, false);

  const url = BAIDU_CHAT_BASE + encodeURIComponent(settings.model) +
    '?access_token=' + encodeURIComponent(token);

  const payload = {
    // ERNIE 旧版接口：messages 只允许 user/assistant 交替，system 单独放在 system 字段
    messages: [{ role: 'user', content: text }],
    system: buildSystemPrompt(target, tone),
    temperature: 0.2,
    stream: false
  };

  const resp = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const raw = await readText(resp);

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    fail('BAD_JSON', raw.slice(0, 200));
  }

  if (data && data.error_code) {
    const code = Number(data.error_code);
    // token 失效 → 强制刷新一次再重试
    if ((code === 110 || code === 111 || code === 336003) && !retried) {
      await getBaiduAccessToken(settings, true);
      return callBaiduLegacy(settings, text, target, tone, true);
    }
    if (code === 17 || code === 18) {
      throw new TranslateError('BAIDU_QUOTA', ERR_MSG.BAIDU_QUOTA, baiduErrorText(code, data.error_msg));
    }
    if (code === 6 || code === 110 || code === 111 || code === 336003) {
      throw new TranslateError('BAIDU_AUTH', ERR_MSG.BAIDU_AUTH, baiduErrorText(code, data.error_msg));
    }
    throw new TranslateError('HTTP', '百度接口错误：' + baiduErrorText(code, data.error_msg),
      JSON.stringify(data).slice(0, 200));
  }

  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) fail('BAIDU_AUTH', raw.slice(0, 200));
    if (resp.status === 429) fail('RATE');
    if (resp.status >= 500) fail('SERVER');
    throw new TranslateError('HTTP', `接口返回异常状态（${resp.status}）`, raw.slice(0, 200));
  }

  const out = stripWrappingQuotes((data && data.result) || '');
  if (!out) fail('EMPTY');
  return out;
}

/* ------------------------------ DeepL ------------------------------ */
const DEEPL_FREE_BASE = 'https://api-free.deepl.com';
const DEEPL_PRO_BASE = 'https://api.deepl.com';
const DEEPL_TARGET = { en: 'EN-US', es: 'ES', fr: 'FR', ar: 'AR' };
/* DeepL 只认这三个 model_type；classic = 不发该参数（等价旧版默认模型） */
const DEEPL_MODELS = ['prefer_quality_optimized', 'quality_optimized', 'latency_optimized'];
/* formality 仅这些目标语言可用，其余语言传了会直接 400 */
const DEEPL_FORMALITY_LANGS = ['es', 'fr'];

/** 免费版 Key 以 :fx 结尾，必须走 api-free；Pro Key 走 api。用户填错地址也能自动纠正。 */
function deeplBase(settings) {
  const isFree = /:fx\s*$/i.test(String(settings.apiKey || ''));
  let base = String(settings.apiBase || '').trim().replace(/\/+$/, '');
  if (!/deepl\.com/i.test(base)) base = isFree ? DEEPL_FREE_BASE : DEEPL_PRO_BASE;
  if (isFree) return base.replace(/^https?:\/\/api\.deepl\.com/i, DEEPL_FREE_BASE);
  return base.replace(/^https?:\/\/api-free\.deepl\.com/i, DEEPL_PRO_BASE);
}

function deeplEndpoint(settings) {
  const base = deeplBase(settings)
    .replace(/\/v2\/translate\/?$/i, '')
    .replace(/\/v2\/?$/i, '');
  return base + '/v2/translate';
}

async function callDeepl(settings, text, target, tone) {
  if (!settings.apiKey) fail('NO_API_KEY');
  const lang = normalizeLang(target);
  const endpoint = deeplEndpoint(settings);

  const body = {
    text: [text],
    target_lang: DEEPL_TARGET[lang] || 'EN-US',
    preserve_formatting: true
  };

  const model = String(settings.model || '').trim();
  if (model && model !== 'classic') {
    body.model_type = DEEPL_MODELS.indexOf(model) >= 0 ? model : 'prefer_quality_optimized';
  }

  // 语气 → formality；用 prefer_* 让不支持的语言自动回退，不会报错
  if (DEEPL_FORMALITY_LANGS.indexOf(lang) >= 0) {
    body.formality = tone === 'business' ? 'prefer_more' : 'prefer_less';
  }

  const resp = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'DeepL-Auth-Key ' + settings.apiKey
    },
    body: JSON.stringify(body)
  });

  const raw = await readText(resp);

  if (!resp.ok) {
    let detail = raw.slice(0, 300);
    try {
      const j = JSON.parse(raw);
      if (j && j.message) detail = String(j.message);
    } catch (e) { /* 保留原文 */ }

    if (resp.status === 401 || resp.status === 403) fail('DEEPL_AUTH', detail);
    if (resp.status === 456) fail('DEEPL_QUOTA', detail);
    if (resp.status === 429) fail('RATE', detail);
    if (resp.status >= 500) fail('SERVER', detail);
    if (resp.status === 400) {
      throw new TranslateError('HTTP', 'DeepL 拒绝了请求（400）：' + detail.slice(0, 80), detail);
    }
    throw new TranslateError('HTTP', `接口返回异常状态（${resp.status}）`, detail);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    fail('BAD_JSON', raw.slice(0, 200));
  }

  const first = data && Array.isArray(data.translations) ? data.translations[0] : null;
  if (!first) fail('BAD_RESP', JSON.stringify(data).slice(0, 200));

  const out = stripWrappingQuotes(typeof first.text === 'string' ? first.text : '');
  if (!out) fail('EMPTY');
  return out;
}

/** 查询本月字符用量：GET /v2/usage → { character_count, character_limit } */
async function handleDeeplUsage(msg) {
  const s = await getSettings();
  if (msg && typeof msg.apiKey === 'string') s.apiKey = msg.apiKey.trim();
  if (msg && typeof msg.apiBase === 'string' && msg.apiBase.trim()) s.apiBase = msg.apiBase.trim();

  if (!s.apiKey) return { ok: false, code: 'NO_API_KEY', error: ERR_MSG.NO_API_KEY };

  const endpoint = deeplBase(s) + '/v2/usage';
  let resp, raw;
  try {
    resp = await fetchWithTimeout(endpoint, {
      method: 'GET',
      headers: { Authorization: 'DeepL-Auth-Key ' + s.apiKey }
    }, 20000);
    raw = await readText(resp);
  } catch (err) {
    if (err instanceof TranslateError) {
      return { ok: false, code: err.code, error: err.message, detail: err.detail };
    }
    return { ok: false, code: 'UNKNOWN', error: '查询失败：' + ((err && err.message) || err) };
  }

  if (!resp.ok) {
    let detail = raw.slice(0, 200);
    try {
      const j = JSON.parse(raw);
      if (j && j.message) detail = String(j.message);
    } catch (e) { /* 保留原文 */ }
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, code: 'DEEPL_AUTH', error: ERR_MSG.DEEPL_AUTH, detail };
    }
    if (resp.status === 456) {
      return { ok: false, code: 'DEEPL_QUOTA', error: ERR_MSG.DEEPL_QUOTA, detail };
    }
    if (resp.status === 429) return { ok: false, code: 'RATE', error: ERR_MSG.RATE, detail };
    if (resp.status >= 500) return { ok: false, code: 'SERVER', error: ERR_MSG.SERVER, detail };
    return { ok: false, code: 'HTTP', error: `接口返回异常状态（${resp.status}）`, detail };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, code: 'BAD_JSON', error: ERR_MSG.BAD_JSON, detail: raw.slice(0, 160) };
  }
  if (!data || typeof data.character_count !== 'number') {
    return { ok: false, code: 'BAD_RESP', error: ERR_MSG.BAD_RESP, detail: raw.slice(0, 160) };
  }

  const used = Number(data.character_count) || 0;
  const limit = Number(data.character_limit) || 0;
  return {
    ok: true,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    percent: limit > 0 ? Math.round((used / limit) * 1000) / 10 : 0,
    free: /:fx\s*$/i.test(s.apiKey),
    endpoint
  };
}

/* ------------------------------ 统一入口 ------------------------------ */
async function callTranslateAPI(settings, text, target, tone) {
  if (settings.provider === 'deepl') {
    return callDeepl(settings, text, target, tone);
  }
  // 百度：填了 Secret Key 就走旧版 AK/SK 通道，否则走千帆 v2（OpenAI 兼容）
  if (settings.provider === 'baidu' && settings.secretKey) {
    return callBaiduLegacy(settings, text, target, tone, false);
  }
  return callOpenAICompatible(settings, text, target, tone);
}

/* ------------------------------ 许可证 ------------------------------ */
/** 任何异常都按免费版处理（宁可少给，不要误放） */
async function licenseGuardSafe() {
  try {
    return await LIC.guard();
  } catch (e) {
    return { tier: 'free', pro: false, reason: 'INTERNAL', seq: '' };
  }
}

/** 启动 / 安装时把状态快照与 UI 镜像写一次（校验点 ①） */
async function refreshLicense() {
  try {
    const st = await licenseGuardSafe();
    await LIC.publish(st);
    return st;
  } catch (e) {
    return { tier: 'free', pro: false, reason: 'INTERNAL', seq: '' };
  }
}

chrome.runtime.onStartup.addListener(() => { refreshLicense(); });

/* ------------------------------ 主流程 ------------------------------ */
async function handleTranslate(msg) {
  const text = String(msg.text || '');
  const settings = await getSettings();
  const target = normalizeLang(msg.target || settings.defaultLang);
  const tone = msg.tone === 'business' || msg.tone === 'casual' ? msg.tone : settings.tone;

  if (!text.trim()) return { ok: false, code: 'EMPTY_INPUT', error: '没有可翻译的内容' };
  if (text.length > 5000) return { ok: false, code: 'TOO_LONG', error: ERR_MSG.TOO_LONG };

  /* 校验点 ②：每一次翻译请求之前都重新验签（不复用内存结果），
     法语 / 阿拉伯语的闸门落在这里，改 UI 没用。 */
  const lic = await licenseGuardSafe();
  if (!LIC.langAllowed(target, lic.pro)) {
    return {
      ok: false,
      code: 'LICENSE_REQUIRED',
      error: ERR_MSG.LICENSE_REQUIRED,
      target,
      lic: { tier: lic.tier, seq: lic.seq || '', reason: lic.reason || '' }
    };
  }

  const licTag = LIC.cacheTag(lic);
  const key = cacheKey(settings.provider, text, target, tone, settings.model, licTag);
  const useCache = settings.cacheEnabled !== false && msg.noCache !== true;

  if (useCache) {
    const hit = await cacheGet(key);
    if (hit) {
      return {
        ok: true, text: hit, target, tone, cached: true,
        provider: settings.provider, model: settings.model,
        lic: { tier: lic.tier, seq: lic.seq || '' }
      };
    }
  }

  try {
    const translated = await callTranslateAPI(settings, text, target, tone);
    if (useCache) await cacheSet(key, translated);
    return {
      ok: true,
      text: translated,
      target,
      tone,
      cached: false,
      provider: settings.provider,
      model: settings.model,
      lic: { tier: lic.tier, seq: lic.seq || '' }
    };
  } catch (err) {
    if (err instanceof TranslateError) {
      return { ok: false, code: err.code, error: err.message, detail: err.detail, provider: settings.provider };
    }
    return {
      ok: false,
      code: 'UNKNOWN',
      error: '翻译失败：' + ((err && err.message) || String(err)),
      provider: settings.provider
    };
  }
}

/* ------------------------------ 消息路由 ------------------------------ */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || !msg.type) return;

  if (msg.type === 'TRANSLATE' || msg.type === 'TEST_TRANSLATE') {
    handleTranslate(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, code: 'INTERNAL', error: '后台内部错误：' + ((e && e.message) || e) }));
    return true; // 异步响应
  }

  if (msg.type === 'CLEAR_CACHE') {
    cacheClear()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // 清掉百度 access_token（换 Key 或排查鉴权问题时用）
  if (msg.type === 'RESET_BAIDU_TOKEN') {
    baiduTokenMem = null;
    chrome.storage.local.remove(BAIDU_TOKEN_STORAGE_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'DEEPL_USAGE') {
    handleDeeplUsage(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, code: 'INTERNAL', error: '后台内部错误：' + ((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'GET_SETTINGS') {
    getSettings()
      .then((s) => sendResponse({ ok: true, settings: s }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'GET_PROVIDERS') {
    sendResponse({ ok: true, providers: PROVIDERS });
    return;
  }

  /* ---------------- 许可证 ----------------
     LICENSE_INFO    → 只读状态 + 本机设备短码（popup 首屏 / content 过滤语言）
     LICENSE_VERIFY  → 试算一串码（不写入、不绑定）
     LICENSE_ACTIVATE→ 验签通过后落盘 + 绑定 + 刷新镜像
     LICENSE_CLEAR   → 解除本机激活 */
  if (msg.type === 'LICENSE_INFO') {
    (async () => {
      const st = await licenseGuardSafe();
      await LIC.publish(st);
      const view = await LIC.readView();
      let dev = '';
      try {
        dev = await LIC.deviceCode();
      } catch (e) { dev = ''; }
      sendResponse({
        ok: true,
        pro: !!st.pro,
        tier: st.tier,
        seq: st.seq || '',
        plan: st.plan || '',
        exp: st.exp || '',
        daysLeft: st.daysLeft || 0,
        devices: st.devices || 1,
        reason: st.reason || '',
        reasonText: st.reason ? (LIC.REASON_TEXT[st.reason] || '') : '',
        tamper: !!st.tamper,
        deviceCode: dev,
        view
      });
    })().catch((e) => sendResponse({ ok: false, error: '后台内部错误：' + ((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'LICENSE_VERIFY') {
    (async () => {
      const res = await LIC.verify(String(msg.code || ''));
      sendResponse({
        ok: !res.reason,
        pro: !!res.pro,
        reason: res.reason || '',
        reasonText: res.reason ? (LIC.REASON_TEXT[res.reason] || '') : '',
        seq: res.seq || '',
        plan: res.plan || '',
        exp: res.exp || '',
        daysLeft: res.daysLeft || 0
      });
    })().catch((e) => sendResponse({ ok: false, error: '后台内部错误：' + ((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'LICENSE_ACTIVATE') {
    (async () => {
      const res = await LIC.activate(String(msg.code || ''));
      if (!res.ok) {
        sendResponse({ ok: false, reason: res.reason || '', error: res.error || '激活失败' });
        return;
      }
      const view = await LIC.readView();
      sendResponse({ ok: true, view, state: { tier: res.state.tier, seq: res.state.seq, exp: res.state.exp, daysLeft: res.state.daysLeft } });
    })().catch((e) => sendResponse({ ok: false, error: '后台内部错误：' + ((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'LICENSE_CLEAR') {
    LIC.clear()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  /* ---------------- 自动更新 ----------------
     UPDATE_CHECK  → 查一次（force=true 时忽略缓存）
     UPDATE_SNOOZE → 用户点「本版不再提醒」，记下版本号并清角标 */
  if (msg.type === 'UPDATE_CHECK') {
    checkForUpdate(!!msg.force)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, hasUpdate: false, show: false, error: '检查更新失败：' + ((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'UPDATE_SNOOZE') {
    snoozeUpdate(msg.version)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return;
});

/* ======================= 自动更新检测（v1.9.0） =======================
   扩展是自己解压加载的（unpacked），Chrome 不会替它升级，也不能自己改文件。
   所以这里只做「发现新版本 → 角标 + 弹窗横幅提示 → 引导去 Release 下载」。
   清单放在仓库根目录 update.json，raw 地址可直连，不需要任何服务器。
   ------------------------------------------------------------------- */
const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/Jsons-03/boss-translator/main/update.json';
const UPDATE_FALLBACK_PAGE = 'https://github.com/Jsons-03/boss-translator/releases/latest';
const UPDATE_STATE_KEY = 'updateStateV1';
const UPDATE_SNOOZE_KEY = 'updateSnoozeV1';
const UPDATE_ALARM = 'bossUpdateCheck';
const UPDATE_INTERVAL_MIN = 360;      // 每 6 小时
const UPDATE_FIRST_DELAY_MIN = 0.5;   // 装好后 30 秒先查一次
const UPDATE_REUSE_MS = 30 * 60 * 1000; // 非强制查询，30 分钟内复用上次结果

/** "1.9.0" / "1.9.0-beta.1" → [1,9,0]，解析失败返回 null */
function parseVersion(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较语义化版本：a>b 返回 1，a<b 返回 -1，相等 0 */
function compareVersion(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x[i] > y[i]) return 1;
    if (x[i] < y[i]) return -1;
  }
  return 0;
}

async function readUpdateState() {
  try {
    const data = await chrome.storage.local.get(UPDATE_STATE_KEY);
    return (data && data[UPDATE_STATE_KEY]) || {};
  } catch (e) {
    return {};
  }
}

async function writeUpdateState(patch) {
  try {
    const prev = await readUpdateState();
    await chrome.storage.local.set({ [UPDATE_STATE_KEY]: Object.assign({}, prev, patch) });
  } catch (e) {
    /* 存储失败不影响检测本身 */
  }
}

async function readSnooze() {
  try {
    const data = await chrome.storage.local.get(UPDATE_SNOOZE_KEY);
    return (data && data[UPDATE_SNOOZE_KEY]) || {};
  } catch (e) {
    return {};
  }
}

async function setUpdateBadge(on) {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    await chrome.action.setBadgeText({ text: on ? 'NEW' : '' });
    if (on && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
    }
  } catch (e) {
    /* 角标不可用就算了，横幅仍然有效 */
  }
}

async function scheduleUpdateAlarm() {
  try {
    if (!chrome.alarms) return;
    const existing = await chrome.alarms.get(UPDATE_ALARM);
    if (existing) return;
    await chrome.alarms.create(UPDATE_ALARM, {
      delayInMinutes: UPDATE_FIRST_DELAY_MIN,
      periodInMinutes: UPDATE_INTERVAL_MIN
    });
  } catch (e) {
    /* 闹钟创建失败时，用户打开弹窗仍会触发一次检测 */
  }
}

/**
 * 查版本。force=true 时忽略 30 分钟缓存与 ETag，直接重新拉取。
 * 任何网络问题都返回 ok:false，绝不抛给调用方，也不阻塞翻译。
 */
async function checkForUpdate(force) {
  const current = chrome.runtime.getManifest().version;
  const state = await readUpdateState();
  const now = Date.now();

  const build = async (remote, extra) => {
    const snooze = await readSnooze();
    const latest = (remote && remote.version) || '';
    const hasUpdate = !!latest && compareVersion(latest, current) > 0;
    const required = !!(remote && remote.minVersion && compareVersion(current, remote.minVersion) < 0);
    const snoozed = !!(hasUpdate && snooze && snooze.version === latest);
    await setUpdateBadge(hasUpdate && !snoozed);
    return Object.assign({
      ok: true,
      current,
      latest,
      hasUpdate,
      required,
      snoozed,
      show: hasUpdate && !snoozed,
      date: (remote && remote.date) || '',
      notes: (remote && remote.notes) || '',
      sha256: (remote && remote.sha256) || '',
      minVersion: (remote && remote.minVersion) || '',
      downloadUrl: (remote && remote.downloadUrl) || UPDATE_FALLBACK_PAGE,
      pageUrl: (remote && remote.pageUrl) || UPDATE_FALLBACK_PAGE
    }, extra || {});
  };

  // 非强制 + 刚查过 → 直接复用上次结论（弹窗每次打开都查也能省流量）
  if (!force && state.remote && state.checkedAt && now - state.checkedAt < UPDATE_REUSE_MS) {
    return build(state.remote, { cached: true, checkedAt: state.checkedAt });
  }

  let remote = null;
  let etag = state.etag || '';
  try {
    const headers = { 'Cache-Control': 'no-cache' };
    if (!force && etag) headers['If-None-Match'] = etag;
    const resp = await fetchWithTimeout(UPDATE_MANIFEST_URL, { cache: 'no-store', headers }, 12000);
    if (resp.status === 304 && state.remote) {
      remote = state.remote;
    } else if (resp.ok) {
      remote = await resp.json();
      etag = resp.headers.get('etag') || etag;
    } else {
      throw new Error('清单返回 HTTP ' + resp.status);
    }
  } catch (e) {
    // 网络失败：沿用上次成功读到的清单，保证离线时也能提示
    if (state.remote) return build(state.remote, { cached: true, stale: true, warn: (e && e.message) || '网络异常' });
    return {
      ok: false,
      current,
      hasUpdate: false,
      show: false,
      error: (e && e.message) || '检查更新失败'
    };
  }

  const checkedAt = Date.now();
  await writeUpdateState({ remote, etag, checkedAt });
  return build(remote, { checkedAt });
}

async function snoozeUpdate(version) {
  const v = String(version || '').trim();
  if (!v) return { ok: false };
  try {
    await chrome.storage.local.set({ [UPDATE_SNOOZE_KEY]: { version: v, at: Date.now() } });
  } catch (e) {
    return { ok: false };
  }
  await setUpdateBadge(false);
  return { ok: true };
}

try {
  if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (!alarm || alarm.name !== UPDATE_ALARM) return;
      checkForUpdate(false).catch(() => {});
    });
  }
} catch (e) { /* 测试环境没有 alarms */ }

try {
  if (chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      scheduleUpdateAlarm();
      checkForUpdate(false).catch(() => {});
    });
  }
} catch (e) { /* 忽略 */ }

scheduleUpdateAlarm().catch(() => {});
