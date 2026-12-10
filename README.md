# Boss翻译助手 · 中文秒译英 / 西 / 法 / 阿

一个 **Manifest V3** 浏览器扩展（Chrome / Edge 通用）：在网页任意输入框里敲完中文，**按一下空格**就变成地道的英语 / 西班牙语 / 法语 / 阿拉伯语，并原地替换。

```
今天天气不错␣（空格）          →  The weather is nice today.
这批货下周三能出运吗␣（空格）    →  ¿Se puede enviar este lote el próximo miércoles?
今天天气不错␣（Alt+L 后空格）   →  Il fait beau aujourd'hui.
今天天气不错␣（Alt+L×3 后空格） →  الطقس جميل اليوم
```

无构建步骤：原生 ES6+，`chrome://extensions` 开启开发者模式即可加载。

---

## 一、功能一览

| 能力 | 说明 |
| --- | --- |
| **空格触发（主推）** | 输入完中文按一下 `空格` → 直接翻译为当前目标语言并替换 |
| **Alt+L 换语言** | 已翻译 → 立刻切到下一种语言重译；中文草稿 → 只切"下次翻成什么" |
| **胶囊语言菜单** | 翻译完成后点提示条上的 `EN ▾`，展开 EN / ES / FR / AR 一次点击直达（基于同一段原文） |
| 后缀触发 | 可选：`//en`、`//es`、`//fr`、`//ar` 结尾自动翻译（默认关闭） |
| 快捷键触发 | 可选：`Alt+T` 等，再按一次切下一种语言（默认开启） |
| 一键还原 | 5 秒内 `Ctrl+Z` / `⌘Z`，或点提示上的「还原」 |
| 输入法安全 | `compositionstart` / `compositionend` 全程静默，拼音未上屏绝不触发 |
| 受控组件兼容 | `<input>` / `<textarea>` 走原生 value setter + `input` / `change`，React、Vue 不掉线 |
| 富文本支持 | `contenteditable` 三策略写入（模拟粘贴 / `execCommand` / `beforeinput`）+ 写入后校验，兼容 WhatsApp Web 的 Lexical 编辑器 |
| 阿语 RTL | 阿拉伯语译文自动设 `dir="rtl"`（混排 `auto`），还原时方向一并回滚 |
| 诊断面板 | 设置页一键读取当前输入框结构，定位"为什么不触发 / 为什么没变化" |
| 多厂商接口 | DeepL（含新一代模型）/ DeepSeek / 百度千帆 v2 / 百度旧版 AK-SK / OpenAI / 自定义 OpenAI 兼容网关 |
| 状态提示 | Shadow DOM 悬浮胶囊：翻译中 / 已翻译 / 错误原因，样式与网页彻底隔离 |
| 缓存 | 厂商 + 文本 + 语言 + 语气 + 模型 + Prompt 版本 六维指纹 LRU（上限 400 条） |
| 架构安全 | 网络请求只在 `background.js` 发起，Content Script 零跨域请求 |

---

## 二、安装（本地加载）

```
Boss翻译助手/
├── manifest.json
├── background.js      Service Worker：接口调用、Prompt、缓存、错误码
├── content.js         页面内：输入监听、DOM 替换、悬浮提示、还原
├── popup.html         设置面板
├── popup.js
├── popup.css
└── README.md
```

1. 下载本仓库（`Code → Download ZIP`）并解压。
2. 打开 `chrome://extensions`（Edge 为 `edge://extensions/`）。
3. 右上角开启 **开发者模式**。
4. 点 **加载已解压的扩展程序** → 选择解压出来的文件夹。
5. 点工具栏的扩展图标 → 填接口配置 → 保存。

> 首次「保存设置」或「测试连接」会弹出域名授权框：扩展只申请 `storage`、`activeTab`、`scripting` 三个 API 权限，接口域名按需授权。

---

## 三、怎么用

1. 点进任意输入框（搜索框、聊天框、邮件正文、工单描述……）。
2. 用中文写完内容，**按一下空格**。
3. 中文被替换为译文，框下方弹出提示条：`已翻译为英语  [EN ▾] [还原]`（5 秒内有效）。
4. 想换语言？两种方式，都不用回设置页：
   - **键盘**：按 `Alt + L`，立刻切到下一种语言并重译（再按继续循环）。
   - **鼠标**：点提示条上的 `EN ▾`，弹出 EN / ES / FR / AR，点谁就翻成谁。
5. 手滑了？`Ctrl+Z` 或点 **还原**。

> 还没翻译、只是想在下次按空格时翻成法语？先按 `Alt + L`（提示条会显示"目标语言：法语"），再按空格即可。该选择在当前页面内有效，刷新页面或改设置后回到默认值。

**防误触规则**

| 场景 | 行为 |
| --- | --- |
| 文本内部已经有空格（说明你在分段书写） | 交还空格，正常输入 |
| 光标不在文本末尾（正在改中间） | 不触发 |
| 拼音还没上屏（IME 组词中） | 不触发，空格交给输入法 |
| 文本没有中文 / 已经是译文 | 不触发 |
| 正在翻译中又按了空格 | 不再重复请求 |
| 前后按了 Ctrl / Alt / Shift + 空格 | 不触发 |

也就是说：**"一段连续的中文 + 结尾空格"** 才会触发。真要打空格却触发了，`Ctrl+Z` 一键回到原文。

---

## 四、配置

### 4.1 服务商

| 服务商 | Base URL | 默认 Model | 需要填 |
| --- | --- | --- | --- |
| **DeepSeek** | `https://api.deepseek.com/v1` | `deepseek-chat` | API Key |
| **DeepL** | `https://api-free.deepl.com` | `prefer_quality_optimized` | DeepL API Key（免费版以 `:fx` 结尾） |
| **百度千帆** | `https://qianfan.baidubce.com/v2` | `ernie-4.5-turbo-128k` | API Key（千帆 v2）或 API Key + Secret Key（旧版） |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-4o-mini` | API Key |
| **自定义** | 自填 | 自填 | 任意 OpenAI 兼容网关的 Key |

**DeepSeek**：`deepseek-chat` 快、便宜；`deepseek-reasoner` 会多想几秒，扩展已为它去掉 `temperature` 参数（该模型不接受）并只取最终答案。

**DeepL（v1.6.0 新增）**：

- 接口为 `POST {base}/v2/translate`，认证头 `Authorization: DeepL-Auth-Key <key>`，与 OpenAI 格式不同，由后台单独适配，前端无感。
- **免费版 / Pro 自动分流**：Key 以 `:fx` 结尾 → `https://api-free.deepl.com`；否则 → `https://api.deepl.com`。Base URL 填错也会自动纠正，不用手改。
- **模型选择**（`model_type`）：
  - `prefer_quality_optimized`（默认）：优先新一代高质量模型，语言对不支持时自动回退；
  - `quality_optimized`：强制高质量（延迟更高，部分语言对可能不可用）；
  - `latency_optimized`：优先低延迟（DeepL 默认行为）；
  - `classic`：不发送 `model_type` 参数，走旧版默认通道。
- **语气映射**：DeepL 没有 Prompt，扩展把语气接到 `formality` 上——商务正式 → `prefer_more`，自然日常 → `prefer_less`。该参数仅西语、法语（以及德/意等）支持，英语、阿语自动不发送，避免 400。
- **语种代码**：英 `EN-US`、西 `ES`、法 `FR`、阿 `AR`；`preserve_formatting` 开启，换行与排版尽量保留。
- **错误码**：401/403 → Key 或地址不匹配；**456 → 字符额度用尽**；429 → 限流；400 → 参数被拒（多为语气或模型不支持该语言对）。
- **字符额度查询**（v1.6.1）：设置页「测试连接」右边的「字符额度」按钮，调 `GET /v2/usage` 直接读出本月已用 / 上限 / 剩余 / 百分比与套餐类型，用量 ≥90% 标红提醒；只填了 Key 没保存也能查，按钮仅在服务商为 DeepL 时出现。

**百度两种模式自动判别**：
- Secret Key **留空** → 千帆 v2（Bearer `bce-v3/ALTAK-...`，OpenAI 兼容）。
- Secret Key **填上** → 旧版 AK/SK：先 `oauth/2.0/token` 换 access_token，再调 `rpc/2.0/ai_custom/v1/wenxinworkshop/chat/{model}`，Model 要填端点名。
- token 按有效期提前 5 分钟过期；报 110/111/336003 自动刷新并只重试一次。

### 4.2 触发方式（可多选，至少保留一个）

- **空格触发**（默认开）：`空格`
- **后缀触发**（默认关）：`//en` / `//es` / `//fr` / `//ar`
- **快捷键触发**（默认开）：`Alt+T` / `Ctrl(⌘)+Shift+E` / `Alt+Q` / `Ctrl(⌘)+Shift+T`
- **语言切换快捷键**（默认开）：`Alt+L` / `Ctrl(⌘)+Shift+L` / `Alt+K` / `Alt+Shift+L`

### 4.3 语言与语气

- **默认目标语言**：英语 / 西班牙语 / 法语 / 阿拉伯语。
- **启用的语言**：决定胶囊菜单与 `Alt+L` 循环里出现哪些语言，至少一种。
- **语气**：自然日常（聊天、口语）/ 商务正式（客户邮件、报价、合同）。

| 语言 | Prompt 取向 |
| --- | --- |
| 英语 | 现代自然英语，美式拼写 |
| 西班牙语 | 中立拉美西语（español neutro），避免地区俚语 |
| 法语 | 地道法语，明确规避英语式表达（anglicisme）与错重音 |
| 阿拉伯语 | 海湾商务阿语：现代标准阿语（فصحى）语法拼写 + 沙特/阿联酋商圈常用商务词汇，不用埃及/黎凡特方言 |

---

## 五、交互细节

**提示条（胶囊）**

- 位置：输入框右下角外侧；下方空间不够自动翻到上方；滚动、缩放跟随。
- 状态：`翻译中…`（转圈）→ `已翻译为法语  [FR ▾] [还原]`（5 秒）→ 自动消失。
- 语言菜单：点 `FR ▾` 展开四语小格，当前语言白底高亮；只启用一种语言时不展开。
- 失败：红色提示条写明原因（没配 Key、401、429、超时、额度不足……），停留 6.5 秒。
- 全部渲染在 Shadow DOM，不受网页 CSS 影响，也不污染网页样式。

**还原逻辑**

- 5 秒内 `Ctrl+Z` / `⌘Z`（抢在页面自身撤销逻辑之前处理）。
- 基于快照校验：译文被你自己改过就不再还原，避免覆盖手改内容。
- 阿语译文还原时，`dir` 属性一并回滚，不会把输入框永久改成 RTL。

---

## 六、富文本编辑器适配（为什么 WhatsApp Web 特殊）

WhatsApp Web 的聊天框不是普通 `contenteditable`，而是 React + **Lexical**（`div[contenteditable="true"][data-lexical-editor="true"]`）。它把文本状态存在自己的 JS 里，DOM 只是渲染结果。

| 老办法 | 在 Lexical 上的实际结果 |
| --- | --- |
| `execCommand('insertText')` | 返回 `true`（假成功），DOM 短暂变化后被 reconcile 回滚 |
| 直接改 `textContent` + 派发 `input` | 编辑器不认这个事件，下一帧把内容重置回内部 state |

所以本扩展的做法是：

1. `detectEditor()` 识别编辑器类型（Lexical / ProseMirror / Slate / Quill / 普通富文本）。
2. 按"模拟粘贴 → `execCommand` → `beforeinput` + DOM"依次尝试。**模拟粘贴**是合成 `ClipboardEvent('paste')` 并挂 `DataTransfer`，让编辑器走自己的粘贴管线，从而真正更新内部状态。
3. 每种策略写完都做**写入后校验**：30ms 轮询最多 6 次，命中后再等 140ms 复查（专抓"先变后回滚"）。
4. 全部失败时尽量恢复原文，并弹出红色提示"某编辑器拒绝了程序化写入"，不静默失败。

**诊断按钮**：设置面板 →「诊断当前输入框」，一次性读出输入框标签、`role`、`contenteditable`、识别到的编辑器类型、文本长度、焦点/选区、三个触发开关状态、6 层祖先链。定位不了时把这段文本贴到 issue 里即可。

> 更新扩展后必须刷新目标网页（`F5`），旧页面上跑的还是旧脚本。

---

## 七、架构

```
manifest.json   MV3 清单
background.js   多厂商适配层（DeepL / OpenAI 兼容 / 百度 AK-SK）+ 四语 Prompt + LRU 缓存 + 错误码
content.js      IME 状态机、空格/后缀/快捷键/换语键检测、DOM 安全替换、RTL 方向、语言菜单、还原、诊断
popup.*         服务商、接口配置、触发开关、语言启停、测试连接、重置百度 Token、缓存管理、诊断
```

**请求链路**

```
content.js  --sendMessage({type:'TRANSLATE'})-->  background.js
                                                    ├─ 命中缓存 → 直接返回
                                                    ├─ deepseek/openai/custom → {base}/chat/completions
                                                    ├─ deepl → {api-free|api}.deepl.com/v2/translate
                                                    ├─ baidu 无 SK → qianfan.baidubce.com/v2/chat/completions
                                                    └─ baidu 有 SK → token → aip.baidubce.com/rpc/.../chat/{model}
content.js  <--{ok, text | error, code}------------  background.js
```

**关键实现细节**

- 空格判定在 `keydown` 捕获阶段完成，命中才 `preventDefault`，否则完全不影响正常打字。
- 受控组件用原生 value setter 绕过 React 拦截，再派发 `InputEvent('input', {inputType:'insertReplacementText'})` 与 `change`。
- `busySet` 状态锁防重复请求；`suppressSet` 屏蔽自身派发的 input 防死循环；请求前后快照比对，内容变了就放弃覆盖。
- 语言状态两层：`sessionLang`（本页 `Alt+L` 临时指定）优先于设置里的 `defaultLang`；改默认设置即时作废临时值。
- 语言表（`content.js` / `background.js` / `popup.js` 各一份，改动三处同步）：

```js
en: { label: '英语',     code: 'EN', rtl: false }
es: { label: '西班牙语', code: 'ES', rtl: false }
fr: { label: '法语',     code: 'FR', rtl: false }
ar: { label: '阿拉伯语', code: 'AR', rtl: true  }
```

---

## 八、常见问题

**1. 按空格没翻译**
检查「空格触发」开关；文本内部是否已有空格；光标是否在末尾；输入法是否还在拼音状态；刚安装/更新是否刷新了页面。

**2. 我只想打空格，结果被翻译了**
`Ctrl+Z` 或点提示上的「还原」；嫌吵可以在设置里关掉空格触发，改用快捷键。

**3. 翻译后想换语言**
按 `Alt+L` 循环，或点提示上的 `EN ▾` 直选。换语言永远基于最初的原文重译，不会出现"英语→西语"的二次转译。

**4. 按了 Alt+L 没反应**
只在已启用的语言间循环，先确认勾了几种；若被站点或输入法占用，改「切换语言快捷键」；没有焦点在输入框里时不动作。

**5. 百度报鉴权失败 / 额度不足**
千帆 v2 需 `bce-v3/ALTAK-` 开头的 Key 且已开通对应模型；旧版需 AK/SK 配对并在控制台勾选服务，换 Key 后点「重置百度 Token」。额度类错误码 17/18 到百度智能云看用量。

**6. 提示「网络请求失败」/「缺少接口域名的访问授权」**
检查 Base URL 是否可达；回设置面板重新保存授权；内网证书拦截也会导致失败。

**6.1 DeepL 报鉴权失败 / 456**
Key 以 `:fx` 结尾的是免费版，必须走 `api-free.deepl.com`；不带 `:fx` 的是 Pro，走 `api.deepl.com`。扩展会按 Key 自动纠正地址，仍失败说明 Key 失效或复制的不是 API Key（DeepL 网页翻译订阅的账号密码不算）。456 = 当月字符额度用尽，控制台可查用量，等下月重置或升级套餐。

**7. 有的网站不支持**
Google Docs、Figma 这类 canvas 编辑器没有真实输入框，属于能力边界。

**8. 阿拉伯语看着不对齐 / 标点跑到左边**
扩展已按译文语言自动设 RTL；同一段里中阿混排时浏览器按 `dir="auto"` 以首字符判定，需要强制右对齐可在该站点手动排版。

---

## 九、隐私说明

- API Key / Secret Key 存在 `chrome.storage.sync`（浏览器账号加密同步），只发往你配置的接口域名。
- 百度 access_token 与翻译缓存只存本机 `chrome.storage.local`。
- 不注入远程脚本、不采集页面内容、不上报统计。
- 待翻译的文本会发送到你配置的大模型接口，涉及敏感内容请自行评估。

---

## 十、版本记录

**v1.6.1**
- DeepL 新增「字符额度」查询：`GET /v2/usage`，显示本月已用 / 上限 / 剩余 / 百分比 + 免费版或 Pro 标记，用量 ≥90% 标红。
- 按钮只在服务商选 DeepL 时出现，用当前输入框里的 Key 查询，无需先保存。

**v1.6.0**
- 新增 **DeepL** 接口：`/v2/translate` 适配、免费版/Pro 按 Key 自动分流、`model_type` 新一代模型可选（`prefer_quality_optimized` 等）、语气映射 `formality`、456 额度错误单独提示。
- 服务商选择器扩到五个，自定义网关横排占满一行。

**v1.5.0**
- 更名 **Boss翻译助手**，整理为可开源发布的仓库（补齐 LICENSE、.gitignore、README）。
- 功能与 v1.4.0 一致：四语翻译、`Alt+L` 换语、胶囊语言菜单、阿语 RTL、WhatsApp Web 适配、诊断面板。

**v1.4.0**
- 语言扩到四种（英/西/法/阿），Prompt 分语种调优。
- 新增 `Alt+L` 语言切换快捷键；胶囊换语按钮升级为四语菜单。
- 新增「启用的语言」多选；阿语自动 RTL 并在还原时回滚；缓存指纹加入 Prompt 版本。

**v1.3.0**
- 富文本写入改为三策略链 + 写入后校验，WhatsApp Web / Lexical 可正常替换。
- 新增「诊断当前输入框」。

**v1.2.0**
- 空格触发成为主触发方式，含防误触三重校验。
- 提示条新增换语种按钮；后缀触发默认关闭。

**v1.1.0**
- 多厂商接口：DeepSeek、百度千帆 v2、百度旧版 AK/SK、OpenAI、自定义。

**v1.0.0**
- 首发：后缀触发、快捷键、5 秒还原、IME 安全、受控组件与富文本兼容、Shadow DOM 提示、LRU 缓存。

---

## 十一、许可

MIT License，见 [LICENSE](LICENSE)。
