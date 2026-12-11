/* ============================ popup.js (v1.8.0) ============================ */
'use strict';

const DEFAULTS = {
  provider: 'deepseek',
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  secretKey: '',
  model: 'deepseek-chat',
  defaultLang: 'en',
  enabledLangs: ['en', 'es', 'fr', 'ar'],
  tone: 'casual',
  spaceEnabled: true,
  suffixEnabled: false,
  hotkeyEnabled: true,
  hotkey: 'alt+t',
  langHotkeyEnabled: true,
  langHotkey: 'alt+l',
  cacheEnabled: true
};

/* 与 content.js / background.js 的语言表保持一致 */
const LANG_KEYS = ['en', 'es', 'fr', 'ar'];
const LANG_NAMES = { en: '英语', es: '西班牙语', fr: '法语', ar: '阿拉伯语' };

/* 与 background.js 的 PROVIDERS 保持一致 */
const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    base: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyLabel: 'API Key',
    keyPlaceholder: 'sk-...（DeepSeek 开放平台创建）',
    hint: 'DeepSeek 官方接口，OpenAI 兼容。deepseek-chat 更快，deepseek-reasoner 会多思考几秒。'
  },
  deepl: {
    label: 'DeepL',
    base: 'https://api-free.deepl.com',
    model: 'prefer_quality_optimized',
    models: ['prefer_quality_optimized', 'quality_optimized', 'latency_optimized', 'classic'],
    keyLabel: 'DeepL API Key',
    keyPlaceholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx（免费版以 :fx 结尾）',
    hint: 'DeepL 官方接口。免费版 Key 以「:fx」结尾、走 api-free.deepl.com；Pro Key 走 api.deepl.com，地址填错会自动纠正。Model 选 prefer_quality_optimized 用新一代模型（不支持时自动回退）；填 classic 则不指定模型。语气会映射成 formality（西/法生效）。'
  },
  baidu: {
    label: '百度千帆 ERNIE',
    base: 'https://qianfan.baidubce.com/v2',
    model: 'ernie-4.5-turbo-128k',
    models: ['ernie-4.5-turbo-128k', 'ernie-4.5-8k-preview', 'ernie-4.0-turbo-8k', 'ernie-speed-128k', 'ernie-4.0-8k'],
    keyLabel: 'API Key',
    keyPlaceholder: 'bce-v3/ALTAK-... 或旧版 API Key',
    hint: '只填 API Key → 走千帆 v2（OpenAI 兼容，推荐）。若使用旧版「API Key + Secret Key」，把 Secret Key 也填上，会自动切到 aip.baidubce.com 通道。'
  },
  openai: {
    label: 'OpenAI',
    base: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    keyLabel: 'API Key',
    keyPlaceholder: 'sk-...',
    hint: 'OpenAI 官方接口。若网络无法直连，请切换到 DeepSeek 或自定义网关。'
  },
  custom: {
    label: '自定义 OpenAI 兼容',
    base: '',
    model: '',
    models: [],
    keyLabel: 'API Key',
    keyPlaceholder: '任意网关的 Key',
    hint: '任何 OpenAI 兼容服务（OneAPI / 通义 / 自建网关）。Base URL 填到 /v1 这一级即可，扩展会自动补 /chat/completions。'
  }
};

const $ = (id) => document.getElementById(id);

const el = {
  licBadge: $('licBadge'),
  licLine: $('licLine'),
  licInput: $('licInput'),
  licPaste: $('licPaste'),
  licActivateBtn: $('licActivateBtn'),
  licClearBtn: $('licClearBtn'),
  licResult: $('licResult'),
  devCode: $('devCode'),
  langSeg: $('langSeg'),
  toneSeg: $('toneSeg'),
  providerGrid: $('providerGrid'),
  apiBase: $('apiBase'),
  apiKey: $('apiKey'),
  keyLabel: $('keyLabel'),
  toggleKey: $('toggleKey'),
  secretField: $('secretField'),
  secretKey: $('secretKey'),
  toggleSecret: $('toggleSecret'),
  model: $('model'),
  modelList: $('modelList'),
  providerHint: $('providerHint'),
  testBtn: $('testBtn'),
  testResult: $('testResult'),
  usageBtn: $('usageBtn'),
  usageResult: $('usageResult'),
  resetTokenBtn: $('resetTokenBtn'),
  spaceEnabled: $('spaceEnabled'),
  suffixEnabled: $('suffixEnabled'),
  hotkeyEnabled: $('hotkeyEnabled'),
  hotkey: $('hotkey'),
  langHotkeyEnabled: $('langHotkeyEnabled'),
  langHotkey: $('langHotkey'),
  langChips: $('langChips'),
  cacheEnabled: $('cacheEnabled'),
  clearCacheBtn: $('clearCacheBtn'),
  cacheResult: $('cacheResult'),
  diagBtn: $('diagBtn'),
  diagResult: $('diagResult'),
  saveBtn: $('saveBtn'),
  saveStatus: $('saveStatus'),

  // v1.9.0 自动更新
  updatePill: $('updatePill'),
  updatePop: $('updatePop'),
  updateTitle: $('updateTitle'),
  updateSub: $('updateSub'),
  updateNotes: $('updateNotes'),
  updateClose: $('updateClose'),
  updateGo: $('updateGo'),
  updateCheckNow: $('updateCheckNow'),
  updateSnooze: $('updateSnooze')
};

let updateInfo = null;   // 最近一次查到的版本信息

let state = {
  defaultLang: 'en',
  tone: 'casual',
  provider: 'deepseek',
  lic: { pro: false, tier: 'free', seq: '', exp: '', daysLeft: 0, reason: '', deviceCode: '' }
};
let statusTimer = null;

/* 免费 / Pro 语言划分，与 license.js、background.js 保持一致 */
const LIC_FREE_LANGS = ['en', 'es'];
const LIC_PRO_LANGS = ['fr', 'ar'];

/** 统一的背景通信（回调 → Promise，带超时） */
function sendBg(msg, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ ok: false, error: '后台响应超时' });
    }, timeoutMs || 6000);

    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const lastErr = chrome.runtime.lastError;
        if (lastErr) resolve({ ok: false, error: '后台无响应：' + lastErr.message });
        else resolve(res || { ok: false, error: '后台无响应' });
      });
    } catch (e) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, error: '无法连接后台：' + ((e && e.message) || e) });
    }
  });
}

/* ------------------------------ 授权 ------------------------------ */
function renderLicense() {
  const lic = state.lic || {};
  if (el.licBadge) {
    el.licBadge.classList.remove('pro', 'warn');
    if (lic.tamper) {
      el.licBadge.textContent = '校验异常';
      el.licBadge.classList.add('warn');
    } else if (lic.pro) {
      el.licBadge.textContent = lic.tier === 'trial' ? '试用版' : 'Pro';
      el.licBadge.classList.add('pro');
    } else {
      el.licBadge.textContent = '免费版';
    }
  }

  if (el.licLine) {
    if (lic.pro) {
      const exp = lic.exp
        ? `到期 <b>${lic.exp}</b>（剩 ${lic.daysLeft} 天）`
        : '<b>永久有效</b>';
      el.licLine.innerHTML = `已激活 ${exp}${lic.seq ? `　·　序列 <b>${lic.seq}</b>` : ''}` +
        `　·　可激活 ${lic.devices || 1} 台设备`;
    } else {
      const why = lic.tamper
        ? '激活码校验异常（内容可能被改过）'
        : (lic.reason && lic.reason !== 'EMPTY' ? (lic.reasonText || lic.reason) : '尚未激活');
      el.licLine.innerHTML = `免费版：<b>英语 / 西班牙语</b>不限次　·　法语、阿拉伯语需激活码。` +
        `<br><span class="lic-why">${why}</span>`;
    }
  }

  if (el.devCode) el.devCode.textContent = lic.deviceCode || '—';
  if (el.licClearBtn) el.licClearBtn.hidden = !lic.pro;

  // Pro 语言上锁视觉
  const locked = !lic.pro;
  document.querySelectorAll('[data-pro="1"]').forEach((node) => {
    node.classList.toggle('locked', locked);
    if (node.tagName === 'BUTTON') node.setAttribute('aria-disabled', locked ? 'true' : 'false');
    const box = node.querySelector ? node.querySelector('input[type="checkbox"]') : null;
    if (box) box.disabled = locked;
  });
}

/** 没激活时把默认语言与启用列表收回到免费语言，避免空格触发直接被闸门拦下 */
function clampLangsToLicense() {
  const pro = !!(state.lic && state.lic.pro);
  if (!pro) {
    if (LIC_PRO_LANGS.indexOf(state.defaultLang) >= 0) state.defaultLang = 'en';
    if (el.langChips) {
      el.langChips.querySelectorAll('input[type="checkbox"]').forEach((box) => {
        if (LIC_PRO_LANGS.indexOf(box.value) >= 0) box.checked = false;
      });
      if (!readEnabledLangs().length) {
        const en = el.langChips.querySelector('input[value="en"]');
        if (en) en.checked = true;
      }
    }
  }
  setSeg(el.langSeg, state.defaultLang);
  renderLicense();
}

async function loadLicense() {
  const res = await sendBg({ type: 'LICENSE_INFO' });
  if (res && res.ok) {
    state.lic = {
      pro: !!res.pro,
      tier: res.tier || 'free',
      seq: res.seq || '',
      plan: res.plan || '',
      exp: res.exp || '',
      daysLeft: res.daysLeft || 0,
      devices: res.devices || 1,
      reason: res.reason || '',
      reasonText: res.reasonText || '',
      tamper: !!res.tamper,
      deviceCode: res.deviceCode || ''
    };
  }
  renderLicense();
}

async function onActivate() {
  const code = String(el.licInput.value || '').trim();
  if (!code) {
    setResult(el.licResult, '请先粘贴激活码', 'err');
    return;
  }

  el.licActivateBtn.disabled = true;
  setResult(el.licResult, '校验中…', '');

  const res = await sendBg({ type: 'LICENSE_ACTIVATE', code }, 10000);
  el.licActivateBtn.disabled = false;

  if (res && res.ok) {
    setResult(el.licResult, '✓ 激活成功，法语 / 阿拉伯语已解锁', 'ok');
    el.licInput.value = '';
    await loadLicense();
    clampLangsToLicense();
    showStatus('已激活', false);
    return;
  }

  setResult(el.licResult, '✕ ' + ((res && (res.error || res.reason)) || '激活失败'), 'err');
}

async function onClearLicense() {
  const res = await sendBg({ type: 'LICENSE_CLEAR' }, 8000);
  if (res && res.ok) {
    setResult(el.licResult, '已解除本机激活，回到免费版', 'ok');
    await loadLicense();
    clampLangsToLicense();
  } else {
    setResult(el.licResult, '✕ 解除失败', 'err');
  }
}

function onPasteLicense() {
  const target = el.licInput;
  const finish = (text) => {
    if (text) {
      target.value = String(text).trim();
      setResult(el.licResult, '', '');
    } else {
      setResult(el.licResult, '剪贴板是空的，请手动粘贴', 'err');
    }
    target.focus();
  };

  try {
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(finish).catch(() => finish(''));
      return;
    }
  } catch (e) { /* 落到 focus 提示 */ }
  target.focus();
  setResult(el.licResult, '请按 Ctrl+V 粘贴', '');
}

/* ------------------------------ 语言多选 ------------------------------ */
function readEnabledLangs() {
  const out = [];
  if (!el.langChips) return out;
  el.langChips.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    if (box.checked && LANG_KEYS.indexOf(box.value) >= 0) out.push(box.value);
  });
  return LANG_KEYS.filter((c) => out.indexOf(c) >= 0);   // 固定顺序，循环才可预期
}

function writeEnabledLangs(list) {
  const set = LANG_KEYS.filter((c) => (Array.isArray(list) ? list : []).indexOf(c) >= 0);
  if (!el.langChips) return;
  el.langChips.querySelectorAll('input[type="checkbox"]').forEach((box) => {
    box.checked = set.indexOf(box.value) >= 0;
  });
}

function toggleChip(input) {
  const boxes = Array.from(el.langChips.querySelectorAll('input[type="checkbox"]'));
  if (boxes.filter((b) => b.checked).length === 0) {
    input.checked = true;   // 不允许全清空
    showStatus('至少保留一种语言', true);
  }
}

/* ------------------------------ 工具 ------------------------------ */
function setSeg(container, value) {
  container.querySelectorAll('.seg-btn').forEach((btn) => {
    const on = btn.dataset.value === value;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function bindSeg(container, key) {
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    if (btn.classList.contains('locked')) {
      showStatus('法语 / 阿拉伯语需要激活码，先在上方「授权」里激活', true);
      return;
    }
    state[key] = btn.dataset.value;
    setSeg(container, state[key]);
  });
}

function showStatus(text, isError) {
  el.saveStatus.textContent = text;
  el.saveStatus.classList.add('show');
  el.saveStatus.classList.toggle('err', !!isError);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => el.saveStatus.classList.remove('show'), 2800);
}

function setResult(node, text, kind) {
  node.textContent = text || '';
  node.classList.remove('ok', 'err');
  if (kind) node.classList.add(kind);
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function originPattern(base) {
  try {
    const raw = String(base || '').trim();
    if (!raw) return '';
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!/^https?:$/.test(u.protocol)) return '';
    return `${u.protocol}//${u.host}/*`;
  } catch (e) {
    return '';
  }
}

/** 当前配置真正需要访问的域名（百度旧版还要额外授权 aip.baidubce.com） */
function neededOrigins(s) {
  const list = [];
  const base = originPattern(s.apiBase);
  if (base) list.push(base);
  if (s.provider === 'baidu' && s.secretKey) list.push('https://aip.baidubce.com/*');
  return Array.from(new Set(list));
}

/** 必须在用户点击手势内首个 await 调用，否则 Chrome 会拒绝弹窗 */
function requestPermissions(origins) {
  if (!origins || !origins.length) return Promise.resolve(false);
  try {
    return new Promise((resolve) => {
      chrome.permissions.request({ origins }, (granted) => {
        void chrome.runtime.lastError;
        resolve(!!granted);
      });
    });
  } catch (e) {
    return Promise.resolve(false);
  }
}

function collect() {
  const pro = !!(state.lic && state.lic.pro);
  const enabled = readEnabledLangs().filter((c) => pro || LIC_FREE_LANGS.indexOf(c) >= 0);
  let defaultLang = LANG_KEYS.indexOf(state.defaultLang) >= 0 ? state.defaultLang : 'en';
  if (!pro && LIC_PRO_LANGS.indexOf(defaultLang) >= 0) defaultLang = 'en';
  // 默认语言必须出现在启用列表里，否则空格触发会翻成菜单里没有的语言
  if (enabled.indexOf(defaultLang) < 0 && (pro || LIC_FREE_LANGS.indexOf(defaultLang) >= 0)) {
    enabled.push(defaultLang);
  }
  if (!enabled.length) enabled.push('en');
  enabled.sort((a, b) => LANG_KEYS.indexOf(a) - LANG_KEYS.indexOf(b));

  return {
    provider: state.provider,
    apiBase: normalizeBase(el.apiBase.value),
    apiKey: el.apiKey.value.trim(),
    secretKey: el.secretKey.value.trim(),
    model: el.model.value.trim(),
    defaultLang,
    enabledLangs: enabled,
    tone: state.tone,
    spaceEnabled: !!el.spaceEnabled.checked,
    suffixEnabled: !!el.suffixEnabled.checked,
    hotkeyEnabled: !!el.hotkeyEnabled.checked,
    hotkey: el.hotkey.value,
    langHotkeyEnabled: !!el.langHotkeyEnabled.checked,
    langHotkey: el.langHotkey.value,
    cacheEnabled: !!el.cacheEnabled.checked
  };
}

function validate(s) {
  if (!s.apiBase) return '请填写 Base URL';
  if (!/^https?:\/\//i.test(s.apiBase)) return 'Base URL 需以 http(s):// 开头';
  try {
    const u = new URL(s.apiBase);
    if (u.protocol === 'http:' && /(^|\.)openai\.com$/i.test(u.hostname)) {
      return 'OpenAI 官方接口必须是 https';
    }
  } catch (e) {
    return 'Base URL 格式不正确';
  }
  if (!s.model) return '请填写 Model Name';
  if (s.provider === 'baidu' && s.secretKey && !s.apiKey) return '百度旧版模式需要同时填写 API Key';
  if (!s.spaceEnabled && !s.suffixEnabled && !s.hotkeyEnabled) return '至少保留一种触发方式';
  if (!s.enabledLangs || !s.enabledLangs.length) return '至少启用一种语言';
  return '';
}

/* ------------------------------ 服务商切换 ------------------------------ */
function renderProvider(provider, keepValues) {
  state.provider = provider;
  const p = PROVIDERS[provider] || PROVIDERS.custom;

  el.providerGrid.querySelectorAll('.prov-btn').forEach((btn) => {
    const on = btn.dataset.value === provider;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  if (!keepValues) {
    if (p.base) el.apiBase.value = p.base;
    if (p.model) el.model.value = p.model;
  }
  el.apiBase.placeholder = p.base || 'https://your-gateway.com/v1';
  el.model.placeholder = p.model || 'model-name';

  el.keyLabel.textContent = p.keyLabel;
  el.apiKey.placeholder = p.keyPlaceholder;
  el.providerHint.textContent = p.hint;

  // 只有百度需要 Secret Key；其余厂商隐藏并清空，避免误走旧通道
  const needSecret = provider === 'baidu';
  el.secretField.hidden = !needSecret;
  el.resetTokenBtn.hidden = !needSecret;
  // 字符额度查询是 DeepL 专属（/v2/usage）
  if (el.usageBtn) el.usageBtn.hidden = provider !== 'deepl';
  if (el.usageResult && provider !== 'deepl') setResult(el.usageResult, '', '');
  if (!needSecret) {
    el.secretKey.value = '';
    el.secretKey.type = 'password';
    el.toggleSecret.textContent = '显示';
  }

  // 模型候选
  el.modelList.innerHTML = '';
  (p.models || []).forEach((m) => {
    const opt = document.createElement('option');
    opt.value = m;
    el.modelList.appendChild(opt);
  });
}

/* ------------------------------ 初始化 ------------------------------ */
function apply(s) {
  state.defaultLang = LANG_KEYS.indexOf(s.defaultLang) >= 0 ? s.defaultLang : 'en';
  state.tone = s.tone === 'business' ? 'business' : 'casual';
  setSeg(el.langSeg, state.defaultLang);
  setSeg(el.toneSeg, state.tone);
  writeEnabledLangs(s.enabledLangs);

  const provider = PROVIDERS[s.provider] ? s.provider : 'deepseek';
  renderProvider(provider, true);

  el.apiBase.value = s.apiBase || PROVIDERS[provider].base || '';
  el.apiKey.value = s.apiKey || '';
  el.secretKey.value = s.secretKey || '';
  el.model.value = s.model || PROVIDERS[provider].model || '';

  el.spaceEnabled.checked = s.spaceEnabled !== false;
  el.suffixEnabled.checked = s.suffixEnabled === true;   // 默认关闭
  el.hotkeyEnabled.checked = s.hotkeyEnabled !== false;
  el.hotkey.value = s.hotkey || DEFAULTS.hotkey;
  if (!Array.from(el.hotkey.options).some((o) => o.value === el.hotkey.value)) {
    const opt = document.createElement('option');
    opt.value = s.hotkey;
    opt.textContent = s.hotkey.replace(/\+/g, ' + ').toUpperCase();
    el.hotkey.appendChild(opt);
    el.hotkey.value = s.hotkey;
  }
  el.langHotkeyEnabled.checked = s.langHotkeyEnabled !== false;
  el.langHotkey.value = s.langHotkey || DEFAULTS.langHotkey;
  if (!Array.from(el.langHotkey.options).some((o) => o.value === el.langHotkey.value)) {
    const opt = document.createElement('option');
    opt.value = s.langHotkey;
    opt.textContent = s.langHotkey.replace(/\+/g, ' + ').toUpperCase();
    el.langHotkey.appendChild(opt);
    el.langHotkey.value = s.langHotkey;
  }
  el.cacheEnabled.checked = s.cacheEnabled !== false;
}

/* ------------------------------ 标签页 ------------------------------ */
const TAB_NAMES = ['trans', 'trigger', 'api', 'lic'];

function activateTab(name, persist) {
  if (TAB_NAMES.indexOf(name) < 0) name = 'trans';
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.panel === name);
  });
  if (!persist) return;
  try {
    chrome.storage.local.set({ popupTab: name });
  } catch (e) { /* 没有 local 权限就只影响本次展示，忽略 */ }
}

function bindTabs() {
  const bar = document.getElementById('tabs');
  if (!bar) return;
  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (!btn) return;
    activateTab(btn.dataset.tab, true);
  });
}

async function restoreTab() {
  try {
    const saved = await chrome.storage.local.get({ popupTab: '' });
    const name = saved && saved.popupTab;
    if (name && TAB_NAMES.indexOf(name) >= 0) activateTab(name, false);
  } catch (e) { /* 首次打开或测试环境没有 storage.local，默认「翻译」 */ }
}

/* ------------------------------ 自动更新提示 ------------------------------ */
function fillUpdatePop(info) {
  if (!el.updatePop || !info) return;
  if (el.updateTitle) el.updateTitle.textContent = info.required
    ? '此版本已过期，请务必更新 v' + info.latest
    : '发现新版本 v' + info.latest;
  if (el.updateSub) {
    el.updateSub.textContent = '当前 v' + info.current + (info.date ? ' · 新版本发布于 ' + info.date : '');
  }
  if (el.updateNotes) {
    const notes = String(info.notes || '').trim();
    el.updateNotes.textContent = notes || '本次更新包含功能改进与问题修复。';
    el.updateNotes.hidden = false;
  }
}

async function loadUpdate(force) {
  if (!el.updatePill) return;
  let info = null;
  try {
    info = await chrome.runtime.sendMessage({ type: 'UPDATE_CHECK', force: !!force });
  } catch (e) {
    return; // 查询失败就当没有更新，绝不打扰用户
  }
  if (!info || !info.ok) return;
  updateInfo = info;
  if (info.show) {
    el.updatePill.hidden = false;
    el.updatePill.title = '发现新版本 v' + info.latest + '，点击查看';
    fillUpdatePop(info);
  } else {
    el.updatePill.hidden = true;
    if (el.updatePop) el.updatePop.hidden = true;
  }
}

function bindUpdate() {
  if (el.updatePill) {
    el.updatePill.addEventListener('click', () => {
      if (!el.updatePop) return;
      if (el.updatePop.hidden) {
        if (updateInfo) fillUpdatePop(updateInfo);
        el.updatePop.hidden = false;
      } else {
        el.updatePop.hidden = true;
      }
    });
  }
  if (el.updateClose) {
    el.updateClose.addEventListener('click', () => { el.updatePop.hidden = true; });
  }
  if (el.updateGo) {
    el.updateGo.addEventListener('click', async () => {
      const url = (updateInfo && (updateInfo.downloadUrl || updateInfo.pageUrl)) || 'https://github.com/Jsons-03/boss-translator/releases/latest';
      try {
        await chrome.tabs.create({ url });
      } catch (e) {
        el.updateGo.textContent = '请手动访问 ' + url;
      }
      el.updatePop.hidden = true;
    });
  }
  if (el.updateCheckNow) {
    el.updateCheckNow.addEventListener('click', async () => {
      el.updateCheckNow.disabled = true;
      el.updateCheckNow.textContent = '检查中…';
      await loadUpdate(true);
      el.updateCheckNow.disabled = false;
      el.updateCheckNow.textContent = '立即检查';
      if (updateInfo && !updateInfo.hasUpdate) {
        el.updateCheckNow.textContent = '已是最新 v' + updateInfo.current;
        setTimeout(() => { el.updateCheckNow.textContent = '立即检查'; }, 2000);
      }
    });
  }
  if (el.updateSnooze) {
    el.updateSnooze.addEventListener('click', async () => {
      const version = (updateInfo && updateInfo.latest) || '';
      try {
        await chrome.runtime.sendMessage({ type: 'UPDATE_SNOOZE', version });
      } catch (e) { /* 记不住也不影响本次隐藏 */ }
      el.updatePop.hidden = true;
      el.updatePill.hidden = true;
    });
  }
}

async function init() {
  bindTabs();
  bindUpdate();
  bindSeg(el.langSeg, 'defaultLang');
  bindSeg(el.toneSeg, 'tone');

  if (el.licActivateBtn) el.licActivateBtn.addEventListener('click', onActivate);
  if (el.licClearBtn) el.licClearBtn.addEventListener('click', onClearLicense);
  if (el.licPaste) el.licPaste.addEventListener('click', onPasteLicense);
  if (el.licInput) {
    el.licInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onActivate();
      }
    });
  }

  if (el.langChips) {
    el.langChips.addEventListener('change', (e) => {
      const box = e.target.closest('input[type="checkbox"]');
      if (!box) return;
      // 取消勾选最后一项时自动勾回去
      if (!box.checked) {
        const boxes = Array.from(el.langChips.querySelectorAll('input[type="checkbox"]'));
        if (!boxes.some((b) => b.checked)) toggleChip(box);
      }
    });
  }

  el.providerGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('.prov-btn');
    if (!btn) return;
    if (btn.dataset.value === state.provider) return;
    renderProvider(btn.dataset.value, false);
    setResult(el.testResult, '', '');
  });

  el.toggleKey.addEventListener('click', () => {
    const isPwd = el.apiKey.type === 'password';
    el.apiKey.type = isPwd ? 'text' : 'password';
    el.toggleKey.textContent = isPwd ? '隐藏' : '显示';
  });

  el.toggleSecret.addEventListener('click', () => {
    const isPwd = el.secretKey.type === 'password';
    el.secretKey.type = isPwd ? 'text' : 'password';
    el.toggleSecret.textContent = isPwd ? '隐藏' : '显示';
  });

  el.saveBtn.addEventListener('click', onSave);
  el.testBtn.addEventListener('click', onTest);
  if (el.usageBtn) el.usageBtn.addEventListener('click', onUsage);
  el.clearCacheBtn.addEventListener('click', onClearCache);
  el.resetTokenBtn.addEventListener('click', onResetToken);
  el.diagBtn.addEventListener('click', onDiagnose);

  let stored = {};
  try {
    stored = await chrome.storage.sync.get(DEFAULTS);
  } catch (e) {
    stored = {};
  }

  // 先拿授权状态，再渲染表单，避免未激活时把 fr/ar 当成可选语言
  await loadLicense();
  apply(Object.assign({}, DEFAULTS, stored || {}));
  clampLangsToLicense();
  await restoreTab();
  // 首屏渲染完再查更新，避免拖慢打开速度
  loadUpdate();
}

/* ------------------------------ 保存 ------------------------------ */
async function onSave() {
  const s = collect();
  const err = validate(s);
  if (err) {
    showStatus(err, true);
    return;
  }

  // 首个 await 必须是权限申请，保留用户手势
  const granted = await requestPermissions(neededOrigins(s));

  try {
    await chrome.storage.sync.set(s);
  } catch (e) {
    showStatus('保存失败：' + ((e && e.message) || e), true);
    return;
  }

  if (granted) showStatus('已保存', false);
  else showStatus('已保存，但接口域名未授权，翻译可能失败', true);
}

/* ------------------------------ 测试 ------------------------------ */
function sendTest(s) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ ok: false, error: '请求超时（50s）' });
    }, 50000);

    try {
      chrome.runtime.sendMessage(
        { type: 'TEST_TRANSLATE', text: '今天天气不错', target: s.defaultLang, tone: s.tone, noCache: true },
        (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const lastErr = chrome.runtime.lastError;
          if (lastErr) resolve({ ok: false, error: '后台无响应：' + lastErr.message });
          else resolve(res || { ok: false, error: '后台无响应' });
        }
      );
    } catch (e) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, error: '无法连接后台：' + ((e && e.message) || e) });
    }
  });
}

async function onTest() {
  const s = collect();
  const err = validate(s);
  if (err) {
    setResult(el.testResult, err, 'err');
    return;
  }

  const granted = await requestPermissions(neededOrigins(s));

  try {
    await chrome.storage.sync.set(s);
  } catch (e) { /* 继续尝试 */ }

  if (s.provider === 'baidu' && s.secretKey) {
    // Key 可能变了，先清掉旧的 access_token，避免拿旧 token 报 110
    try {
      chrome.runtime.sendMessage({ type: 'RESET_BAIDU_TOKEN' }, () => void chrome.runtime.lastError);
    } catch (e) { /* 忽略 */ }
  }

  el.testBtn.disabled = true;
  setResult(el.testResult, '测试中…', '');

  const result = await sendTest(s);
  el.testBtn.disabled = false;

  const tag = `${PROVIDERS[s.provider] ? PROVIDERS[s.provider].label : s.provider} / ${s.model}`;

  if (result && result.ok) {
    const note = granted ? '' : '（域名未授权，正式翻译可能失败）';
    setResult(el.testResult, `✓ ${result.text}　—　${tag}${note}`, 'ok');
  } else {
    const msg = (result && (result.error || result.detail)) || '测试失败';
    const detail = result && result.detail && result.detail !== result.error
      ? '　（' + String(result.detail).slice(0, 90) + '）'
      : '';
    setResult(el.testResult, `✕ ${msg}${detail}`, 'err');
  }
}

/* ------------------------------ DeepL 字符额度 ------------------------------ */
function formatNum(n) {
  const v = Number(n);
  if (!isFinite(v)) return '0';
  return v.toLocaleString('en-US');
}

function onUsage() {
  const key = el.apiKey.value.trim();
  const base = normalizeBase(el.apiBase.value);

  if (!key) {
    setResult(el.usageResult, '请先填写 DeepL API Key', 'err');
    return;
  }

  el.usageBtn.disabled = true;
  setResult(el.usageResult, '查询中…', '');

  const done = (text, kind) => {
    el.usageBtn.disabled = false;
    setResult(el.usageResult, text, kind);
  };

  try {
    chrome.runtime.sendMessage(
      { type: 'DEEPL_USAGE', apiKey: key, apiBase: base },
      (res) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          done('查询失败：' + lastErr.message, 'err');
          return;
        }
        if (!res) {
          done('查询失败：后台无响应', 'err');
          return;
        }
        if (!res.ok) {
          const detail = res.detail ? '（' + String(res.detail).slice(0, 70) + '）' : '';
          done('✕ ' + (res.error || '查询失败') + detail, 'err');
          return;
        }
        const plan = res.free ? '免费版' : 'Pro';
        const text = `✓ 本月已用 ${formatNum(res.used)} / ${formatNum(res.limit)} 字符` +
          `（${res.percent}%），剩余 ${formatNum(res.remaining)}　·　${plan}`;
        done(text, res.percent >= 90 ? 'err' : 'ok');
      }
    );
  } catch (e) {
    done('查询失败：' + ((e && e.message) || e), 'err');
  }
}

/* ------------------------------ 清缓存 / 重置 Token ------------------------------ */
function onClearCache() {
  try {
    chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' }, (res) => {
      const lastErr = chrome.runtime.lastError;
      if (lastErr) {
        setResult(el.cacheResult, '清空失败', 'err');
        return;
      }
      const ok = res && res.ok;
      setResult(el.cacheResult, ok ? '已清空' : '清空失败', ok ? 'ok' : 'err');
      setTimeout(() => setResult(el.cacheResult, '', ''), 2200);
    });
  } catch (e) {
    setResult(el.cacheResult, '清空失败', 'err');
  }
}

function onResetToken() {
  try {
    chrome.runtime.sendMessage({ type: 'RESET_BAIDU_TOKEN' }, (res) => {
      const lastErr = chrome.runtime.lastError;
      const ok = !lastErr && res && res.ok;
      setResult(el.testResult, ok ? '已重置百度 access_token，下次翻译会重新申请' : '重置失败', ok ? 'ok' : 'err');
      setTimeout(() => setResult(el.testResult, '', ''), 2600);
    });
  } catch (e) {
    setResult(el.testResult, '重置失败', 'err');
  }
}

/* ------------------------------ 诊断当前输入框 ------------------------------ */
const EDITOR_CN = {
  lexical: 'Lexical（WhatsApp Web / 新版 React 编辑器）',
  prosemirror: 'ProseMirror',
  slate: 'Slate',
  quill: 'Quill',
  plain: '普通富文本框'
};

function adviceFor(d) {
  const c = d.cfg || {};
  if (!c.spaceEnabled && !c.hotkeyEnabled && !c.suffixEnabled) {
    return '三种触发方式都关着，先在「触发方式」里打开一种。';
  }
  if (!c.spaceEnabled) {
    return '空格触发是关的：要么打开它，要么用 ' + (c.hotkey || 'Alt+T') + ' 触发。';
  }
  if (d.ok && d.el && d.el.editor === 'lexical') {
    return 'Lexical 编辑器已改用「模拟粘贴」写入（v1.8.0）。若仍无变化，请刷新该页面让新版脚本生效后重试。';
  }
  if (d.ok && d.el && !d.el.selectionInside) {
    return '光标不在输入框内：先在输入框里点一下，输入中文再按空格。';
  }
  return '若仍无变化，刷新页面后重试；还不行就把这段诊断发我。';
}

function formatDiag(d) {
  const lines = [];
  if (!d.ok) {
    lines.push(d.reason || '没有找到可编辑元素');
  } else {
    const e = d.el;
    lines.push(
      '输入框：<' + e.tag + '>' +
      (e.role ? ' role=' + e.role : '') +
      (e.contentEditable !== null ? ' contenteditable=' + e.contentEditable : '')
    );
    lines.push(
      '编辑器：' + (EDITOR_CN[e.editor] || e.editor) +
      '｜文本 ' + e.textLength + ' 字' +
      '｜焦点' + (e.focused ? '在内' : '不在') +
      '｜选区' + (e.selectionInside ? '在内' : '不在')
    );
    if (e.busy) lines.push('状态：正在翻译中');
    if (e.hasRecord) lines.push('状态：该框已有译文记录（可还原/换语言）');
  }
  const c = d.cfg || {};
  const langNames = (arr) => (Array.isArray(arr) ? arr : []).map((x) => LANG_NAMES[x] || x).join('/');
  lines.push(
    '目标语言：默认 ' + (LANG_NAMES[c.defaultLang] || c.defaultLang) +
    (c.sessionLang ? '，本页临时 ' + (LANG_NAMES[c.sessionLang] || c.sessionLang) : '') +
    '｜已启用 ' + (langNames(c.enabledLangs) || '—')
  );
  lines.push(
    '触发：空格 ' + (c.spaceEnabled ? '开' : '关') +
    ' / 后缀 ' + (c.suffixEnabled ? '开' : '关') +
    ' / 翻译键 ' + (c.hotkeyEnabled ? '开(' + (c.hotkey || '') + ')' : '关') +
    ' / 换语键 ' + (c.langHotkeyEnabled ? '开(' + (c.langHotkey || '') + ')' : '关')
  );
  if (d.lic) {
    lines.push(
      '授权：' + (d.lic.pro ? 'Pro' : '免费版') +
      (d.lic.seq ? '｜序列 ' + d.lic.seq : '') +
      '｜版本 ' + (d.version || '—')
    );
  }
  lines.push('建议：' + adviceFor(d));
  return lines.join('\n');
}

async function onDiagnose() {
  el.diagBtn.disabled = true;
  setResult(el.diagResult, '诊断中…', '');

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      setResult(el.diagResult, '取不到当前标签页，请重试', 'err');
      return;
    }

    let frames = null;
    try {
      frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: false },
        func: () => (typeof window.__ZH_QT_DIAG__ === 'function' ? window.__ZH_QT_DIAG__() : null)
      });
    } catch (e) {
      setResult(el.diagResult,
        '无法在当前页面执行脚本：' + ((e && e.message) || e) +
        '\n（chrome:// 、扩展商店、PDF 阅读器这类页面禁止注入，请在普通网页上试）', 'err');
      return;
    }

    const data = frames && frames[0] ? frames[0].result : null;
    if (!data) {
      setResult(el.diagResult,
        '当前页面没有检测到扩展脚本。\n可能是：① 刚安装/更新后未刷新页面 ② 页面在 iframe 里（聊天框在子框架内）\n先刷新页面再诊断一次。', 'err');
      return;
    }

    setResult(el.diagResult, formatDiag(data), data.ok ? '' : 'err');
  } catch (e) {
    setResult(el.diagResult, '诊断失败：' + ((e && e.message) || e), 'err');
  } finally {
    el.diagBtn.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', init);
