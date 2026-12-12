# B Kill · 代码结构说明

> 这份文档是给「以后要改功能的人」看的。
> 每个文件负责什么、想改某样东西该动哪里，都在这里。

---

## ⚠️ 铁律：所有点击只能用 page.mouse.click(x, y)

**这条规则不得违反，任何新功能、任何修改都要遵守。**

### 为什么

我们在 BOSS 上被检测封号过，根源就是点击方式。

| 点击方式 | `event.isTrusted` | BOSS 能否识别 | 实测结果 |
|---|---|---|---|
| `element.click()` | **false** | **能** | 一点打招呼就页面刷新、掉登录 |
| `element.dispatchEvent(new MouseEvent(...))` | **false** | **能** | 同上 |
| `page.mouse.click(x, y)` | **true** | **不能** | 连续 50 个打招呼零异常 |

`page.mouse.click()` 是 CloakBrowser 在浏览器内核层派发的真实鼠标事件，**和真人点击没有任何区别**。

`element.click()` 是 JS 合成事件，`isTrusted === false`，网站只要加一句：

```js
button.addEventListener('click', (e) => {
  if (!e.isTrusted) { /* 上报风控 */ }
});
```

就能识别出是脚本。

### 怎么写

**必须分两步：先在页面里算坐标，再回到 Node 侧点击。**

```js
// ① 在页面里：只找元素、算坐标，绝对不要点
const target = await page.evaluate(`(() => {
  const el = document.querySelector('.some-button');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
  };
  // ← 注意：这里绝不能写 el.click()
})()`);

// ② 在 Node 侧：用真实鼠标点
if (target) {
  await page.mouse.click(target.x, target.y);
}
```

### 滚动同理

```js
// ✅ 正确
await page.mouse.wheel(0, 600);

// ❌ 错误（JS 直接改 scrollTop，没有 wheel 事件）
element.scrollTop += 600;
```

### 现有代码里所有合规的交互点

`lib/browser.mjs` 里这几处是唯一允许的交互入口（行号会随改动移动，以自查命令的输出为准）：

| 行号 | 用途 |
|---|---|
| L765 | 点开岗位下拉 |
| L865 | 点选岗位项 |
| L846 | 滚动岗位下拉列表（`mouse.wheel`） |
| L912 | 采集时滚一屏（`scrollStep`） |
| L953 / L1000 | 滚到某张卡片 / 截完滚回原位 |
| L1026 | 点「打招呼 / 立即沟通」 |
| L1110 | 点弹层按钮（如「留在些页」） |

**新加功能就照这个写，不要发明新方式。**

### 元素在 iframe 里怎么办（2026-12-04 补）

BOSS 的候选人列表和岗位下拉都在 `https://www.zhipin.com/web/frame/recommend/` 这个 iframe 里，
**主 frame 只有导航栏**。踩过的两个坑：

| 坑 | 现象 | 正确做法 |
|---|---|---|
| 只在主 frame 找卡片 | 卡片数永远 0，报「页面上没有候选人卡片」 | `engine.findCardFrame()` 找到装着卡片的 frame |
| 主 frame 的 `.ui-dropmenu-label` | 读到的是**登录用户名**（不是岗位名） | 用 `engine.readJobLabelCandidates()`，跨 frame + 打分 |

页面内算出来的坐标是**相对那个 iframe** 的，点击前必须补偏移：

```js
const frame = await engine.findCardFrame();
const off = await engine._absOffset(frame);       // 累加所有祖先 frame 的偏移
await page.mouse.click(off.x + rect.x, off.y + rect.y);
```

不补偏移就会点到别的位置（或者点空），而且这种错点一样是 `isTrusted === true`，
浏览器不报错、页面也没反应，很难查。**改任何和 BOSS 页面交互的代码，先确认拿到的是哪个 frame。**

### 消息页（筛选台 / 请求简历）另有一套 frame

推荐页和消息页是**两个不同的 iframe**，不能共用缓存：

| 页面 | iframe | 里面有什么 | 用哪个方法找 |
|---|---|---|---|
| 推荐牛人 | `/web/frame/recommend/` | 候选人卡片、岗位下拉 | `findCardFrame()` |
| 消息 | `/web/frame/chat/` | 会话列表 | `_findChatFrame()` |

消息页右侧的「候选人信息区」（姓名/年龄/学历/期望/工作经历）在主 frame。
所以 `readChatProfile()` 会在会话 frame 找不到时退回主 frame，并把 iframe 偏移一起返回，
截图用 `page.screenshot({ clip })` 按「偏移 + frame 内坐标」裁。

**卡片结构也不一样**，必须分开解析：

| | 推荐页卡片 | 消息页信息区 |
|---|---|---|
| 解析函数 | `parseCardBlock()`（matcher.mjs） | `parseChatProfile()`（server.mjs） |
| 特征 | 「年龄 经验 学历」+ 期望 + 优势标签 | 「姓名 活跃度 年龄 经验 学历」+ 工作经历 + 沟通职位 + 期望 |
| 共同点 | 都产出 `scoreCandidate()` 能吃的结构 | 同左 |

### 换列表后怎么还能找到人

推荐页有「推荐 / 最新」两个列表。切过去再切回来，**DOM 会重建、列表回到顶部**，
采集时记的「第几张卡片」就指到别人身上了。

所以打招呼前一律按「姓名 + 年龄」重新定位：

```js
const idx = await engine.scrollToFind(cand.name, cand.age);  // 当前屏没有就自动往下翻
if (idx >= 0) await engine.greet(idx);
```

`scrollToFind` 会先看当前屏，没有就 `scrollToTop()` 回到顶部再一屏屏往下找。

### 怎么自查

改完代码后跑这四条，**前三条必须为空**：

```bash
# ① 合成点击：必须为空
grep -n "\.click()" lib/browser.mjs | grep -v "^\s*\*"

# ② 直接改滚动位置（没有 wheel 事件）：必须为空
grep -n "scrollTop\s*[+\-]?=" lib/browser.mjs

# ③ JS 滚动（scrollIntoView 同样不产生 wheel 事件）：必须为空
grep -n "scrollIntoView" lib/browser.mjs | grep -v "^\s*\*"

# ④ 所有真实交互点，应该能看到
grep -n "page\.mouse\.\(click\|wheel\|move\)" lib/browser.mjs
```

再补一条语法检查：

```bash
runtime\node.exe --check lib/browser.mjs
```

**验证滚轮是否真的作用到列表上**（只看代码看不出来）：

```powershell
Invoke-RestMethod "http://127.0.0.1:5188/api/browser/scroll" -Method POST `
  -Body '{"px":600}' -ContentType 'application/json'
# 返回 moved=true 才算生效；moved=false 说明鼠标没落在滚动容器上
```

---

## 〇、2026-12-12 清理与优化记录

这一轮把「扩展 + CDP」旧链路的残留全部清掉了，并做了几处性能优化。**改动前的完整备份**在
`_backups\boss-hr-radar_20261212-143701-pre-audit\`（含 zip）。

### 删掉的

| 内容 | 规模 | 为什么能删 |
|---|---|---|
| `extension/`（content/background/popup） | 5 文件 / 1107 行 | 服务端旧接口已停用，前端也没有入口；CloakBrowser 接管全部交互 |
| `lib/cdp.mjs` | 246 行 | 只服务旧 CDP 通道 |
| `server.mjs` 旧接口：`/api/extension/*`、`/api/shot/*`、`/api/click`、`/api/wheel`、`/api/browser/eval`、`/api/candidates/{parse,import,reparse}`、`/api/screen/probe*`、`/api/debug/profile` | 566 行 | 前端从不调用；`/api/extension/*` 本来就一律返回 disabled |
| `app.js` 死函数：`fmtFromNow / renderRhythm / openBossLogin / askSwitchJob / gotoRecommendPage / copyCandidateInfo` | 151 行 | 定义后从未被调用 |
| `styles.css` 死样式：接入页整段（`.connect-grid/.client/.paste/.parse-preview`）、`.ring`、`.slider-row` 等 20+ 条规则 | 约 60 行 | 对应页面已不存在 |
| `data/shots` 孤儿截图 | **1064 张 / 25.5 MB** | 没有任何候选人/筛选记录引用 |
| 根目录 `server.mjs.bak-*`、`_backup/`、`_tmp/` | — | 历史垃圾 |
| 废弃设置项 12 个：`maxPerRun`、`sessionMinutes`、`humanPauseChance`、`autoCollect`、`collectSessionMinutes`、`collectBreakMinutes`、`screenMaxPerRun`、`screenSessionMinutes`、`screenBreakMinutes`、`greetTemplate`、`retainDays`、`port` | — | 真正的闸门只看 `dailyLimit / minIntervalSec / jitterPct / failBreaker / breakMinutes`，其余没有任何代码读。启动时会自动从 `db.settings` 里清掉 |
| `/api/demo/seed` + `seedDemo()` + 前端 `#btn-demo` 绑定 | 48 + 10 行 | 页面早就没有「载入演示数据」入口了 |
| `/api/candidates/ingest` + `ingestCards()` | 10 + 95 行 | 旧扩展上报用的，前端从不调用（清空数据用的 `/api/demo/clear` 保留） |
| `demo/`（作品 Demo）、`deploy/`（静态托管）、`docs/自动沟通-实现方案.md` | 12 文件 / 1.8 MB | 与运行无关的展示/方案材料，备份里有 |

### 优化的

| 项 | 之前 | 现在 |
|---|---|---|
| `/api/state` 传输体积 | 166.5 KB / 次 | **27.5 KB**（gzip，压缩率 83%） |
| `app.js` / `index.html` 传输 | 94.7 KB / 14.7 KB | 31.5 KB / 4.9 KB（gzip） |
| BOSS 状态轮询 | 每 5 秒一次 | 每 10 秒一次 |
| 兜底轮询 | 每 8 秒必拉 | 6 秒内刚拿到数据就跳过 |
| 孤儿截图 | 只增不减 | **每次启动自动清理**（只删无引用的 jpg） |
| watchdog 与「关页面自动退出」 | 互相打架：退出后 15 秒又拉起 | 退出时写 `data/.user-exit` 标记，watchdog 看到就跳过这一次 |
| `watchdog.ps1` 编码 | UTF-8 无 BOM，PowerShell 5.1 会误解中文 | 存成 UTF-8 with BOM，解析 0 错误 |
| `watchdog.ps1` 启动 node | 依赖系统 PATH | 优先用 `runtime\node.exe` |

### 刻意没做的（风险大于收益）

- 把 `server.mjs`（4000+ 行、70 多个 `if (p === ...)`）拆成多个模块：重构面太大，容易在采集/筛选链路上引入回归
- 把 `db.json` 的日志拆表 / 改成追加写：涉及持久化核心，等数据量真的顶到再动
- 按 `retainDays` 删旧截图：会留下指向空文件的引用，需要配套改 UI；目前只清孤儿

---

## 一、目录结构


```
boss-hr-radar/
├── 启动.vbs                 桌面快捷方式调它（隐藏窗口启动）
├── 一键启动.bat             备用启动方式（带黑窗口，排查问题用）
├── watchdog.ps1            守护进程：服务挂了自动拉起
├── server.mjs              ★ 后端主程序（HTTP 服务 + 所有接口）
│
├── lib/                    后端模块
│   ├── store.mjs           ★ 数据存取（db.json 读写、备份、保险闸）
│   ├── matcher.mjs         ★ 筛选与打分（硬性条件、关键词匹配、解析卡片）
│   ├── parsers.mjs         岗位文本解析（粘贴岗位信息自动填表）
│   ├── browser.mjs         ★ CloakBrowser 引擎（打开页面、读卡片、真实鼠标点击）
│   ├── dnsfix.mjs          解析修正代理（CloakBrowser 授权校验要连外网）
│   ├── seats.mjs           会话名额查询 / 等待释放
│   └── scheduler.mjs       打招呼节奏控制（间隔、限流、熔断）
│
├── public/                 前端（浏览器里跑的）
│   ├── index.html          ★ 页面骨架（导航、各功能区的容器）
│   ├── app.js              ★ 前端逻辑（渲染、交互、调接口）
│   ├── styles.css          基础样式（深色主题）
│   ├── extra.css           补充样式（卡片、截图、小部件）
│   └── theme.css           简约主题（白/暖白/冷灰三套，用 ?t=1/2/3 预览）
│
│   （旧的 extension/ 扩展目录和 tools/cdp.mjs 已删：CloakBrowser 内核接管了全部交互）
│
├── tools/                  脚本工具
│   ├── launcher.mjs        启动调度（起服务、等健康检查、整理标签页）
│   ├── scan-orphan.mjs     扫孤儿文件 / 截图
│   └── selftest.mjs        自检
│
├── data/                   ★ 数据目录（不要手动改）
│   ├── db.json             全部数据：候选人、岗位、队列、日志
│   ├── shots/              候选人的卡片截图（启动时自动清孤儿）
│   └── backups/            自动备份（保留最近 10 份）
│
├── browser-profile/        专用浏览器的配置（登录状态在这里，别删）
└── runtime/                自带的 Node.js 运行时（不用装 Node）
```

---

## 二、数据流

> ⚠️ **本节描述的是 2026-12-04 之前的「扩展 + CDP」旧链路，已经删除**（见上面的清理记录）。
> 现在全部交互都在 `lib/browser.mjs` 里用 CloakBrowser 完成：
> `engine.collect()` 读卡片 → `server.mjs` 里同一套 `parseCardBlock + scoreCandidate` → 合格者 `engine.greet()` 当场打招呼；
> 截图是 `engine.shoot()` 直接截，不再经过扩展和 CDP。保留本节只为说明历史演进。

```
① 采集（旧版，已废弃）
   BOSS 页面
     ↓  extension/content.js 读 li.card-item
     ↓  每 8 张提交一次
   POST /api/extension/report
     ↓
   server.mjs  ingestCards()
     ↓  lib/matcher.mjs  parseCardBlock()  解析卡片文本
     ↓  lib/matcher.mjs  scoreCandidate()  算硬性条件 + 打分
   data/db.json

② 截图（旧版，已废弃）
   服务端返回 validKeys → content.js 逐个截图
     ↓  POST /api/shot/take  { hrKey, rect, off }
     ↓  lib/cdp.mjs  Page.captureScreenshot 按坐标裁剪
     ↓  POST /api/shot/attach  { hrKey, shotUrl }  立刻贴到候选人身上

③ 打招呼（旧版，已废弃）
   你在工作台点「打招呼」
     ↓  POST /api/candidates/bulk  { action: 'greet' }
     ↓  lib/scheduler.mjs 排进队列，控节奏
     ↓  扩展 poll 拿到任务 → 点 BOSS 的打招呼按钮
     ↓  POST /api/extension/report  { type: 'greet', ok: true }

④ 展示（仍然有效）
   前端靠 SSE 推送 + 8 秒兜底轮询拉 /api/state（已 gzip，约 28 KB）
     ↓  public/app.js  renderDesk()  渲染卡片列表
```

---

## 三、想改某个东西，该动哪里

### 加一个筛选条件

**四步，缺一不可：**

1. **前端表单**：`public/app.js` 的 `paintJobForm()` 里加输入框
   ```js
   <div class="field">
     <label>新条件（单位）</label>
     <input class="input" id="f-新字段" value="${j.新字段 ?? 0}"/>
   </div>
   ```

2. **前端绑定**：`public/app.js` 的 `bindJobForm()` 里
   ```js
   bind('#f-新字段', (e) => { j.新字段 = Number(e.target.value || 0); });
   ```

3. **后端保存白名单**：`server.mjs` 的 `POST /api/jobs` 里
   ```js
   新字段: Number(input.新字段) || 0,
   ```
   > ⚠️ 这里容易漏！不加的话前端传了也会被丢掉（之前 `recentJob` 就踩过这个坑）

4. **筛选逻辑**：`lib/matcher.mjs` 的 `scoreCandidate()` 里
   ```js
   if (hf.新开关 && Number(job.新字段) > 0) {
     if (不满足) hardFail.push('不符合的原因');
   }
   ```

**如果还要加硬性开关**：`public/app.js` 的开关列表里加一行
```js
['新开关', '开关上显示的文字'],
```
然后在 `server.mjs` 的 `hardFilter` 白名单里加 `新开关: !!input.hardFilter?.新开关,`

---

### 改卡片上显示的信息

- **布局**：`public/app.js` 的 `candCard()`
- **样式**：`public/extra.css` 里的 `.cand` 相关

卡片现在是 4 列网格：
```css
.cand { grid-template-columns: 34px 212px 1fr auto; }
/*                        勾选框  截图  内容  按钮 */
```

---

### 改采集速度

| 参数 | 位置 | 说明 |
|---|---|---|
| 滚动间隔 | `lib/store.mjs` 的 `scrollDelayMin/Max` | 数字越小越快，但防封风险高 |
| 单次滚动距离 | `extension/content.js` 的 `CFG.stepMin/stepMax` | 越大滚得越快，但可能漏卡片 |
| 每轮最多滚几次 | `lib/store.mjs` 的 `maxScrollPerRun` | |
| 每批采集张数 | 工作台「运行设置」里 | |
| 每几张提交一次 | `extension/content.js` 的 `sinceFlush >= 8` | 改小=更实时，改大=更省往返 |

**注意**：滚动间隔低于 400ms 有明显封号风险。

---

### 采集 / 筛选的暂停、关闭浏览器（2026-12-12 加）

**规则：关掉浏览器 = 这一轮作废，不保留翻页位置。采集台、筛选台一个规矩。**

原因：每次打开浏览器，BOSS 都会重新拉一遍列表（推荐页卡片 DOM 重建、消息页未读重排），
旧的「翻到第几屏 / 第几张卡片 / 第几个会话」指的全是别人了。接着采只会截错图、对着空气点按钮。

所以现在的行为：

| 场景 | 结果 |
|---|---|
| 点「暂停采集 / 暂停筛选」 | 循环停在 `waitIfPaused` 里等，点「恢复」原地接着跑（浏览器还开着） |
| 暂停中把浏览器关掉 | **这一轮直接结束**：状态从「已暂停」变「已结束」，按钮变回「暂停采集 / 暂停筛选」 |
| 正在跑的时候关浏览器 | 同上，立刻结束，不用等循环自己超时报错 |
| 想继续 | 重新点「开始采集并打招呼 / 开始筛选」，会重走岗位校验。已经采到 / 筛到的人都在库里，不会丢 |

关键落点：

| 做什么 | 在哪 |
|---|---|
| 关窗 / 崩溃 / 主动关浏览器时发通知 | `lib/browser.mjs` 的 `reset()` 和 `close()` → `engine.onGone` |
| 收到通知就把采集、筛选会话一起作废并改界面状态 | `server.mjs` 顶部的 `engine.onGone` |
| 循环被外部中止时不要谎报「采集完成」 | `runBrowserCollect()` 末尾的 `runtime.collect !== st` 判断 |
| 暂停接口在「没有在跑」时不要只翻标志位 | `/api/collect/pause`、`/api/screen/pause` 里的 `needResume` / `needStart` |
| 按钮文案 | `public/app.js`：`renderCollectStatus()` / `renderScreen()`，`paused ? 恢复 : 暂停` |

> 暂停状态只在**浏览器还开着**的时候才有效。服务重启同理：`runtime.collect` / `runtime.screen` 在内存里，重启就归零。

### 左下角「浏览器连接」卡（2026-12-12 改）

原来还有一张独立的「名额状态」卡片，已按需求删掉（`#seat-card` 及其轮询 JS 都移除，`extra.css` 里的样式留着没用了）。

现在连接卡只有三种状态，`public/app.js` 的 `browserConnState()` 决定：

| 状态 | 文案 | 副标题 |
|---|---|---|
| 未连接 | 浏览器未连接 | 点下面的按钮打开专用 BOSS 浏览器 |
| 正在连接 | 浏览器正在连接 | 启动中，请耐心等待（名额没释放时会把引擎的「会话名额占用 1/1，已等 N 秒」带出来） |
| 已连接 | 浏览器已连接 | 岗位已对齐：xxx / 点下面的按钮打开专用 BOSS 浏览器 |

判定依据：`/api/boss/status` 和 `/api/browser/status` 都返回 `starting`（= `!!engine.starting`），
前端再加上点击时置的 `S.browserStarting`，所以在等授权校验、等会话名额的整个过程中都会显示「正在连接」。

---

### 改页面的样子

- **配色**：`public/styles.css` 顶部的 `:root` 变量
  ```css
  --bg: #070b14;       /* 背景 */
  --text: #e8eefb;     /* 文字 */
  --teal: #2dd4bf;     /* 主色（按钮、强调）*/
  --rose: #fb7185;     /* 警示色 */
  ```

- **简约主题**：`public/theme.css`，三套可选
  - `?t=1` 纯白极简
  - `?t=2` 暖白杂志
  - `?t=3` 冷灰办公
  - 想设为默认：改 `public/index.html` 里那行脚本，把 `_t` 写死

---

### 改打招呼的节奏

`lib/store.mjs` 的默认值（改完重启生效）：

```js
dailyLimit: 18,        // 每天最多打几个招呼
minIntervalSec: 180,   // 两条之间至少隔多久（秒）
jitterPct: 55,         // 间隔随机浮动百分比
maxPerRun: 5,          // 一轮最多打几个
sessionMinutes: 20,    // 连续工作多久强制休息
breakMinutes: 12,      // 休息多久
failBreaker: 3,        // 连续失败几次触发熔断
```

**改完这些值，已有的岗位不会自动更新**——需要在「运行设置」里手动调，或者删掉 `data/db.json` 里的 `settings` 字段让它重新初始化。

---

### 改卡片解析规则

`lib/matcher.mjs` 的 `parseCardBlock()`：

- **姓名**：`pickName()`
- **年龄**：`parseAge()`
- **性别**：`parseGender()`（从头像右下角的 SVG 图标读）
- **学历**：`parseEdu()`
- **工作经历**：在 `parseCardBlock()` 里，匹配日期行的正则
- **在职状态**：正则 `/(离职|在职)\s*[-—–]\s*([^\s\n]{2,10})/`

**BOSS 改版后如果读不到数据**，先看这里。

---

## 四、启动链路

```
桌面 B Kill.lnk
  → wscript.exe（隐藏窗口）
     → 启动.vbs
        ├→ runtime\node.exe tools\launcher.mjs   （后台起服务）
        ├→ 等 http://127.0.0.1:5188/api/health 通过
        ├→ 启动 Chrome（--remote-debugging-port=9222，用 chrome-profile）
        ├→ 打开工作台页面
        └→ runtime\node.exe tools\load-ext.mjs   （加载扩展）
```

**端口**：
- 工作台：5188
- Chrome 调试：9222

**如果 5188 被占用**，服务起不来——改 `lib/store.mjs` 的 `port`。

---

## 五、改代码时的注意事项

### ① 改数据只能用接口，不要手改 db.json

`data/db.json` 是程序独占的文件。手动改容易：
- 破坏 JSON 格式 → 服务起不来
- 字段类型不对 → 运行时报错

**正确做法**：调接口改，或者在工作台界面操作。

### ② 岗位配置的字段有白名单

`server.mjs` 的 `POST /api/jobs` 是**逐字段白名单**。

前端传了新字段但白名单里没有 → **静默丢弃**，不报错。

**这是最容易踩的坑**。加字段时一定检查这里。

### ③ 前端 HTML 结构容易破坏布局

`paintJobForm()` 返回的是一大段模板字符串，`<div>` 必须配对。

**多一个或少一个 `</div>`，整个表单会塌成单列**。

改完用 `node --check public/app.js` 只能查语法，**HTML 配平要肉眼看**。

### ④ 改了扩展要重载

改 `extension/*.js` 后：
1. 跑 `runtime\node.exe tools\load-ext.mjs <扩展目录>`
2. **刷新 BOSS 页面**（旧脚本还在页面里）

### ⑤ 服务端改了要重启

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*server.mjs*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Process -FilePath ".\runtime\node.exe" -ArgumentList "server.mjs" -WorkingDirectory (Get-Location) -WindowStyle Hidden -RedirectStandardOutput "server.out.log" -RedirectStandardError "server.err.log"
```

### ⑥ 数据保险闸

`lib/store.mjs` 的 `init()` 里有一条保护：

> 如果主库的候选人明显少于最大备份（不到一半），自动用备份恢复

这是为了防止「写坏了把几千人清空」。

**如果你确实要清空数据库**，先把 `data/backups/` 里的文件挪走，否则会被自动恢复。

---

## 六、当前功能清单

### 岗位要求

**基础信息**：岗位名称、工作地点、薪资上限、年龄范围、最低学历、经验下限、空窗期上限、平均在职下限、在职状态、性别要求、班制关键词、排除任职企业

**筛选关键词**：必备条件（可设为硬性）

**硬性条件开关**（14 个）：
年龄、学历、薪资、城市、必备条件、经验、之前沟通过、最近一份工作匹配、空窗期、平均在职、在职状态、性别、排除企业

**按钮**：保存 / 二次筛选 / 删除此岗位

### 工作台

- KPI：候选人池 / 符合条件 / 今日已打招呼 / 待发队列
- 筛选标签：全部 / 符合条件 / 已打招呼 / 已淘汰
- 卡片：勾选框 + 截图 + 信息 + 打招呼/淘汰按钮
- 批量操作：全选 / 批量打招呼 / 批量淘汰

### 其它

- 打招呼队列（节奏控制、熔断）
- 接入浏览器（扩展安装、BOSS 登录）
- 运行设置（风控参数、导出 Excel）
- 二次筛选（按最新条件重筛全库，给出变化统计）

---

## 七、已知的限制

| 限制 | 说明 |
|---|---|
| 截图需要 Chrome 在跑 | 靠 CDP 连浏览器截，浏览器关了截不了 |
| BOSS 改版会失效 | 卡片结构变了就要改 `parseCardBlock()` 和 `content.js` 的选择器 |
| 性别靠图标识别 | 卡片上没有文字性别，读的是头像右下角的 SVG |
| 桌面图标只能是默认 | 这台机器的 Windows 不读外部图标文件，只能显示 wscript 的图标 |
| 未签名程序会被 SmartScreen 拦 | 所以没用 exe 方案，改回了 vbs |

---

## 八、当前是「只读安全模式」（2026-12-03 定案）

> ⚠️ **这一节已经过期（2026-12-04）。** 现在跑的是 CloakBrowser 内核版：
> 没有 `--remote-debugging-port`，`navigator.webdriver = false`，
> `settings.autoGreet` 已恢复为 `true`，`engine.greet()` 也实现了完整点击 + 成功判定。
> 下面保留的是当时为什么改成只读的推理过程，**不要按这里的分工去改代码**。
> 真要看当前实现，以第一节「铁律」和 `lib/browser.mjs` 为准。

### 为什么改成只读

先做了三轮反检测改造（清 DOM 标记、CDP 真实点击、贝塞尔轨迹、滚轮事件），
**实测仍然被识别**——一测就页面刷新。

原理上说清楚：工具靠 `--remote-debugging-port` 遥控浏览器，
只要这个端口开着，浏览器就处于「可被程序控制」状态，页面 JS 有几十种方式能探出来。
这是架构层面的问题，改点击方式解决不了。

所以最终方案：**彻底不碰 BOSS 的写操作，只做只读的采集和筛选。**

### 现在的分工

| 工具做 | 你做 |
|---|---|
| 采集候选人卡片（只读页面内容） | 看筛选结果 |
| 按你的条件筛掉不符合的 | 点「复制 · 去打招呼」拿到名字 |
| 给通过的人截卡片图 | 去 BOSS 搜这个名字 |
| 导出 Excel | 手动点打招呼 |
| 二次筛选（条件改了重筛全库） | |

**自动打招呼在三处被切断**：

```js
// ① lib/store.mjs —— 默认关闭
autoGreet: false,

// ② server.mjs —— nextGreetTask 直接返回 null
function nextGreetTask() {
  return null;    // 想恢复：删掉这行 + 把 autoGreet 改成 true
  ...
}

// ③ extension/content.js —— 收到 greet 任务也只回报失败，不执行
else if (task.type === 'greet') {
  setStatus('已停用自动打招呼', 'err');
  await send({ kind: 'report', payload: { ok: false, error: '自动打招呼已停用（安全模式）' } });
}
```

### 为什么这样是安全的

- **采集**：只是读取页面已经渲染出来的文字和图片，不点击、不发消息，不产生写操作
- **截图**：`Page.captureScreenshot` 读的是渲染结果
- **筛选**：纯本地计算
- **打招呼**：完全由你在 BOSS 界面上手动点，和工具无关

BOSS 的风控重点在「写操作」（发消息、投简历、改状态），只读行为风险低得多。

### 工作台上的变化

| 之前 | 现在 |
|---|---|
| 卡片上「打招呼」按钮 | **「复制 · 去打招呼」**：复制姓名+年龄+学历+期望职位到剪贴板 |
| 「批量打招呼」 | **「批量复制信息」**：把选中的人拼成多行文本一次复制 |

复制出来的格式：

```
张三 · 28岁 · 高中 · 生产组长/拉长 · 示例市
李四 · 35岁 · 大专 · 品质主管 · 示例市
```

拿去 BOSS 搜索框里逐个搜就行。

### 想恢复自动打招呼

三步都改回来：

1. `lib/store.mjs` 的 `autoGreet: false` → `true`
2. `server.mjs` 的 `nextGreetTask()` 里删掉 `return null;`
3. `extension/content.js` 的 greet 分支改回 `await doGreet(task)`

**但不建议**——那是把账号往火坑里推。


---

## 八、反检测改造（2026-12-03）

### 背景

BOSS 检测到「使用第三方招聘管理系统、插件、外挂」，账号被限制 web 端登录 24 小时。
改造目标：把能被页面脚本检测到的技术特征全部消掉。

### 改了三条（第四条「降低频率」按要求保留原样）

**① 页面上不留任何标记**

| 之前（等于自报身份） | 现在 |
|---|---|
| `document.documentElement.setAttribute('data-hr-radar', ...)` | 删掉 |
| `el.dataset.hrRadarKey = 'hr-xxx'`（每张卡片都有） | 改成 `WeakMap` + `Map`，只在内存里 |
| `hud.id = 'hr-radar-hud'` | 改成 `class="bkl-float"` |

BOSS 的脚本跑一句 `querySelectorAll('[data-hr-radar]')` 就能发现工具，所以这条最关键。

**② 点击改成真实鼠标事件**

```js
// 之前：合成事件，event.isTrusted === false，网站一查就知道是脚本点的
btn.click();

// 现在：算出绝对坐标，交给服务端用 CDP 派发
const rect = btn.getBoundingClientRect();
const off = viewportOffset();       // 累加所有父 frame 的偏移
const cx = Math.round(off.x + rect.left + rect.width / 2);
const cy = Math.round(off.y + rect.top + rect.height / 2);
await send({ kind: 'click', x: cx, y: cy });
```

服务端 `/api/click` 用 `Input.dispatchMouseEvent` 发 `mouseMoved → mousePressed → mouseReleased`，
浏览器认定是真人点击（`isTrusted === true`）。

**③ 打招呼成功判定改成看按钮变化**

- 之前：页面出现「打招呼成功」才算成功 → BOSS 不弹这个字就误判
- 现在：卡片上的「打招呼」按钮消失 / 变成「继续沟通」→ 才算真发出去了
- 超时没变化 → **判失败**（不再当成功）

### 相关代码位置

| 内容 | 文件 | 函数 / 位置 |
|---|---|---|
| key 内存管理 | `extension/content.js` | `ensureKey` / `elByKey` |
| 真实点击（扩展端） | `extension/content.js` | `clickReal` |
| 点击转发 | `extension/background.js` | `msg.kind === 'click'` |
| 真实点击（服务端） | `server.mjs` | `/api/click` |
| 打招呼成功判定 | `extension/content.js` | `waitGreetResult` |

### 仍然存在、消不掉的特征

| 特征 | 说明 |
|---|---|
| `--remote-debugging-port=9222` | 截图依赖 CDP，不能关 |
| 扩展本身 | Chrome 里可见，但页面脚本看不到 |
| 操作频率 | 已随机化，但仍是分钟级 |

**改造只能降低概率，不能保证不被识别。账号已经被标记过一次，后续检测会更敏感。**

