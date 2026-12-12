/**
 * BOSS 直聘浏览器引擎 —— CloakBrowser 版
 *
 * 为什么换掉原来的方案：
 *   原来是 Chrome 扩展 + CDP（--remote-debugging-port）遥控浏览器。
 *   实测证明这条路必被 BOSS 检测：一点「立即沟通」页面就刷新、登录失效。
 *   原因是 CDP 端口开着的时候 navigator.webdriver = true，页面一查就露。
 *
 *   现在换成 CloakBrowser：内核级 C++ 补丁，navigator.webdriver = false，
 *   TLS 指纹和真 Chrome 一致，实测连续 50 个打招呼零异常。
 *
 * 对外接口：
 *   const eng = new BossEngine({ profileDir, headless });
 *   await eng.start();                    // 启动浏览器
 *   await eng.openJobs();                 // 打开职位列表
 *   const cards = await eng.collect();    // 采集当前可见的候选人卡片
 *   await eng.shoot(key, outPath);        // 截某张卡片的图
 *   await eng.greet(key);                 // 给某个候选人打招呼
 *   await eng.scrollStep(px);             // 滚一屏
 *   await eng.close();                    // 关闭（必须调，否则占着会话名额）
 */

import { launchPersistentContext } from 'cloakbrowser';
import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ─────────────── 临时目录 ───────────────
 * Playwright 启动时会在 %TEMP% 里 mkdtemp 建工作目录。
 * 火绒这类安全软件会把「程序在 Temp 里批量建目录」当成勒索行为拦掉，报错：
 *   EPERM: operation not permitted, mkdtemp '...\Temp\playwright-artifacts-XXXXXX'
 *
 * 解决：把临时目录指到项目自己的 _tmp 里。
 * 项目目录是你自己创建使用的，不会被安全软件当成可疑路径。
 */
const __projDir = path.dirname(fileURLToPath(import.meta.url)).replace(/[\\\\/]lib$/, '');
const __tmpDir = path.join(__projDir, '_tmp');
try {
  if (!existsSync(__tmpDir)) mkdirSync(__tmpDir, { recursive: true });
  process.env.TEMP = __tmpDir;
  process.env.TMP = __tmpDir;
  process.env.TMPDIR = __tmpDir;
} catch { /* 设不上就用系统默认 */ }


/* ───────────────────────── 页面内执行的脚本 ───────────────────────── */

/**
 * 岗位词元：只有命中这些词的片段才参与「词元级」比对。
 * 不这么限制的话，「质检员 _ 示例市」和「普工/操作工（示例市）」会因为城市名相同被判成同一岗位。
 */
const JOB_TOKEN_RE = /(普工|操作工|操作员|普车|数车|CNC|焊工|电工|钳工|叉车|组装|包装|装配|分拣|理货|质检|品检|品保|品质|检验|测试|IQC|OQC|IPQC|QC|QA|SQE|仓管|物料|生产|车间|组长|班长|线长|领班|主管|经理|工程|技术员|技师|技工|学徒|工人|员工|售后|安装|维修|保养|物流|司机|配送|客服|销售|运营|采购|专员|助理|文员|会计|人事|行政|设计|厨师|保安|保洁)/i;

/**
 * 判断两个岗位名是不是指同一个岗位。
 * BOSS 上的写法很多：「生产组长/拉长 _ 示例市 9-12K」「普工 _ 示例市 5-7K」
 * 工作台里可能写「生产组长（SMT或DIP）」「普工/操作工（示例市·两班倒）」，要能认出来。
 *
 * server.mjs 的 jobNamesMatch 直接委托这个函数，全项目只有这一套判定逻辑。
 */
export function jobNameMatch(a, b) {
  const norm = (s) => String(s || '')
    .replace(/[\s　]+/g, '')
    .replace(/[_·|｜]/g, '')
    .trim();
  const A = norm(a);
  const B = norm(b);
  if (!A || !B) return false;
  if (A === B) return true;
  if (A.includes(B) || B.includes(A)) return true;

  // 取「/」「（」「-」前的核心词比对，比如「生产组长/拉长」→「生产组长」
  const core = (s) => s.split(/[/（(—]/).filter(Boolean)[0] || s;
  const ca = core(A);
  const cb = core(B);
  if (ca.length >= 2 && cb.length >= 2) {
    if (ca === cb) return true;
    if (ca.includes(cb) || cb.includes(ca)) return true;
    // 前 3 个字一致也认（「生产组长」vs「生产组长SMT」）
    if (ca.slice(0, 3) === cb.slice(0, 3) && ca.length >= 3) return true;
  }

  // 词元级：把岗位名按分隔符切成词，只拿「像岗位」的词互相比。
  // 这样「操作工 _ 示例市 5-7K」能对上「普工/操作工（示例市·两班倒）」，
  // 而「质检员 _ 示例市」不会被误判成「普工/操作工（示例市）」（城市相同但岗位不同）。
  const tokens = (s) => String(s).split(/[\s　_·|｜/／、,，+＋—\-()（）【】[\]]+/).filter((t) => t.length >= 2);
  const jobTokens = (arr) => arr.filter((t) => JOB_TOKEN_RE.test(t));
  const ja = jobTokens(tokens(a));
  const jb = jobTokens(tokens(b));
  for (const t of ja) {
    if (jb.some((u) => u === t || u.includes(t) || t.includes(u))) return true;
  }
  return false;
}

/** 找出页面上所有候选人卡片（招聘端推荐牛人页） */
const SCRIPT_FIND_CARDS = `(() => {
  const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
  let nodes = [];
  for (const s of sels) {
    const n = [...document.querySelectorAll(s)];
    if (n.length > nodes.length) nodes = n;
  }
  return nodes.length;
})()`;

/** 采集所有卡片的信息（返回纯数据，服务端用 parseCardBlock 解析） */
const SCRIPT_COLLECT = `(() => {
  const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
  let nodes = [];
  for (const s of sels) {
    const n = [...document.querySelectorAll(s)];
    if (n.length > nodes.length) nodes = n;
  }

  const out = [];
  // 注意：这里必须记录 domIndex（卡片在 nodes 数组里的真实位置）。
  // 因为下面会跳过内容太短的卡片，导致 out 的下标和 DOM 的下标对不上。
  // shoot() 和 greet() 都按 DOM 位置定位元素，用 out 的下标会点错人。
  for (let domIndex = 0; domIndex < nodes.length; domIndex++) {
    const el = nodes[domIndex];
    const t = (el.innerText || '').slice(0, 2600);
    if (t.length < 30) continue;

    // 性别：读头像右下角的小图标 <use xlink:href="#icon-icon-man|woman">
    let gender = '';
    try {
      const use = el.querySelector('svg.gender use, use[href*="icon-man"], use[href*="icon-woman"]');
      if (use) {
        const h = String(use.getAttribute('xlink:href') || use.getAttribute('href') || '');
        if (/woman/i.test(h)) gender = '女';
        else if (/man/i.test(h)) gender = '男';
      }
    } catch {}

    // 之前沟通过的记号：BOSS 卡片右上角那个小人/对话图标。
    // 之前只认 chat-history，实测匹配不上（开关开了也不生效），这里放宽到
    // 常见的几种 class / href / title，再加文字兜底。
    let contacted = false;
    try {
      contacted = [...el.querySelectorAll('svg, use, i, span, em')].some((n) => {
        const cls = String(n.className?.baseVal ?? n.className ?? '');
        const h = n.getAttribute?.('xlink:href') || n.getAttribute?.('href') || '';
        const title = String(n.getAttribute?.('title') || '');
        return /chat-history|icon-chat|chat-flag|contacted|has-chat/i.test(cls + ' ' + h + ' ' + title);
      });
      if (!contacted && /已沟通|沟通过/.test(t)) contacted = true;
    } catch {}

    // 头像和详情链接
    let avatar = '';
    let profileUrl = '';
    try {
      const img = el.querySelector('img');
      if (img && img.src && /^https?:/.test(img.src)) avatar = img.src.slice(0, 400);
      const a = el.querySelector('a[href*="/geek/"], a[href*="/user/"]') || el.closest('a');
      if (a && a.href) profileUrl = a.href.slice(0, 400);
    } catch {}

    // 内容和位置一起返回，服务端用来生成稳定 key
    const r = el.getBoundingClientRect();
    out.push({
      domIndex,                       // ← 真实 DOM 位置，截图和打招呼都用它
      rawText: gender ? (t + '\\n性别:' + gender) : t,
      gender,
      contacted,
      avatar,
      profileUrl,
      top: Math.round(r.top),
      height: Math.round(r.height),
    });
  }
  return out;
})()`;

/**
 * 只测量某张卡片在视口里的位置，不滚动、不点击。
 *
 * 这里刻意不用 scrollIntoView：ARCHITECTURE.md 的铁律要求滚动只能走
 * page.mouse.wheel，JS 直接改滚动位置会在「没有 wheel 事件」这点上露馅。
 * 所以页面内只负责算「还差多少」，真正的滚动回 Node 侧用滚轮做。
 */
const makeScriptMeasure = (idx) => `(() => {
  const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
  let nodes = [];
  for (const s of sels) {
    const n = [...document.querySelectorAll(s)];
    if (n.length > nodes.length) nodes = n;
  }
  const el = nodes[${idx}];
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight || 900;
  return {
    top: Math.round(r.top),
    bottom: Math.round(r.bottom),
    height: Math.round(r.height),
    vh,
    fullyVisible: r.top >= 0 && r.bottom <= vh,
    // 把卡片中心对到视口中心要滚多少（正数=向下）
    delta: Math.round(r.top + r.height / 2 - vh / 2),
  };
})()`;

/** 找卡片上的「打招呼」按钮（带命中校验） */
const makeScriptFindGreet = (idx) => `(() => {
  const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
  let nodes = [];
  for (const s of sels) {
    const n = [...document.querySelectorAll(s)];
    if (n.length > nodes.length) nodes = n;
  }
  const card = nodes[${idx}];
  if (!card) return null;

  const wanted = /^(打招呼|立即沟通|沟通|聊一聊|立即开聊|发起沟通)$/;
  const hits = [];
  for (const el of card.querySelectorAll('button, a, span, div')) {
    const txt = (el.innerText || '').trim();
    if (!wanted.test(txt)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 12) continue;
    hits.push(el);
  }
  if (!hits.length) return null;

  // 取最内层
  let best = hits[0];
  for (const el of hits) if (best.contains(el)) best = el;

  // 往上找可点的 button/a
  let node = best;
  for (let i = 0; i < 3 && node; i++) {
    if (node.tagName === 'BUTTON' || node.tagName === 'A') break;
    node = node.parentElement;
    if (node && node.closest('li.card-item, .candidate-card-wrap') !== card) break;
  }
  const target = node || best;
  const r = target.getBoundingClientRect();
  const cx = Math.round(r.left + r.width / 2);
  const cy = Math.round(r.top + r.height / 2);

  // 命中校验：这个坐标点下去，命中的是不是按钮自己
  const hit = document.elementFromPoint(cx, cy);
  if (!hit) return null;
  if (!(target.contains(hit) || hit.contains(target))) return null;

  return { x: cx, y: cy, text: (target.innerText || '').trim().slice(0, 10) };
})()`;

/**
 * 在「单个 frame」里找岗位下拉当前值的所有候选，并逐条打分。
 *
 * 为什么需要打分：BOSS 的 `.ui-dropmenu-label` 是个通用下拉组件类，
 * 页面上第一个命中的往往是顶部右上角的**账号菜单**（读到的是用户名，不是岗位名）。
 * 实测读到过「某某」——正是登录账号的名字。
 *
 * 所以这里不取「第一个命中」，而是把所有像岗位的文本都捞出来打分，
 * 由调用方跨 frame 汇总后取最高分。
 */
const SCRIPT_JOB_LABEL = `(() => {
  const SELS = [
    '.ui-dropmenu-label',
    '[class*="job-select"] [class*="label"]',
    '[class*="jobSelect"] [class*="label"]',
    '.chat-job-select .label',
    '[class*="dropdown"] [class*="current"]',
    '[class*="current-job"]',
    '[class*="job-name"]',
  ];

  // 岗位词：命中说明这串文字像岗位名
  const JOB = /(普工|操作工|组长|班组长|班长|领班|主管|经理|工程师|技师|质检|品质|生产|车间|装配|打包|包装|叉车|学徒|专员|助理|销售|运营|店长|主任|司机|仓管|文员|采购|SQE|QC|QA|技术员|技工|工人|员工|顾问|设计|会计|人事|行政|厨师|保安|保洁|客服|普车|数车|CNC|焊工|电工|钳工)/i;
  // 界面词：命中说明这是导航/菜单，不是岗位
  const BAD = /(我的|消息|简历|收藏|设置|退出|登录|注册|帮助|客服|反馈|下载|招聘规范|账号权益|面试|招聘数据|职位管理|推荐牛人|搜索|互动|提效道具|更多|切换|管理|首页|通知)/;

  const vw = window.innerWidth || 1440;
  const out = [];

  const push = (el) => {
    if (!el) return;
    const raw = String(el.textContent || '').trim().replace(/[\\s\\u3000]+/g, ' ');
    if (!raw || raw.length > 40) return;

    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 8) return;

    let sc = 0;
    if (/[_·|｜]/.test(raw)) sc += 30;                            // 「岗位 _ 城市 薪资」这种写法
    if (/\\d+\\s*[-~－—]\\s*\\d+\\s*[Kk千]/.test(raw)) sc += 40;      // 8-11K
    if (/[（(]/.test(raw)) sc += 8;
    if (JOB.test(raw)) sc += 35;
    // 消息页的岗位栏就是「全部职位」这四个字 —— 它不含任何岗位词，
    // 以前还会被 BAD 里的「全部」扣分，结果读岗位读成了导航里的「更多」。
    if (/^全部职位/.test(raw)) sc += 55;
    if (BAD.test(raw)) sc -= 60;
    // 纯人名：2-4 个汉字、没有任何岗位特征 → 多半是账号名/候选人名
    if (/^[\\u4e00-\\u9fa5]{2,4}$/.test(raw) && !JOB.test(raw)) sc -= 45;
    // 位置：内容区顶部最像工具条
    if (r.top >= 0 && r.top < 200) sc += 12;
    if (r.top < 60 && r.left > vw - 420) sc -= 70;                 // 右上角导航 / 账号区
    if (r.left < 240) sc -= 25;                                    // 左侧菜单
    if (el.closest('header, [class*="nav-"], [class*="navbar"], [class*="menu-"], [class*="sidebar"]')) sc -= 40;

    out.push({
      text: raw.slice(0, 60),
      score: sc,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      cls: String(el.className || '').slice(0, 60),
    });
  };

  for (const s of SELS) {
    try { for (const el of document.querySelectorAll(s)) push(el); } catch (e) {}
  }

  // 兜底：选择器全失效时，在内容区顶部捞「像岗位」的短文本
  try {
    const box = document.querySelector('[class*="job"], [class*="position"], [class*="toolbar"]') || document.body;
    let n = 0;
    for (const el of box.querySelectorAll('div, span, a')) {
      if (n >= 40) break;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 14) continue;
      if (r.top < 0 || r.top > 200) continue;
      if (el.children.length > 2) continue;
      const t = String(el.textContent || '').trim().replace(/[\\s\\u3000]+/g, ' ');
      if (!t || t.length < 2 || t.length > 40) continue;
      if (!JOB.test(t) && !/\\d+\\s*[-~]\\s*\\d+\\s*[Kk]/.test(t)) continue;
      push(el);
      n++;
    }
  } catch (e) {}

  // 同一段文字只留分最高的那条
  const best = new Map();
  for (const c of out) {
    const prev = best.get(c.text);
    if (!prev || prev.score < c.score) best.set(c.text, c);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 8);
})()`;

/* ───────────────────────── 引擎 ───────────────────────── */

export class BossEngine {
  constructor(opts = {}) {
    this.profileDir = opts.profileDir || 'browser-profile';
    this.headless = opts.headless ?? false;
    // 代理：CloakBrowser 启动时要连自己的授权服务器校验，
    // 网络不通就起不来（报 "couldn't verify your license"）。
    // 形如 http://127.0.0.1:7890，空字符串 = 直连。
    this.proxy = opts.proxy || '';
    this.context = null;
    this.page = null;
    this._cardFrame = null;   // 缓存「装着候选人卡片」的 frame（BOSS 的列表在 iframe 里）
    this._chatFrame = null;   // 消息页的会话列表 frame
    this.lastCloseAt = 0;     // 上次关闭时间：前端用它算「还要等几秒才能再启动」
    this.lastError = '';
    // 浏览器被关掉/崩溃时的回调。上层（server.mjs）用它立刻把这一轮采集结束掉，
    // 免得界面一直停在「恢复采集」上（BOSS 页面一重开就是新的列表，旧位置没意义）。
    this.onGone = null;
  }

  get running() {
    return !!(this.context && this.page && !this.page.isClosed?.());
  }

  /** 启动浏览器（幂等：重复调用不会开第二个） */
  /**
   * 启动浏览器。
   * @param {string} [navigateTo] 启动后直接导航到这个地址（比如 BOSS 推荐页）
   */
  async start(navigateTo) {
    if (this.running) {      // 已经在跑：如果指定了目标地址而当前不在那儿，就导航过去
      if (navigateTo) {
        const cur = this.page ? this.page.url() : '';
        if (cur && !cur.includes(navigateTo)) {
          try {
            await this.page.goto(navigateTo, { waitUntil: 'domcontentloaded', timeout: 60000 });
            await this.sleep(3000);
          } catch { /* 导航失败不影响已启动的事实 */ }
        }
      }
      return { ok: true, reused: true };
    }
    if (this.starting) return this.starting;

    this.starting = (async () => {
      if (!existsSync(this.profileDir)) mkdirSync(this.profileDir, { recursive: true });

      // 启动前清一下 Chromium 的缓存目录。
      // profile 里 100 多 MB 全是网页缓存，留着只会让每次启动多扫一遍磁盘。
      // 只删 Cache / Code Cache / GPU 缓存这类临时文件，
      // **绝对不碰 Cookies、Login Data、Local Storage**（那里存的是登录态）。
      try {
        const cacheDirs = [
          'Default/Cache', 'Default/Code Cache', 'Default/GPUCache',
          'Default/DawnGraphiteCache', 'Default/DawnWebGPUCache',
          'ShaderCache', 'GPUPersistentCache', 'BrowserMetrics',
        ];
        let freed = 0;
        for (const rel of cacheDirs) {
          const full = path.join(this.profileDir, rel);
          if (!existsSync(full)) continue;
          try { freed += statSync(full).size || 0; } catch {}
          try { rmSync(full, { recursive: true, force: true }); } catch {}
        }
        if (freed > 1048576) console.log('[engine] 已清理浏览器缓存 ' + Math.round(freed / 1048576) + ' MB');
      } catch { /* 清理失败不影响启动 */ }

      // 开跑前先看上次有没有正常关闭：
      // 留下 .browser-lock 说明上次是崩溃/被强杀，本地可能还有残留进程占着名额。
      // 先清掉再启动 —— 这一步很快（没有残留时就是一次文件判断）。
      if (existsSync(this._lockFile())) {
        try {
          const killed = await this._killLeftoverProcesses();
          if (killed > 0) console.log('[engine] 上次没正常关闭，已清理 ' + killed + ' 个残留进程');
          unlinkSync(this._lockFile());
        } catch { /* 清不掉也继续试 */ }
      }

      // 启动浏览器。免费版只给 1 个并发会话，
      // 上次如果崩了或被强杀，服务端的名额要等 4 分钟才回收。
      // 这里遇到 session limit 就自动等一会儿再试，别让用户干瞪眼。
      const launchOpts = {
        userDataDir: this.profileDir,
        headless: this.headless,
        humanize: true,
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
        timezone: 'Asia/Shanghai',
      };
      // 有代理就带上。CloakBrowser 启动要联网校验授权，走代理才能通过。
      //
      // 但 BOSS 不能走代理：国内直连本来就近，绕代理反而会
      // ERR_PROXY_CONNECTION_FAILED（代理规则/节点不支持时直接连不上）。
      // 所以把招聘站放进 bypass —— 只有授权校验那些请求走代理。
      if (this.proxy) {
        launchOpts.proxy = {
          server: this.proxy,
          bypass: '*.zhipin.com,*.bosszhipin.com,127.0.0.1,localhost,*.local',
        };
      }

      const isSeatFull = (e) => /session limit/i.test(String(e?.message || e));
      // 「名额被占」的正确处理：**先等它归零，再重试**。
      //
      // 踩过的坑：以前是盲目重试（5/10/20/40/60 秒），结果越试越久 ——
      // 因为每次失败的 launch 尝试本身就会刷新占用，名额一直不释放。
      // 现在改成：查它自己的 session/count 接口，等 active 变 0 再动手，
      // 实测十几秒就能恢复（官方说的 4 分钟是"崩溃/被强杀"的最坏情况）。
      let attempt = 0;
      for (;;) {
        attempt++;
        try {
          this.context = await launchPersistentContext(launchOpts);
          break;
        } catch (e) {
          if (isSeatFull(e) && attempt <= 10) {
            // 残留进程只在第一次清，后面没必要反复扫
            if (attempt === 1) {
              const killed = await this._killLeftoverProcesses();
              if (killed > 0) this.lastError = `已清理 ${killed} 个残留进程`;
            }

            this.lastError = attempt === 1
              ? '会话名额被占用，正在等它释放…'
              : `正在等名额释放（第 ${attempt} 次尝试）…`;

            const r = await this._waitSeatFree(150000);
            if (r.ok) {
              this.lastError = `名额已释放（等了 ${r.seconds} 秒），正在重新启动…`;
            } else if (r.unknown) {
              // 查不到占用数（网络问题）—— 别再干等，直接去试
              this.lastError = '查不到名额占用（网络不通），直接尝试启动…';
              await this.sleep(5000);
            } else if (r.last && typeof r.last.active === 'number' && r.last.active > 0) {
              this.lastError = `名额一直没释放（占用 ${r.last.active}/${r.last.limit}）——`
                + '可能是上一个浏览器窗口没关干净，去任务管理器结束 CloakBrowser 再试';
            }
            continue;
          }
          throw e;
        }
      }

        // 创建页面。launchPersistentContext 有时返回 0 个页面，得自己开一个。
        const pages = this.context.pages();
        this.page = pages.length ? pages[0] : await this.context.newPage();

      // 记一个「浏览器正在运行」的标记：正常关闭会删掉它。
      // 下次启动看到这个文件还在，就说明上次没关干净（崩溃/被强杀），
      // 必须先清理残留进程，否则会话名额会被白占。
      try { writeFileSync(this._lockFile(), String(process.pid), 'utf8'); } catch {}

      this.starting = null;

      // 监听浏览器关闭。
      //
      // 两种触发场景：
      //   1. 用户手动点了窗口右上角的 X  → context 触发 close
      //   2. 浏览器崩溃 / 服务端回收会话   → 同样触发 close
      //
      // 不管哪种，都要做两件事：
      //   · 把本地状态清干净（否则 running 会一直返回 true）
      //   · 确认进程真的退干净了，把残留的强杀掉
      //     因为 CloakBrowser 免费版只给 1 个并发会话，进程不退出名额就一直占着，
      //     下次启动会直接报 session limit，要白等 4 分钟。
      const reset = (why) => {
        if (!this.context && !this.page) return;
        this.lastError = why;
        this.context = null;
        this.page = null;
        this.lastCloseAt = Date.now();
        this._clearLock();

        // 通知上层：浏览器没了。上层据此把这一轮采集结束掉（不保留翻页位置），
        // 界面上的「恢复采集」变回「暂停采集」，重新开始要走「开始采集」。
        try { if (typeof this.onGone === 'function') this.onGone(why); } catch {}

        // 关窗后清理残留进程（异步执行，不阻塞事件回调）
        setTimeout(() => { this._killLeftoverProcesses().catch(() => {}); }, 800);
      };
      try {
        this.context.on('close', () => reset('浏览器已关闭'));
        this.page.on('close', () => reset('页面已关闭'));
        this.page.on('crash', () => reset('页面崩溃'));
      } catch {}

      // 关键：启动后立刻导航到目标页。
      // 不这样的话浏览器会停在 about:blank，用户看到一个空白窗口，以为没打开。
      if (navigateTo) {
        try {
          await this.page.goto(navigateTo, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await this.sleep(3000);
        } catch (e) {
          this.lastError = '导航失败：' + String(e?.message || e).slice(0, 120);
        }
      }

      return { ok: true, reused: false };
    })().catch((e) => {
      this.starting = null;
      this.lastError = String(e?.message || e);
      throw e;
    });

    return this.starting;
  }

  /** 确保浏览器开着且已打开目标页 */
  async ensure(url) {
    await this.start();
    if (url && this.page) {
      const cur = this.page.url();
      if (!cur.includes(url)) {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await this.sleep(3000);
      }
    }
  }

  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** 「浏览器正在运行」标记文件：正常关闭会删掉，用来识别上次是否异常退出 */
  _lockFile() {
    return path.join(__projDir, 'data', '.browser-lock');
  }

  _clearLock() {
    try { unlinkSync(this._lockFile()); } catch {}
  }

  /**
   * 等会话名额释放（实现由服务端注入，见 seatFreeWaiter）。
   *
   * 没注入时退化成「等 6 秒再试」，至少不会死循环。
   */
  async _waitSeatFree(timeoutMs = 150000) {
    if (typeof this.seatFreeWaiter === 'function') {
      try {
        return await this.seatFreeWaiter(timeoutMs);
      } catch {
        return { ok: false };
      }
    }
    await this.sleep(6000);
    return { ok: false };
  }

  /**
   * 杀掉残留的 CloakBrowser 进程。
   *
   * 什么时候需要：用户点了窗口的 X、浏览器崩了、或服务被强杀。
   * 这些情况下 CloakBrowser 的会话名额会一直被占着，要等 4 分钟才回收，
   * 期间再启动就报 session limit。
   *
   * 安全边界：只杀可执行文件路径里带 .cloakbrowser 的进程，
   * 绝不碰用户自己装的 Chrome / Edge。
   */
  async _killLeftoverProcesses() {
    const { execSync } = await import('node:child_process').catch(() => ({}));
    if (!execSync) return 0;

    const collectPids = () => {
      // ① wmic（老系统、Win10 还有）
      try {
        const out = execSync(
          'wmic process where "ExecutablePath like \'%\\\\.cloakbrowser\\\\%\'" get ProcessId /format:csv',
          { encoding: 'utf8', timeout: 12000, windowsHide: true }
        );
        const pids = String(out || '')
          .split(/\r?\n/)
          .map((l) => l.trim().split(',').pop())
          .map((x) => Number(x))
          .filter((n) => Number.isFinite(n) && n > 0);
        if (pids.length) return pids;
      } catch { /* wmic 在 Win11 24H2 已被移除，落到下面的 PowerShell */ }

      // ② PowerShell 兜底
      try {
        const out = execSync(
          'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like \'*\\.cloakbrowser\\*\' } | Select-Object -ExpandProperty ProcessId"',
          { encoding: 'utf8', timeout: 15000, windowsHide: true }
        );
        return String(out || '')
          .split(/\r?\n/)
          .map((l) => Number(l.trim()))
          .filter((n) => Number.isFinite(n) && n > 0);
      } catch {
        return [];
      }
    };

    try {
      const pids = collectPids();
      let killed = 0;
      for (const pid of pids) {
        try {
          execSync('taskkill /F /T /PID ' + pid, { timeout: 6000, windowsHide: true });
          killed++;
        } catch { /* 进程可能已经自己退了 */ }
      }
      if (killed > 0) {
        this.lastError = '已清理 ' + killed + ' 个残留 CloakBrowser 进程，名额通常几十秒内释放';
      }
      return killed;
    } catch {
      return 0;
    }
  }

  /** 公开版：给服务启动、退出时用（会等进程真的退掉） */
  async killLeftovers() {
    const before = await this._killLeftoverProcesses();
    if (before) await this.sleep(1200);
    return before;
  }

  /**
   * 打开招聘端「推荐牛人」页。
   * 卡片在 iframe 里，所以要在所有 frame 里等，不能只看主 frame。
   */
  async openJobs() {
    await this.ensure('https://www.zhipin.com/web/chat/recommend');
    // 等卡片渲染出来（最多 25 秒）
    for (let i = 0; i < 50; i++) {
      // 头两轮强制全扫（页面可能刚导航完，缓存不可信），之后用缓存
      const f = await this.findCardFrame({ force: i < 2 });
      if (f) {
        const n = await this._frameCardCount(f);
        if (n > 0) {
          return {
            ok: true,
            cards: n,
            frameUrl: String(f.url() || '').slice(0, 120),
            frameCount: this._orderedFrames().length,
          };
        }
      }
      await this.sleep(500);
    }
    const h = await this.health();
    const jobLabel = await this.readJobLabel();
    return {
      ok: false,
      cards: 0,
      jobLabel,
      frameCount: this._orderedFrames().length,
      reason: h.captcha ? 'captcha' : h.dropped ? 'dropped' : 'no-cards',
      ...h,
    };
  }

  /**
   * 读 BOSS 页面右上角当前选中的岗位名。
   *
   * v2 重写成 CloakBrowser 时踩了两个坑，这里一并处理：
   *   ① 岗位下拉在 /web/frame/recommend 这个 iframe 里，只在主 frame 找永远找不到；
   *   ② `.ui-dropmenu-label` 是通用组件类，主 frame 里第一个命中的是**账号菜单**，
   *      读出来是用户名（实测读到「某某」），被当成岗位名后必然判成「岗位不一致」。
   *
   * 现在的做法：所有 frame 都扫一遍，每条候选带分值，跨 frame 汇总取最高分；
   * 最高分低于阈值就当作「没读到」，绝不拿账号名冒充岗位名。
   */
  async readJobLabel() {
    if (!this.running) return '';
    const best = await this.readJobLabelCandidates();
    return best.length ? best[0].text : '';
  }

  /**
   * 读岗位名的完整候选列表（带分值），供接口和诊断用。
   * @returns {Promise<Array<{text,score,frameUrl,frameIndex}>>}
   */
  async readJobLabelCandidates() {
    if (!this.running) return [];
    const frames = this._orderedFrames();
    const out = [];

    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      let list = [];
      try {
        list = await f.evaluate(SCRIPT_JOB_LABEL);
      } catch {
        continue;
      }
      if (!Array.isArray(list)) continue;
      const isSub = f !== this.page.mainFrame();
      for (const c of list) {
        // 子 frame 加分：BOSS 招聘端的工作区（列表 + 岗位工具条）都在 iframe 里
        out.push({
          ...c,
          score: c.score + (isSub ? 25 : 0),
          frameIndex: i,
          frameUrl: String(f.url() || '').slice(0, 120),
        });
      }
    }

    out.sort((a, b) => b.score - a.score);
    return out;
  }

  /**
   * 按优先级返回要处理的 frame：子 frame 在前，主 frame 最后。
   * BOSS 的推荐列表在 iframe 里，主 frame 只有导航，先扫子 frame 更省时间。
   */
  _orderedFrames() {
    if (!this.running) return [];
    let all = [];
    try {
      all = this.page.frames();
    } catch {
      return [];
    }
    const main = (() => {
      try { return this.page.mainFrame(); } catch { return null; }
    })();
    const subs = all.filter((f) => f !== main && !f.isDetached?.());
    return main ? [...subs, main] : subs;
  }

  /** 当前页面的 frame 清单（诊断用：确认卡片到底在哪个 iframe 里） */
  frameList() {
    if (!this.running) return [];
    let main = null;
    try { main = this.page.mainFrame(); } catch {}
    return this._orderedFrames().map((f, i) => {
      let url = '';
      try { url = String(f.url() || '').slice(0, 140); } catch {}
      return { index: i, url, isMain: f === main };
    });
  }

  /** 读列表的滚动状态：当前位置、总高度、可见高度、当前卡片数、是否贴底 */
  async listState() {
    if (!this.running) return null;
    const f = await this.findCardFrame();
    if (!f) return null;
    return await f.evaluate(`(() => {
      const box = document.querySelector('.recommend-list, .card-list, ul.card-list');
      const sc = document.scrollingElement || document.documentElement;
      const el = box || sc;
      const cards = document.querySelectorAll('li.card-item, .candidate-card-wrap, [class*="candidate-card"]').length;
      if (!el) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0, cards, atBottom: true };
      return {
        scrollTop: Math.round(el.scrollTop || 0),
        scrollHeight: Math.round(el.scrollHeight || 0),
        clientHeight: Math.round(el.clientHeight || 0),
        cards,
        atBottom: (el.scrollTop + el.clientHeight) >= (el.scrollHeight - 8),
      };
    })()`).catch(() => null);
  }

  /**
   * 点推荐页顶部的「推荐 / 最新」切换。
   *
   * 只算坐标，点击用 page.mouse.click（ARCHITECTURE.md 铁律）。
   * 切完列表会重建，缓存的 cardFrame 必须作废。
   */
  async switchListTab(name) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const f = await this.findCardFrame();
    if (!f) return { ok: false, reason: '找不到候选人列表' };
    const off = await this._absOffset(f);

    const pos = await f.evaluate(`(() => {
      const want = ${JSON.stringify(String(name))};
      const els = [...document.querySelectorAll('div, span, a, li, button')].filter((el) => {
        const t = String(el.textContent || '').trim();
        if (t !== want) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 12) return false;
        if (r.top < 0 || r.top > 240) return false;
        // 只取最内层，否则会点到包着一堆东西的父容器
        if (el.querySelector('div, span, li, button, a')) return false;
        return true;
      });
      if (!els.length) return null;
      const el = els[els.length - 1];
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`).catch(() => null);

    if (!pos) return { ok: false, reason: '页面上找不到「' + name + '」这个切换按钮' };

    await this.page.mouse.move(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(120 + Math.floor(Math.random() * 160));
    await this.page.mouse.click(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(1800 + Math.floor(Math.random() * 900));

    this._cardFrame = null;
    const nf = await this.findCardFrame({ force: true });
    const n = nf ? await this._frameCardCount(nf) : 0;
    return { ok: true, cards: n };
  }

  /** 把列表滚回顶部（真实滚轮，多次向上） */
  async scrollToTop(maxScreens = 25) {
    if (!this.running) return false;
    const f = await this.findCardFrame();
    if (!f) return false;
    await this._moveMouseToList(f);
    for (let i = 0; i < maxScreens; i++) {
      const st = await this.listState();
      if (!st || st.scrollTop <= 2) return true;
      await this.page.mouse.wheel(0, -1500);
      await this.sleep(240 + Math.floor(Math.random() * 160));
    }
    return true;
  }

  /**
   * 一屏屏往下滚，找某个人的卡片。
   *
   * 为什么需要：采集时记的是「第几张卡片」，切到「最新」再切回「推荐」后
   * DOM 会重建、列表回到顶部，原来那个索引就指到别人身上了。
   * 所以打招呼前按「姓名 + 年龄」重新定位，当前屏没有就往下翻。
   *
   * @returns 卡片在 DOM 里的真实位置；找不到返回 -1
   */
  async scrollToFind(name, age, maxScreens = 15) {
    if (!this.running) return -1;
    const want = String(name || '').trim();
    if (!want) return -1;

    const matchIdx = (cards) => {
      for (const c of cards) {
        const t = String(c.rawText || '');
        if (!t.includes(want)) continue;
        if (age && !new RegExp(age + '\\s*岁').test(t)) continue;
        return c.domIndex;
      }
      return -1;
    };

    // 先看当前这屏
    let idx = matchIdx(await this.collect());
    if (idx >= 0) return idx;

    // 从头翻
    await this.scrollToTop();
    for (let i = 0; i < maxScreens; i++) {
      idx = matchIdx(await this.collect());
      if (idx >= 0) return idx;

      const before = await this.listState();
      await this.scrollStep(700 + Math.floor(Math.random() * 200));
      await this.sleep(1000);
      const after = await this.listState();
      if (after && after.atBottom) break;
      if (before && after && after.scrollTop <= before.scrollTop + 2) break;
    }
    return -1;
  }

  /** 某个 frame 里有多少张候选人卡片 */
  async _frameCardCount(frame) {
    if (!frame) return 0;
    try {
      if (frame.isDetached?.()) return 0;
      const n = await frame.evaluate(SCRIPT_FIND_CARDS);
      return Number(n) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * 找到「装着候选人卡片」的那个 frame。
   * 缓存住，页面结构不变时不用每次全扫；force=true 强制重新找。
   */
  async findCardFrame({ force = false } = {}) {
    if (!this.running) return null;

    // ① 缓存命中：必须是「推荐页的 iframe」且里面确实有卡片。
    //    以前只判断「有没有卡片」，浏览器同时开着消息页时可能认错地方，
    //    结果截图截成了消息列表（用户看到的「截图跟人对不上」就是这么来的）。
    if (!force && this._cardFrame && !this._cardFrame.isDetached?.()) {
      const cachedUrl = String(this._cardFrame.url() || '');
      const isRecommend = /frame\/recommend|\/web\/chat\/recommend/i.test(cachedUrl);
      if (isRecommend) {
        const n = await this._frameCardCount(this._cardFrame);
        if (n > 0) return this._cardFrame;
      }
    }

    // ② 只在推荐页 iframe 里找 —— 这是候选人卡片唯一可能出现的地方
    let best = null;
    let bestN = 0;
    for (const f of this._orderedFrames()) {
      const url = String(f.url() || '');
      if (!/frame\/recommend|\/web\/chat\/recommend/i.test(url)) continue;
      const n = await this._frameCardCount(f);
      if (n > bestN) { best = f; bestN = n; }
    }

    // ③ 万一推荐页 iframe 还没加载出来，退回「谁卡片多算谁」
    //    （这种情况很少，但别让整个流程卡死）
    if (!best) {
      for (const f of this._orderedFrames()) {
        const n = await this._frameCardCount(f);
        if (n > bestN) { best = f; bestN = n; }
      }
    }

    this._cardFrame = best;
    return best;
  }

  /**
   * iframe 在页面里的绝对偏移（累加所有祖先 frame 的坐标）。
   * 页面内元素的 rect 是相对所在 frame 的，用 page.mouse 点击必须补上这个偏移。
   */
  async _absOffset(frame) {
    let x = 0;
    let y = 0;
    let f = frame;
    const main = (() => {
      try { return this.page.mainFrame(); } catch { return null; }
    })();
    let guard = 0;
    while (f && f !== main && guard++ < 6) {
      try {
        const el = await f.frameElement();
        const box = el ? await el.boundingBox() : null;
        if (!box) break;
        x += box.x;
        y += box.y;
      } catch {
        break;
      }
      f = f.parentFrame();
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  /**
   * 把 BOSS 的岗位切换成指定岗位。
   *
   * 流程（严格按 BOSS 页面右上角那个岗位下拉的操作来）：
   *   1. 读当前岗位，已经一致就直接返回
   *   2. 点开右上角的岗位下拉
   *   3. 在弹出来的列表里找匹配项
   *   4. 找不到就往下滚动列表，继续找（最多滚 8 次）
   *   5. 点中它
   *   6. 等页面重新加载，再读一次确认真的切过去了
   *
   * 返回 { ok, switched, from, to, reason }
   */
  async switchJob(wantName, opts = {}) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const want = String(wantName || '').trim();
    if (!want) return { ok: false, reason: '没指定要切到哪个岗位' };

    const from = await this.readJobLabel();
    if (jobNameMatch(from, want)) {
      return { ok: true, switched: false, from, to: from, reason: '' };
    }

    // 岗位下拉装在推荐页的 iframe 里。这里只在那个 frame 里「量坐标」，
    // 所有点击和滚动都回 Node 侧用真实鼠标事件做（ARCHITECTURE.md 铁律）。
    // 允许外部指定 frame：消息页的岗位栏和推荐页长得一样，逻辑完全复用。
    const frame = opts.frame || (await this.findCardFrame()) || this.page.mainFrame();
    const off = await this._absOffset(frame);

    // ── 1) 量出岗位下拉的位置 ──
    const opened = await frame.evaluate(`(() => {
      const sels = [
        '.ui-dropmenu-label',
        '[class*="job-select"] [class*="label"]',
        '[class*="dropdown"] [class*="current"]',
        '.chat-job-select',
        '[class*="job-select"]',
      ];
      const vw = window.innerWidth || 1440;
      let best = null;
      for (const s of sels) {
        for (const el of document.querySelectorAll(s)) {
          const r = el.getBoundingClientRect();
          if (r.width < 20 || r.height < 10) continue;
          if (r.top < 0 || r.top > window.innerHeight) continue;
          const t = String(el.textContent || '').trim();
          // 右上角的账号菜单也叫 ui-dropmenu-label，用位置和内容排除掉
          const isAccount = r.top < 60 && r.left > vw - 420 && t.length <= 6;
          if (isAccount) continue;
          best = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), sel: s };
          break;
        }
        if (best) break;
      }
      return best ? { ok: true, ...best } : { ok: false };
    })()`).catch(() => ({ ok: false }));

    if (!opened.ok) {
      return { ok: false, reason: '页面上找不到岗位下拉框（可能不在推荐牛人页）', from, to: from };
    }

    // 真实鼠标点开下拉
    try {
      await this.page.mouse.click(off.x + opened.x, off.y + opened.y);
    } catch (e) {
      return { ok: false, reason: '点开岗位下拉失败：' + String(e?.message || e).slice(0, 80), from, to: from };
    }

    await this.sleep(1000);

    // ── 2) 用下拉里的搜索框过滤，再点结果 ──
    //
    // 踩过的两个坑：
    //   ① 下拉没展开时扫全页，会把候选人卡片里的「期望职位」当成岗位项；
    //   ② 列表高度只有 300 多 px（可滚动），直接按第 8 项的坐标点，
    //      那个位置早就被列表裁掉、露出来的是下面的卡片 —— 点了当然没反应。
    // 所以：先在下拉搜索框里输岗位名过滤，让目标项落在可见区；点之前再做命中校验。
    const labelPos = { x: opened.x, y: opened.y };
    const keyword = (String(want).split(/[（(\/ _]/).filter(Boolean)[0] || want).trim();

    const searchBox = await frame.evaluate(`(() => {
      const el = document.querySelector('input.chat-job-search');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 10) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`).catch(() => null);

    let searched = false;
    if (searchBox) {
      try {
        await this.page.mouse.click(off.x + searchBox.x, off.y + searchBox.y);
        await this.sleep(250);
        // insertText 走真实输入通道，中文也不会丢字
        await this.page.keyboard.insertText(keyword);
        searched = true;
        await this.sleep(900);
      } catch { searched = false; }
    }

    // 读下拉列表：只认 .ui-dropmenu-list 里的项，并标出哪些在可见区域内
    const readList = () => frame.evaluate(`(() => {
      const list = document.querySelector('.ui-dropmenu-list');
      if (!list) return { open: false };
      const lr = list.getBoundingClientRect();
      if (lr.height < 20) return { open: false };

      const items = [...list.querySelectorAll('li, .job-selecter-options > div, .job-selecter-options > li')]
        .map((el) => {
          const r = el.getBoundingClientRect();
          const t = String(el.innerText || '').trim().replace(/\\s+/g, ' ');
          if (!t || r.width < 40 || r.height < 14) return null;
          return {
            t: t.slice(0, 70),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
            // 完整落在列表可视区 + 窗口视口里，才点得到
            inView: r.top >= Math.max(lr.top, 0) && r.bottom <= Math.min(lr.bottom, window.innerHeight),
          };
        })
        .filter(Boolean);

      return {
        open: true,
        listRect: { x: Math.round(lr.left), y: Math.round(lr.top), w: Math.round(lr.width), h: Math.round(lr.height) },
        items,
      };
    })()`).catch(() => ({ open: false }));

    const matches = (t) => {
      const s = String(t || '').replace(/\s+/g, ' ');
      if (s.includes(want)) return true;
      if (want.length >= 4 && s.includes(want.slice(0, 4))) return true;
      if (keyword.length >= 2 && s.includes(keyword)) return true;
      return false;
    };

    let picked = null;
    let lastCount = 0;
    let dropdownOpen = false;

    for (let round = 0; round < 10; round++) {
      const list = await readList();

      if (!list.open) {
        // 没展开（搜索可能把列表收起来了）：重新点一次标签
        if (round < 3) {
          await this.page.mouse.click(off.x + labelPos.x, off.y + labelPos.y).catch(() => {});
          await this.sleep(900);
          // 重新展开后搜索词会被清掉，补输一次
          if (searched) {
            const sb = await frame.evaluate(`(() => {
              const el = document.querySelector('input.chat-job-search');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r.width > 40 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
            })()`).catch(() => null);
            if (sb) {
              await this.page.mouse.click(off.x + sb.x, off.y + sb.y).catch(() => {});
              await this.sleep(200);
              await this.page.keyboard.insertText(keyword).catch(() => {});
              await this.sleep(800);
            }
          }
          continue;
        }
        break;
      }

      dropdownOpen = true;
      lastCount = list.items.length;

      const hit = list.items.find((it) => matches(it.t));
      if (hit) {
        if (hit.inView) {
          // 命中校验：坐标点下去必须落在这个项上
          const check = await frame.evaluate(`(() => {
            const list = document.querySelector('.ui-dropmenu-list');
            if (!list) return { blocked: true, hitText: '列表没了' };
            const items = [...list.querySelectorAll('li, .job-selecter-options > div, .job-selecter-options > li')];
            for (const el of items) {
              const t = String(el.innerText || '').trim().replace(/\\s+/g, ' ');
              if (!t.includes(${JSON.stringify(keyword)})) continue;
              const r = el.getBoundingClientRect();
              const x = Math.round(r.left + r.width / 2);
              const y = Math.round(r.top + r.height / 2);
              const h = document.elementFromPoint(x, y);
              const ok = !!(h && (el.contains(h) || h.contains(el)));
              return { blocked: !ok, hitText: h ? String(h.innerText || '').trim().slice(0, 40) : '' };
            }
            return { blocked: true, hitText: '找不到该项' };
          })()`).catch(() => ({ blocked: false, hitText: '' }));

          picked = { ...hit, ...check };
          if (picked.blocked) {
            // 被盖住就先滚一下让开
            await this.page.mouse.move(off.x + list.listRect.x + list.listRect.w / 2, off.y + list.listRect.y + list.listRect.h / 2).catch(() => {});
            await this.page.mouse.wheel(0, Math.max(40, Math.round(hit.y - list.listRect.y - list.listRect.h / 2)));
            await this.sleep(500);
            picked = null;
            continue;
          }
          break;
        }

        // 匹配到了但不在可见区：用滚轮把它滚进来
        await this.page.mouse.move(
          off.x + list.listRect.x + list.listRect.w / 2,
          off.y + list.listRect.y + list.listRect.h / 2,
        ).catch(() => {});
        await this.page.mouse.wheel(0, Math.round(hit.y - (list.listRect.y + list.listRect.h / 2)));
        await this.sleep(500);
        continue;
      }

      // 没有匹配项：往下翻列表继续找
      await this.page.mouse.move(
        off.x + list.listRect.x + list.listRect.w / 2,
        off.y + list.listRect.y + list.listRect.h / 2,
      ).catch(() => {});
      await this.page.mouse.wheel(0, 200);
      await this.sleep(500);
    }

    if (!picked) {
      try { await this.page.keyboard.press('Escape'); } catch {}
      return {
        ok: false,
        reason: dropdownOpen
          ? ('岗位下拉展开了，但没有「' + want + '」这一项（看到 ' + lastCount + ' 个候选）')
          : '岗位下拉没展开（点了标签也没弹出列表），先在 BOSS 页面上手动点一下右上角的岗位下拉试试',
        dropdownOpen,
        searched,
        keyword,
        from, to: from,
        candidates: lastCount,
      };
    }

    // 真实鼠标点中目标岗位：先移过去（真人不会瞬移点击），停一下再点
    try {
      const cx = off.x + picked.x;
      const cy = off.y + picked.y;
      await this.page.mouse.move(cx, cy).catch(() => {});
      await this.sleep(120 + Math.floor(Math.random() * 180));
      await this.page.mouse.click(cx, cy);
    } catch (e) {
      try { await this.page.keyboard.press('Escape'); } catch {}
      return { ok: false, reason: '点击岗位失败：' + String(e?.message || e).slice(0, 80), from, to: from };
    }

    // ── 3) 等页面重新加载（切岗位后整个列表会重渲染，缓存的 frame 必须作废）──
    await this.sleep(3500);
    for (let i = 0; i < 24; i++) {
      this._cardFrame = null;
      const f = await this.findCardFrame({ force: i % 6 === 0 });
      const n = f ? await this._frameCardCount(f) : 0;
      if (n > 0) break;
      await this.sleep(500);
    }

    // ── 4) 验证真的切过去了 ──
    const to = await this.readJobLabel();
    const ok = jobNameMatch(to, want);

    return {
      ok,
      switched: true,
      from,
      to: to || picked.text,
      pickedText: picked.text,
      verified: ok,
      // 诊断用：点在哪、iframe 偏移多少、当时那个点上压着什么元素
      click: {
        x: picked.x,
        y: picked.y,
        offset: off,
        blocked: !!picked.blocked,
        hitText: picked.hitText || '',
      },
      reason: ok ? '' : ('切换后读到的岗位是「' + (to || '空') + '」，和目标不一致'),
    };
  }

  /** 采集当前 DOM 里的所有卡片（在装着卡片的那个 frame 里读） */
  async collect() {
    if (!this.running) throw new Error('浏览器没启动');
    const f = await this.findCardFrame({ force: true });
    if (!f) return [];
    const list = await f.evaluate(SCRIPT_COLLECT).catch(() => []);
    return Array.isArray(list) ? list : [];
  }

  /** 滚一屏（用真实滚轮事件；先把鼠标落到列表上，滚轮才会作用到列表容器） */
  async scrollStep(px) {
    if (!this.running) return false;
    try {
      const f = await this.findCardFrame();
      if (f) await this._moveMouseToList(f);
      else await this.page.mouse.move(700, 500).catch(() => {});
      await this.page.mouse.wheel(0, Math.round(px));
      await this.sleep(600 + Math.floor(Math.random() * 700));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 把鼠标移到列表区域上（滚轮只作用于鼠标下的滚动容器）。
   * 返回 frame 内的锚点坐标，供调用方累加 iframe 偏移。
   */
  async _moveMouseToList(frame) {
    const off = await this._absOffset(frame);
    const anchor = await frame.evaluate(`(() => {
      const el = document.querySelector('.recommend-list, .card-list, ul.card-list');
      const r = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 900;
      // 必须落在视口内，否则 page.mouse.move 会移出窗口，滚轮就不生效了
      const x = Math.min(Math.max(r.left + Math.max(120, r.width) / 2, 40), vw - 40);
      const y = Math.min(Math.max(r.top + Math.max(120, Math.min(r.height, 600)) / 2, 40), vh - 40);
      return { x: Math.round(x), y: Math.round(y) };
    })()`).catch(() => ({ x: 700, y: 400 }));
    await this.page.mouse.move(off.x + anchor.x, off.y + anchor.y).catch(() => {});
    return off;
  }

  /**
   * 用真实滚轮把第 index 张卡片滚进视口。
   * 返回 { scrolled }，调用方可以滚回去（负数即还原）。
   */
  async _wheelToCard(frame, index) {
    await this._moveMouseToList(frame);
    let scrolled = 0;
    for (let i = 0; i < 10; i++) {
      const m = await frame.evaluate(makeScriptMeasure(index));
      if (!m) return { scrolled, measured: null };
      if (m.fullyVisible) return { scrolled, measured: m };
      const dy = Math.round(m.delta);
      if (!dy) return { scrolled, measured: m };
      await this.page.mouse.wheel(0, dy);
      scrolled += dy;
      await this.sleep(320);
    }
    const m = await frame.evaluate(makeScriptMeasure(index)).catch(() => null);
    return { scrolled, measured: m };
  }

  /**
   * 截某张卡片的图。
   *
   * 两个坑都要避开：
   *   1. 截图前要把元素弄进视口，但**不能用 JS 滚动**（铁律），只能用滚轮；
   *      截完再用滚轮滚回去，否则采集循环的节奏就乱了，会跳过大片卡片。
   *   2. index 必须是卡片在 DOM 里的真实位置（collect 返回的 domIndex），
   *      不能用 collect 数组的下标（那个会跳过内容太短的卡片，导致错位）。
   */
  /**
   * 按姓名在当前屏的卡片列表里找位置。
   *
   * 为什么需要它：打完一个人，BOSS 会把那张卡片从推荐流移除，
   * 后面所有卡片的 index 全部前移 —— 采集时记下的 domIndex 立刻失效，
   * 再用它就指向别人或者空位了（表现就是「没有可点的打招呼按钮」、截图也是空的）。
   * 所以每次操作前都按姓名重新定位一次。
   */
  /**
   * 按头像 URL 找卡片。
   *
   * 这是**最可靠的定位方式**：头像 URL 里带 hash，绝对唯一。
   * 按姓名找会被「张伟」命中「张伟明」这种包含关系搞错，
   * 表现就是截图截到别人、打招呼打给别人。
   */
  async findCardIndexByAvatar(avatar) {
    if (!this.running) return -1;
    const want = String(avatar || '').trim();
    if (!want) return -1;
    // 取前 120 字符比对，避开后面的尺寸/参数差异
    const key = want.slice(0, 120);

    const frame = await this.findCardFrame();
    if (!frame) return -1;

    const idx = await frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) {
        const n = [...document.querySelectorAll(s)];
        if (n.length > nodes.length) nodes = n;
      }
      const want = ${JSON.stringify(key)};
      for (let i = 0; i < nodes.length; i++) {
        const img = nodes[i].querySelector('img');
        if (img && img.src && String(img.src).includes(want)) return i;
      }
      return -1;
    })()`).catch(() => -1);

    return typeof idx === 'number' ? idx : -1;
  }

  async findCardIndexByName(name, age = null) {
    if (!this.running) return -1;
    const want = String(name || '').trim();
    if (!want) return -1;

    const frame = await this.findCardFrame();
    if (!frame) return -1;

    const idx = await frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) {
        const n = [...document.querySelectorAll(s)];
        if (n.length > nodes.length) nodes = n;
      }
      const want = ${JSON.stringify(want)};
      const ageWant = ${JSON.stringify(age != null && age !== '' ? String(age) : '')};

      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const t = String(el.innerText || '');
        if (!t.includes(want)) continue;

        // 精确校验：姓名元素（如果读得到）必须**完全等于**目标，
        // 否则「张伟」会命中「张伟明」。
        const nameEl = el.querySelector('[class*="geek-name"], [class*="name"], h3');
        if (nameEl) {
          const cardName = String(nameEl.innerText || '').split('\n')[0].trim();
          if (cardName && cardName !== want) continue;
        }

        if (ageWant && !t.includes(ageWant + '岁') && !t.includes(ageWant + ' 岁')) continue;
        return i;
      }
      return -1;
    })()`).catch(() => -1);

    return typeof idx === 'number' ? idx : -1;
  }

  /** 统一定位：头像（非默认图，且姓名要能对上）> 姓名+年龄（精确） */
  async _locateCard({ name = '', age = null, avatar = '' } = {}) {
    // BOSS 的默认头像（/avatar/avatar_15.png 这种）是多人共用的，
    // 拿它定位会指到第一个用同款默认图的人 —— 这就是截图串人的元凶之一。
    const usable = avatar && !/\/avatar\/avatar_\d+\./i.test(avatar) ? avatar : '';

    if (usable) {
      const byAvatar = await this.findCardIndexByAvatar(usable);
      if (byAvatar >= 0) {
        // 找到之后必须再核一次姓名，确认不是撞图
        if (!name || await this._cardNameMatches(byAvatar, name)) return byAvatar;
      }
    }

    if (name) {
      const byName = await this.findCardIndexByName(name, age);
      if (byName >= 0) return byName;
    }
    return -1;
  }

  /** 读第 idx 张卡片上的姓名，和目标比对 */
  async _cardNameMatches(idx, name) {
    const frame = await this.findCardFrame();
    if (!frame) return false;
    const got = String(await frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) {
        const n = [...document.querySelectorAll(s)];
        if (n.length > nodes.length) nodes = n;
      }
      const el = nodes[${idx}];
      if (!el) return '';
      const nameEl = el.querySelector('[class*="geek-name"], [class*="name"], h3');
      return nameEl ? String(nameEl.innerText || '').split('\n')[0].trim() : '';
    })()`).catch(() => '') || '');

    // 读不到姓名就不否决（有些卡片结构没有明确的姓名字段）
    return !got || got === String(name).trim();
  }

  async shoot(index, outPath, name = '', age = null, avatar = '') {
    if (!this.running) throw new Error('浏览器没启动');

    // 卡片在 iframe 里，脚本和定位器都必须挂在那个 frame 上
    const frame = await this.findCardFrame();
    if (!frame) throw new Error('找不到候选人列表（页面上没有卡片）');

    // index 会失效：打完上一个人 BOSS 把卡片移走，后面的全部前移。
    // 定位优先级：头像 URL（唯一）> 姓名+年龄（精确）。
    // **找不到宁可报错，也绝不拿旧下标去截别人**。
    let realIdx = index;
    if (avatar || name) {
      let found = await this._locateCard({ name, age, avatar });
      if (found < 0 && name) {
        try { found = await this.scrollToFind(name, age, 6); } catch { found = -1; }
      }
      if (found < 0) throw new Error('当前屏找不到「' + (name || avatar.slice(0, 20)) + '」的卡片，跳过截图');
      realIdx = found;
    }

    const { scrolled, measured } = await this._wheelToCard(frame, realIdx);
    if (!measured) throw new Error('找不到卡片');
    index = realIdx;

    try {
      await this.sleep(300);

      // ⚠️ 选择器必须和 _locateCard 用**完全相同**的取法（取数量最多的那个）。
      //    以前这里是「第一个数量够用的」，而定位那边是「数量最多的」——
      //    两个列表数量不同时索引基准就不一样，截出来必然错位一个人。
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let bestSel = '';
      let bestCount = 0;
      for (const s of sels) {
        const c = await frame.locator(s).count().catch(() => 0);
        if (c > bestCount) { bestCount = c; bestSel = s; }
      }
      if (!bestSel || bestCount <= index) throw new Error('找不到卡片定位器');
      const loc = frame.locator(bestSel).nth(index);

      // 截图前把这张卡片上的姓名读出来，随结果返回。
      // 上层拿它和候选人姓名比对 —— 对不上就说明定位错了（能自动发现串图）。
      const cardName = String(await frame.evaluate(`(() => {
        const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
        let nodes = [];
        for (const s of sels) {
          const n = [...document.querySelectorAll(s)];
          if (n.length > nodes.length) nodes = n;
        }
        const el = nodes[${index}];
        if (!el) return '';
        const nameEl = el.querySelector('[class*="geek-name"], [class*="name"], h3');
        // 只取第一行：姓名元素里常带「刚刚活跃」「3日内活跃」这类状态文字
        return nameEl ? String(nameEl.innerText || '').split('\n')[0].trim() : '';
      })()`).catch(() => '') || '');

      // 硬校验：这张卡片里必须出现候选人姓名，否则就是截错地方了（比如截到消息列表）。
      // 宁可不出图，也不能出一张对不上的人 —— 那比没图更误导。
      if (name && cardName && !cardName.includes(String(name).trim())) {
        throw new Error('卡片对不上（期望「' + name + '」，实际「' + cardName + '」），跳过截图');
      }
      if (name && !cardName) {
        // 读不出姓名时，至少确认卡片文本里有这个人
        const txt = String(await frame.evaluate(`(() => {
          const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
          let nodes = [];
          for (const s of sels) { const n = [...document.querySelectorAll(s)]; if (n.length > nodes.length) nodes = n; }
          const el = nodes[${index}];
          return el ? String(el.innerText || '').slice(0, 400) : '';
        })()`).catch(() => '') || '');
        if (txt && !txt.includes(String(name).trim())) {
          throw new Error('卡片内容里没有「' + name + '」，跳过截图');
        }
      }

      const dir = dirname(outPath);
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });

      // 截图偶尔会失败（卡片被滚出视口、渲染还没完）—— 重试一次再说。
      // 之前失败就直接记 shotError，用户看到的就是「某些人没图」。
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await loc.screenshot({ path: outPath, timeout: 20000, animations: 'disabled' });
          return { ok: true, path: outPath, rect: measured, cardName };
        } catch (e) {
          lastErr = e;
          if (attempt === 0) {
            await this.sleep(700);
            await this._wheelToCard(frame, index).catch(() => {});
            await this.sleep(400);
          }
        }
      }
      throw lastErr || new Error('截图失败');
    } finally {
      // 用滚轮滚回原位（负数），保持采集循环的滚动节奏
      if (scrolled) {
        try {
          await this.page.mouse.wheel(0, -scrolled);
          await this.sleep(200);
        } catch {}
      }
    }
  }

  /**
   * 判断某个人现在是不是已经打过招呼了。
   *
   * 用途：打招呼判定偶尔会"没看到明确反馈"，采集那边就会重试 ——
   * 但如果第一次其实成功了，重试就会**重复点一次**，对方收到两条招呼。
   * 所以重试之前先用这个确认一下，已经成了就别再点。
   */
  async checkGreeted(name, age = null, avatar = '') {
    if (!this.running) return false;
    const frame = await this.findCardFrame();
    if (!frame) return false;

    const idx = await this._locateCard({ name, age, avatar });
    if (idx < 0) return false;   // 卡片找不到，无法确认，交给上层重试

    const text = String(await frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) {
        const n = [...document.querySelectorAll(s)];
        if (n.length > nodes.length) nodes = n;
      }
      const el = nodes[${idx}];
      return el ? String(el.innerText || '').replace(/\\s+/g, ' ') : '';
    })()`).catch(() => '') || '');

    return /继续沟通|继续聊|已沟通|继续打招呼|继续联系|招呼已发|已发送/.test(text);
  }

  /** 给第 index 张卡片上的候选人打招呼（传了 name 就优先按姓名定位，避免索引错位） */
  async greet(index, name = '', age = null, avatar = '') {
    if (!this.running) throw new Error('浏览器没启动');

    const frame = await this.findCardFrame();
    if (!frame) return { ok: false, error: '找不到候选人列表（页面上没有卡片）' };

    // 0) index 会失效：打完上一个人 / 暂停后页面重排，后面的全部前移。
    //    定位优先级：**头像 URL（唯一）** > 姓名+年龄（精确，不做包含匹配）。
    //    找不到就明说 notFound，绝不拿旧下标乱点，也绝不当成"已打过"。
    if (avatar || name) {
      let found = await this._locateCard({ name, age, avatar });
      if (found < 0 && name) {
        try { found = await this.scrollToFind(name, age, 6); } catch { found = -1; }
      }
      if (found < 0) {
        return { ok: false, notFound: true, error: '当前屏翻不到「' + (name || avatar.slice(0, 20)) + '」的卡片' };
      }
      index = found;
    }

    // 1) 把卡片滚进视口。
    //    先判断它是不是已经在视口里 —— 刚采集完的卡片大部分本来就在，
    //    跳过滚动每次能省 0.5~1 秒。滚动依旧用真实滚轮（不用 JS 滚动）。
    const inView = await frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) { const n = [...document.querySelectorAll(s)]; if (n.length > nodes.length) nodes = n; }
      const el = nodes[${index}];
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.top > 40 && r.bottom < window.innerHeight - 20;
    })()`).catch(() => false);

    let measured = true;
    if (!inView) {
      const res = await this._wheelToCard(frame, index);
      measured = res.measured;
    }
    if (!measured) return { ok: false, error: '找不到这张卡片' };
    await this.sleep(inView ? 180 : 420);

    // 2) 点之前先把这张卡片「拍照存档」：卡片全文 + 文本指纹。
    //
    //    为什么要读全文而不是只读按钮：
    //    BOSS 打完招呼后，那张卡片上的按钮会变成「继续沟通」，
    //    但这个按钮有可能挂在卡片容器的**边界上**（甚至同级节点），
    //    按「找 button/a/span/div 的文字」不一定能扫到。
    //    而卡片 innerText 一定包含它，所以直接读整段文本最稳。
    //
    //    另外 BOSS 有时会**把打过的卡片直接移出推荐流**，这时 cards[index]
    //    已经不是刚才那个人了 —— 所以还要记指纹用于判断"换人了"。
    const readCardText = (idx) => frame.evaluate(`(() => {
      const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
      let nodes = [];
      for (const s of sels) {
        const n = [...document.querySelectorAll(s)];
        if (n.length > nodes.length) nodes = n;
      }
      const el = nodes[${idx}];
      if (!el) return '__gone__';
      return String(el.innerText || '').replace(/\\s+/g, ' ').slice(0, 400);
    })()`).catch(() => '');

    const beforeText = String(await readCardText(index) || '');
    const fpBefore = beforeText.replace(/\s+/g, '').slice(0, 30);

    // ① 卡片上已经是「继续沟通」→ 这个人早就打过了，直接算成功，别再点一次
    if (/继续沟通|继续聊|已沟通|继续打招呼|继续联系/.test(beforeText)) {
      return { ok: true, by: 'already-greeted', text: beforeText.slice(0, 60) };
    }

    // 3) 找按钮（带命中校验）
    const btn = await frame.evaluate(makeScriptFindGreet(index));
    if (!btn) {
      // 找不到按钮通常有两种原因：
      //   ① 这个人早就打过招呼了 —— 卡片上是「继续沟通」；
      //   ② 刚才读的是别人（索引/滚动导致错位）。
      // 所以再定位一次（优先头像、姓名兜底），确认一下到底是不是「已打过」。
      if (name || avatar) {
        const byName = await this._locateCard({ name, age, avatar });
        if (byName >= 0) {
          const t2 = String(await frame.evaluate(`(() => {
            const sels = ['li.card-item', '.candidate-card-wrap', '[class*="candidate-card"]'];
            let nodes = [];
            for (const s of sels) {
              const n = [...document.querySelectorAll(s)];
              if (n.length > nodes.length) nodes = n;
            }
            const el = nodes[${byName}];
            return el ? String(el.innerText || '').replace(/\\s+/g, ' ') : '';
          })()`).catch(() => '') || '');

          if (/继续沟通|继续聊|已沟通|继续打招呼|继续联系/.test(t2)) {
            return { ok: true, by: 'already-greeted', text: t2.slice(0, 60) };
          }
          index = byName;   // 定位到了但没有继续沟通 → 真的没按钮
        }
      }
      return { ok: false, error: '这张卡片上没有可点的打招呼按钮' };
    }

    // 4) 用真实鼠标点击。按钮坐标是 frame 内坐标，要补上 iframe 的偏移
    try {
      const off = await this._absOffset(frame);
      await this.page.mouse.click(off.x + btn.x, off.y + btn.y);
    } catch (e) {
      return { ok: false, error: '点击失败：' + String(e?.message || e).slice(0, 100) };
    }

    // 5) 判断结果：**快速多次采样**，任一次命中就立刻返回（不用干等 1.8 秒）
    for (let i = 0; i < 5; i++) {
      await this.sleep(i === 0 ? 350 : 420);

      const afterText = String(await readCardText(index) || '');

      // ① 卡片没了 → 说明这张已经被处理掉（打过招呼就会移出推荐流）
      if (afterText === '__gone__') {
        await this.closeDialog();
        return { ok: true, by: 'card-removed' };
      }

      // ② 换人了（指纹变了）→ 原来那张被移除，列表往前挪了
      const fpAfter = afterText.replace(/\s+/g, '').slice(0, 30);
      if (fpBefore && fpAfter && fpAfter !== fpBefore) {
        await this.closeDialog();
        return { ok: true, by: 'card-removed-or-shifted' };
      }

      // ③ 卡片里出现「继续沟通」等字样
      if (/继续沟通|继续聊|已沟通|继续打招呼|继续联系|打招呼成功|已发送/.test(afterText)) {
        await this.closeDialog();
        return { ok: true, by: 'button-changed', text: afterText.slice(0, 60) };
      }
    }

    const afterAll = String(await readCardText(index) || '');
    if (/继续沟通|继续聊|已沟通|继续打招呼|继续联系|打招呼成功|已发送/.test(afterAll)) {
      await this.closeDialog();
      return { ok: true, by: 'button-changed', text: afterAll.slice(0, 60) };
    }

    const st = await this._readGreetFeedback(frame);

    if (st.captcha) return { ok: false, needManual: true, error: '出现安全验证' };
    if (st.dropped) return { ok: false, needManual: true, error: '登录状态失效' };
    if (st.sent) {
      await this.closeDialog();
      return { ok: true, layer: st.layer };
    }
    if (st.layer) {
      await this.closeDialog();
      return { ok: false, error: '弹出了对话框：' + st.layer.slice(0, 40) };
    }
    return { ok: false, error: '点了按钮但没看到明确反馈' };
  }

  /**
   * 读打招呼后的页面反馈。
   * 弹层可能出现在卡片所在的 iframe 里，也可能在主 frame，两边都要看。
   */
  async _readGreetFeedback(frame) {
    const script = `(() => {
      const t = document.body ? document.body.innerText : '';
      let layer = '';
      for (const d of document.querySelectorAll('[class*="dialog"]:not([style*="none"]), [class*="modal"]:not([style*="none"]), [class*="toast"]')) {
        if (d.getBoundingClientRect().height > 40) {
          const x = (d.innerText || '').replace(/\\n/g, ' ').slice(0, 60);
          if (x) { layer = x; break; }
        }
      }
      return { text: t.slice(-2000), layer };
    })()`;

    const parts = [];
    try { parts.push(await frame.evaluate(script)); } catch {}
    try { parts.push(await this.page.mainFrame().evaluate(script)); } catch {}

    const ok = parts.filter(Boolean);
    const text = ok.map((p) => p.text || '').join('\n');
    const layer = ok.map((p) => p.layer || '').find(Boolean) || '';
    const both = text + '\n' + layer;

    return {
      captcha: /滑块|拖动验证|人机验证|安全验证/.test(both),
      dropped: /登录状态已失效|请重新登录/.test(both),
      sent: /已向BOSS发送消息|发送成功|已发送|沟通成功/.test(both),
      layer,
    };
  }

  /** 关掉可能挡住页面的弹层（弹层可能在 iframe 里，逐个 frame 找坐标） */
  async closeDialog() {
    if (!this.running) return;
    try {
      let clicked = false;

      for (const f of this._orderedFrames()) {
        // 页面内只量坐标，点击一律回 Node 侧用 page.mouse.click
        const hit = await f.evaluate(`(() => {
          const want = ['留在些页', '留在此页', '留在本页'];
          let hasLayer = false;
          for (const d of document.querySelectorAll('[class*="dialog"]:not([style*="none"]), [class*="modal"]:not([style*="none"]), [class*="toast"]')) {
            const r = d.getBoundingClientRect();
            if (r.height > 60 && r.width > 200) { hasLayer = true; break; }
          }
          if (!hasLayer) return null;
          for (const el of document.querySelectorAll('button, a, span, div')) {
            const t = (el.innerText || '').trim();
            if (!want.includes(t)) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 20 || r.height < 10) continue;
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          }
          return null;
        })()`).catch(() => null);

        if (hit) {
          const off = await this._absOffset(f);
          await this.page.mouse.click(off.x + hit.x, off.y + hit.y);
          clicked = true;
          await this.sleep(600);
          break;
        }
      }

      if (!clicked) await this.page.keyboard.press('Escape').catch(() => {});
      await this.sleep(400);
    } catch {}
  }

  /* ─────────────────── 消息页（筛选台 / 请求简历） ─────────────────── */

  /**
   * 找「消息页」所在的 frame。
   *
   * 招聘端消息页的结构和推荐页不一样：会话列表在 /web/frame/chat 里，
   * 右侧聊天区在主 frame。所以不能复用 findCardFrame 的缓存。
   */
  async _findChatFrame() {
    if (!this.running) return null;
    const probe = `(() => document.querySelectorAll('.geek-item, li.geek-item, [class*="chat-item"]').length)()`;

    if (this._chatFrame && !this._chatFrame.isDetached?.()) {
      const n = await this._chatFrame.evaluate(probe).catch(() => 0);
      if (n > 0) return this._chatFrame;
    }

    let best = null;
    let bestScore = 0;
    for (const f of this._orderedFrames()) {
      let url = '';
      try { url = f.url() || ''; } catch {}
      const n = Number(await f.evaluate(probe).catch(() => 0)) || 0;
      if (!n) continue;
      const score = n + (/frame\/chat|web\/chat/.test(url) ? 5 : 0);
      if (score > bestScore) { best = f; bestScore = score; }
    }
    this._chatFrame = best;
    return best;
  }

  /** 打开 BOSS 消息页，等会话列表渲染出来 */
  async openChat() {
    if (!this.running) await this.start('https://www.zhipin.com/web/chat/index');
    else await this.ensure('https://www.zhipin.com/web/chat/index');

    for (let i = 0; i < 40; i++) {
      const f = await this._findChatFrame();
      if (f) {
        const n = Number(await f.evaluate(`document.querySelectorAll('.geek-item, li.geek-item, [class*="chat-item"]').length`).catch(() => 0)) || 0;
        if (n > 0) return { ok: true, items: n, frameUrl: String(f.url() || '').slice(0, 120) };
      }
      await this.sleep(500);
    }
    const h = await this.health();
    return { ok: false, items: 0, ...h };
  }

  /** 点消息页顶部的筛选项（全部 / 未读 / 沟通中 …）—— 真实鼠标 */
  async switchChatTab(name) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const f = (await this._findChatFrame()) || this.page.mainFrame();
    const off = await this._absOffset(f);

    const pos = await f.evaluate(`(() => {
      const want = ${JSON.stringify(String(name))};
      const els = [...document.querySelectorAll('div, span, a, li, button')].filter((el) => {
        const t = String(el.textContent || '').trim().replace(/\\s+/g, '');
        if (t !== want && t !== want + '(' + (t.match(/\d+/) || [''])[0] + ')') {
          if (!t.startsWith(want)) return false;
        }
        if (t.length > want.length + 8) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 12) return false;
        if (r.top < 0 || r.top > 260) return false;
        if (el.querySelector('div, span, li, button, a')) return false;
        return true;
      });
      if (!els.length) return null;
      const el = els[0];
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: String(el.textContent || '').trim().slice(0, 20) };
    })()`).catch(() => null);

    if (!pos) return { ok: false, reason: '找不到「' + name + '」这个筛选项' };

    await this.page.mouse.move(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(140 + Math.floor(Math.random() * 160));
    await this.page.mouse.click(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(1500 + Math.floor(Math.random() * 800));

    this._chatFrame = null;
    const n = await this._chatItemCount();
    return { ok: true, text: pos.text, items: n };
  }

  async _chatItemCount() {
    const f = await this._findChatFrame();
    if (!f) return 0;
    return Number(await f.evaluate(`document.querySelectorAll('.geek-item, li.geek-item, [class*="chat-item"]').length`).catch(() => 0)) || 0;
  }

  /**
   * 读会话列表。
   * 返回 [{ domIndex, name, preview, unread, x, y }]，坐标是 frame 内的。
   */
  async readChatList() {
    const f = await this._findChatFrame();
    if (!f) return [];
    const list = await f.evaluate(`(() => {
      // 只认 .geek-item —— 和 openChatItem 保持一致。
      // 宽泛的 [class*="chat-item"] 会把右侧聊天记录也数进来，索引就错位了。
      const nodes = [...document.querySelectorAll('.geek-item')];
      const out = [];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const t = String(el.innerText || '').trim();
        if (!t) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 20 || r.width < 60) continue;

        // 真实结构（2026-12 实测）：
        //   .geek-name   姓名（title 属性也是姓名）
        //   .source-job  沟通职位
        //   .time        时间
        //   .badge-count 未读数
        // 之前拿 lines[0] 当姓名，结果读到的是未读徽标的数字「4」。
        const nameEl = el.querySelector('.geek-name');
        const jobEl = el.querySelector('.source-job');
        const name = String(nameEl?.getAttribute('title') || nameEl?.textContent || '').trim().slice(0, 24);
        const jobTitle = String(jobEl?.getAttribute('title') || jobEl?.textContent || '').trim().slice(0, 30);

        const badge = el.querySelector('.badge-count, [class*="badge-count"], [class*="unread"]');
        const badgeText = badge ? String(badge.innerText || '').trim() : '';

        // 消息预览：把时间/姓名/职位/纯数字都剔掉
        const preview = t.split('\\n').map((x) => x.trim()).filter(Boolean)
          .filter((x) => x !== name && x !== jobTitle)
          .filter((x) => !/^\\d{1,3}$/.test(x))
          .filter((x) => !/^\\d{1,2}:\\d{2}$/.test(x))
          .filter((x) => !/^\\d{1,2}-\\d{1,2}/.test(x))
          .join(' ').slice(0, 80);

        out.push({
          domIndex: i,
          name: name || ('会话 ' + (i + 1)),
          jobTitle,
          preview,
          unread: /\\d/.test(badgeText) ? Number(badgeText.replace(/\\D/g, '')) || 1 : 0,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + Math.min(r.height, 80) / 2),
          rawText: t.slice(0, 400),
        });
      }
      return out;
    })()`).catch(() => []);
    return Array.isArray(list) ? list : [];
  }

  /** 点开第 index 个会话（真实鼠标），然后等右侧信息区渲染 */
  async openChatItem(index) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const f = await this._findChatFrame();
    if (!f) return { ok: false, reason: '找不到会话列表' };
    const off = await this._absOffset(f);

    const pos = await f.evaluate(`(() => {
      // ⚠️ 只认 .geek-item（左侧会话列表项的唯一 class）。
      //    以前还混了 '[class*="chat-item"]' 这种宽泛选择器 —— 右侧聊天记录里的
      //    消息气泡/附件卡片也带 chat-item，数量一多就被选中，于是点击坐标跑到
      //    右侧信息区，把候选人的在线简历点开了（表现就是「截图后简历自己弹出来」）。
      const nodes = [...document.querySelectorAll('.geek-item')];
      const el = nodes[${Number(index)}];
      if (!el) return { err: '第 ${Number(index) + 1} 个会话不存在' };

      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 30) return { err: '第 ${Number(index) + 1} 个会话尺寸异常' };

      // 硬校验：左侧列表栏很窄，中心点不可能超过 500px。
      // 超过说明选错元素了（跑到右侧聊天区去了），这时**宁可不点**。
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + Math.min(r.height, 80) / 2);
      if (cx > 500) return { err: '第 ${Number(index) + 1} 个会话坐标异常（x=' + cx + '，疑似选到右侧区域）' };

      return { x: cx, y: cy };
    })()`).catch(() => null);

    if (!pos) return { ok: false, reason: '第 ' + (index + 1) + ' 个会话不存在' };
    if (pos.err) return { ok: false, reason: pos.err };

    // 日志：打出点击坐标，便于确认有没有点到右侧（x 超过 500 就跑到信息区/简历区了）
    console.log('[chat] 点第 ' + (index + 1) + ' 个会话 @ ' + Math.round(off.x + pos.x) + ',' + Math.round(off.y + pos.y));

    await this.page.mouse.move(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(140);
    await this.page.mouse.click(off.x + pos.x, off.y + pos.y).catch(() => {});
    await this.sleep(1600 + Math.floor(Math.random() * 900));
    return { ok: true };
  }

  /**
   * 读右侧「候选人信息区」（就是截图里圈出来的那块：姓名/年龄/学历/期望 + 工作经历）。
   * 返回 { rect, text }，rect 是 frame 内坐标，供截图用。
   */
  async readChatProfile() {
    if (!this.running) return null;
    const f = (await this._findChatFrame()) || this.page.mainFrame();

    const info = await f.evaluate(`(() => {
      // 2026-12 实测的真实结构：右侧信息区是 .base-info-single-container
      // （宽 ~800、高 ~167，位于聊天区顶部）。
      // 注意：旧的 .chat-user 会命中**左侧会话列表**（宽 ~360），所以必须按宽度过滤。
      const sels = [
        '.base-info-single-container',
        '.base-info-single-main',
        '[class*="base-info-single"]',
        '[class*="resume-base"]',
        '[class*="geek-info"]',
        '.chat-user', '[class*="chat-user"]', '[class*="base-info"]',
      ];
      // ⚠️ 候选人发来附件简历后，右侧会弹出一块「简历预览」，又宽又高，
      //    很容易被下面这些宽泛选择器（[class*="base-info"] 之类）误选中 ——
      //    结果筛选截图截成了简历内容，而不是要存档的候选人信息区。
      //    这里明确排除预览/附件相关的容器。
      const isPreviewLike = (el) => {
        const cls = String(el.className || '') + ' ' + String(el.getAttribute?.('class') || '');
        if (/preview|resume-preview|attachment|geek-resume|resume-detail/i.test(cls)) return true;
        if (el.querySelector?.('iframe[src*="pdf"], [class*="pdf-view"], [class*="resume-body"]')) return true;
        return false;
      };

      let box = null;
      for (const s of sels) {
        for (const el of document.querySelectorAll(s)) {
          const r = el.getBoundingClientRect();
          // 宽度必须够大：左边列表栏只有 360 左右，信息区有 800
          if (r.width > 500 && r.height > 70 && r.top < window.innerHeight * 0.75) {
            if (isPreviewLike(el)) continue;    // 简历预览不要
            box = el;
            break;
          }
        }
        if (box) break;
      }
      if (!box) {
        // 兜底：找聊天区顶部那块最宽的可读文本块
        const main = document.querySelector('[class*="chat-conversation"], [class*="chat-content"], main') || document.body;
        let best = null;
        for (const el of main.querySelectorAll('div')) {
          const r = el.getBoundingClientRect();
          if (r.width > 520 && r.height > 80 && r.height < 420 && r.top >= 0 && r.top < 260) {
            if (isPreviewLike(el)) continue;    // 兜底路径也要排除简历预览
            best = el;
            break;
          }
        }
        box = best;
      }
      if (!box) return null;

      // 性别是**图标**不是文字：名字右边有个 16x16 的 SVG。
      // 实测标记：<svg class="boss-svg svg-icon"><use xlink:href="#icon-icon-men"></use></svg>
      //   男 → #icon-icon-men      女 → #icon-icon-women
      // class 读不出内容（SVGAnimatedString），只能读 use 的 href。
      //
      // ⚠️ 搜索范围要放宽：这个图标不一定在 .base-info-single-container 里面，
      //    有时候是它的**兄弟节点**。所以在信息区的上层容器里找。
      const gender = (() => {
        const scopes = [
          box,
          box.parentElement,
          box.closest('[class*="base-info"]'),
          box.closest('[class*="chat-conversation"]'),
          box.closest('[class*="chat-content"]'),
        ].filter(Boolean);

        for (const scope of scopes) {
          for (const svg of scope.querySelectorAll('svg')) {
            const r = svg.getBoundingClientRect();
            if (r.width < 10 || r.width > 26 || r.height < 10 || r.height > 26) continue;
            const use = svg.querySelector('use');
            if (!use) continue;
            const href = String(
              use.getAttribute('xlink:href') || use.getAttribute('href') || ''
            ).toLowerCase();
            if (!href) continue;
            if (/women|female|woman|girl/.test(href)) return '女';
            if (/men|male|man|boy/.test(href)) return '男';
          }
        }
        // 兜底：整页找（页面同时只开一个会话，撞不上别的人）
        for (const svg of document.querySelectorAll('svg')) {
          const r = svg.getBoundingClientRect();
          if (r.width < 10 || r.width > 26 || r.height < 10 || r.height > 26) continue;
          if (r.top < 80 || r.top > 260) continue;
          const use = svg.querySelector('use');
          if (!use) continue;
          const href = String(
            use.getAttribute('xlink:href') || use.getAttribute('href') || ''
          ).toLowerCase();
          if (/icon-icon-women|icon-icon-female/.test(href)) return '女';
          if (/icon-icon-men|icon-icon-male/.test(href)) return '男';
        }
        return '';
      })();

      const r = box.getBoundingClientRect();
      return {
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        text: String(box.innerText || '').slice(0, 1200),
        cls: String(box.className || '').slice(0, 60),
        html: String(box.outerHTML || '').slice(0, 800),
        gender,
      };
    })()`).catch(() => null);

    if (!info) return null;
    info.offset = await this._absOffset(f);
    info.frame = f;
    return info;
  }

  /**
   * 关掉聊天区里弹出的「简历预览」浮层。
   *
   * 候选人发来附件简历后，BOSS 会在右侧弹一块简历预览，**盖在候选人信息区上面**。
   * 光靠 class 排除没用 —— 截图是像素级的，浮层盖住哪儿就截到哪儿。
   * 所以截图前必须把它收掉。
   */
  /**
   * 检查候选人信息区是不是被「简历预览」浮层盖住了。
   *
   * ⚠️ 这里**只检测、不点击**。
   *    之前写过一版会自动点关闭按钮 / 按 Esc 去收浮层，结果和 BOSS 自己的行为打架：
   *    关掉之后 BOSS 又自动展开，下一次截图再关一次 —— 表现就是页面上「打开→关掉→打开」
   *    来回闪，把候选人的在线简历点开又关掉。
   *    所以改成：检测到被挡就等一会儿（BOSS 有时会自己收起），还挡着就跳过截图，
   *    绝不主动点任何按钮。
   */
  async isProfileBlocked() {
    if (!this.running) return false;
    try {
      return await this.page.evaluate(`(() => {
        const box = document.querySelector('.base-info-single-container')
          || document.querySelector('[class*="base-info-single"]');
        if (!box) return false;
        const b = box.getBoundingClientRect();
        if (b.width < 400) return false;

        // 找有没有大块浮层盖在信息区范围内
        const sels = ['[class*="resume-preview"]', '[class*="preview-dialog"]', '[class*="resume-detail"]', '[class*="pdf-view"]'];
        for (const s of sels) {
          for (const el of document.querySelectorAll(s)) {
            const r = el.getBoundingClientRect();
            if (r.width < 300 || r.height < 200) continue;
            // 和信息区有重叠就算遮挡
            const overlapX = Math.min(b.right, r.right) - Math.max(b.left, r.left);
            const overlapY = Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top);
            if (overlapX > b.width * 0.4 && overlapY > b.height * 0.4) return true;
          }
        }
        return false;
      })()`);
    } catch {
      return false;
    }
  }

  /** 截右侧候选人信息区（只读截图，不滚动不改 DOM，不点任何按钮） */
  async shootChatProfile(outPath) {
    // 信息区被简历预览盖住时**不去点关闭** —— 那会跟 BOSS 自己抢，
    // 页面上表现就是「打开简历 → 关掉 → 又打开」来回闪。
    // 这里只等一会儿（BOSS 有时会自己收起），还挡着就跳过截图。
    if (await this.isProfileBlocked()) {
      await this.sleep(2000);
      if (await this.isProfileBlocked()) {
        return { ok: false, reason: '信息区被简历预览遮挡，跳过截图' };
      }
    }

    const p = await this.readChatProfile();
    if (!p) return { ok: false, reason: '找不到候选人信息区' };

    const dir = dirname(outPath);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });

    // 用 clip 截：坐标 = iframe 偏移 + frame 内位置
    const clip = {
      x: Math.max(0, p.offset.x + p.rect.x),
      y: Math.max(0, p.offset.y + p.rect.y),
      width: Math.max(40, Math.min(p.rect.w, 1600)),
      height: Math.max(40, Math.min(p.rect.h, 900)),
    };
    try {
      await this.page.screenshot({ path: outPath, clip, timeout: 15000 });
      return { ok: true, path: outPath, rect: clip };
    } catch (e) {
      return { ok: false, reason: String(e?.message || e).slice(0, 100) };
    }
  }

  /**
   * 请求附件简历。按 BOSS 消息页的操作顺序：
   *   搜索框输名字 → 点结果进会话 → 点「求简历」 → 弹窗点「确定」 → 出现「简历请求已发送」
   *
   * 每一步都是真实鼠标/键盘事件。
   */
  /** 弹窗里的「确定」按钮（.boss-btn-primary） */
  async findConfirmBtn() {
    if (!this.running) return null;
    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        for (const el of document.querySelectorAll('.boss-btn-primary, .boss-btn')) {
          const t = String(el.innerText || '').trim();
          if (!/^(确定|确认|发送|确定发送)$/.test(t)) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          if (r.top < 0 || r.top > window.innerHeight) continue;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
        return null;
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        return { x: off.x + pos.x, y: off.y + pos.y };
      }
    }
    return null;
  }

  /** 找操作区那个「求简历」图标按钮，返回点击坐标 + 是否禁用 */
  async findOperateIcon(text) {
    if (!this.running) return null;
    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        const want = ${JSON.stringify(text)};
        for (const el of document.querySelectorAll('.operate-icon-item, .operate-btn')) {
          const t = String(el.innerText || '').trim();
          if (t !== want) continue;
          const outer = el.closest('.operate-icon-item') || el;
          const r = outer.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          if (r.top < 0 || r.top > window.innerHeight) continue;
          const dis = outer.classList.contains('disabled')
            || el.classList.contains('disabled')
            || !!outer.querySelector('.disabled');
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), disabled: dis };
        }
        return null;
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        return { x: off.x + pos.x, y: off.y + pos.y, disabled: pos.disabled, frame: f };
      }
    }
    return null;
  }

  /**
   * 消息页的岗位切换。
   *
   * ⚠️ 和推荐页不一样：消息页那个岗位栏**没有搜索框**，只能点开列表往下翻着点。
   * 所以这里是「点开 → 列表里找 → 找不到就滚 → 再找」。
   */
  /**
   * 消息页切岗位。
   *
   * 消息页顶部那个「全部职位」和推荐页的岗位栏**是同一套控件**
   * （点开 → 有搜索框 → 输入后出候选列表），所以直接复用 switchJob 的完整逻辑，
   * 只把 frame 换成消息页那个。
   */
  /**
   * 消息页切岗位。
   *
   * 消息页那个「全部职位」是**输入框样式的下拉**：`.ui-dropmenu-label` 里套了一个
   * `.chat-select-job` 显示当前岗位，点开后在它下面的列表里选。
   *
   * ⚠️ 别用 `.ui-dropmenu-label` 当锚点 —— 右上角的账号菜单也是这个 class，
   *    取第一个会点到账号名上（之前就踩过）。用内部的 `.chat-select-job` 反查父容器才准。
   */
  /**
   * 消息页切岗位 —— **全程在消息页操作，不跨页面**。
   *
   * 实际流程（按真实界面）：
   *   ① 点顶部那个「全部职位」框，输入关键词（「生产组长」这种短词，别输全名）
   *   ② 下面会弹出一列候选：「生产组长/拉长 _ 示例市 9-12K」「DIP生产组长 _ 广州 9-11K」…
   *   ③ 默认选第一个（一般正好就是要的那个岗位）
   *   ④ 选完复核一下
   */
  async switchChatJob(wantName) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const want = String(wantName || '').trim();
    if (!want) return { ok: false, reason: '没给岗位名' };

    // 只输关键词：「生产组长（SMT或DIP）」→「生产组长」
    const keyword = (want.split(/[（(\/ _]/).filter(Boolean)[0] || want).trim();

    const frame = (await this._findChatFrame()) || this.page.mainFrame();
    const off = await this._absOffset(frame);

    // ① 找那个输入框（它可能一直存在，也可能点开才出现）
    const findBox = async () => frame.evaluate(`(() => {
      const cands = [
        '.chat-job input',
        '.job-select input',
        '.ui-dropmenu input',
        '.chat-select-job input',
        'input[placeholder*="职位"]',
        'input[placeholder*="搜索"]',
        'input',
      ];
      for (const s of cands) {
        for (const el of document.querySelectorAll(s)) {
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 16) continue;
          if (r.top < 90 || r.top > 300) continue;
          if (r.left < 0 || r.left > window.innerWidth) continue;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), sel: s };
        }
      }
      // 没有原生 input 就退一步点「全部职位」那块（有的版本点它才是输入态）
      const label = document.querySelector('.chat-select-job');
      if (label) {
        const box = label.closest('.ui-dropmenu-label') || label.parentElement;
        if (box) {
          const r = box.getBoundingClientRect();
          if (r.width >= 80 && r.height >= 16 && r.top > 90 && r.top < 300) {
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), sel: 'label' };
          }
        }
      }
      return null;
    })()`).catch(() => null);

    let box = await findBox();
    if (!box) return { ok: false, reason: '消息页没找到岗位搜索框' };

    // ② 点进框里，输入关键词
    await this.page.mouse.click(off.x + box.x, off.y + box.y).catch(() => {});
    await this.sleep(500);

    // 点完再找一次（有的版本点是展开，展开后才有真正的 input）
    const box2 = await findBox();
    if (box2 && (box2.x !== box.x || box2.y !== box.y)) {
      await this.page.mouse.click(off.x + box2.x, off.y + box2.y).catch(() => {});
      await this.sleep(300);
      box = box2;
    }

    try {
      await this.page.keyboard.press('Control+A').catch(() => {});
      await this.page.keyboard.insertText(keyword);
    } catch (e) {
      return { ok: false, reason: '输入岗位关键词失败：' + String(e?.message || e).slice(0, 60) };
    }
    await this.sleep(1200);

    // ③ 读候选列表：不依赖具体 class，直接看**输入框下方、带薪资的那几行**。
    //    实测岗位项长这样：「生产组长/拉长 _ 示例市 9-12K」，每项都带「9-12K」这种薪资，
    //    拿这个当特征比猜 class 靠谱得多。
    const pick = await frame.evaluate(`(() => {
      const label = document.querySelector('.chat-select-job');
      const box = label ? (label.closest('.ui-dropmenu-label') || label.parentElement) : null;
      if (!box) return { err: '找不到岗位栏' };
      const br = box.getBoundingClientRect();

      const seen = new Set();
      const items = [];
      for (const el of document.querySelectorAll('div,li,a,span,p')) {
        const r = el.getBoundingClientRect();
        if (r.top < br.bottom - 6) continue;
        if (r.top > br.bottom + 340) continue;
        if (r.width < 120 || r.height < 16 || r.height > 60) continue;
        const t = String(el.innerText || '').trim().replace(/\s+/g, ' ');
        if (!t || t.length < 6 || t.length > 70) continue;
        if (!/\\d+\\s*[-~－]\\s*\\d+\\s*[Kk]/.test(t)) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        items.push({ t: t.slice(0, 60), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: r.top });
      }
      items.sort((a, b) => a.top - b.top);
      if (!items.length) return { err: '输入后没弹出岗位候选列表' };

      const kw = ${JSON.stringify(keyword)};
      const hit = items.find((it) => it.t.includes(kw)) || items[0];
      return { hit, all: items.slice(0, 8).map((x) => x.t) };
    })()`).catch(() => ({ err: '读候选列表失败' }));

    if (!pick || pick.err) return { ok: false, reason: pick?.err || '读候选列表失败' };

    // ④ 点选
    await this.page.mouse.click(off.x + pick.hit.x, off.y + pick.hit.y).catch(() => {});
    await this.sleep(1600);

    return { ok: true, by: 'search', text: pick.hit.t, all: pick.all };
  }

  /**
   * 跳到某个候选人的聊天页（消息页搜索 → 点结果）。
   * 用于「去查看」按钮：让人直接看到对方的附件简历。
   */
  async openChatByName(name) {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const who = String(name || '').trim();
    if (!who) return { ok: false, reason: '没给名字' };

    // ① 先确保在消息页
    const chat = await this.openChat();
    if (!chat?.ok) return { ok: false, reason: '打不开 BOSS 消息页' };
    await this.sleep(1200);

    // ② 展开搜索框，输入名字
    const opened = await this.openChatSearch();
    if (!opened.ok) return { ok: false, reason: '没找到消息页的搜索按钮' };
    await this.sleep(500);

    const input = await this.findSearchInput();
    if (!input) return { ok: false, reason: '搜索框没弹出来' };

    await this.page.mouse.click(input.pageX, input.pageY).catch(() => {});
    await this.sleep(300);
    await this.page.keyboard.press('Control+A').catch(() => {});
    await this.page.keyboard.insertText(who).catch(() => {});
    await this.sleep(1500);

    // ③ 点搜索结果里的第一个人
    const hit = await this.clickByText([who], { maxTop: 700, exactish: false });
    if (hit.ok) {
      await this.sleep(1800);
      return { ok: true, name: who };
    }

    // ④ 搜索没命中就退回会话列表里找
    const list = await this.readChatList().catch(() => []);
    const direct = (list || []).find((x) => String(x.name || '').includes(who));
    if (direct) {
      const o = await this.openChatItem(direct.domIndex);
      if (o.ok) { await this.sleep(1500); return { ok: true, name: who, by: 'list' }; }
    }

    return { ok: false, reason: '搜索和会话列表里都没找到「' + who + '」' };
  }

  /** 消息页的搜索框默认是收起的，要先点岗位下拉右边那个放大镜（.chat-search-btn） */
  async openChatSearch() {
    if (!this.running) return { ok: false };

    // 已经展开就不用再点
    const already = await this.findSearchInput();
    if (already) return { ok: true, reused: true };

    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        const el = document.querySelector('.chat-search-btn');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) return null;
        if (r.top < 0 || r.top > window.innerHeight) return null;
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        await this.page.mouse.click(off.x + pos.x, off.y + pos.y).catch(() => {});
        await this.sleep(800);
        return { ok: true };
      }
    }

    return { ok: false, reason: '找不到放大镜按钮' };
  }

  /**
   * 在当前打开的那个会话里，发一句「您好」。
   *
   * 为什么要发：BOSS 请求简历要求**双方都发过消息**。
   * 很多候选人只是打了招呼没回，我方不开口的话「求简历」是灰的。
   */
  async sendHello(text = '您好') {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };

    // 找聊天输入框：BOSS 用的是 contenteditable 的 div（不是 textarea）
    let box = null;
    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        const sels = [
          '#chat-input',
          '.chat-input',
          '.chat-editor [contenteditable="true"]',
          '[contenteditable="true"]',
          '.dialog-editor textarea',
          'textarea',
        ];
        for (const s of sels) {
          for (const el of document.querySelectorAll(s)) {
            const r = el.getBoundingClientRect();
            if (r.width < 120 || r.height < 20) continue;
            if (r.top < 0 || r.top > window.innerHeight) continue;
            // 输入区在窗口下半部分
            if (r.top < window.innerHeight * 0.45) continue;
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), sel: s };
          }
        }
        return null;
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        box = { ...pos, pageX: off.x + pos.x, pageY: off.y + pos.y, frame: f };
        break;
      }
    }

    if (!box) return { ok: false, reason: '找不到聊天输入框' };

    // 点进输入框
    await this.page.mouse.click(box.pageX, box.pageY).catch(() => {});
    await this.sleep(280);

    // 输入（中文必须用 insertText，type 会变问号）
    try {
      await this.page.keyboard.insertText(text);
    } catch {
      // 兜底：直接写值 + 触发 input
      try {
        await box.frame.evaluate(`(() => {
          const el = document.querySelector('.chat-input [contenteditable="true"]')
            || document.querySelector('[contenteditable="true"]')
            || document.querySelector('#chat-input');
          if (!el) return false;
          el.focus();
          if (el.isContentEditable) { el.textContent = ${JSON.stringify(text)}; }
          else { el.value = ${JSON.stringify(text)}; }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
      } catch { /* 忽略 */ }
    }

    await this.sleep(420);

    // 发送：先试回车，不行再找「发送」按钮
    await this.page.keyboard.press('Enter').catch(() => {});
    await this.sleep(900);

    // 验证：输入框应该被清空 / 或聊天记录里出现自己发的那句
    const sent = await this.pageTextIncludes(['您好']).catch(() => false);
    return sent ? { ok: true } : { ok: true, note: '已按回车发送（未能确认）' };
  }

  async requestResumeByName(name, helloText = '您好') {
    if (!this.running) return { ok: false, reason: '浏览器没启动' };
    const cleanName = String(name || '').trim();
    if (!cleanName) return { ok: false, reason: '没有候选人姓名' };

    // ① 先切到消息页（不然会话列表是空的，搜索也找不到入口）
    try {
      const chat = await this.openChat();
      if (!chat?.ok) return { ok: false, reason: '打不开 BOSS 消息页' };
      await this.sleep(1200);
    } catch {
      return { ok: false, reason: '打不开 BOSS 消息页' };
    }

    // ② 走消息页的搜索：点岗位下拉右边那个放大镜（.chat-search-btn）。
    //    ⚠️ 注意不是左侧边栏的「搜索」菜单 —— 那个是搜职位/牛人的全局搜索，
    //    点错了就跑到别的页面去了。这里只认 .chat-search-btn 这一个选择器，不做文本兜底。
    const opened = await this.openChatSearch();
    if (!opened.ok) {
      return {
        ok: false,
        reason: '消息页里没找到放大镜按钮（.chat-search-btn）——页面结构可能变了',
      };
    }
    await this.sleep(500);

    const input = await this.findSearchInput();
    if (!input) return { ok: false, reason: '点了放大镜，但搜索框没弹出来' };

    await this.page.mouse.click(input.pageX, input.pageY).catch(() => {});
    await this.sleep(300);
    await this.page.keyboard.press('Control+A').catch(() => {});
    // 键盘输入中文要用 insertText（type() 会变成 ???）
    await this.page.keyboard.insertText(cleanName).catch(() => {});

    // 兜底：直接写值并触发 input 事件（焦点被抢时键盘输入会丢字）
    try {
      await input.frame.evaluate(`(() => {
        const el = document.querySelector('input.search-input')
          || document.querySelector('.search-input input')
          || document.querySelector('.search-input');
        if (!el) return false;
        if (el.value === ${JSON.stringify(cleanName)}) return true;
        el.focus();
        el.value = ${JSON.stringify(cleanName)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
    } catch { /* 忽略 */ }

    await this.sleep(2200);

    // ③ 点搜索结果里的这个人
    const hit = await this.clickByText([cleanName], { maxTop: 600, exactish: true });
    if (!hit.ok) {
      // 搜索没命中，再退回「当前会话列表里找」
      const list = await this.readChatList();
      const direct = list.find((x) => x.name === cleanName);
      if (!direct) return { ok: false, reason: '搜索和会话列表里都没找到「' + cleanName + '」' };
      const o2 = await this.openChatItem(direct.domIndex);
      if (!o2.ok) return { ok: false, reason: '点不开会话' };
    }
    await this.sleep(2000);

    // ③.5 先跟对方说句话。
    //
    // BOSS 的规则：**只有双方都发过消息，才能请求简历**。
    // 只打招呼不回复的、或者对方还没开口的，直接点「求简历」要么按钮是灰的、
    // 要么点了弹不出确认框。所以这里先主动发一句「您好」，
    // 把「我方已发消息」这个条件补上。
    const hello = await this.sendHello(helloText || '您好');
    if (!hello.ok) {
      // 发不出去也别直接放弃，记一下继续试着求简历（有些会话本来就双向）
      this.lastHelloError = hello.reason || '';
    } else {
      this.lastHelloError = '';
      await this.sleep(1300);
    }

    // ③.6 记录会话里已有的附件简历数量。
    // 候选人如果之前已经授权发过简历，再点「求简历」时 BOSS 不会再弹
    // 「简历请求已发送」，而是直接把简历推到会话里 —— 用「附件卡片是否新增」
    // 判定这种成功形态，基线必须在这一步取（发完「您好」之后再取最准）。
    const attachBefore = await this.countResumeAttachments();

    // ④ 点「求简历」
    // 实测：按钮是 <div class="operate-icon-item"><span class="operate-btn">求简历</span></div>，
    // 点内层 span 常被判定不可点，所以直接点外层 icon 的中心。
    const askPos = await this.findOperateIcon('求简历');
    if (!askPos) {
      const askBtn = await this.clickByText(['求简历', '请求简历'], { maxTop: 900 });
      if (!askBtn.ok) return { ok: false, reason: '会话页上没找到「求简历」按钮（可能是灰的：已请求过或对方没传附件简历）' };
    } else {
      if (askPos.disabled) {
        return { ok: false, disabled: true, reason: '「求简历」按钮是灰的 —— 这个人已经请求过，或者对方没上传附件简历' };
      }
      await this.page.mouse.click(askPos.x, askPos.y).catch(() => {});
    }
    await this.sleep(1500);

    // ⑤ 弹窗点确定
    // 实测：确认框文案是「确定向牛人请求简历，并回复内容：…」，
    // 按钮是 <span class="boss-btn-primary boss-btn">确定</span>。
    // 弹窗带遮罩，用文本找容易被 elementFromPoint 判成不可点，所以按 class 直接点。
    await this.sleep(1200);
    const okPos = await this.findConfirmBtn();
    if (okPos) {
      await this.page.mouse.click(okPos.x, okPos.y).catch(() => {});
    } else {
      await this.clickByText(['确定', '确认'], { maxTop: 900 }).catch(() => {});
    }
    await this.sleep(1800);

    // ⑥ 验证。三种成功形态：
    //   A. 页面出现「简历请求已发送」—— 常规情况
    //   B. 候选人已授权过，BOSS 不显示提示，而是直接把简历推到会话里
    //      → 会话中的附件简历卡片数量增加
    //   C. 会话里直接出现「点击预览附件简历」—— 对方简历已经在页面上，
    //      之前请求过、或者授权过自动发送，都长这样。
    //      **这一条最准**：只要有这几个字，简历一定在手上。
    // 简历是异步推送的，所以每 1.5 秒轮询一次、最多约 6 秒，别一次判死。
    for (let i = 0; i < 4; i++) {
      const sent = await this.pageTextIncludes(['简历请求已发送', '已发送', '求简历成功'])
        .catch(() => false);
      if (sent) return { ok: true, note: '简历请求已发送' };

      // 「点击预览附件简历」= 简历已经在会话页面上
      const onPage = await this.pageTextIncludes(['点击预览附件简历']).catch(() => false);
      if (onPage) return { ok: true, by: 'resume-on-page', note: '附件简历已在页面' };

      const attachNow = await this.countResumeAttachments();
      if (attachNow > attachBefore) {
        return { ok: true, by: 'attachment-added', note: '简历已直接发到会话', attachments: attachNow - attachBefore };
      }

      if (i < 3) await this.sleep(1500);
    }

    // 兜底：点击前会话里本来就有附件简历（此前已经发过）。
    // 这时再点「求简历」BOSS 不会做任何事，但简历其实已经在手上，
    // 业务上应当算「已获取」，没必要记成失败。
    if (attachBefore > 0) {
      return { ok: true, by: 'attachment-exists', note: '附件简历已在页面' };
    }

    // 最后再看一眼整页文本（有时候提示位置变了，附件数量没变）
    if (await this.pageTextIncludes(['点击预览附件简历']).catch(() => false)) {
      return { ok: true, by: 'resume-on-page', note: '附件简历已在页面' };
    }

    return {
      ok: false,
      reason: '点完了，但既没看到「简历请求已发送」，会话里也没收到附件简历',
    };
  }

  /** 在所有 frame 里，找可见的搜索输入框 */
  async findSearchInput() {
    if (!this.running) return null;
    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        // 2026-12 实测：消息页的搜索框在独立 iframe（/web/frame/search/）里，
        // class 是 .search-input，**没有 placeholder** —— 只按 placeholder 找永远找不到。
        const sels = [
          'input.search-input',
          '.search-input',
          '.search-input input',
          'input[placeholder*="搜索"]', 'input[placeholder*="姓名"]',
          'input[placeholder*="候选人"]', 'input[type="search"]',
        ];
        for (const s of sels) {
          for (const el of document.querySelectorAll(s)) {
            if (el.tagName !== 'INPUT' && !el.querySelector('input')) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 60 || r.height < 16) continue;
            if (r.top < 0 || r.top > window.innerHeight) continue;
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          }
        }
        return null;
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        return { ...pos, pageX: off.x + pos.x, pageY: off.y + pos.y, frame: f };
      }
    }
    return null;
  }

  /** 按文本点一个元素（只算坐标，点击用 mouse.click） */
  async clickByText(texts, { maxTop = 400, exactish = false, preferInput = false } = {}) {
    if (!this.running) return { ok: false };
    const want = Array.isArray(texts) ? texts : [texts];

    for (const f of this._orderedFrames()) {
      const pos = await f.evaluate(`(() => {
        const wants = ${JSON.stringify(want)};
        const exactish = ${exactish ? 'true' : 'false'};
        const maxTop = ${Number(maxTop)};
        const els = [...document.querySelectorAll('div, span, a, li, button')];
        for (const el of els) {
          const t = String(el.textContent || '').trim().replace(/\\s+/g, '');
          if (!t || t.length > 40) continue;
          const hit = wants.some((w) => exactish
            ? (t === w || t.startsWith(w))
            : (t === w || t.includes(w)));
          if (!hit) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 20 || r.height < 12) continue;
          if (r.top < 0 || r.top > maxTop) continue;
          if (el.querySelector('div, span, li, button, a')) continue;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: t.slice(0, 20) };
        }
        return null;
      })()`).catch(() => null);

      if (pos) {
        const off = await this._absOffset(f);
        await this.page.mouse.move(off.x + pos.x, off.y + pos.y).catch(() => {});
        await this.sleep(120 + Math.floor(Math.random() * 140));
        await this.page.mouse.click(off.x + pos.x, off.y + pos.y).catch(() => {});
        return { ok: true, text: pos.text };
      }
    }
    return { ok: false };
  }

  /** 页面（所有 frame）文本里是否包含某段话 */
  async pageTextIncludes(needles) {
    if (!this.running) return false;
    const wants = Array.isArray(needles) ? needles : [needles];
    let text = '';
    for (const f of this._orderedFrames()) {
      try {
        const t = await f.evaluate('document.body ? document.body.innerText : ""');
        if (t) text += '\n' + t;
      } catch {}
    }
    return wants.some((w) => text.includes(w));
  }

  /**
   * 数当前页面（所有 frame）里「附件简历」卡片有几个。
   *
   * 只认卡片上的「预览附件简历」按钮文案 —— 不能用「附件简历」这种宽词，
   * 因为会话列表里还有「对方想发送附件简历给您，您是否同意」这类提示，会误判。
   * 候选人已授权过简历时，BOSS 就是靠这种附件卡片把简历推过来的。
   */
  async countResumeAttachments() {
    if (!this.running) return 0;
    const KEY = '预览附件简历';
    let total = 0;
    for (const f of this._orderedFrames()) {
      try {
        const n = await f.evaluate(`(() => {
          const t = document.body ? (document.body.innerText || '') : '';
          let c = 0, i = 0;
          while ((i = t.indexOf(${JSON.stringify(KEY)}, i)) !== -1) { c++; i += 1; }
          return c;
        })()`);
        if (typeof n === 'number' && n > 0) total += n;
      } catch { /* frame 正在跳转，跳过 */ }
    }
    return total;
  }

  /** 页面健康检查（所有 frame 的文本都扫，验证码可能出现在 iframe 里） */
  async health() {
    if (!this.running) return { captcha: false, dropped: false, url: '' };

    let url = '';
    try { url = this.page.url() || ''; } catch {}

    let text = '';
    for (const f of this._orderedFrames()) {
      try {
        const t = await f.evaluate('document.body ? document.body.innerText : ""');
        if (t) text += '\n' + t;
      } catch { /* frame 可能正在跳转，跳过 */ }
    }

    return {
      captcha: /滑块|拖动验证|人机验证|安全验证|请完成验证/.test(text),
      dropped: /登录状态已失效|请重新登录|登录后查看/.test(text),
      url: url.slice(0, 120),
      frameCount: this._orderedFrames().length,
    };
  }

  /**
   * 关闭浏览器（必须调，否则服务端会话名额不释放）。
   *
   * 关键：**能优雅关就别强杀**。
   * Chromium 正常退出时会通知 CloakBrowser 云端释放会话；
   * 被 taskkill 强杀的话，云端不知道你走了，名额会一直挂到超时（约 4 分钟），
   * 下次启动就报 session limit。所以只有 close 超时/失败时才动强杀。
   */
  async close(timeoutMs = 15000) {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    this.lastCloseAt = Date.now();

    if (!ctx) {
      setTimeout(() => { this._killLeftoverProcesses().catch(() => {}); }, 500);
      return { ok: true, closed: false, clean: false };
    }

    // 主动关闭（界面上的「关闭浏览器」/「退出程序」）也要通知上层。
    // 上面已经把 context/page 置空了，close 事件的回调会提前 return，所以这里自己发一次。
    try { if (typeof this.onGone === 'function') this.onGone('主动关闭'); } catch {}

    let clean = false;
    const t0 = Date.now();
    try {
      await Promise.race([
        ctx.close(),
        this.sleep(timeoutMs).then(() => { throw new Error('close timeout'); }),
      ]);
      clean = true;
      console.log('[engine] context.close() 正常完成，用时 ' + Math.round((Date.now() - t0) / 1000) + 's（会话应已释放）');
    } catch (e) {
      this.lastError = '浏览器关闭超时，已转为强杀残留进程';
      console.log('[engine] context.close() 失败/超时：' + String(e?.message || e).slice(0, 120));
    }

    if (clean) {
      // 正常关掉了：等它把「会话释放」请求发完再返回。
      // 官方说明：正常 close 立即释放名额；被 kill 的要等 4 分钟。
      await this.sleep(2000);
      this._clearLock();
      return { ok: true, closed: true, clean: true, seconds: Math.round((Date.now() - t0) / 1000) };
    }

    await this.sleep(400);
    const killed = await this._killLeftoverProcesses();
    this._clearLock();
    console.log('[engine] 强杀 ' + killed + ' 个残留进程（名额会在 4 分钟内自动回收）');
    return { ok: true, closed: true, clean: false, killed };
  }
}

/** 全局单例，服务端共用 */
export const engine = new BossEngine({
  profileDir: process.env.BOSS_PROFILE_DIR || 'browser-profile',
  headless: process.env.BOSS_HEADLESS === '1',
});
