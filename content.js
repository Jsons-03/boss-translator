/* =========================================================================
 * content.js — 页面内的输入监听、IME 状态管理、DOM 安全替换、Shadow DOM 悬浮提示
 * 设计要点：
 *  1) 中文输入法安全：compositionstart / compositionend 期间完全静默
 *  2) input / textarea 走原生 value setter，并派发 input + change（兼容 React / Vue）
 *  3) contenteditable 走 document.execCommand('insertText')，保留原生撤销栈与光标位置
 *  4) 所有网络请求交给 background.js，content 只负责消息通信
 *  5) 5 秒内 Ctrl/Cmd+Z 或点击悬浮提示“还原”可回退
 *  6) 全部 UI 在 Shadow DOM 内，样式与网页完全隔离
 * ========================================================================= */

(() => {
  'use strict';

  // 防止同一页面（含 iframe 多次注入）重复初始化
  if (window.__ZH_QUICK_TRANSLATE__) return;
  window.__ZH_QUICK_TRANSLATE__ = true;

  /* ------------------------------ 常量 ------------------------------ */
  const DEFAULTS = {
    defaultLang: 'en',
    enabledLangs: ['en', 'es', 'fr', 'ar'],
    tone: 'casual',
    spaceEnabled: true,      // 空格触发（主推）
    suffixEnabled: false,    // //en //es //fr //ar 后缀触发
    hotkeyEnabled: true,
    hotkey: 'alt+t',
    langHotkeyEnabled: true, // 语言切换快捷键
    langHotkey: 'alt+l'
  };

  /** 语言表（background.js / popup.js 各有一份，改动需同步） */
  const LANGS = {
    en: { label: '英语', code: 'EN', rtl: false },
    es: { label: '西班牙语', code: 'ES', rtl: false },
    fr: { label: '法语', code: 'FR', rtl: false },
    ar: { label: '阿拉伯语', code: 'AR', rtl: true }
  };
  const LANG_ORDER = ['en', 'es', 'fr', 'ar'];
  const LIC_FREE_LANGS = ['en', 'es'];
  const LIC_PRO_LANGS = ['fr', 'ar'];

  /* 授权状态的只读镜像（由 background 写入 chrome.storage.local）。
     这里只用来决定"菜单里该显示哪些语言"，真正拦截在 background 里。
     UI 侧被改坏也不影响闸门，反之亦然。 */
  let licPro = false;
  let licSeq = '';
  let licTier = 'free';

  const langLabel = (code) => (LANGS[code] && LANGS[code].label) || '英语';
  const langCode = (code) => (LANGS[code] && LANGS[code].code) || 'EN';
  const normLang = (code) => (LANGS[code] ? code : 'en');

  function applyLicView(v) {
    if (!v || typeof v !== 'object') return;
    licPro = !!v.pro;
    licSeq = String(v.seq || '');
    licTier = String(v.tier || 'free');
  }

  function loadLicView() {
    try {
      chrome.storage.local.get('licViewV1', (data) => {
        if (chrome.runtime.lastError) return;
        applyLicView(data && data.licViewV1);
      });
      chrome.storage.local.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.licViewV1) return;
        applyLicView(changes.licViewV1.newValue);
        // 掉回免费版时，把会话里临时选的 fr/ar 作废
        if (!licPro && sessionLang && LIC_PRO_LANGS.indexOf(sessionLang) >= 0) sessionLang = null;
      });
    } catch (e) {
      /* 扩展上下文失效时静默 */
    }
  }

  /** 用户在设置里勾选的语言；未激活时自动剔除法语/阿拉伯语，为空时回落到可用语言 */
  function enabledLangs() {
    const raw = Array.isArray(cfg.enabledLangs) ? cfg.enabledLangs : [];
    let list = LANG_ORDER.filter((c) => raw.indexOf(c) >= 0);
    if (!licPro) list = list.filter((c) => LIC_PRO_LANGS.indexOf(c) < 0);
    if (!list.length) list = licPro ? LANG_ORDER.slice() : LIC_FREE_LANGS.slice();
    return list;
  }

  const UNDO_WINDOW_MS = 5000;      // 还原窗口
  const SUFFIX_DEBOUNCE_MS = 180;   // 后缀检测防抖
  const MESSAGE_TIMEOUT_MS = 32000; // 与后台 45s 超时留余量
  const SUFFIX_RE = /\/\/\s*(en|es|fr|ar)\s*$/i;
  const CN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  const INNER_SPACE_RE = /[\u0020\t\u00a0\u3000]/; // 文本内部已含空格 → 不劫持空格键
  const RTL_CHAR_RE = /[\u0590-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
  const LATIN_CHAR_RE = /[A-Za-z]/g;

  /* ------------------------------ 状态 ------------------------------ */
  const cfg = Object.assign({}, DEFAULTS);

  const composingSet = new WeakSet(); // 正在 IME 组词的输入框
  const busySet = new WeakSet();      // 正在请求的输入框（状态锁）
  const suppressSet = new WeakSet();  // 由我们自身改写触发的 input，需忽略
  const recordMap = new WeakMap();    // el -> { original, translated, target, ts }
  const timerMap = new WeakMap();     // el -> 后缀检测定时器
  const dirMap = new WeakMap();       // el -> 我们设置 dir 前的原值（还原时回滚）
  let activeEl = null;                // 最近聚焦的可编辑元素
  let sessionLang = null;             // 本页内用快捷键临时指定的目标语言

  /** 当前该用的目标语言：会话内临时选择优先，其次设置里的默认值；未激活时回落英语 */
  function currentLang() {
    const lang = normLang(sessionLang || cfg.defaultLang);
    if (!licPro && LIC_PRO_LANGS.indexOf(lang) >= 0) return 'en';
    return lang;
  }

  /* ------------------------------ 配置同步 ------------------------------ */
  function loadConfig() {
    try {
      chrome.storage.sync.get(DEFAULTS, (items) => {
        if (chrome.runtime.lastError) return;
        Object.assign(cfg, items || {});
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync') return;
        for (const k of Object.keys(DEFAULTS)) {
          if (changes[k]) cfg[k] = changes[k].newValue;
        }
        // 设置里改了默认语言 → 作废本页的临时选择，让新设置立刻生效
        if (changes.defaultLang) sessionLang = null;
      });
    } catch (e) {
      // 扩展上下文失效时静默
    }
  }

  /* ------------------------------ 元素判定 ------------------------------ */
  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', '']);

  function isTextInput(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.has(type);
    }
    return false;
  }

  function isRichEditable(el) {
    return !!(el && el.nodeType === 1 && el.isContentEditable);
  }

  /** 读取 contenteditable 属性；null = 该节点未声明，false = 明确禁用 */
  function ceFlag(node) {
    if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') return null;
    const a = node.getAttribute('contenteditable');
    if (a === null || a === undefined) return null;
    if (String(a).toLowerCase() === 'false') return false;
    return true; // '' | 'true' | 'plaintext-only'
  }

  /**
   * 解析真正负责编辑的宿主元素：
   * input/textarea 返回自身；富文本返回自身或最近的 contenteditable 祖先。
   * 这样即使 input 事件目标是富文本内部的 <span>/<div>，也能定位到可编辑区。
   */
  function editingHost(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return el;
    if (ceFlag(el) === true) return el;
    let p = el.parentElement;
    let depth = 0;
    while (p && depth < 12) {
      if (ceFlag(p) === true) return p;
      if (ceFlag(p) === false) return null;
      p = p.parentElement;
      depth++;
    }
    return null;
  }

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isTextInput(el)) return true;
    if (isRichEditable(el)) return true;
    return !!editingHost(el);
  }

  /** 事件目标 → 可编辑宿主（不可编辑则返回 null） */
  function targetHost(target) {
    if (!target || target.nodeType !== 1) return null;
    if (isTextInput(target)) return target;
    return editingHost(target);
  }

  /* ------------------------------ 文本读写 ------------------------------ */
  function getText(el) {
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return el.value || '';
    // contenteditable：innerText 更贴近用户所见（保留换行）
    const t = typeof el.innerText === 'string' ? el.innerText : el.textContent;
    return t || '';
  }

  function fireInput(el, text) {
    try {
      const ev = new InputEvent('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        inputType: 'insertReplacementText',
        data: text
      });
      el.dispatchEvent(ev);
    } catch (e) {
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (_) { /* noop */ }
    }
  }

  /** 原生 setter 写入，保证 React / Vue 等受控组件能感知 */
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  /* =========================================================================
   * 文本写入
   * 普通输入框：原生 setter + input/change（React/Vue 受控组件可感知）
   * 富文本：多策略（execCommand → 模拟粘贴 → beforeinput+DOM），每步校验，
   *         专门适配 Lexical（WhatsApp Web / 新版编辑器）这类自维护状态的编辑器。
   * ========================================================================= */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const EDITOR_LABEL = {
    lexical: 'Lexical 编辑器',
    prosemirror: 'ProseMirror 编辑器',
    slate: 'Slate 编辑器',
    quill: 'Quill 编辑器',
    plain: '富文本框'
  };

  function normText(s) {
    return String(s == null ? '' : s)
      .replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 识别编辑器类型：不同编辑器接受的写入方式不一样 */
  function detectEditor(el) {
    try {
      if (el.closest('[data-lexical-editor], [data-lexical-editor="true"]')) return 'lexical';
      if (el.closest('.ProseMirror')) return 'prosemirror';
      if (el.closest('[data-slate-editor="true"]')) return 'slate';
      if (el.closest('.ql-editor')) return 'quill';
    } catch (e) { /* noop */ }
    return 'plain';
  }

  function focusForEdit(el) {
    if (document.activeElement === el) return true;
    try { el.focus({ preventScroll: true }); } catch (e) { /* noop */ }
    return document.activeElement === el || el.contains(document.activeElement);
  }

  function selectAllIn(el) {
    try {
      const sel = window.getSelection();
      if (!sel) return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 写入后等编辑器收敛，再确认内容真的变了。
   * Lexical 这类编辑器会异步 reconcile，可能出现"先变后回滚"，所以成功后再复查一次。
   */
  async function confirmValue(el, expected) {
    const want = normText(expected);
    const same = () => normText(getText(el)) === want;
    for (let i = 0; i < 6; i++) {
      await sleep(30);
      if (same()) {
        await sleep(140);   // 防止先变后回滚
        return same();
      }
    }
    return same();
  }

  function strategyExecCommand(el, value) {
    try {
      focusForEdit(el);
      if (!selectAllIn(el)) return Promise.resolve(false);
      return Promise.resolve(document.execCommand('insertText', false, value));
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  /** 伪造一次粘贴：Lexical / Slate / ProseMirror 都走自己的 paste 管线，能同步内部状态 */
  function strategyPaste(el, value) {
    try {
      focusForEdit(el);
      if (!selectAllIn(el)) return Promise.resolve(false);

      let dt = null;
      try {
        dt = new DataTransfer();
        dt.setData('text/plain', value);
      } catch (e) {
        dt = null;
      }
      if (!dt) return Promise.resolve(false);

      let ev;
      try {
        ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      } catch (e) {
        ev = new Event('paste', { bubbles: true, cancelable: true });
      }
      if (!ev.clipboardData) {
        try { Object.defineProperty(ev, 'clipboardData', { value: dt }); } catch (e) { /* noop */ }
      }
      el.dispatchEvent(ev);
      return Promise.resolve(true);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function strategyBeforeInput(el, value) {
    try {
      focusForEdit(el);
      if (!selectAllIn(el)) return Promise.resolve(false);
      try {
        el.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true, cancelable: true, inputType: 'insertReplacementText', data: value
        }));
      } catch (e) { /* noop */ }
      // 最后手段：直接改 DOM
      el.textContent = value;
      fireInput(el, value);
      placeCaretAtEnd(el);
      return Promise.resolve(true);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  async function applyRichText(el, value) {
    const before = getText(el);
    const editor = detectEditor(el);
    // Lexical 等自维护状态的编辑器：粘贴最快也最可靠，放第一位
    const order = editor === 'plain'
      ? [strategyExecCommand, strategyPaste, strategyBeforeInput]
      : [strategyPaste, strategyExecCommand, strategyBeforeInput];

    suppressSet.add(el);
    try {
      for (let i = 0; i < order.length; i++) {
        const fired = await order[i](el, value);
        if (fired === false) continue;      // 环境根本不支持这种写法，直接换下一个
        if (await confirmValue(el, value)) {
          placeCaretAtEnd(el);
          return { ok: true, editor, method: order[i].name };
        }
      }
      // 全部失败：尽力把原文放回去，别让编辑器停在半截内容上
      if (before) {
        const fired = await strategyExecCommand(el, before);
        const restored = fired === false ? false : await confirmValue(el, before);
        if (!restored) {
          try {
            el.textContent = before;
            fireInput(el, before);
          } catch (e) { /* noop */ }
        }
        placeCaretAtEnd(el);
      }
      return { ok: false, editor, method: '' };
    } finally {
      setTimeout(() => suppressSet.delete(el), 0);
    }
  }

  async function applyText(el, value, options) {
    const opts = options || {};

    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      suppressSet.add(el);
      try {
        if (document.activeElement !== el) {
          try { el.focus({ preventScroll: true }); } catch (e) { /* noop */ }
        }
        setNativeValue(el, value);
        try {
          // 光标落到末尾，用户可直接继续输入
          el.setSelectionRange(value.length, value.length);
        } catch (e) { /* 少数 input 类型不支持 setSelectionRange */ }
        fireInput(el, value);
        try {
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (e) { /* noop */ }
      } finally {
        setTimeout(() => suppressSet.delete(el), 0);
      }
      return { ok: true, editor: 'input', method: 'native-setter' };
    }

    const res = await applyRichText(el, value);
    if (opts.keepFocus === false && document.activeElement === el) {
      try { el.blur(); } catch (e) { /* noop */ }
    }
    return res;
  }

  function placeCaretAtEnd(el) {
    try {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) { /* noop */ }
  }

  /* ------------------------------ 悬浮提示 UI ------------------------------ */
  const PILL_CSS = `
    :host { all: initial; }
    .qt-wrap {
      position: fixed;
      left: 0; top: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
                   "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
      font-size: 12px;
      line-height: 1.25;
      transition: opacity .16s ease, transform .16s ease;
      opacity: 0;
      transform: translateY(-2px);
    }
    .qt-wrap.qt-show { opacity: 1; transform: translateY(0); }
    .qt-wrap.qt-interactive { pointer-events: auto; }
    .qt-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      max-width: 320px;
      padding: 7px 10px;
      border-radius: 9px;
      background: #1f2937;
      color: #f9fafb;
      box-shadow: 0 6px 22px rgba(15, 23, 42, .28), 0 1px 2px rgba(15, 23, 42, .3);
      border: 1px solid rgba(255, 255, 255, .09);
      box-sizing: border-box;
      white-space: nowrap;
      overflow: hidden;
    }
    .qt-pill[data-state="done"]    { background: #0f5132; }
    .qt-pill[data-state="error"]   { background: #7f1d1d; white-space: normal; }
    .qt-pill[data-state="info"]    { background: #1e3a8a; }
    .qt-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 240px;
      font-weight: 500;
      letter-spacing: .2px;
    }
    .qt-pill[data-state="error"] .qt-text {
      white-space: normal;
      max-width: 260px;
      word-break: break-word;
    }
    .qt-spin {
      width: 11px; height: 11px;
      flex: 0 0 auto;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, .3);
      border-top-color: #fff;
      animation: qt-spin .7s linear infinite;
      display: none;
    }
    .qt-pill[data-state="loading"] .qt-spin { display: block; }
    @keyframes qt-spin { to { transform: rotate(360deg); } }
    .qt-dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: #4ade80; flex: 0 0 auto;
      display: none;
    }
    .qt-pill[data-state="done"] .qt-dot { display: block; }
    .qt-btn {
      flex: 0 0 auto;
      appearance: none;
      border: 0;
      border-radius: 6px;
      padding: 3px 8px;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      color: #fff;
      background: rgba(255, 255, 255, .18);
      cursor: pointer;
      display: none;
    }
    .qt-btn:hover { background: rgba(255, 255, 255, .32); }
    .qt-btn:active { transform: translateY(1px); }
    .qt-pill[data-state="done"] .qt-btn { display: inline-block; }
    .qt-lang {
      font-weight: 700;
      letter-spacing: .6px;
      min-width: 26px;
      text-align: center;
      background: rgba(255, 255, 255, .26);
    }
    .qt-lang:hover { background: rgba(255, 255, 255, .42); }
    .qt-langs {
      display: flex;
      gap: 5px;
      margin-left: 2px;
      padding-left: 8px;
      border-left: 1px solid rgba(255, 255, 255, .22);
    }
    .qt-langs[hidden] { display: none; }
    .qt-lang-pick {
      appearance: none;
      border: 0;
      border-radius: 6px;
      padding: 3px 7px;
      font: inherit;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: .5px;
      color: #f9fafb;
      background: rgba(255, 255, 255, .16);
      cursor: pointer;
    }
    .qt-lang-pick:hover { background: rgba(255, 255, 255, .34); }
    .qt-lang-pick[data-active="1"] {
      background: #fff;
      color: #0f5132;
      cursor: default;
    }
    .qt-pill.qt-wide { max-width: 470px; }
    .qt-pill.qt-wide .qt-text { max-width: 160px; }
    @media (prefers-color-scheme: dark) {
      .qt-pill { box-shadow: 0 6px 24px rgba(0, 0, 0, .5); }
    }
  `;

  const ui = {
    host: null,
    wrap: null,
    pill: null,
    text: null,
    btn: null,
    langBtn: null,
    langMenu: null,
    boundEl: null,
    hideTimer: null,
    visible: false,
    onScroll: null
  };

  function ensureUI() {
    if (ui.host && ui.host.isConnected) return;

    const host = document.createElement('div');
    host.id = '__zh_qt_host__';
    host.setAttribute('aria-hidden', 'false');
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';

    const root = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = PILL_CSS;

    const wrap = document.createElement('div');
    wrap.className = 'qt-wrap';
    wrap.innerHTML = [
      '<div class="qt-pill" data-state="loading" role="status" aria-live="polite">',
      '  <span class="qt-spin"></span>',
      '  <span class="qt-dot"></span>',
      '  <span class="qt-text"></span>',
      '  <button class="qt-btn qt-lang" type="button" title="切换目标语言"></button>',
      '  <span class="qt-langs" hidden></span>',
      '  <button class="qt-btn qt-undo" type="button">还原</button>',
      '</div>'
    ].join('');

    root.appendChild(style);
    root.appendChild(wrap);

    ui.host = host;
    ui.wrap = wrap;
    ui.pill = wrap.querySelector('.qt-pill');
    ui.text = wrap.querySelector('.qt-text');
    ui.btn = wrap.querySelector('.qt-undo');
    ui.langBtn = wrap.querySelector('.qt-lang');
    ui.langMenu = wrap.querySelector('.qt-langs');

    ui.btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    ui.btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const el = ui.boundEl;
      if (!el) return;
      const rec = recordMap.get(el);
      if (rec) doRestore(el, rec);
      else hidePill();
    });

    // 胶囊上的语言按钮：展开 EN / ES / FR / AR 菜单，点哪个就按原文重译成哪个
    ui.langBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    ui.langBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleLangMenu();
    });

    ui.langMenu.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    ui.langMenu.addEventListener('click', (e) => {
      const pick = e.target.closest('.qt-lang-pick');
      if (!pick) return;
      e.preventDefault();
      e.stopPropagation();
      const el = ui.boundEl;
      if (!el) return;
      const rec = recordMap.get(el);
      const lang = normLang(pick.dataset.lang);
      if (!rec || lang === rec.target) return;
      closeLangMenu();
      sessionLang = lang;
      runTranslate(el, rec.original, lang, { original: rec.original });
    });

    const mount = document.documentElement || document.body;
    if (mount) mount.appendChild(host);
  }

  function renderLangMenu(active) {
    if (!ui.langMenu) return;
    const list = enabledLangs();
    ui.langMenu.innerHTML = '';
    list.forEach((code) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'qt-lang-pick';
      b.dataset.lang = code;
      b.textContent = langCode(code);
      if (code === active) b.dataset.active = '1';
      ui.langMenu.appendChild(b);
    });
    ui.langMenu.hidden = true;             // 每次显示胶囊都收起来，避免误触
    ui.pill.classList.remove('qt-wide');
  }

  function toggleLangMenu() {
    if (!ui.langMenu || ui.langMenu.hidden === false) {
      closeLangMenu();
      return;
    }
    if (enabledLangs().length < 2) return; // 只启用一种语言就没什么可选
    ui.langMenu.hidden = false;
    ui.pill.classList.add('qt-wide');
    positionPill(ui.boundEl);
    requestAnimationFrame(() => positionPill(ui.boundEl));
  }

  function closeLangMenu() {
    if (!ui.langMenu) return;
    ui.langMenu.hidden = true;
    if (ui.pill) ui.pill.classList.remove('qt-wide');
  }

  function positionPill(el) {
    if (!ui.wrap || !el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;

    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;

    // 先渲染出来才能量到宽度
    const w = ui.wrap.getBoundingClientRect().width || 160;
    const h = ui.wrap.getBoundingClientRect().height || 30;

    let left = rect.right - w - 8;
    left = Math.max(8, Math.min(left, vw - w - 8));

    let top = rect.bottom + 6;
    if (top + h > vh - 8) top = rect.top - h - 6;      // 下方放不下就放到上方
    if (top < 8) top = Math.min(vh - h - 8, Math.max(8, rect.bottom + 6));

    ui.wrap.style.left = Math.round(left) + 'px';
    ui.wrap.style.top = Math.round(top) + 'px';
  }

  function showPill(el, state, message, opts = {}) {
    try {
      ensureUI();
      ui.boundEl = el;

      clearTimeout(ui.hideTimer);

      ui.pill.dataset.state = state;
      ui.text.textContent = message || '';
      ui.wrap.classList.toggle('qt-interactive', state === 'done' || state === 'error');
      ui.wrap.classList.add('qt-show');
      ui.visible = true;

      if (ui.langBtn) {
        const show = state === 'done' && !!opts.target;
        ui.langBtn.style.display = show ? '' : 'none';
        if (show) {
          ui.langBtn.textContent = langCode(opts.target) + ' ▾';
          renderLangMenu(opts.target);
        } else {
          ui.langBtn.textContent = '';
          closeLangMenu();
        }
      }

      positionPill(el);
      // 渲染后宽度可能变化，下一帧再校正一次
      requestAnimationFrame(() => positionPill(el));

      const duration = opts.duration !== undefined
        ? opts.duration
        : (state === 'done' ? UNDO_WINDOW_MS : state === 'error' ? 6500 : state === 'info' ? 2000 : 0);

      if (duration > 0) {
        ui.hideTimer = setTimeout(() => hidePill(), duration);
      }

      attachTracking();
    } catch (e) {
      // UI 出错不能影响主流程
    }
  }

  function hidePill() {
    if (!ui.wrap) return;
    clearTimeout(ui.hideTimer);
    closeLangMenu();
    ui.pill.classList.remove('qt-wide');
    ui.wrap.classList.remove('qt-show');
    ui.wrap.classList.remove('qt-interactive');
    ui.visible = false;
    detachTracking();
  }

  function attachTracking() {
    if (ui.onScroll) return;
    ui.onScroll = () => {
      if (!ui.visible || !ui.boundEl) return;
      if (!ui.boundEl.isConnected) { hidePill(); return; }
      positionPill(ui.boundEl);
    };
    window.addEventListener('scroll', ui.onScroll, true);
    window.addEventListener('resize', ui.onScroll, true);
  }

  function detachTracking() {
    if (!ui.onScroll) return;
    window.removeEventListener('scroll', ui.onScroll, true);
    window.removeEventListener('resize', ui.onScroll, true);
    ui.onScroll = null;
  }

  /* ------------------------------ 消息通信 ------------------------------ */
  function sendTranslate(text, target, tone, noCache) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, code: 'CLIENT_TIMEOUT', error: '请求超时，请检查网络或接口地址' });
      }, MESSAGE_TIMEOUT_MS);

      let runtimeOk = true;
      try {
        runtimeOk = !!(chrome && chrome.runtime && chrome.runtime.id);
      } catch (e) {
        runtimeOk = false;
      }
      if (!runtimeOk) {
        finish({ ok: false, code: 'CONTEXT_LOST', error: '扩展已更新或重新加载，请刷新当前页面后再试' });
        return;
      }

      try {
        chrome.runtime.sendMessage(
          { type: 'TRANSLATE', text, target, tone, noCache: !!noCache },
          (res) => {
            const err = chrome.runtime.lastError;
            if (err) {
              finish({ ok: false, code: 'DISCONNECTED', error: '无法连接扩展后台：' + err.message });
              return;
            }
            if (!res) {
              finish({ ok: false, code: 'NO_RESPONSE', error: '扩展后台无响应，请重试' });
              return;
            }
            finish(res);
          }
        );
      } catch (e) {
        finish({ ok: false, code: 'SEND_FAILED', error: '无法连接扩展后台：' + ((e && e.message) || e) });
      }
    });
  }

  /* ------------------------------ 翻译主流程 ------------------------------ */
  function hasChinese(str) {
    return CN_RE.test(String(str || ''));
  }

  /* 阿拉伯语等 RTL 文本写入 LTR 输入框后，需临时把方向交给浏览器自动判定，
     否则句末标点会跑到错误的一侧、光标位置也会看起来"跳" */
  function updateDirection(el, target, text) {
    try {
      const meta = LANGS[target];
      const rtl = !!(meta && meta.rtl);
      const body = String(text || '');
      const rtlCount = (body.match(RTL_CHAR_RE) || []).length;
      const latinCount = (body.match(LATIN_CHAR_RE) || []).length;
      const want = rtl ? (rtlCount > latinCount ? 'rtl' : 'auto') : '';

      if (want) {
        if (!dirMap.has(el)) dirMap.set(el, el.getAttribute('dir'));
        el.setAttribute('dir', want);
      } else {
        restoreDirection(el);
      }
    } catch (e) { /* noop */ }
  }

  function restoreDirection(el) {
    try {
      if (!dirMap.has(el)) return;
      const prev = dirMap.get(el);
      dirMap.delete(el);
      if (prev === null || prev === undefined) el.removeAttribute('dir');
      else el.setAttribute('dir', prev);
    } catch (e) { /* noop */ }
  }

  async function runTranslate(el, text, target, context) {
    const source = String(text || '').trim();
    if (!source) return;
    if (!isEditable(el) || !el.isConnected) return;
    if (busySet.has(el)) return;               // 状态锁：避免重复请求

    if (!hasChinese(source)) {
      showPill(el, 'error', '没有检测到中文内容，已跳过翻译');
      return;
    }

    const snapshot = getText(el);              // 请求前的完整快照，用于变化校验
    const originalForUndo = context && typeof context.original === 'string'
      ? context.original
      : snapshot;

    busySet.add(el);
    showPill(el, 'loading', `翻译成${langLabel(target)}中…`, { duration: 0 });

    try {
      const res = await sendTranslate(source, target, cfg.tone);

      if (!res || res.ok !== true) {
        let msg = (res && res.error) || '翻译失败，请稍后重试';
        if (res && res.detail && res.detail !== res.error && String(res.detail).length < 60) {
          msg += '：' + String(res.detail);
        }
        showPill(el, 'error', msg);
        return;
      }

      // 请求期间用户又改了内容 → 不覆盖，避免误伤
      if (getText(el) !== snapshot) {
        showPill(el, 'error', '内容已变动，已取消替换');
        return;
      }

      const out = String(res.text || '').trim();
      if (!out) {
        showPill(el, 'error', '接口返回为空，请稍后重试');
        return;
      }

      const applied = await applyText(el, out);
      if (applied && applied.ok === false) {
        const label = EDITOR_LABEL[applied.editor] || '该编辑框';
        showPill(el, 'error', `${label}拒绝了程序化写入，已保留原文。请刷新页面后重试，或用设置里的「诊断」查看`);
        return;
      }

      updateDirection(el, target, out);

      recordMap.set(el, {
        original: originalForUndo,
        translated: out,
        target,
        ts: Date.now()
      });

      showPill(el, 'done', `已翻译为${langLabel(target)}`, {
        duration: UNDO_WINDOW_MS,
        target
      });
    } catch (e) {
      showPill(el, 'error', '翻译失败：' + ((e && e.message) || e));
    } finally {
      busySet.delete(el);
    }
  }

  async function doRestore(el, rec) {
    if (!isEditable(el) || !el.isConnected) {
      hidePill();
      return;
    }
    const current = getText(el);
    if (current.trim() !== String(rec.translated || '').trim()) {
      // 用户已经改过内容，放弃还原
      recordMap.delete(el);
      showPill(el, 'error', '内容已变动，无法还原');
      return;
    }
    await applyText(el, rec.original);
    restoreDirection(el);
    recordMap.delete(el);
    showPill(el, 'info', '已还原为原文', { duration: 1800 });
  }

  /* ------------------------------ 触发：后缀 ------------------------------ */
  function scheduleSuffixCheck(el) {
    clearTimeout(timerMap.get(el));
    const t = setTimeout(() => {
      timerMap.delete(el);
      checkSuffix(el);
    }, SUFFIX_DEBOUNCE_MS);
    timerMap.set(el, t);
  }

  function checkSuffix(el) {
    if (!cfg.suffixEnabled) return;
    if (!isEditable(el) || !el.isConnected) return;
    if (composingSet.has(el)) return;
    if (busySet.has(el)) return;

    const value = getText(el);
    const m = SUFFIX_RE.exec(value);
    if (!m) return;

    const target = m[1].toLowerCase();
    const body = value.slice(0, m.index).trim();   // 去掉 //en 与尾部空白
    if (!body) return;
    if (!hasChinese(body)) return;

    runTranslate(el, body, target, { original: body });
  }

  /* ------------------------------ 触发：快捷键 ------------------------------ */
  function parseHotkey(str) {
    const parts = String(str || 'alt+t').toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
    const mods = { alt: false, ctrl: false, meta: false, shift: false };
    let key = '';
    for (const p of parts) {
      if (p === 'alt' || p === 'option' || p === 'opt') mods.alt = true;
      else if (p === 'ctrl' || p === 'control') mods.ctrl = true;
      else if (p === 'cmd' || p === 'command' || p === 'meta' || p === 'win') mods.meta = true;
      else if (p === 'shift') mods.shift = true;
      else key = p;
    }
    return { alt: mods.alt, ctrl: mods.ctrl, meta: mods.meta, shift: mods.shift, key };
  }

  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(
    (navigator && (navigator.platform || navigator.userAgent)) || ''
  );

  function matchesCombo(e, spec) {
    const hk = parseHotkey(spec);
    if (!hk.key) return false;

    const key = String(e.key || '').toLowerCase();
    const code = String(e.code || '');
    const keyOk = key === hk.key ||
      (hk.key.length === 1 && code === 'Key' + hk.key.toUpperCase()) ||
      (hk.key.length === 1 && code === 'Digit' + hk.key);

    if (!keyOk) return false;
    if (!!e.altKey !== hk.alt) return false;
    if (!!e.shiftKey !== hk.shift) return false;

    // 主修饰键：ctrl 与 cmd 在 mac/win 上互相映射，避免用户按不响
    const wantCtrl = hk.ctrl;
    const wantMeta = hk.meta;
    const pressedCtrl = !!e.ctrlKey;
    const pressedMeta = !!e.metaKey;

    if (wantCtrl && !wantMeta) {
      return IS_MAC ? (pressedCtrl || pressedMeta) : pressedCtrl;
    }
    if (wantMeta && !wantCtrl) {
      return IS_MAC ? (pressedMeta || pressedCtrl) : pressedMeta;
    }
    if (wantCtrl && wantMeta) {
      return pressedCtrl || pressedMeta;
    }
    return !pressedCtrl && !pressedMeta;
  }

  function matchesHotkey(e) {
    return matchesCombo(e, cfg.hotkey);
  }

  function resolveActiveEditable() {
    let el = document.activeElement;
    if (el && el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    const host = targetHost(el);
    if (host) return host;
    if (activeEl && activeEl.isConnected) {
      return targetHost(activeEl) || (isEditable(activeEl) ? activeEl : null);
    }
    return null;
  }

  function handleHotkey(e) {
    if (!cfg.hotkeyEnabled) return;
    const el = resolveActiveEditable();
    if (!el) return;
    if (composingSet.has(el)) return;
    if (busySet.has(el)) return;

    const current = getText(el).trim();
    const rec = recordMap.get(el);
    const list = enabledLangs();

    let text;
    let target;
    let original;

    if (rec && current === String(rec.translated || '').trim()) {
      // 已翻译过：按启用顺序切到下一种语言，始终基于最初的原文重译
      original = rec.original;
      text = String(rec.original || '').trim();
      const i = list.indexOf(rec.target);
      target = list[(i + 1) % list.length];
      sessionLang = target;
    } else {
      // 首次翻译：使用当前目标语言（会话内选择优先）
      original = getText(el);
      text = current;
      target = currentLang();
    }

    if (!text || !hasChinese(text)) return;

    e.preventDefault();
    e.stopPropagation();

    runTranslate(el, text, target, { original });
  }

  /**
   * 语言切换快捷键（默认 Alt+L）：
   *  - 输入框里已是某种语言的译文 → 立刻切到下一种语言并重译（不用先按翻译键）
   *  - 还是中文草稿 → 只切"下次按空格要翻成什么"，并在胶囊上轻提示，不动原文
   */
  function handleLangHotkey(e) {
    if (!cfg.langHotkeyEnabled) return;
    if (!matchesCombo(e, cfg.langHotkey)) return;
    // 与翻译快捷键共用同一组合时，让翻译键优先
    if (cfg.hotkeyEnabled && matchesCombo(e, cfg.hotkey)) return;

    const el = resolveActiveEditable();
    if (!el) return;
    if (composingSet.has(el)) return;
    if (busySet.has(el)) return;

    const list = enabledLangs();
    if (!list.length) return;

    const rec = recordMap.get(el);
    const current = getText(el).trim();
    const isTranslated = !!(rec && current === String(rec.translated || '').trim());
    const base = isTranslated ? rec.target : currentLang();
    const i = list.indexOf(base);
    const next = list[(i + 1) % list.length];

    e.preventDefault();
    e.stopPropagation();

    sessionLang = next;

    if (isTranslated) {
      runTranslate(el, String(rec.original || '').trim(), next, { original: rec.original });
    } else {
      showPill(el, 'info', `目标语言：${langLabel(next)}`, { duration: 1500 });
    }
  }

  /* ------------------------------ 触发：空格（主推） ------------------------------ */
  const SPACE_KEYS = [' ', 'Spacebar'];

  /**
   * 输入中文后按空格 → 直接翻译为默认语言。
   * 防误触规则（避免把正常打空格的人当成要翻译）：
   *  1) 文本内部不能已有空格 / 制表符（说明在多段书写）
   *  2) 单行输入框里光标必须在末尾
   *  3) IME 组词中、正在请求、内容未变时都不重复触发
   */
  function handleSpaceKey(e) {
    if (!cfg.spaceEnabled) return;
    if (e.repeat) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.isComposing) return;

    const isSpace = e.code === 'Space' || SPACE_KEYS.indexOf(e.key) >= 0;
    if (!isSpace) return;

    const el = resolveActiveEditable();
    if (!el) return;
    if (composingSet.has(el)) return;
    if (busySet.has(el)) return;

    const raw = getText(el);
    const text = raw.trim();
    if (!text || !hasChinese(text)) return;

    // 文本内部已有空白 → 交还给浏览器，正常插入空格
    if (INNER_SPACE_RE.test(text)) return;

    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (raw !== text) return;                       // 末尾已有空白
      const p = el.selectionStart;
      const q = el.selectionEnd;
      if (typeof p === 'number' && (p !== raw.length || q !== raw.length)) return;
    }

    // 已经是译文且没改过，不重复翻译
    const rec = recordMap.get(el);
    if (rec && text === String(rec.translated || '').trim()) return;

    e.preventDefault();
    e.stopPropagation();

    const target = currentLang();
    runTranslate(el, text, target, { original: text });
  }

  /* ------------------------------ 触发：还原快捷键 ------------------------------ */
  function handleUndoKey(e) {
    const isUndo = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey &&
      String(e.key || '').toLowerCase() === 'z';
    if (!isUndo) return;

    const el = resolveActiveEditable();
    if (!el) return;

    const rec = recordMap.get(el);
    if (!rec) return;

    if (Date.now() - rec.ts > UNDO_WINDOW_MS) {
      recordMap.delete(el);
      return;
    }
    const current = getText(el);
    if (current.trim() !== String(rec.translated || '').trim()) {
      recordMap.delete(el);
      return;
    }

    // 抢在页面自身撤销逻辑之前处理
    e.preventDefault();
    e.stopImmediatePropagation();
    doRestore(el, rec);
  }

  /* ------------------------------ 事件绑定 ------------------------------ */
  function onCompositionStart(e) {
    const el = targetHost(e.target);
    if (!el) return;
    composingSet.add(el);
    // 组词开始说明用户还在编辑，取消挂起的后缀检测
    clearTimeout(timerMap.get(el));
    timerMap.delete(el);
  }

  function onCompositionEnd(e) {
    const el = targetHost(e.target);
    if (!el) return;
    // 某些浏览器 compositionend 早于最后一次 input，延后一帧再解除
    setTimeout(() => {
      composingSet.delete(el);
      if (isEditable(el) && !busySet.has(el)) scheduleSuffixCheck(el);
    }, 0);
  }

  function onInput(e) {
    const el = targetHost(e.target);
    if (!el) return;
    if (suppressSet.has(el)) return;          // 我们自己写入的，忽略
    if (e.isComposing) return;                // IME 组词中
    if (composingSet.has(el)) return;         // 组词中
    if (!cfg.suffixEnabled) return;
    scheduleSuffixCheck(el);
  }

  function onFocusIn(e) {
    const el = targetHost(e.target);
    if (el) activeEl = el;
  }

  function onKeyDownCapture(e) {
    // 还原优先
    handleUndoKey(e);
    if (e.defaultPrevented) return;

    // 空格触发（默认主触发方式）
    handleSpaceKey(e);
    if (e.defaultPrevented) return;

    // 语言切换快捷键（Alt+L）
    handleLangHotkey(e);
    if (e.defaultPrevented) return;

    // 快捷键触发
    if (matchesHotkey(e)) handleHotkey(e);
  }

  /* ------------------------------ 诊断 ------------------------------ */
  /**
   * 供 popup 通过 chrome.scripting.executeScript（同一 isolated world）调用。
   * 只读取 DOM 结构与配置，不发请求、不改页面。
   */
  function buildDiagnostics() {
    const info = {
      ok: false,
      version: '1.8.0',
      url: location.href,
      lic: {
        tier: licTier,
        pro: licPro,
        seq: licSeq          // 水印：外泄的激活码可据此追溯到持有人
      },
      cfg: {
        spaceEnabled: !!cfg.spaceEnabled,
        suffixEnabled: !!cfg.suffixEnabled,
        hotkeyEnabled: !!cfg.hotkeyEnabled,
        hotkey: cfg.hotkey,
        langHotkeyEnabled: !!cfg.langHotkeyEnabled,
        langHotkey: cfg.langHotkey,
        defaultLang: cfg.defaultLang,
        enabledLangs: enabledLangs(),
        sessionLang: sessionLang || '',
        tone: cfg.tone
      }
    };

    const el = resolveActiveEditable();
    if (!el) {
      info.reason = '没有找到可编辑元素：请先在网页输入框里点一下，再点「诊断」';
      return info;
    }

    const chain = [];
    let node = el;
    for (let i = 0; node && i < 6; i++) {
      chain.push({
        tag: String(node.tagName || node.nodeName || '').toLowerCase(),
        cls: typeof node.className === 'string' ? node.className.slice(0, 60) : '',
        ce: node.getAttribute ? node.getAttribute('contenteditable') : null,
        role: node.getAttribute ? node.getAttribute('role') : null
      });
      node = node.parentElement;
    }

    let selInside = false;
    try {
      const sel = window.getSelection();
      selInside = !!(sel && sel.rangeCount && el.contains(sel.anchorNode));
    } catch (e) { /* noop */ }

    info.ok = true;
    info.el = {
      tag: String(el.tagName || '').toLowerCase(),
      contentEditable: el.getAttribute ? el.getAttribute('contenteditable') : null,
      isContentEditable: !!el.isContentEditable,
      role: el.getAttribute ? el.getAttribute('role') : null,
      editor: detectEditor(el),
      textLength: getText(el).length,
      focused: document.activeElement === el || el.contains(document.activeElement),
      selectionInside: selInside,
      connected: el.isConnected,
      hasRecord: !!recordMap.get(el),
      busy: busySet.has(el)
    };
    info.chain = chain;
    return info;
  }

  try {
    window.__ZH_QT_DIAG__ = buildDiagnostics;
  } catch (e) { /* noop */ }

  function init() {
    loadConfig();
    loadLicView();

    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('keydown', onKeyDownCapture, true);

    // 页面动态插入的输入框无需特殊处理：事件委托已覆盖
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
