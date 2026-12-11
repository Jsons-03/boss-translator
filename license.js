/* =========================================================================
 * license.js — 离线激活码校验模块（v1.7.0）
 *
 * 只在 background（Service Worker）里通过 importScripts 加载。
 * POPUP 与 CONTENT 不直接引用本文件，一律走消息或读取只读镜像 licViewV1。
 *
 * 设计要点（对应 "B 路线 5 件套"）：
 *  1) 非对称签名：内置公钥，私钥只在发行方本地。payload 改一个字节签名就废。
 *  2) 三处冗余校验：启动快照 / 每次翻译前 / popup 查询，三者交叉比对，不一致即判篡改。
 *  3) 水印：许可证流水号写入诊断面板与缓存命名空间，泄露的码可追到人。
 *  4) 闸门在后台执行路径：法语/阿拉伯语的拦截写在 handleTranslate 里，不是只在 UI 隐藏按钮。
 *  5) 可选代码混淆：见 licensing/obfuscate.js，默认不启用。
 *
 * 能力边界（务必如实理解）：
 *  - 纯 JS 客户端的任何本地判断都能被改。本模块做到的是"改起来很麻烦、改坏了功能全废"，
 *    不是"无法破解"。真正防得住的是服务端代理模式（方案 A）。
 *  - 设备绑定是本地记账（离线无法全局校验）：同一串码可以被人手工清存储后重绑。
 *    它的作用是把"一码传十人"变成"要传就得手工清存储"，提高盗版转手成本。
 * ========================================================================= */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BossLicense = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------ 常量 ------------------------------ */
  const LICENSE_PREFIX = 'BT1.';
  const STORAGE_KEY = 'licenseV1';        // 本机保存的激活码原文
  const BIND_KEY = 'licenseBindV1';       // 本机激活记账 {seq, devs:[], firstAt}
  const CLOCK_KEY = 'licenseClockV1';     // 上次见到的最大时间戳（防回拨续期）
  const STATE_KEY = 'licStateV1';         // 启动快照（交叉校验用）
  const VIEW_KEY = 'licViewV1';           // 给 UI 读的只读镜像（不是判定依据）

  /** 公钥（P-256），由 licensing/keygen.js 生成，对应私钥只在发行方本地 */
  const PUBLIC_KEY = {
    crv: 'P-256',
    x: 'DjFb8sxNrRBnK3kObbZNzQpExQck1AoCRN00LkN4Dxs',
    y: '6t2Wjh1_vXBGD351ws6i98YNPLGlluRINU65CC058lo'
  };

  const FREE_LANGS = ['en', 'es'];
  const PRO_LANGS = ['fr', 'ar'];
  const ALL_LANGS = ['en', 'es', 'fr', 'ar'];

  const REASON_TEXT = {
    EMPTY: '还没有激活码，当前为免费版（英语 / 西班牙语）',
    BAD_FORMAT: '激活码格式不正确，应形如 BT1.xxxxx.yyyyy',
    BAD_PAYLOAD: '激活码内容损坏，请重新复制完整一串',
    BAD_SIGNATURE: '激活码签名校验失败：不是本店签发，或内容被改过',
    UNSUPPORTED: '激活码版本过新，请把扩展升级到最新版',
    EXPIRED: '激活码已过期，请续费后使用',
    DEVICE_MISMATCH: '该激活码绑定的是另一台设备',
    TOO_MANY_DEVICES: '该激活码的可激活设备数已用完'
  };

  /* ------------------------------ 存储适配 ------------------------------ */
  const memory = Object.create(null);

  function hasChrome() {
    try {
      return !!(typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local);
    } catch (e) {
      return false;
    }
  }

  function storageGet(key) {
    if (!hasChrome()) return Promise.resolve(memory[key]);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(key, (data) => {
          void chrome.runtime.lastError;
          resolve(data ? data[key] : undefined);
        });
      } catch (e) {
        resolve(memory[key]);
      }
    });
  }

  function storageSet(key, value) {
    memory[key] = value;
    if (!hasChrome()) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }

  function storageRemove(key) {
    delete memory[key];
    if (!hasChrome()) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(key, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }

  /* ------------------------------ 编码工具 ------------------------------
     不依赖 atob / btoa / Buffer：任何宿主（SW / 测试沙箱 / Node）都能跑 */
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_LOOKUP = (() => {
    const t = new Int16Array(256).fill(-1);
    for (let i = 0; i < B64_CHARS.length; i++) t[B64_CHARS.charCodeAt(i)] = i;
    t['-'.charCodeAt(0)] = 62;
    t['_'.charCodeAt(0)] = 63;
    return t;
  })();

  function b64uToBytes(str) {
    const s = String(str || '').replace(/[^A-Za-z0-9\-_+/]/g, '');
    const out = [];
    let buf = 0;
    let bits = 0;
    for (let i = 0; i < s.length; i++) {
      const v = B64_LOOKUP[s.charCodeAt(i)];
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return Uint8Array.from(out);
  }

  function bytesToB64u(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i];
      const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64_CHARS[b0 >> 2];
      out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '';
      out += i + 2 < bytes.length ? B64_CHARS[b2 & 63] : '';
    }
    return out.replace(/\+/g, '-').replace(/\//g, '_');
  }

  function utf8ToBytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    return Uint8Array.from(Buffer.from(str, 'utf8'));
  }

  function bytesToUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    return Buffer.from(bytes).toString('utf8');
  }

  /* ------------------------------ 设备指纹 ------------------------------ */
  let devCache = null;

  function rawFingerprint() {
    const n = (typeof navigator !== 'undefined' && navigator) || {};
    let tz = '';
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch (e) { /* noop */ }
    return [
      n.userAgent || '',
      n.platform || '',
      n.language || '',
      Array.isArray(n.languages) ? n.languages.join(',') : '',
      n.hardwareConcurrency || 0,
      tz
    ].join('|');
  }

  function sha256Hex(text) {
    return Promise.resolve()
      .then(() => crypto.subtle.digest('SHA-256', utf8ToBytes(text)))
      .then((buf) => {
        const b = new Uint8Array(buf);
        let out = '';
        for (let i = 0; i < b.length; i++) out += (b[i] < 16 ? '0' : '') + b[i].toString(16);
        return out;
      });
  }

  /** 12 位设备短码：给客户复制给发行方，用于把码绑定到这台机器 */
  async function deviceCode() {
    if (devCache) return devCache;
    const hex = await sha256Hex('boss-license\u0000' + rawFingerprint());
    devCache = hex.slice(0, 6).toUpperCase() + '-' + hex.slice(6, 12).toUpperCase();
    return devCache;
  }

  /* ------------------------------ 解析与验签 ------------------------------ */
  function parse(code) {
    const raw = String(code || '').trim().replace(/\s+/g, '');
    if (!raw) return { ok: false, reason: 'EMPTY' };
    if (raw.length > 4096) return { ok: false, reason: 'BAD_FORMAT' };
    if (raw.slice(0, LICENSE_PREFIX.length) !== LICENSE_PREFIX) {
      return { ok: false, reason: 'BAD_FORMAT' };
    }
    const parts = raw.slice(LICENSE_PREFIX.length).split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'BAD_FORMAT' };
    const [payloadB64, sigB64] = parts;

    let payload;
    try {
      payload = JSON.parse(bytesToUtf8(b64uToBytes(payloadB64)));
    } catch (e) {
      return { ok: false, reason: 'BAD_PAYLOAD' };
    }
    if (!payload || typeof payload !== 'object') return { ok: false, reason: 'BAD_PAYLOAD' };
    if (Number(payload.v) !== 1) return { ok: false, reason: 'UNSUPPORTED' };

    const sig = b64uToBytes(sigB64);
    if (sig.length !== 64) return { ok: false, reason: 'BAD_SIGNATURE' };

    return { ok: true, raw, payload, payloadB64, sig };
  }

  let keyPromise = null;

  function importPublicKey() {
    if (keyPromise) return keyPromise;
    const x = b64uToBytes(PUBLIC_KEY.x);
    const y = b64uToBytes(PUBLIC_KEY.y);
    const rawKey = new Uint8Array(65);
    rawKey[0] = 0x04;
    rawKey.set(x, 1);
    rawKey.set(y, 33);
    keyPromise = crypto.subtle.importKey(
      'raw', rawKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
    );
    return keyPromise;
  }

  async function verifySignature(payloadB64, sig) {
    const key = await importPublicKey();
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      key,
      sig,
      utf8ToBytes(payloadB64)
    );
  }

  /* ------------------------------ 时间 ------------------------------ */
  const pad2 = (n) => String(n).padStart(2, '0');

  function todayStr(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  /** 见过的时间只增不减：把系统时间往回拨也续不了期 */
  async function effectiveNow() {
    const now = Date.now();
    const last = Number(await storageGet(CLOCK_KEY)) || 0;
    const eff = now > last ? now : last;
    if (eff !== last) await storageSet(CLOCK_KEY, eff);
    return eff;
  }

  function expiryTs(payload) {
    const x = String(payload.x || '').trim();
    if (!x) return 0;                       // 0 = 永久
    const t = Date.parse(x + 'T23:59:59');
    return isFinite(t) ? t : 0;
  }

  /* ------------------------------ 设备绑定记账 ------------------------------ */
  async function readBind() {
    const b = await storageGet(BIND_KEY);
    if (b && typeof b === 'object') {
      return {
        seq: String(b.seq || ''),
        devs: Array.isArray(b.devs) ? b.devs.slice() : [],
        firstAt: Number(b.firstAt) || 0
      };
    }
    return { seq: '', devs: [], firstAt: 0 };
  }

  async function checkBinding(payload, dev, write) {
    const seq = String(payload.seq || '');
    const maxDev = Math.max(1, Number(payload.n) || 1);
    const pinned = String(payload.d || '').trim();

    if (pinned && pinned !== dev) return { ok: false, reason: 'DEVICE_MISMATCH' };

    let bind = await readBind();
    if (bind.seq !== seq) bind = { seq, devs: [], firstAt: 0 };

    if (bind.devs.indexOf(dev) < 0) {
      if (bind.devs.length >= maxDev) return { ok: false, reason: 'TOO_MANY_DEVICES' };
      if (!write) return { ok: true };
      bind.devs.push(dev);
      if (!bind.firstAt) bind.firstAt = Date.now();
      await storageSet(BIND_KEY, bind);
    }
    return { ok: true };
  }

  /* ------------------------------ 核心校验（每次调用都重算，不复用内存结果） ------------------------------ */
  async function inspect(code, opts) {
    const options = opts || {};
    const raw = (typeof code === 'string' && code.trim())
      ? code
      : await storageGet(STORAGE_KEY);
    const parsed = parse(raw);

    if (!parsed.ok) {
      return { tier: 'free', pro: false, reason: parsed.reason, seq: '', plan: '', exp: '', nodes: 0 };
    }

    let valid = false;
    try {
      valid = await verifySignature(parsed.payloadB64, parsed.sig);
    } catch (e) {
      valid = false;
    }
    if (!valid) {
      return { tier: 'free', pro: false, reason: 'BAD_SIGNATURE', seq: '', plan: '', exp: '', nodes: 0 };
    }

    const payload = parsed.payload;
    const dev = await deviceCode();
    const bind = await checkBinding(payload, dev, options.write !== false);
    const seq = String(payload.seq || '');
    const plan = String(payload.p || 'pro');
    const exp = String(payload.x || '');
    const expTs = expiryTs(payload);
    const now = await effectiveNow();

    if (!bind.ok) {
      return { tier: 'free', pro: false, reason: bind.reason, seq, plan, exp, dev };
    }
    if (expTs && now > expTs) {
      return { tier: 'free', pro: false, reason: 'EXPIRED', seq, plan, exp, dev, expired: true };
    }

    return {
      tier: plan === 'trial' ? 'trial' : 'pro',
      pro: true,
      reason: '',
      seq,
      plan,
      exp,
      dev,
      devices: Math.max(1, Number(payload.n) || 1),
      expTs,
      daysLeft: expTs ? Math.max(0, Math.ceil((expTs - now) / 86400000)) : 0
    };
  }

  /* ------------------------------ 对外接口 ------------------------------ */

  /** 校验任意一串码（供 popup 试激活，不写存储、不绑定） */
  async function verify(code) {
    const res = await inspect(code, { write: false });
    return Object.assign({ input: String(code || '').trim() }, res);
  }

  /** 激活：验签通过才落盘，然后绑定并刷新镜像 */
  async function activate(code) {
    const input = String(code || '').trim();
    if (!input) return { ok: false, reason: 'EMPTY', error: REASON_TEXT.EMPTY };

    const res = await inspect(input, { write: false });
    if (res.reason) {
      return {
        ok: false, reason: res.reason,
        error: REASON_TEXT[res.reason] || '激活失败'
      };
    }

    // 二次核验：先验一遍再写入，写入后立刻再验一遍（写入失败/被篡改能当场发现）
    await storageSet(STORAGE_KEY, input);
    const after = await inspect('', { write: true });
    if (!after.pro) {
      await storageRemove(STORAGE_KEY);
      return { ok: false, reason: after.reason, error: REASON_TEXT[after.reason] || '激活失败' };
    }

    await publish(after);
    return { ok: true, state: after, view: await readView() };
  }

  /** 当前状态：每次调用都重新验签（不信任内存/存储里的任何"已激活"标记） */
  async function current() {
    return inspect('', { write: true });
  }

  /** 三处冗余校验中的"启动/查询"这一处：写快照 + 写 UI 镜像 */
  async function publish(state) {
    const st = state || (await current());
    const snapshot = {
      tier: st.tier, pro: !!st.pro, seq: st.seq || '', reason: st.reason || '',
      exp: st.exp || '', ts: Date.now()
    };
    await storageSet(STATE_KEY, snapshot);
    await storageSet(VIEW_KEY, {
      tier: st.tier,
      pro: !!st.pro,
      seq: st.seq || '',
      plan: st.plan || '',
      exp: st.exp || '',
      devices: st.devices || 1,
      daysLeft: st.daysLeft || 0,
      reason: st.reason || '',
      checkedAt: Date.now()
    });
    return st;
  }

  /**
   * 交叉一致性：重新验一遍，与启动时的快照比对。
   * 破解者只 patch 其中一处（比如让 popup 显示 Pro）时，这里会露馅。
   */
  async function consistency() {
    const fresh = await current();
    const saved = (await storageGet(STATE_KEY)) || {};
    const mismatch = !!(saved && typeof saved === 'object' && saved.ts &&
      (!!saved.pro !== !!fresh.pro || String(saved.seq || '') !== String(fresh.seq || '')));
    return { ok: !mismatch, fresh, saved, tamper: mismatch };
  }

  /** 后台主入口：拿到"能不能用法语/阿语"的最终结论 */
  async function guard() {
    const c = await consistency();
    const st = c.fresh;
    if (c.tamper) {
      return Object.assign({}, st, {
        pro: false, tier: 'free', reason: 'BAD_SIGNATURE', tamper: true
      });
    }
    return st;
  }

  async function clear() {
    await storageRemove(STORAGE_KEY);
    await storageRemove(BIND_KEY);
    await storageRemove(STATE_KEY);
    await publish({ tier: 'free', pro: false, seq: '', reason: 'EMPTY' });
    return { ok: true };
  }

  /** 给 UI 读的只读镜像（不含任何判定逻辑，判定永远在 inspect 里） */
  async function readView() {
    const v = await storageGet(VIEW_KEY);
    const base = {
      tier: 'free', pro: false, seq: '', plan: '', exp: '', devices: 1,
      daysLeft: 0, reason: 'EMPTY', checkedAt: 0
    };
    return Object.assign(base, v && typeof v === 'object' ? v : {});
  }

  function langAllowed(lang, pro) {
    const code = String(lang || '').toLowerCase();
    if (ALL_LANGS.indexOf(code) < 0) return false;
    if (pro) return true;
    return FREE_LANGS.indexOf(code) >= 0;
  }

  /** 缓存命名空间里的水印：不同许可证不共享缓存，泄露的码可对账 */
  function cacheTag(state) {
    const st = state || {};
    const seq = String(st.seq || '').replace(/[^A-Za-z0-9]/g, '');
    return (st.pro ? 'P' : 'F') + (seq ? seq.slice(-6) : '000000');
  }

  return {
    PREFIX: LICENSE_PREFIX,
    FREE_LANGS,
    PRO_LANGS,
    ALL_LANGS,
    REASON_TEXT,
    STORAGE_KEY,
    VIEW_KEY,
    parse,
    verify,
    activate,
    current,
    guard,
    consistency,
    publish,
    clear,
    readView,
    deviceCode,
    langAllowed,
    cacheTag
  };
});
