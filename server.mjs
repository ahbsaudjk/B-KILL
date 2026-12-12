/**
 * server.mjs —— boss-hr-radar 本地工作台
 * 零外部依赖，只用 Node 内置模块，便于长期稳定运行。
 */
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { writeFileSync, mkdirSync, existsSync, unlinkSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { Store, uid, DEFAULT_SETTINGS } from './lib/store.mjs';
import { rankCandidates, scoreCandidate, parseCardText, parseCardBlock, fmtSalary, EDU_RANK } from './lib/matcher.mjs';
import { Rhythm } from './lib/scheduler.mjs';
import { parseJobText, analyzeFeedback, applyFeedbackPatch } from './lib/parsers.mjs';
// CloakBrowser 引擎：反检测浏览器（不开 CDP 调试端口，navigator.webdriver = false）
// 实测：原来用 CDP 点一次打招呼就被页面刷新，换这个之后连续 50 个零异常
import { engine, jobNameMatch } from './lib/browser.mjs';
import { startDnsFixProxy, dnsFixProxyUrl, dnsFixStatus, refreshDnsFix } from './lib/dnsfix.mjs';
import { getSeatCount, waitSeatFree } from './lib/seats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = Number(process.env.PORT || process.argv.find((a) => a.startsWith('--port='))?.split('=')[1] || 5188);
const HOST = '127.0.0.1';

// 版本号只认 package.json 一处，避免 health / state / 界面各写一个数
const PKG = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const VERSION = String(PKG.version || '0.0.0');


const store = new Store(path.join(__dirname, 'data'));

await store.init();

// 一次性清理：以前「已跳过」这个状态是 bug 写出来的（打成功了没清标记、
// 或者等节奏超时后什么都没做却留了标记）。现在逻辑已经不会再写它，
// 这里把历史数据里的残留一并抹掉，避免界面上还冒「已跳过」。
try {
  let cleaned = 0;
  for (const c of store.db.candidates) {
    if (c.greetSkip) { delete c.greetSkip; cleaned++; }
  }
  if (cleaned) {
    await store.flush();
    console.log('[migrate] 已清理 ' + cleaned + ' 个残留的「已跳过」标记');
  }
} catch { /* 清理失败不影响启动 */ }

// 一致性校正：screened 里 pass 和 hardFail 必须对得上。
// 历史问题：出过「明明写着不符合原因（如性别不符），却躺在『符合』一栏」的记录，
// 点了请求简历才发现不对。根因是 pass 是「另存的派生字段」，任何一次只改一边的写入都会让它漂。
// 现在统一交给 normalizeScreenedRecord()：以 hardFail 为准；人工改判过（manual=true）的保留你的判断。
function normalizeScreenedRecord(r) {
  if (!r || r.manual) return false;
  const shouldPass = !(r.hardFail || []).length;
  if (!!r.pass === shouldPass) return false;
  r.pass = shouldPass;
  r.failReason = shouldPass ? '' : (r.hardFail || []).join('；');
  return true;
}

/** 把库里所有筛选记录的不一致都修一遍，返回修了几条 */
function repairScreened() {
  let n = 0;
  for (const r of store.db.screened) if (normalizeScreenedRecord(r)) n++;
  return n;
}

try {
  const fixed = repairScreened();
  if (fixed) {
    await store.flush();
    console.log('[migrate] 已校正 ' + fixed + ' 条 pass/hardFail 不一致的筛选结果');
  }
} catch { /* 忽略 */ }

// 一次性清理：之前自检把「姓名\n刚刚活跃」当成不匹配，误报了一批串图。
// 现在姓名只取第一行，这里把旧数据的标记重算一遍。
try {
  let fixed = 0;
  for (const c of store.db.candidates) {
    if (c.shotName && c.shotName.includes('\n')) {
      const first = c.shotName.split('\n')[0].trim();
      c.shotName = first;
      if (first === c.name && c.shotMismatch) { delete c.shotMismatch; fixed++; }
      else if (first !== c.name) c.shotMismatch = true;
    }
  }
  if (fixed) {
    await store.flush();
    console.log('[migrate] 已修正 ' + fixed + ' 条误报的串图标记');
  }
} catch { /* 忽略 */ }

// CloakBrowser 启动时要连自己的授权服务器校验 license，
// 网络不通就起不来。这里把用户配的代理交给引擎（空 = 直连）。
engine.proxy = String(store.db.settings.browserProxy || '').trim();

// ── 浏览器被关掉时，立刻结束这一轮采集 / 筛选 ──
// 为什么不留着「恢复」：每次打开浏览器 BOSS 都会重新拉列表，
// 旧的翻页位置、卡片 DOM 全部作废，接着采只会截到别人、对着空气点「打招呼」；
// 筛选台的消息列表同理（未读列表会重排）。所以这里直接把会话作废：
// 界面从「恢复采集/恢复筛选」变回「暂停采集/暂停筛选」，
// 想继续就重新点开始（会重走岗位校验，采到/筛到的人不会丢，已在库里）。
engine.onGone = (why) => {
  const reason = why || '未知原因';

  try {
    const c = runtime.collect;
    if (c && (c.active || c.paused)) {
      // 让可能正停在 waitIfPaused 里的循环立刻退出（它靠 paused 和对象身份判断）
      c.paused = false;
      c.active = false;
      c.note = `浏览器已关闭（${reason}），这一轮采集已结束。重新打开浏览器后请点「开始采集并打招呼」`;

      // 换一个新对象：循环里的 runtime.collect !== st 判断会立刻成立
      runtime.collect = {
        active: false,
        paused: false,
        startedAt: 0,
        lastSeen: Date.now(),
        jobName: c.jobName || '',
        note: c.note,
        progress: c.progress || {},
      };

      pushSSE('collect', runtime.collect);
      store.touch();
      store.mutate(() => store.log('warn',
        `浏览器已关闭（${reason}）：这一轮采集已结束，翻页位置不保留，继续请点「开始采集并打招呼」`)).catch(() => {});
    }
  } catch { /* 通知失败不影响关窗流程 */ }

  // 筛选台同理：页面一关，未读列表、会话位置全部作废
  try {
    const s = runtime.screen;
    if (s && (s.active || s.paused)) {
      s.paused = false;
      s.active = false;
      s.note = `浏览器已关闭（${reason}），这一轮筛选已结束。重新打开浏览器后请点「开始筛选」`;

      runtime.screen = {
        active: false,
        paused: false,
        startedAt: 0,
        lastSeen: Date.now(),
        jobName: s.jobName || '',
        note: s.note,
        progress: s.progress || {},
      };

      pushSSE('screen', runtime.screen);
      store.touch();
      store.mutate(() => store.log('warn',
        `浏览器已关闭（${reason}）：这一轮筛选已结束，继续请点「开始筛选」`)).catch(() => {});
    }
  } catch { /* 忽略 */ }
};

/* ══════════════════════════════════════════════════════════════════
 * 代理自动检测
 *
 * 为什么必须有：CloakBrowser 每次启动都要连 cloakbrowser.dev 校验授权
 * （本地缓存只有 24 小时），而这个域名在国内直连不通 —— 不配代理就报
 * "couldn't verify your license"，浏览器根本起不来。
 *
 * 它对环境变量代理是**不认**的（官方说明：proxy environment variables
 * aren't used for this check），只能用 launch({ proxy }) 显式传。
 * 所以这里负责找一个能用的代理，自动交给引擎。
 *
 * 探测顺序：环境变量 → Windows 系统代理 → 本地常见端口 → 逐个实测。
 * ══════════════════════════════════════════════════════════════════ */

// Clash / v2ray / Shadowsocks 之类常见的本地端口
const PROXY_PORTS = [7890, 7897, 7891, 10809, 10808, 1080, 8889, 8080, 2080, 20171, 10810];

function tcpOpen(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, host); } catch { finish(false); }
  });
}

/** 用这个代理去够一下 cloakbrowser.dev，能通才算数 */
function probeViaProxy(proxy, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const secs = Math.max(3, Math.round(timeoutMs / 1000));
    execFile(
      'curl.exe',
      ['-s', '-o', 'NUL', '-w', '%{http_code}', '-x', proxy, '--max-time', String(secs),
        'https://cloakbrowser.dev/'],
      { timeout: timeoutMs + 2500, windowsHide: true },
      (err, stdout) => {
        const code = Number(String(stdout || '').trim()) || 0;
        // 2xx/3xx/4xx 都算通（说明代理能把请求送到对方）
        resolve(!err && code >= 200 && code < 500);
      }
    );
  });
}

async function detectProxy({ probe = true } = {}) {
  const cands = [];
  const push = (v) => {
    let s = String(v || '').trim();
    if (!s) return;
    if (!/^[a-z]+:\/\//i.test(s)) s = 'http://' + s;
    if (!cands.includes(s)) cands.push(s);
  };

  // ① 环境变量
  ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
    .forEach((k) => push(process.env[k]));

  // ② Windows 系统代理
  try {
    const out = await new Promise((resolve) => {
      execFile(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
        { timeout: 5000, windowsHide: true },
        (e, so) => resolve(String(so || ''))
      );
    });
    const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
    if (m) push(m[1]);
  } catch { /* 读不到就算了 */ }

  // ③ 本地常见端口
  for (const port of PROXY_PORTS) {
    if (await tcpOpen('127.0.0.1', port)) push(`http://127.0.0.1:${port}`);
  }

  if (!probe || !cands.length) return { candidates: cands, working: '' };

  // ④ 逐个实测，第一个能把请求送到 cloakbrowser.dev 的就用它
  for (const c of cands) {
    if (await probeViaProxy(c)) return { candidates: cands, working: c };
  }
  return { candidates: cands, working: '' };
}

/**
 * 自动配好代理（用户自己填过就不动）。
 *
 * force=true 会重新验证现有配置：代理软件关了的话，旧地址就是死的，
 * 留着它只会让浏览器一直启动失败。验证不过就清掉，重新找。
 */
async function autoConfigureProxy({ force = false } = {}) {
  let cur = String(store.db.settings.browserProxy || '').trim();

  if (cur && !force) {
    engine.proxy = cur;
    return { proxy: cur, source: 'settings', changed: false };
  }

  if (cur && force) {
    // 先确认这个地址现在还通不通
    if (await probeViaProxy(cur, 6000)) {
      engine.proxy = cur;
      return { proxy: cur, source: 'settings', changed: false };
    }
    await store.mutate(() => {
      store.db.settings.browserProxy = '';
      store.log('warn', `代理 ${cur} 连不上了（代理软件可能关了），已清除并重新检测`);
    });
    cur = '';
    engine.proxy = '';
  }

  const r = await detectProxy();
  if (!r.working) {
    // 没有真代理 —— 用本地「解析修正代理」兜底。
    // 它只把 cloakbrowser.dev 指向探测出的可用 IP，其余流量原样转发，
    // 不需要管理员权限，也够让授权校验通过。
    const fix = dnsFixProxyUrl();
    if (fix) {
      engine.proxy = fix;
      return { proxy: fix, source: 'dnsfix', changed: false, candidates: r.candidates };
    }
    return { proxy: '', source: 'none', changed: false, candidates: r.candidates };
  }

  await store.mutate(() => {
    store.db.settings.browserProxy = r.working;
    store.log('system', `自动配好代理：${r.working}（能连通 CloakBrowser 授权服务器）`);
  });
  engine.proxy = r.working;
  return { proxy: r.working, source: 'auto', changed: true, candidates: r.candidates };
}

/* ══════════════════════════════════════════════════════════════════
 * 别让浏览器变成「孤儿」
 *
 * CloakBrowser 免费版只给 1 个并发会话。会话没释放，下次启动就报
 * session limit，要白等 4 分钟。常见的三种成因：
 *
 *   ① 服务被强杀（taskkill /F、任务管理器结束进程）
 *      → 子进程活下来变孤儿。对策：服务启动时先清一遍残留。
 *   ② 一个没接住的异常把整个服务干掉
 *      → 同样变孤儿。对策：uncaughtException / unhandledRejection 不退出。
 *   ③ 关浏览器时 context.close() 卡住
 *      → 名额一直挂着。对策：close() 带超时 + 到点强杀（见 lib/browser.mjs）。
 *
 * 清理只杀可执行路径带 .cloakbrowser 的进程，绝不碰用户自己的 Chrome / Edge。
 * ══════════════════════════════════════════════════════════════════ */

// ① 启动先收尸 —— 只有「上次没正常退出」才需要。
//    正常退出会删掉这个标记文件，所以平时启动可以省掉 1~2 秒的进程扫描
//    （wmic / PowerShell 查进程本身就慢）。
const ENGINE_LOCK = path.join(__dirname, 'data', '.engine-lock');
const hadCrashLock = existsSync(ENGINE_LOCK);

if (hadCrashLock) {
  try {
    await Promise.race([engine.killLeftovers(), sleep(6000)]);
    if (engine.lastError && /残留/.test(engine.lastError)) {
      console.log('[engine] ' + engine.lastError);
      store.log('system', engine.lastError);
    }
  } catch { /* 清理失败不影响启动 */ }
} else {
  console.log('[engine] 上次是正常退出，跳过残留扫描');
}
try { writeFileSync(ENGINE_LOCK, String(Date.now()), 'utf8'); } catch { /* 写不了也不影响 */ }

// ② 未捕获的异常只记日志，不让整个服务退出
process.on('uncaughtException', (e) => {
  const msg = '未捕获异常：' + String(e?.stack || e?.message || e).slice(0, 300);
  try { console.error('[uncaught]', msg); } catch {}
  try { store.log('warn', msg); } catch {}
});
process.on('unhandledRejection', (e) => {
  const msg = '未处理的 Promise 拒绝：' + String(e?.stack || e?.message || e).slice(0, 300);
  try { console.error('[unhandled]', msg); } catch {}
  try { store.log('warn', msg); } catch {}
});

// ③ Ctrl+C / 关闭控制台窗口时，先把浏览器关干净再退
let shuttingDown = false;
const gracefulExit = async (why) => {
  if (shuttingDown) return;
  shuttingDown = true;
  try { console.log('[exit] ' + why); } catch {}

  // 只优雅关，不强杀 —— 强杀会让云端以为会话还在，名额要等 4 分钟。
  // close() 内部超时了才自己强杀。
  let nice = false;
  try {
    const r = await engine.close();
    nice = !!(r && r.clean);
    console.log('[exit] close result: ' + JSON.stringify(r));
  } catch (e) {
    console.log('[exit] close 抛错: ' + String(e?.message || e).slice(0, 120));
  }

  if (!nice) {
    try { await engine.killLeftovers(); } catch {}
  }

  try { unlinkSync(ENGINE_LOCK); } catch {}
  try { await store.flush(); } catch {}
  process.exit(0);
};
process.on('SIGINT', () => { gracefulExit('SIGINT'); });
process.on('SIGBREAK', () => { gracefulExit('SIGBREAK'); });
process.on('SIGHUP', () => { gracefulExit('SIGHUP'); });
// ④ 本地解析修正代理 + 自动配代理：放后台，不挡服务启动。
//    （探测 IP 要 1~2 秒，没必要让工作台等它）
(async () => {
  try {
    const fx = await startDnsFixProxy();
    if (fx.port) {
      console.log('[dnsfix] 修正代理 :' + fx.port
        + (fx.ip ? '（cloakbrowser.dev → ' + fx.ip + '）' : '（没挑到可用 IP，退化为普通转发）'));
    }
  } catch (e) {
    console.log('[dnsfix] 启动失败：' + (e?.message || e));
  }

  try {
    const r = await autoConfigureProxy();
    if (r.source === 'dnsfix') {
      console.log('[proxy] 没找到真代理，改用本地解析修正代理：' + r.proxy);
    } else if (r.changed) {
      console.log('[proxy] 自动配好：' + r.proxy);
    } else if (r.source === 'none') {
      console.log('[proxy] 没找到可用代理');
    }
  } catch { /* 代理检测失败不影响其它功能 */ }

  // 给引擎装上「等名额释放」的能力。
  // 以前是盲目重试，反而刷新占用越试越久；现在先查 session/count，
  // 等 active 归零再重试，实测十几秒就能恢复。
  engine.seatFreeWaiter = async (timeoutMs) => {
    const port = dnsFixStatus().port;
    if (!port) {
      await sleep(6000);
      return { ok: false };
    }
    return await waitSeatFree(`http://127.0.0.1:${port}`, {
      timeoutMs,
      onTick: (s, sec) => {
        if (s && typeof s.active === 'number') {
          engine.lastError = `会话名额占用 ${s.active}/${s.limit}，已等 ${sec} 秒…`;
        } else {
          engine.lastError = `正在等名额释放（查询中），已等 ${sec} 秒…`;
        }
      },
    });
  };

  // ── 名额预热 ──
  // CloakBrowser 免费版只给 1 个并发会话。服务重启时浏览器必须关掉，
  // 关掉之后云端要过十几秒才把名额还回来（实测约 17 秒，官方说最坏 4 分钟）。
  // 与其让你点「启动浏览器」时干等，不如服务一起来就悄悄探测：
  // 名额一归零立刻把浏览器拉起来，等你点的时候它已经就绪了。
  setTimeout(async () => {
    try {
      if (!engine.lastCloseAt) return;          // 从没开过浏览器就别自作主张
      if (engine.running || engine.starting) return;

      const port = dnsFixStatus().port;
      if (!port) return;

      const r = await waitSeatFree(`http://127.0.0.1:${port}`, {
        timeoutMs: 90000,
        intervalMs: 2500,
      });

      if (r.ok && !engine.running && engine.lastCloseAt) {
        await engine.start('https://www.zhipin.com/web/chat/recommend');
        console.log('[warm] 名额已释放，浏览器已预热就绪');
        await store.mutate(() => store.log('system', '名额已释放，浏览器已自动预热'));
      }
    } catch { /* 预热失败不影响正常流程 */ }
  }, 6000);
})();

// 历史默认值统一升级到现在这套。
//
// 之前的做法是「旧值 → 中间值 → 再改成新值」，来回映射过好几轮，
// 结果每次启动都可能把用户刚改的值再拧回去（踩过一次：store 里刚写成 600，
// 这里又映射回 520）。现在只做一件事：**命中历史默认值就换成 DEFAULT_SETTINGS**，
// 不在集合里的一律当成用户自己设的，绝不改。
(function migrateSettings() {
  const s = store.db.settings || {};
  let changed = false;

  const LEGACY_SCROLL_MIN = [1600, 420, 520];
  const LEGACY_SCROLL_MAX = [4200, 950, 1200];
  if (LEGACY_SCROLL_MIN.includes(Number(s.scrollDelayMin))) {
    s.scrollDelayMin = DEFAULT_SETTINGS.scrollDelayMin;
    changed = true;
  }
  if (LEGACY_SCROLL_MAX.includes(Number(s.scrollDelayMax))) {
    s.scrollDelayMax = DEFAULT_SETTINGS.scrollDelayMax;
    changed = true;
  }
  if (Number(s.maxScrollPerRun) === 40) { s.maxScrollPerRun = 60; changed = true; }

  // 筛选间隔：老默认值 2500/6000 太慢，统一收到 1500/3000。
  // 用 >= 判断而不是精确匹配 —— 库里的值可能被前面的迁移改成过 3000，精确比对会漏。
  if (Number(s.screenDelayMin) >= 2500) { s.screenDelayMin = 1500; changed = true; }
  if (Number(s.screenDelayMax) >= 4500) { s.screenDelayMax = 3000; changed = true; }

  // 风控节奏的历史默认值集合（只保留真正会拦人的那几项）
  const LEGACY_RHYTHM = {
    dailyLimit: [40, 18],
    minIntervalSec: [90, 180],
    jitterPct: [40, 55],
    breakMinutes: [8, 12],
  };
  for (const [k, legacies] of Object.entries(LEGACY_RHYTHM)) {
    if (legacies.includes(Number(s[k]))) {
      s[k] = DEFAULT_SETTINGS[k];
      changed = true;
    }
  }

  if (changed) {
    console.log('[store] 节奏参数已升级到当前默认值（每日 ' + s.dailyLimit + ' 条 / 间隔 '
      + s.minIntervalSec + ' 秒 / 滚动 ' + s.scrollDelayMin + '~' + s.scrollDelayMax + 'ms）');
    store.mutate(() => {}).catch(() => {});
  }
})();
// 服务刚起来时，之前派出去但没回报的任务全部作废，重新排队
// （runtime.leases 是内存里的，重启就没了，这些任务等于失联）
(function resetStuckQueue() {
  let n = 0;
  for (const q of store.db.queue) {
    if (q.state === 'sending') {
      q.state = 'pending';
      q.attempts = Math.max(0, (q.attempts || 1) - 1);
      n++;
    }
  }
  if (n) {
    console.log('[queue] 回收 ' + n + ' 条卡住的任务，重新排队');
    store.flush().catch(() => {});
  }
})();

const rhythm = new Rhythm(store);

// 重启后恢复节奏记忆：否则服务一重启，最小间隔就归零，会立刻补发一条
(function restoreRhythm() {
  const last = store.db.queue
    .filter((q) => q.state === 'sent' && q.sentAt)
    .sort((a, b) => b.sentAt - a.sentAt)[0];
  if (last) {
    rhythm.lastSentAt = last.sentAt;
    rhythm._gapMs = null;
  }
})();

// 采集参数升级：单次做到「一个列表滚到底」才换 tab，旧的 20/12 明显不够
(function upgradeCollectSettings() {
  const s = store.db.settings;
  let changed = false;
  if (s.collectBatch === 20) { s.collectBatch = 60; changed = true; }
  if (s.maxScrollPerRun === 12) { s.maxScrollPerRun = 40; changed = true; }
  if (changed) store.log('system', `采集参数已升级：每批 ${s.collectBatch} 张，单列表最多滚 ${s.maxScrollPerRun} 屏`);
})();

/** 字符串哈希，用来给卡片生成稳定 id */
/**
 * 生成卡片的稳定标识。
 * 和旧扩展（content.js 的 ensureKey）用同一套算法：姓名|年龄|内容前220字 的哈希。
 * 这样两种采集模式采到同一个人时，key 一致，不会重复入库。
 */
function makeHrKey(parsed, rawText) {
  const name = String(parsed?.name || '').trim();
  const age = String(parsed?.age || '').trim();
  const ctx = String(rawText || '').replace(/\s+/g, ' ').slice(0, 220);
  const seed = name + '|' + age + '|' + ctx;
  return 'hr-' + hashCode(seed).toString(36);
}

function hashCode(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

const runtime = {
  // 长轮询等待队列：poll 请求挂起时存在这里，有任务就立刻唤醒
  pollWaiters: new Set(),
  lastMouse: null,        // 上一次鼠标位置，用于生成移动轨迹
  startedAt: Date.now(),
  collectBatches: 0,
  leases: new Map(),       // queueId -> until
  sse: new Set(),
  lastError: '',
  requests: 0,
  lastPageSeen: 0,         // 最后一次收到工作台页面请求的时间（用于「关页面自动退出」判断）
  bossPage: null,          // 扩展上报的 BOSS 页面状态
  collect: { active: false, paused: false, startedAt: 0, lastSeen: 0 },
  // 筛选台（消息页逐个看未读）
  screen: { active: false, paused: false, startedAt: 0, lastSeen: 0, note: '', progress: { index: 0, total: 0, pass: 0, fail: 0 } },
  // 请求附件简历队列
  resumeState: { active: false, paused: false, startedAt: 0, lastSeen: 0, note: '' },
};

const SHOTS_DIR = path.join(__dirname, 'data', 'shots');

// 启动自检：清掉指向已不存在截图的引用，避免界面出现一堆碎图
(function pruneMissingShots() {
  let n = 0;
  for (const c of store.db.candidates) {
    if (!c.shot) continue;
    const id = path.basename(String(c.shot)).replace(/\.jpg$/, '');
    if (!existsSync(path.join(SHOTS_DIR, `${id}.jpg`))) {
      c.shot = '';
      n++;
    }
  }
  if (n) store.log('system', `清理了 ${n} 条失效的截图引用`);
})();

// 启动自检：删掉没有任何记录引用的截图（历史上清过一批，之后又会慢慢攒）
// 只动 data/shots 目录里、且没有被候选人/筛选记录引用的 .jpg，不会误删在用的图。
(function pruneOrphanShots() {
  try {
    if (!existsSync(SHOTS_DIR)) return;
    const referenced = new Set();
    for (const c of store.db.candidates) {
      if (c.shot) referenced.add(path.basename(String(c.shot)).replace(/\?.*$/, ''));
    }
    for (const s of store.db.screened) {
      if (s.shot) referenced.add(path.basename(String(s.shot)).replace(/\?.*$/, ''));
    }
    let n = 0;
    let bytes = 0;
    for (const f of readdirSync(SHOTS_DIR)) {
      if (!f.endsWith('.jpg') || referenced.has(f)) continue;
      try {
        bytes += statSync(path.join(SHOTS_DIR, f)).size;
        unlinkSync(path.join(SHOTS_DIR, f));
        n++;
      } catch { /* 单个删不掉就跳过 */ }
    }
    if (n) {
      store.log('system', `清理孤儿截图 ${n} 张（约 ${(bytes / 1048576).toFixed(1)} MB）`);
      console.log(`[shots] 清理孤儿截图 ${n} 张（${(bytes / 1048576).toFixed(1)} MB）`);
    }
  } catch { /* 清理失败不影响启动 */ }
})();

/**
 * 岗位名模糊比对：「生产组长（SMT或DIP）」≈「生产组长/拉长 _ 东莞 9-12K」
 *
 * 这里只是个别名，真正逻辑在 lib/browser.mjs 的 jobNameMatch。
 * 之前两边各写了一套，结果同一个岗位在 /api/boss/recommend（走 browser 的）
 * 和 /api/collect/start（走本文件的）能得出相反结论 —— 统一到一处。
 */
function jobNamesMatch(a, b) {
  return jobNameMatch(a, b);
}

function saveShot(candidateId, dataUrl) {
  try {
    if (!dataUrl || typeof dataUrl !== 'string') return '';
    const base64 = String(dataUrl).replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(base64, 'base64');
    if (buf.length < 800 || buf.length > 900_000) return '';
    mkdirSync(SHOTS_DIR, { recursive: true });
    writeFileSync(path.join(SHOTS_DIR, `${candidateId}.jpg`), buf);
    return `/api/shots/${candidateId}.jpg`;
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.zip': 'application/zip',
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Client-Id');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJSON(res, code, obj) {
  cors(res);
  const json = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  // /api/state 有 160KB+，前端每 8 秒拉一次：能压就压（gzip 后约 1/8）
  const ae = String(res.req?.headers?.['accept-encoding'] || '');
  if (json.length > 1024 && /\bgzip\b/i.test(ae)) {
    const buf = gzipSync(Buffer.from(json, 'utf8'));
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(code, headers);
    return res.end(buf);
  }
  res.writeHead(code, headers);
  res.end(json);
}

const ok = (res, data) => sendJSON(res, 200, { ok: true, data });
const fail = (res, code, error) => sendJSON(res, code, { ok: false, error });

async function body(req, limit = 4e6) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function fingerprint(c) {
  return [c.name || '', c.age || '', c.expectJob || '', c.expectCity || '', c.expectSalaryMin || '']
    .join('|').toLowerCase();
}

function activeJob() {
  const { jobs, activeJobId } = store.db;
  return jobs.find((j) => j.id === activeJobId) || jobs[0] || null;
}

function pushSSE(evt, data) {
  const payload = `event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of runtime.sse) {
    try { res.write(payload); } catch { runtime.sse.delete(res); }
  }
}

store.on('change', () => pushSSE('change', { version: store.version }));

/* ------------------------------------------------------------------ *
 * 页面关掉之后：自动收工（关浏览器 + 退出进程）
 *
 * 前端在关闭/刷新标签页时会 navigator.sendBeacon('/api/page-closed')。
 * 这里留 6 秒缓冲：
 *   · 刷新 → 新页面几秒内就会请求 /api/state（或重建 SSE），lastPageSeen 更新 → 不退出
 *   · 真的关了 → 没有请求、也没有存活的 SSE 连接 → 6 秒后关浏览器并退出
 * 这样既做到「关页面就结束所有进行中的任务」，又不会因为 F5 就把服务停掉。
 * ------------------------------------------------------------------ */
const PAGE_EXIT_DELAY = 6000;
let pageExitTimer = null;
let pageClosedAt = 0;

/**
 * 写「用户主动退出」标记：watchdog.ps1 看到就跳过这一次重启。
 * 否则关页面 → 进程退出 → 守护进程 15 秒后又把它拉起来，用户以为关了其实没关。
 */
function markUserExit(why) {
  try {
    writeFileSync(path.join(__dirname, 'data', '.user-exit'), JSON.stringify({ at: Date.now(), why }), 'utf8');
  } catch { /* 写不进去也不影响退出 */ }
}

function schedulePageExit() {
  pageClosedAt = Date.now();
  if (pageExitTimer) return;
  pageExitTimer = setTimeout(async () => {
    pageExitTimer = null;
    try {
      if (Date.now() - pageClosedAt < PAGE_EXIT_DELAY - 1000) return;   // 期间又被重置过
      if (runtime.sse.size > 0) return;                                // 还有别的页面连着
      if (Date.now() - Number(runtime.lastPageSeen || 0) < 5000) return; // 刚刚还有页面在请求
      console.log('[exit] 工作台页面已关闭，自动结束任务并退出');
      await store.mutate(() => store.log('system', '工作台页面已关闭：自动结束所有进行中的任务并退出')).catch(() => {});
      markUserExit('page-closed');
      try { await engine.close(); } catch {}
      try { await store.flush(); } catch {}
    } catch { /* 无论如何都要退 */ }
    process.exit(0);
  }, PAGE_EXIT_DELAY);
}

/* ------------------------------------------------------------------ *
 * 业务：候选人
 * ------------------------------------------------------------------ */
function scoreAll(job) {
  const jobRef = job || {
    id: 'default', name: '未命名岗位',
    city: [], salaryMin: 0, salaryMax: 0, ageMin: 0, ageMax: 0, eduMin: '', expMin: 0, expMax: 0,
    mustTags: [], plusTags: [], excludeTags: [], hardFilter: {}, weights: {},
  };
  for (const c of store.db.candidates) {
    Object.assign(c, scoreCandidate(c, jobRef));
  }
  store.db.candidates.sort((a, b) => b.score - a.score);
}

/* ------------------------------------------------------------------ *
 * 业务：队列
 * ------------------------------------------------------------------ */
function enqueueGreet(candidateIds) {
  const job = activeJob();
  const created = [];
  for (const id of candidateIds) {
    const c = store.db.candidates.find((x) => x.id === id);
    if (!c) continue;
    if (store.db.queue.some((q) => q.candidateId === id && ['pending', 'sending'].includes(q.state))) continue;
    if (c.status === 'greeted') continue;
    const q = {
      id: uid('q'),
      candidateId: c.id,
      name: c.name,
      jobTitle: c.expectJob,
      jobId: job?.id || '',
      hrKey: c.hrKey || '',
      state: 'pending',
      attempts: 0,
      createdAt: Date.now(),
      sentAt: null,
      error: '',
    };
    store.db.queue.push(q);
    c.status = 'shortlist';
    created.push(q);
  }
  return created;
}

function nextGreetTask(now = Date.now()) {
  // 打招呼现在会真的执行，由「风控节奏 → 自动执行打招呼」控制。
  // （之前这里硬编码 return null，队列永远不动，所以点了批量打招呼 BOSS 那边没反应）
  if (!store.db.settings.autoGreet) return null;
  const can = rhythm.canSend(now);
  if (!can.ok) return null;

  // 关键：必须等到节奏放行的下一发时间，否则扩展 3 秒一取会把间隔架空
  const nextAt = rhythm.nextAllowedAt(now);
  if (nextAt && now + 800 < nextAt) return null;

  const task = store.db.queue.find((q) => q.state === 'pending' && (runtime.leases.get(q.id) || 0) < now);
  if (!task) return null;
  runtime.leases.set(task.id, now + 90_000);
  task.state = 'sending';
  task.attempts += 1;
  return task;
}

/** 扩展崩溃/关页导致任务卡在 sending，租约过期后回收 */
function reapExpiredLeases(now = Date.now()) {
  let n = 0;
  for (const q of store.db.queue) {
    if (q.state === 'sending' && (runtime.leases.get(q.id) || 0) < now) {
      q.state = 'pending';
      runtime.leases.delete(q.id);
      n++;
    }
  }
  return n;
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */
/**
 * 采集一轮：滚动读卡片 → 解析 → 打分 → 入库 → 给通过的人截图
 *
 * 抽成独立函数的原因：两个入口都要用它
 *   · POST /api/browser/collect  （界面上的「自动采集一轮」）
 *   · POST /api/collect/start    （界面上的「开始采集」，原来是通知扩展）
 *
 * 返回 { ok, added, passed, shot, scanned, seconds, total }
 * 出错时抛异常，由调用方决定怎么回给前端。
 */
/**
 * 浏览器里滚动采集。
 *
 * 三个要点（都是实测踩出来的）：
 *   ① 每采到一个人就 store.touch()，前端才能「边采边出人」；
 *   ② 每张卡片前都看 state.paused，否则点暂停根本停不住（之前就是这样）；
 *   ③ 进度写进 state.progress，顶部状态栏直接读它显示。
 */
async function runBrowserCollect(job, state = null, maxRounds = 9999) {
  const st = state || runtime.collect;
  const progress = (st.progress = st.progress || {});
  progress.round = 0;
  progress.rounds = maxRounds;
  progress.scanned = 0;
  progress.added = 0;
  progress.passed = 0;
  progress.shot = 0;
  progress.cards = 0;
  progress.tab = '';

  const say = (note) => {
    st.note = note;
    st.lastSeen = Date.now();
    pushSSE('collect', st);
  };

  // 暂停：原地等，不退出。恢复后接着采。
  const waitIfPaused = async () => {
    if (!st.paused) return true;
    say('收到暂停命令，已停在当前这一张');
    while (st.paused && runtime.collect === st) {
      await sleep(400);
    }
    if (runtime.collect !== st) return false;
    say('收到恢复命令，继续采集');
    return true;
  };

  await engine.start();
  const opened = await engine.openJobs();
  if (!opened.ok) {
    const reason = opened.captcha
      ? '页面上出现安全验证'
      : opened.dropped
        ? '登录状态失效'
        : '页面上没有候选人卡片，可能不在推荐页或没登录';
    say('采集没开始：' + reason);
    return {
      ok: false, reason, detail: opened,
      added: 0, passed: 0, shot: 0, scanned: 0, total: store.db.candidates.length,
    };
  }

  let added = 0;
  let passed = 0;
  let shot = 0;
  let scanned = 0;
  let greeted = 0;   // 采集时顺手打了几个招呼
  const seen = new Set();
  const t0 = Date.now();
  const baseCounter = store.db.counters.collected;

  /*
   * ── 列表遍历策略 ──
   * 「推荐」列表一路滚到底 → 切到「最新」列表滚到底 → 再切回「推荐」，来回循环。
   * 中途绝不刷新页面：刷新会把滚动位置清零，页面上也更容易被判成异常。
   * 两个列表都滚到底 = 这一轮采集完成。
   */
  const TABS = ['推荐', '最新'];
  let tab = TABS[0];
  const exhausted = { 推荐: false, 最新: false };
  let stall = 0;
  let round = 0;
  let idleRounds = 0;        // 连续多少屏没新增
  let addedAtRoundStart = 0;
  let passedAtRoundStart = 0;

  progress.tab = tab;
  say(`已进入推荐页（${opened.cards} 张卡片），从「${tab}」开始往下滚`);

  while (round < maxRounds) {
    if (!(await waitIfPaused())) break;
    if (runtime.collect !== st) break;

    // 今日任务完成 → 收工（这是主要的停止条件，其余都是兜底）
    if (store.db.settings.autoGreet) {
      const done = rhythm.sentToday();
      const goal = Number(store.db.settings.dailyLimit || 30);
      if (done >= goal) {
        say(`今日任务已完成（${done}/${goal} 条），采集结束`);
        await store.mutate(() => store.log('collect', `今日任务完成（${done}/${goal}），采集结束`));
        break;
      }
    }

    // 随机在「推荐 / 最新」之间切换：两个列表推的人不一样，
    // 交替着采能明显多见到新人，也能避免在同一个列表里空转。
    // 每 3 轮换一次（切太勤会浪费时间在加载上）。
    if (round > 0 && round % 3 === 0) {
      const pick = Math.random() < 0.5 ? TABS[0] : TABS[1];
      if (pick !== tab) {
        const sw = await engine.switchListTab(pick);
        if (sw.ok) {
          tab = pick;
          progress.tab = tab;
          say(`切到「${tab}」继续采`);
        }
      }
    }

    if (exhausted[TABS[0]] && exhausted[TABS[1]]) {
      // 两个列表都到底了。BOSS 会陆续推新人，这里**不直接收工**，
      // 等一会儿重新读一遍；今日任务没完成就一直等下去（除非用户点暂停）。
      say('两个列表都滚到底了，等 60 秒后重新读取（BOSS 会陆续推新人）');
      await sleep(60000);
      exhausted[TABS[0]] = false;
      exhausted[TABS[1]] = false;
      stall = 0;
      idleRounds = 0;
      try { await engine.scrollToTop(); } catch {}
      continue;
    }

    // 当前列表到底 → 换另一个
    if (exhausted[tab]) {
      const next = tab === TABS[0] ? TABS[1] : TABS[0];
      if (exhausted[next]) break;
      say(`「${tab}」已到底，切到「${next}」继续`);
      const sw = await engine.switchListTab(next);
      if (!sw.ok) {
        say(`切「${next}」失败：${sw.reason || '未知原因'}`);
        await store.mutate(() => store.log('warn', `切列表失败：${sw.reason || '未知原因'}`));
        exhausted[tab] = true;
        stall = 0;
        await sleep(1200);
        continue;
      }
      tab = next;
      progress.tab = tab;
      stall = 0;
      await sleep(900);
      continue;
    }

    round++;
    progress.round = round;
    progress.tab = tab;
    say(`「${tab}」第 ${round} 屏 · 已扫 ${scanned} · 新增 ${added} · 符合 ${passed}`);

    const h = await engine.health();
    if (h.captcha) {
      await store.mutate(() => store.log('warn', '采集中断：出现安全验证'));
      say('采集中断：出现安全验证');
      return { ok: false, reason: '出现安全验证', added, passed, shot, scanned, total: store.db.candidates.length };
    }
    if (h.dropped) {
      await store.mutate(() => store.log('warn', '采集中断：登录状态失效'));
      say('采集中断：登录状态失效');
      return { ok: false, reason: '登录状态失效', added, passed, shot, scanned, total: store.db.candidates.length };
    }

    let cards = await engine.collect();
    progress.cards = cards.length;

    for (let ci = 0; ci < cards.length; ci++) {
      // 暂停过又恢复 → **必须重新采集一次**。
      // 暂停期间 BOSS 页面可能重排、卡片被移走或换了一批人，
      // 继续用暂停前的快照会导致：截图截到别人、打招呼对着空气点。
      const wasPaused = !!st.paused;
      if (!(await waitIfPaused())) break;
      if (wasPaused && !st.paused) {
        say('已恢复，重新读取当前卡片');
        cards = await engine.collect();
        progress.cards = cards.length;
        ci = -1;
        continue;
      }
      if (runtime.collect !== st) break;

      const c = cards[ci];
      scanned++;
      progress.scanned = scanned;
      const fp = String(c.rawText || '').slice(0, 120);
      if (!fp || seen.has(fp)) continue;
      seen.add(fp);

      const parsed = parseCardBlock(c);
      if (!parsed || !parsed.name) continue;

      const scored = scoreCandidate(parsed, job);
      const cand = {
        id: 'c_' + Math.random().toString(36).slice(2, 11),
        hrKey: makeHrKey(parsed, c.rawText),
        ...parsed,
        gender: c.gender || parsed.gender || '',
        contacted: !!c.contacted,
        avatar: c.avatar || '',
        profileUrl: c.profileUrl || '',
        jobId: job.id,
        jobName: job.name,
        listTab: tab,
        collectedAt: Date.now(),
        status: 'new',
        ...scored,
      };

      // 只采符合条件的人：不符合的直接跳过，不入库也不截图。
      // 这样采集中不会出现一堆「不符合」的噪音，采集也更快。
      if ((scored.hardFail || []).length) continue;

      const isNew = !store.db.candidates.some((x) => x.hrKey === cand.hrKey && x.jobId === cand.jobId);
      if (!isNew) continue;

      store.db.candidates.push(cand);
      added++;
      progress.added = added;
      passed++;
      progress.passed = passed;

      // 采集到符合条件的人 → **立刻打招呼**，而且必须**打成功才继续下一个**。
      //
      // 为什么这么串行：
      //   ① BOSS 推荐页是实时流，人滑走就再也翻不到了，趁在眼前必须打完；
      //   ② 节奏没到（间隔没到 / 额度用完）就原地等，不能"采了却不打"；
      //   ③ 连打三次都失败说明页面或账号出状况，继续采只会白采，
      //      直接停下来让用户处理，比闷头跑一整天强。
      if (store.db.settings.autoGreet) {
        let g = null;
        let attempts = 0;

        // 节奏没到就原地等。只显示进度，不写任何状态字段。
        // 优化：按 nextAllowedAt **精确等待**，不再固定 8 秒空转，平均省 3~4 秒/人。
        const waitStart = Date.now();
        let waitedOut = false;
        let doneToday = false;

        while (!rhythm.canSend(Date.now()).ok) {
          const cs = rhythm.canSend(Date.now());
          const why = cs.reason || '节奏没到';

          // 今日任务已完成 → 正常收工，不是异常
          if (cs.done) { doneToday = true; break; }

          say('等待发送：' + why + '（已等 ' + Math.round((Date.now() - waitStart) / 1000) + ' 秒）');
          if (Date.now() - waitStart > 600000) { waitedOut = true; break; }

          // 精确睡到下一发时间（上限 8 秒，保证暂停指令能及时响应）
          const nextAt = rhythm.nextAllowedAt(Date.now());
          const gap = nextAt ? Math.max(400, Math.min(8000, nextAt - Date.now() + 250)) : 2000;
          await sleep(gap);

          if (!(await waitIfPaused())) return { ok: false, reason: '已暂停' };
          if (state && runtime.collect !== state) return { ok: false, reason: '已停止' };
        }

        if (doneToday) {
          say('今日任务已完成，采集结束');
          return { ok: true, reason: '今日任务已完成' };
        }

        // 等太久还没轮到（熔断）→ 直接停
        if (waitedOut) {
          const why = rhythm.canSend(Date.now()).reason || '节奏没放行';
          say('等了 10 分钟还是没轮到（' + why + '），先停下');
          return { ok: false, reason: '节奏没放行（' + why + '），采集已暂停' };
        }

        // 最多试 3 次。重试前先确认上一次是不是其实已经成了 ——
        // 判定偶尔会"没看到明确反馈"，直接重试就会重复点，对方收到两条招呼。
        while (attempts < 3) {
          attempts++;
          try {
            g = await engine.greet(c.domIndex, cand.name, cand.age, cand.avatar);
          } catch (e) {
            g = { ok: false, error: String(e?.message || e).slice(0, 100) };
          }
          if (g && g.ok) break;

          // 失败 → 等一会儿，先查一下是不是其实已经打成功了
          await sleep(1000 + Math.floor(Math.random() * 600));
          try {
            const already = await engine.checkGreeted(cand.name, cand.age, cand.avatar);
            if (already) {
              say(`「${cand.name || ''}」复查发现已经打过了，不再重复点击`);
              g = { ok: true, by: 'recheck' };
              break;
            }
          } catch { /* 查不到就继续重试 */ }

          say('第 ' + attempts + ' 次打招呼没成功：' + ((g && g.error) || '') + '，重试…');
          await sleep(1200 + Math.floor(Math.random() * 900));
        }

        if (g && g.ok) {
          cand.status = 'greeted';
          cand.greetedAt = cand.greetedAt || Date.now();
          // 清掉任何残留标记，保证界面上只会是「打招呼成功」
          delete cand.greetSkip;
          delete cand.greetError;

          if (g.by === 'already-greeted') {
            // 这个人早就打过了（卡片上是「继续沟通」），不算本次额度
            cand.greetNote = '之前已打过招呼';
          } else {
            greeted++;
            progress.greeted = greeted;
            try { rhythm.markSent(); } catch {}
            store.db.counters.sentToday = (store.db.counters.sentToday || 0) + 1;
            delete cand.greetNote;

            // 打完立刻推一次状态 —— 让「今日任务」的进度条当场动一下，
            // 不用等循环末尾那次 touch。
            store.touch();
            pushSSE('change');
          }
        } else if (g && g.notFound) {
          // 人不在当前屏（滚走了 / 刚被移出推荐流）。
          // 这种情况**绝不能算成功** —— 什么都没做，只是没找到。
          // 保持「等待中」，等下一轮重新采集时再遇到他。
          cand.greetNote = '当前屏没找到，下一轮再试';
          delete cand.greetError;
          say('「' + (cand.name || '') + '」当前屏没找到，下轮再试');
        } else if (g && /没有可点的打招呼按钮/.test(String(g.error || ''))) {
          // 卡片找到了，但上面没有招呼按钮。
          // BOSS 的逻辑：打过招呼的卡片按钮会变成「继续沟通」，
          // 所以「有卡片但没打招呼按钮」基本等于「已经打过了」。
          cand.status = 'greeted';
          cand.greetedAt = cand.greetedAt || Date.now();
          cand.greetNote = '卡片上没有打招呼按钮，按已打过处理';
          delete cand.greetError;
          say('「' + (cand.name || '') + '」卡片上没有招呼按钮，按已打过处理');
        } else {
          cand.greetError = String((g && g.error) || '打招呼失败').slice(0, 100);
          say('「' + (cand.name || '') + '」打了 ' + attempts + ' 次都没成功，先停下来');
          store.touch();
          await store.mutate(() => store.log('warn',
            '采集暂停：给「' + (cand.name || '') + '」打招呼失败（' + cand.greetError + '）—— 检查浏览器窗口后重新开始'));
          return { ok: false, reason: '打招呼失败，已停止采集：' + cand.greetError };
        }

        // 打完招呼页面会变，稍等一下再继续
        await sleep(500 + Math.floor(Math.random() * 400));
      }

      // 打完招呼再截图 —— 这样图里能看到按钮已经变成「继续沟通」，
      // 一眼就能确认这条打招呼真的发成功了
      try {
        const shotName = cand.hrKey + '.jpg';
        // 先等 UI 把按钮刷成「继续沟通」（实测 380ms 足够，原来 700 有点保守）
        await sleep(380);
        const __sr = await engine.shoot(c.domIndex, path.join(__dirname, 'data', 'shots', shotName), cand.name, cand.age, cand.avatar);
        cand.shot = '/api/shots/' + shotName;
        // 自检：截图时卡片上的姓名必须和候选人一致，不一致就标记出来
        if (__sr && __sr.cardName) {
          cand.shotName = __sr.cardName;
          if (__sr.cardName !== cand.name) {
            cand.shotMismatch = true;
            say('⚠️ 截图串人了：' + cand.name + ' ← 实际截到 ' + __sr.cardName);
          }
        }
        shot++;
        progress.shot = shot;
        delete cand.shotError;
      } catch (e) {
        cand.shotError = String(e?.message || e).slice(0, 80);
      }


      store.touch();
    }

    await store.mutate(() => {
      store.db.counters.collected = baseCounter + added;
      store.log('collect', `「${tab}」第 ${round} 屏：扫 ${scanned}，新增 ${added}，符合条件 ${passed}`);
    });

    // 防空转：这一屏一个人都没新增 → 说明翻到的全是见过的。
    // 连续 3 屏没新增就换个列表碰碰运气，别在一个列表里空滚几百屏。
    const addedThisRound = added - addedAtRoundStart;
    addedAtRoundStart = added;
    if (addedThisRound === 0 && passed === passedAtRoundStart) {
      idleRounds++;
      if (idleRounds >= 3) {
        const next = tab === TABS[0] ? TABS[1] : TABS[0];
        const sw = await engine.switchListTab(next);
        if (sw.ok) {
          tab = next;
          progress.tab = tab;
          say(`连续 ${idleRounds} 屏没新人，换到「${tab}」`);
        }
        idleRounds = 0;
        try { await engine.scrollToTop(); } catch {}
      }
    } else {
      idleRounds = 0;
    }
    passedAtRoundStart = passed;

    // 滚动一屏，然后看位置有没有真的往前走
    const before = await engine.listState();
    await engine.scrollStep(700 + Math.floor(Math.random() * 300));
    await sleep(1000);
    const after = await engine.listState();

    const stuck = !!before && !!after
      && after.scrollTop <= before.scrollTop + 2
      && after.scrollHeight <= before.scrollHeight + 2;

    if ((after && after.atBottom) || stuck) {
      stall++;
      if (stall >= 6) {
        exhausted[tab] = true;
        stall = 0;
        say(`「${tab}」滚到底了`);
      }
    } else {
      stall = 0;
    }

    store.touch();
  }

  // 循环是被外部中止的（浏览器关了 / 有人重开了一轮）→ 别谎报「采集完成」
  if (runtime.collect !== st) {
    say('采集已结束');
    return {
      ok: false,
      reason: '已结束（浏览器关闭或重新开始）',
      added, passed, shot, scanned, rounds: round,
      total: store.db.candidates.length,
    };
  }

  await store.mutate(() => {
    store.db.counters.collected = baseCounter + added;
    store.log('collect', `采集完成：扫 ${scanned} 张，新增 ${added}，符合条件 ${passed}，打招呼 ${greeted}，截图 ${shot}`);
  });
  say(`采集完成：扫 ${scanned} 张 · 新增 ${added} · 符合 ${passed} · 截图 ${shot}`);
  store.touch();

  return {
    ok: true, added, passed, shot, scanned, rounds: round,
    seconds: Math.round((Date.now() - t0) / 1000),
    total: store.db.candidates.length,
  };
}

/* ------------------------------------------------------------------ *
 * 筛选台：在 BOSS 消息页逐个点开未读，按岗位要求判断合不合适
 * ------------------------------------------------------------------ */

/**
 * 从消息页右侧信息区的文本里解析候选人信息。
 *
 * 和推荐页的卡片结构不一样，所以单独解析：
 *   推荐页卡片 = 「年龄 经验 学历 + 期望 + 优势标签 + 工作经历」
 *   消息页信息区 = 「姓名 活跃度 年龄 经验 学历 + 工作经历 + 沟通职位 + 期望」
 *
 * 输出结构对齐 parseCardBlock，这样可以直接喂给 scoreCandidate。
 */
function parseChatProfile(text, fallbackName = '', browserGender = '') {
  const raw = String(text || '');
  const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
  const flat = lines.join(' ');

  const name = (() => {
    const first = lines[0] || '';
    const m = first.match(/^([\u4e00-\u9fa5·]{2,12})/);
    return (m && m[1]) || fallbackName || '未识别';
  })();

  // 性别：**先找明确的「男/女」单字**，再退回「先生/女士」称呼。
  // BOSS 会把姓名隐成「戴先生」，后面的单字才是真实性别 ——
  // 之前只匹配「先生/女士」，就会把「戴先生 女」判成男。
  const gender = (() => {
    // ① 浏览器从**图标**读到的性别最准（蓝色=男、红色=女），优先用它。
    //    之前这里漏了这一步，参数传进来却没用，所以性别一直是空的。
    if (browserGender === '男' || browserGender === '女') return browserGender;
    // ② 其次看文字里有没有单字「男/女」
    const explicit = flat.match(/(?:^|\s|\|)(男|女)(?=\s|$|[·・|])/);
    if (explicit) return explicit[1];
    // ③ 最后才退回「先生/女士」称呼
    const title = flat.match(/(先生|女士)/);
    if (title) return title[1] === '先生' ? '男' : '女';
    return '';
  })();

  const age = (() => {
    const m = flat.match(/(\d{2})\s*岁/);
    return m ? Number(m[1]) : null;
  })();

  const EDU = ['博士', '硕士', '本科', '大专', '中专', '高中', '初中', '技校'];
  const eduLabel = EDU.find((e) => flat.includes(e)) || '';

  const expYears = (() => {
    if (/10年以上/.test(flat)) return 10;
    const m = flat.match(/(\d{1,2})\s*年(?:以上)?/);
    return m ? Number(m[1]) : null;
  })();

  const expect = (() => {
    const m = flat.match(/期望[：:]\s*([^\n]+)/);
    return m ? m[1].trim() : '';
  })();

  let expectCity = '';
  let expectJob = '';
  let salaryMin = 0;
  let salaryMax = 0;
  let negotiable = false;

  if (expect) {
    const parts = expect.split(/[·・\s]+/).filter(Boolean);
    if (parts.length >= 2) {
      expectCity = parts[0];
      expectJob = parts.slice(1).join(' ');
    } else {
      expectJob = expect;
    }
    // 期望职位里常带薪资（「机修工 8-11K」「采购专员/助理 面议」），职位名要把它剥掉
    expectJob = expectJob
      .replace(/\s*\d+(?:\.\d+)?\s*[-~－]\s*\d+(?:\.\d+)?\s*[Kk千].*$/, '')
      .replace(/\s*面议\s*$/, '')
      .trim();

    const sm = expect.match(/(\d{1,2}(?:\.\d)?)\s*-\s*(\d{1,2}(?:\.\d)?)\s*[Kk千]/);
    if (sm) {
      salaryMin = Math.round(Number(sm[1]) * 1000);
      salaryMax = Math.round(Number(sm[2]) * 1000);
    } else if (/面议/.test(expect)) {
      // 「面议」不是 bug，是一种正常的薪资形式 —— 单独标出来，不要当成「没写薪资」
      negotiable = true;
    }
  }

  const jobTitle = (() => {
    const m = flat.match(/沟通职位[：:]\s*([^\s\n]+)/);
    return m ? m[1] : '';
  })();

  // 工作经历：BOSS 信息区的 innerText 是**按列**输出的 ——
  // 先把三个起止时间连续吐出来，再吐三行「公司 · 职位」。
  // 所以不能按行找「日期+内容」，得先各自收集，再按顺序配对。
  const dateRe = /^\d{4}[.\-/]\d{1,2}\s*[-—~至]/;
  const dateLines = lines.filter((ln) => dateRe.test(ln));
  const bodyLines = lines.filter((ln) =>
    /·/.test(ln)
    && !/^(期望|沟通职位)/.test(ln)
    && !/(大学|学院|学校|职业学院|中学|高中|初中|小学|中专|技校|职高|师范|农校|卫校)/.test(ln)   // 教育经历剔掉，那是学历不是工作
  );

  // 统一存成 { text, months, start, end } 对象。
  // 之前这里 push 的是纯字符串，而 matcher 到处按 w.text 读，
  // 整段经历都变成了空 —— 「履历里明明写着 SQE」被判成「缺少必备项 SQE」。
  // matcher 那边也已经做了兼容（字符串/对象都能读），两头都稳。
  //
  // 顺便把每段的起止时间和在职月数算出来 —— 经验要按「经历时长加总」算，
  // 不能直接用 BOSS 顶上那个「8年」（那个是把在校时间也算进去的虚数）。
  const rangeMonths = (line) => {
    const s = String(line || '').replace(/\s+/g, '');
    // 2024.08-2026.06 / 2020.09-2024.04 / 2024.08-至今 / 2020-2024
    const m = s.match(/^(\d{4})(?:[.\-/](\d{1,2}))?[-—~至](?:(\d{4})(?:[.\-/](\d{1,2}))?|(至今|现在|目前|今))/);
    if (!m) return null;
    const sy = Number(m[1]);
    const sm = Number(m[2] || 1);
    let ey;
    let em;
    if (m[5]) {
      const n = new Date();
      ey = n.getFullYear();
      em = n.getMonth() + 1;
    } else {
      ey = Number(m[3]);
      em = Number(m[4] || 1);
    }
    const months = Math.max(0, (ey - sy) * 12 + (em - sm));
    return months > 0 ? months : null;
  };

  const workHistory = [];
  const pairN = Math.min(dateLines.length, bodyLines.length);
  for (let i = 0; i < pairN; i++) {
    const text = bodyLines[i].replace(/^[·\s]+/, '').slice(0, 60);
    const months = rangeMonths(dateLines[i]);
    if (!months) continue;    // 连时长都算不出来的（多半是教育行串进来了）直接丢掉
    workHistory.push({ text, months });
  }
  // 万一配不上（结构又变了），至少把带 · 的公司行留下
  if (!workHistory.length) {
    for (const b of bodyLines.slice(0, 6)) {
      workHistory.push({ text: b.replace(/^[·\s]+/, '').slice(0, 60), months: null });
    }
  }

  // 总经验 = 各段在职月数之和。
  // 只统计「跟当前沟通岗位相关」的那几段：中途没干过这个岗位的不算进去。
  const expFromHistory = (() => {
    const withMonths = workHistory.filter((w) => typeof w.months === 'number' && w.months > 0);
    if (!withMonths.length) return null;

    // 岗位关键词：沟通职位优先（「生产组长/拉长」），退而用期望职位
    const jobKw = String(jobTitle || expectJob || '').split(/[\/·・\s]+/).filter(Boolean)[0] || '';
    const relevant = jobKw
      ? withMonths.filter((w) => w.text.includes(jobKw) || String(w.text).includes(jobKw.slice(0, 2)))
      : [];
    const pool = relevant.length ? relevant : withMonths;

    const totalMonths = pool.reduce((a, w) => a + w.months, 0);
    return {
      months: totalMonths,
      years: Math.round((totalMonths / 12) * 10) / 10,
      matchedOnly: relevant.length > 0,   // true = 只算了相关经历
      jobKw,
    };
  })();

  return {
    name,
    age,
    eduLabel,
    eduRank: EDU_RANK[eduLabel] || 0,
    // 经验年数优先用「经历时长加总」，算不出来才退回 BOSS 顶上那个数。
    // BOSS 顶部写的「8年」经常把在校时间也算进去（方文阳：两段经历加起来才 5 年 5 个月）。
    expYears: expFromHistory
      ? expFromHistory.years
      : expYears,
    expMonths: expFromHistory ? expFromHistory.months : null,
    expMatchedOnly: expFromHistory ? expFromHistory.matchedOnly : false,
    expJobKeyword: expFromHistory ? expFromHistory.jobKw : '',
    expectJob: expectJob || jobTitle,
    expectCity,
    expectSalaryMin: salaryMin,
    expectSalaryMax: salaryMax,
    salaryNegotiable: negotiable,
    gender,
    activeText: (/刚刚活跃|今日活跃|本周活跃|本月活跃/.exec(flat) || [''])[0],
    advantageTags: [],
    workHistory,
    jobTitle,
    rawChatText: raw.slice(0, 1500),
  };
}

/** 筛选台主循环：切消息页 → 切未读 → 逐个点开 → 判定 → 截图 */
async function runScreenJob(job, ctx) {
  const say = (note) => {
    ctx.note = note;
    ctx.lastSeen = Date.now();
    pushSSE('screen', ctx);
  };

  const waitIfPaused = async () => {
    if (!ctx.paused) return true;
    say('收到暂停命令，已停手');
    while (ctx.paused && runtime.screen === ctx) await sleep(500);
    if (runtime.screen !== ctx) return false;
    say('收到恢复命令，继续筛选');
    return true;
  };

  const opened = await engine.openChat();
  if (!opened.ok) {
    const why = opened.captcha ? '页面上出现安全验证' : '没能打开消息页，或会话列表是空的';
    say('筛选没开始：' + why);
    return { ok: false, reason: why };
  }
  say(`消息页已打开（${opened.items} 条会话）`);

  // 切「未读」
  const tab = await engine.switchChatTab('未读');
  if (tab.ok) {
    const unread = Number(tab.items) || 0;
    say(`已切到「未读」（${unread} 条）`);

    // 未读一条都没有 → 这个岗位没东西可筛，直接告诉用户换岗位。
    // （以前会先切岗位、读完列表才判断，白折腾一圈）
    if (unread === 0) {
      const why = `「${job.name}」这个岗位当前没有未读消息，无法筛选。建议换一个有未读的岗位，或等 BOSS 上新消息再来。`;
      ctx.finishReason = 'noMessages';
      ctx.finishText = why;
      ctx.active = false;
      say(why);
      await store.mutate(() => store.log('warn', why));
      return { ok: false, reason: why };
    }
  } else {
    say('没找到「未读」标签，按当前列表顺序处理');
  }

  // 岗位必须先对齐 —— 不然筛的根本不是这个岗位的人。
  //
  // **全程在消息页操作，不跨页面**：
  //   点顶部「全部职位」输入框 → 输入关键词（「生产组长」这种短词）
  //   → 下面弹出候选列表 → 选第一个 → 复核。
  let bossJob = ((await engine.readJobLabelCandidates().catch(() => [])) || [])[0]?.text || '';
  ctx.bossJob = bossJob;

  if (!jobNamesMatch(bossJob, job.name)) {
    say(`BOSS 上是「${bossJob || '未知'}」，和工作台「${job.name}」不一致 —— 用消息页自己的岗位搜索框切`);

    const sw = await engine.switchChatJob(job.name).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
    if (!sw.ok) {
      const why = `岗位没对齐：BOSS 上是「${bossJob || '未知'}」，工作台是「${job.name}」。`
        + `消息页岗位搜索没成功（${sw.reason || '原因未知'}），请在 BOSS 消息页手动把岗位切过来再点开始筛选。`;
      ctx.finishReason = 'switchFailed';
      ctx.finishText = why;
      ctx.active = false;
      say(why);
      await store.mutate(() => store.log('warn', why));
      return { ok: false, reason: why };
    }
    say(`岗位搜索选中了「${sw.text || job.name}」，开始筛选`);
    await sleep(1200);
  }

  const list = await engine.readChatList();

  // 没有会话 → 这个岗位在 BOSS 消息页里压根没人聊过，筛不出东西。
  // 停下并给出明确原因，前端据此弹窗提示「换个岗位」。
  if (!list.length) {
    const why = `「${job.name}」在 BOSS 消息页里没有会话，无法筛选。建议换一个有消息的岗位再试。`;
    ctx.finishReason = 'noMessages';
    ctx.finishText = why;
    ctx.active = false;
    say(why);
    await store.mutate(() => store.log('warn', why));
    return { ok: false, reason: why };
  }

  ctx.progress.total = list.length;
  say(`会话列表读到 ${list.length} 个`);

  let pass = 0;
  let fail = 0;

  for (let i = 0; i < list.length; i++) {
    if (!(await waitIfPaused())) break;
    if (runtime.screen !== ctx) break;

    const item = list[i];
    ctx.progress.index = i + 1;
    say(`正在看第 ${i + 1}/${list.length} 个：${item.name}`);

    // 两个会话之间随机等一会儿 —— 筛选节奏单独配（风控节奏页）
    if (i > 0) {
      const dMin = Math.max(600, Number(store.db.settings.screenDelayMin) || 2500);
      const dMax = Math.max(dMin, Number(store.db.settings.screenDelayMax) || 6000);
      const wait = Math.round(dMin + Math.random() * (dMax - dMin));
      say(`等 ${(wait / 1000).toFixed(1)} 秒再点下一个…`);
      await sleep(wait);
      if (!(await waitIfPaused())) break;
      if (runtime.screen !== ctx) break;
    }

    const op = await engine.openChatItem(item.domIndex);
    if (!op.ok) { say(`第 ${i + 1} 个打不开：${op.reason || '未知原因'}`); continue; }

    const prof = await engine.readChatProfile();
    if (!prof) { say(`第 ${i + 1} 个读不到候选人信息区，跳过`); continue; }

    // 性别是 SVG 图标，点开会话那一刻可能还没渲染出来 ——
    // 读不到就稍等再读两次（实测重试基本都能拿到）。
    let genderNow = prof.gender || '';
    if (!genderNow) {
      for (let gi = 0; gi < 2 && !genderNow; gi++) {
        await sleep(450);
        try {
          const again = await engine.readChatProfile();
          genderNow = (again && again.gender) || '';
        } catch { /* 忽略 */ }
      }
    }

    const parsed = parseChatProfile(prof.text, item.name, genderNow);
    const scored = scoreCandidate(parsed, job);
    const passFlag = !(scored.hardFail?.length || []).length;

    // 截图：只截右侧信息区（就是用户圈出来那块）
    let shot = '';
    try {
      const fname = 'chat_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.jpg';
      const r = await engine.shootChatProfile(path.join(SHOTS_DIR, fname));
      if (r.ok) shot = '/api/shots/' + fname;
    } catch { /* 截图失败不影响判定 */ }

    const rec = {
      id: 'scr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: parsed.name,
      gender: parsed.gender || '',        // ← 之前漏存，结果列表里性别一直是空的
      age: parsed.age,
      eduLabel: parsed.eduLabel,
      expYears: parsed.expYears,
      expectJob: parsed.expectJob,
      expectCity: parsed.expectCity,
      expectSalary: parsed.salaryNegotiable ? '面议' : fmtSalary(parsed.expectSalaryMin, parsed.expectSalaryMax),
      salaryNegotiable: !!parsed.salaryNegotiable,
      jobTitle: parsed.jobTitle,
      workHistory: parsed.workHistory,
      rawText: parsed.rawChatText,
      score: scored.score,
      grade: scored.grade,
      hardFail: scored.hardFail || [],
      reasons: scored.reasons || [],
      risks: scored.risks || [],
      pass: passFlag,
      manual: false,
      failReason: passFlag ? '' : (scored.hardFail || []).join('；'),
      shot,
      screenJobId: job.id,
      screenJobName: job.name,
      screenedAt: Date.now(),
      resumeRequest: { state: 'none' },
    };

    // 同一个人重复筛 → 覆盖旧记录（保留原 id，队列引用不会断）
    normalizeScreenedRecord(rec);   // 保险：pass 必须等于「hardFail 为空」
    const oldIdx = store.db.screened.findIndex((x) => x.name === rec.name && x.screenJobId === job.id);
    if (oldIdx >= 0) {
      store.db.screened[oldIdx] = { ...store.db.screened[oldIdx], ...rec, id: store.db.screened[oldIdx].id };
    } else {
      store.db.screened.push(rec);
    }
    if (store.db.screened.length > 5000) store.db.screened = store.db.screened.slice(-5000);

    if (passFlag) pass++; else fail++;
    ctx.progress.pass = pass;
    ctx.progress.fail = fail;

    store.touch();
    await store.mutate(() => store.log(
      'screen',
      `筛选「${rec.name}」→ ${passFlag ? '符合' : '不符合'}${!passFlag && rec.failReason ? '（' + rec.failReason.slice(0, 40) + '）' : ''}`
    ));

    await sleep(1200 + Math.floor(Math.random() * 1600));
  }

  const done = ctx.progress.index;
  const total = ctx.progress.total;

  // 标一下结束原因，前端据此弹窗：
  //   跑完并且确实没有剩余未读 → 告诉用户「这个岗位的未读都筛完了」
  //   中途被暂停/出错 → 不弹
  if (ctx.active && done >= total && total > 0) {
    ctx.finishReason = 'noUnread';
    ctx.finishText = `「${job.name}」的未读已经全部筛完了（共 ${done} 个：符合 ${pass} · 不符合 ${fail}）`;
  }

  say(`筛选完成：看了 ${done} 个 · 符合 ${pass} · 不符合 ${fail}${ctx.finishReason === 'noUnread' ? '。这个岗位没有更多未读了' : ''}`);
  return { ok: true, pass, fail, total: done };
}

/* ------------------------------------------------------------------ *
 * 请求附件简历队列
 * 流程：搜索名字 → 进会话 → 点「求简历」→ 弹窗「确定」→ 看到「简历请求已发送」
 * ------------------------------------------------------------------ */

async function runResumeQueue() {
  const rs = runtime.resumeState;
  if (rs.active) return { ok: false, reason: '队列已经在跑' };

  rs.active = true;
  rs.paused = false;
  rs.startedAt = Date.now();
  rs.note = '队列启动';
  pushSSE('resume', rs);

  (async () => {
    let done = 0;
    try {
      for (;;) {
        if (runtime.resumeState !== rs) break;
        while (rs.paused) { rs.note = '已暂停'; await sleep(600); }

        const item = store.db.resumeQueue.find((q) => q.state === 'pending');
        if (!item) { rs.note = '队列空了'; break; }

        item.state = 'sending';
        item.attempts = (item.attempts || 0) + 1;
        rs.note = `正在请求：${item.name}`;
        rs.lastSeen = Date.now();
        pushSSE('resume', rs);

        let r;
        try {
          r = await engine.requestResumeByName(item.name, String(store.db.settings.resumeHelloText || '').trim() || '您好');
        } catch (e) {
          r = { ok: false, reason: String(e?.message || e).slice(0, 80) };
        }

        item.state = r.ok ? 'sent' : 'failed';
        item.sentAt = r.ok ? Date.now() : null;
        item.error = r.ok ? '' : (r.reason || '未知原因');

        // 记下这次是怎么成功的：
        //   resume-on-page  = 会话里直接有「点击预览附件简历」→ 简历已经在页面上
        //   attachment-added / attachment-exists / 其他 = 常规「简历请求已发送」
        // 前端据此显示不同状态，并给「去查看」按钮跳回去。
        item.resultBy = r.by || '';
        item.note = r.ok ? (r.note || '') : '';

        const scr = store.db.screened.find((x) => x.id === item.screenedId);
        if (scr) {
          scr.resumeRequest = {
            state: item.state,
            at: Date.now(),
            error: item.error,
            by: item.resultBy,
            note: item.note,
          };
        }

        done++;
        rs.note = `${item.name}：${r.ok ? (r.note ? '已发送（' + r.note + '）' : '已发送') : '失败（' + item.error + '）'}`;
        await store.mutate(() => store.log(
          r.ok ? 'resume' : 'warn',
          r.ok
            ? `请求简历「${item.name}」成功${r.note ? '（' + r.note + '）' : ''}`
            : `请求简历「${item.name}」失败：${item.error}`
        ));
        pushSSE('resume', rs);

        // 条与条之间留点间隔，避免像机器一样连点。
        // 原来是 30~60 秒 —— 20 条光等就要 15 分钟，实在太慢。
        // 现在 12~20 秒：单条操作的本身耗时（打开会话 → 发您好 → 求简历 → 确认）
        // 已经有 10 秒左右的自然间隔了，加上这个足够像真人。
        const wait = 12000 + Math.floor(Math.random() * 8000);
        rs.note = `等待 ${Math.round(wait / 1000)} 秒后处理下一条`;
        pushSSE('resume', rs);

        // 等待期间也响应暂停/停止，别傻睡
        const waitEnd = Date.now() + wait;
        while (Date.now() < waitEnd) {
          if (runtime.resumeState !== rs) break;
          if (rs.paused) {
            rs.note = '已暂停';
            pushSSE('resume', rs);
            while (rs.paused && runtime.resumeState === rs) await sleep(500);
          }
          await sleep(Math.min(800, Math.max(0, waitEnd - Date.now())));
        }
      }
    } catch (e) {
      rs.note = '队列出错：' + String(e?.message || e).slice(0, 60);
    } finally {
      rs.active = false;
      rs.lastSeen = Date.now();
      if (!rs.note || rs.note.startsWith('等待')) rs.note = `队列跑完，共处理 ${done} 条`;
      pushSSE('resume', rs);
      store.touch();
    }
  })();

  return { ok: true };
}

const server = http.createServer(async (req, res) => {
  runtime.requests++;
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  // 任何请求都算「工作台页面还活着」——刷新时新页面会立刻打请求，从而撤销自动退出
  runtime.lastPageSeen = Date.now();

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  try {
    // 统一加跨域头：扩展的 content script 会直接请求这些接口，没有它会被浏览器拦掉
    cors(res);

    /* ---------- 静态资源 ---------- */
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? '/index.html' : decodeURIComponent(p);
      const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
      if (!filePath.startsWith(PUBLIC_DIR)) return fail(res, 403, 'forbidden');
      try {
        const st = await stat(filePath);
        if (!st.isFile()) throw new Error('not file');
        let data = await readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const type = MIME[ext] || 'application/octet-stream';
        cors(res);
        const headers = {
          'Content-Type': type,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        };
        // 文本类资源（app.js 100KB、styles.css 等）也压一下，首屏能快不少
        const compressible = /^(text\/|application\/(json|javascript))/.test(type);
        const ae = String(req.headers['accept-encoding'] || '');
        if (compressible && data.length > 2048 && /\bgzip\b/i.test(ae)) {
          data = gzipSync(data);
          headers['Content-Encoding'] = 'gzip';
          headers['Vary'] = 'Accept-Encoding';
        }
        res.writeHead(200, headers);
        return res.end(data);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404 Not Found');
      }
    }

    /* ---------- 健康检查 ---------- */
    if (p === '/api/health') {
      return ok(res, {
        name: 'boss-hr-radar',
        version: VERSION,
        uptimeSec: Math.round((Date.now() - runtime.startedAt) / 1000),
        clients: [],
        candidates: store.db.candidates.length,
        queue: store.db.queue.filter((q) => q.state === 'pending').length,
        dbVersion: store.version,
      });
    }

    /* ---------- 卡片截图：扩展算好坐标，服务端只做 CDP 裁剪 ---------- */
    

    /* ---------- 把截好的图挂到候选人身上（采集过程中就能实时出图） ---------- */
    
    /* ---------- 真实鼠标点击（带移动轨迹，浏览器层面派发） ---------- */
    // 两道反检测：
    //  1) element.click() 是合成事件（isTrusted=false）。新路径一律走
    //     page.mouse.click（见 ARCHITECTURE.md 铁律），这里保留的是旧 CDP 派发
    //  2) 真人点击前鼠标是「移过去」的，不是瞬移。这里补一段曲线轨迹
    

    /* ---------- 鼠标滚轮滚动（替代 JS 的 scrollTop） ---------- */
    // 真人是滚轮滚的，网站监听 wheel 事件能分辨出「JS 直接改 scrollTop」和「真滚轮」。
    



    /* ═══════════════════════════════════════════════════════════════
     * CloakBrowser 引擎接口
     *
     * 这一组接口是「不开 CDP」的替代方案：
     *   · 浏览器由 CloakBrowser 启动（源码级反检测，navigator.webdriver = false）
     *   · 采集、截图、打招呼全都走它，不碰 --remote-debugging-port
     *
     * 实测对比（同一个账号、同一个页面）：
     *   原 CDP 方案：点一次「立即沟通」→ 页面立刻刷新 → 登录失效
     *   现在的方案：连续 50 个打招呼，间隔 1~2 秒，零异常
     * ═══════════════════════════════════════════════════════════════ */

    if (p === '/api/browser/status' && req.method === 'GET') {
      return ok(res, {
        running: engine.running,
        // 正在启动（含等授权校验 / 等会话名额）：前端据此显示「浏览器正在连接」
        starting: !!engine.starting,
        profileDir: engine.profileDir,
        headless: engine.headless,
        lastError: engine.lastError || '',
        // 关掉之后名额要过一会儿才回收（实测约 17 秒），前端拿这个算倒计时
        lastCloseAt: engine.lastCloseAt || 0,
        seatCooldownSec: 20,
        proxy: engine.proxy || '',
      });
    }

    if (p === '/api/browser/start' && req.method === 'POST') {
      const input = await body(req).catch(() => ({}));
      // 可以传 { url: '...' } 让浏览器启动后直接打开某个页面，
      // 不传就默认打开 BOSS 推荐页（否则会停在 about:blank，用户以为没打开）
      const target = String(input.url || 'https://www.zhipin.com/web/chat/recommend');

      // 确保解析修正代理已就绪（幂等，通常瞬间返回；
      // 服务刚起来时后台可能还没跑完，这里补一次）
      await startDnsFixProxy().catch(() => {});

      // 前置检查：上次就是因为授权校验失败的话，先换条线路再动手。
      // 不然每次都要白等一次 license 超时（实测能拖到两分钟）。
      if (!engine.running && /license/i.test(String(engine.lastError || ''))) {
        await refreshDnsFix().catch(() => {});
        const pr = await autoConfigureProxy({ force: true });
        if (!pr.proxy) {
          return fail(res, 409,
            '浏览器需要代理才能启动：CloakBrowser 启动前要连 cloakbrowser.dev 校验授权，'
            + '这个域名国内直连不稳定（它也不读系统/环境变量代理，只能单独配）。'
            + '本地解析修正代理也没找到可用线路 —— 开一下代理软件（Clash / v2ray 等）再点重试，'
            + '或者在「运行设置 → 浏览器代理」手填一个。');
        }
      }

      try {
        const r = await engine.start(target);
        return ok(res, { started: true, reused: !!r.reused, url: target, proxy: engine.proxy || '' });
      } catch (e) {
        const msg = String(e?.message || e);
        const le = String(engine.lastError || '');
        const isLicense = /license/i.test(msg + ' ' + le);

        if (isLicense) {
          // 授权校验不过 —— 换线路重试。
          // 国内连 Cloudflare 时好时坏，单次重试不够：这里最多换 3 次 IP，
          // 每次重新探测 + 走本地修正代理，能明显提高首次启动成功率。
          for (let round = 1; round <= 3; round++) {
            try {
              await refreshDnsFix();
              const pr = await autoConfigureProxy({ force: true });
              if (!pr.proxy) break;
              const r2 = await engine.start(target);
              return ok(res, {
                started: true, reused: !!r2.reused, url: target,
                proxy: pr.proxy, autoProxy: true, retries: round,
                note: `换到第 ${round} 条线路后启动成功`,
              });
            } catch (e2) {
              const m2 = String(e2?.message || e2) + ' ' + String(engine.lastError || '');
              if (!/license/i.test(m2)) throw e2;   // 不是授权问题就别再重试了
            }
          }

          return fail(res, 500,
            '浏览器启动失败：授权校验不通过。CloakBrowser 启动前必须连上 cloakbrowser.dev，'
            + '这个域名国内直连不稳定，而且它不读系统/环境变量代理，只能单独配。'
            + '已经自动换了 3 条线路都没成 —— 请把代理软件（Clash / v2ray 等）打开再点重试，'
            + '工具会自动认出来；端口特殊的话去「运行设置 → 浏览器代理」手填。');
        }

        return fail(res, 500, '浏览器启动失败：' + (msg || le).slice(0, 160));
      }
    }

    /* ---------- 查会话名额占用（前端显示 / 排查用） ---------- */
    if (p === '/api/browser/seats' && req.method === 'GET') {
      const port = dnsFixStatus().port;
      if (!port) return ok(res, { active: null, limit: null, note: '解析代理没就绪' });
      const s = await getSeatCount(`http://127.0.0.1:${port}`);
      return ok(res, s || { active: null, limit: null, note: '查询失败（可能是网络）' });
    }

    /* ---------- 把名额还回去：关浏览器 → 杀残留 → 等云端 count 归零 ---------- */
    // 场景：关掉浏览器后云端还会记账十几秒到 4 分钟，这段时间启动会报 session limit。
    // 这个接口把「关干净 + 等到真的空出来」做成一次调用，返回实际释放耗时。
    if (p === '/api/browser/release' && req.method === 'POST') {
      const wasRunning = engine.running;
      let closed = false;
      try {
        const r = await engine.close();
        closed = !!r?.closed;
      } catch { /* 关不掉就走强杀 */ }
      try { await engine.killLeftovers(); } catch {}

      const port = dnsFixStatus().port;
      let seat = null;
      let freed = false;
      let seconds = null;

      if (port) {
        const r = await waitSeatFree(`http://127.0.0.1:${port}`, { timeoutMs: 90000, intervalMs: 2500 });
        seat = r.last || null;
        freed = !!r.ok;
        seconds = r.seconds ?? null;
      }

      await store.mutate(() => store.log('system',
        `释放会话名额：${wasRunning ? '已关浏览器' : '本来没开'}`
        + `，残留进程已清理，云端占用 ${freed ? '已归零' : (seat ? `仍为 ${seat.active}/${seat.limit ?? '?'}` : '查不到')}`
        + (seconds != null ? `（用时 ${seconds} 秒）` : '')));

      return ok(res, { wasRunning, closed, seat, freed, seconds });
    }

    /* ---------- 代理：探测 / 保存 ---------- */
    if (p === '/api/proxy/detect' && req.method === 'POST') {
      const input = await body(req).catch(() => ({}));
      const r = await detectProxy();
      if (input.save !== false && r.working) {
        await store.mutate(() => {
          store.db.settings.browserProxy = r.working;
          store.log('system', `手动检测到可用代理：${r.working}`);
        });
        engine.proxy = r.working;
      }
      return ok(res, {
        working: r.working,
        candidates: r.candidates,
        saved: !!(input.save !== false && r.working),
        hint: r.working
          ? `能用：${r.working}`
          : (r.candidates.length
            ? '这些端口有程序在听，但都连不上 cloakbrowser.dev'
            : '没找到任何代理（环境变量、系统代理、常见端口都没有）'),
      });
    }
    if (p === '/api/browser/close' && req.method === 'POST') {
      await engine.close();
      return ok(res, { closed: true });
    }

    /* ---------- 强制清理：杀掉所有 CloakBrowser 进程 ---------- */
    // 用途：浏览器崩溃或服务被强杀后，本地可能有孤儿进程占着会话名额。
    // 这里按可执行文件路径把所有 CloakBrowser 进程杀掉，让名额尽快释放。
    if (p === '/api/browser/killall' && req.method === 'POST') {
      const before = engine.running;
      try { await engine.close(); } catch {}

      let killed = 0;
      try {
        const { execSync } = await import('node:child_process');
        // 只杀路径里带 .cloakbrowser 的进程，绝不碰用户自己的 Chrome
        const out = execSync(
          'wmic process where "ExecutablePath like \'%\\\\.cloakbrowser\\\\%\'" get ProcessId /format:csv',
          { encoding: 'utf8', timeout: 15000, windowsHide: true }
        );
        const pids = out.split(/\r?\n/)
          .map((l) => l.trim().split(',').pop())
          .map((x) => Number(x))
          .filter((n) => Number.isFinite(n) && n > 0);
        for (const pid of pids) {
          try {
            execSync(`taskkill /F /PID ${pid}`, { timeout: 8000, windowsHide: true });
            killed++;
          } catch {}
        }
      } catch (e) {
        // wmic 不可用就退回 taskkill 按窗口标题杀（尽力而为）
        try {
          const { execSync } = await import('node:child_process');
          execSync('taskkill /F /FI "IMAGENAME eq chrome.exe" /FI "WINDOWTITLE eq BOSS*"', { timeout: 8000, windowsHide: true });
          killed = 1;
        } catch {}
      }

      await store.mutate(() => store.log('system', `强制清理：杀掉 ${killed} 个 CloakBrowser 进程`));

      return ok(res, {
        killed,
        wasRunning: before,
        note: killed > 0
          ? `已杀掉 ${killed} 个残留进程。会话名额会在服务端 4 分钟内回收，之后就能启动。`
          : '本地没有残留进程。如果还提示名额被占，说明是服务端的会话没回收，最多等 4 分钟。',
      });
    }
    if (p === '/api/browser/close' && req.method === 'POST') {
      await engine.close();
      return ok(res, { closed: true });
    }

    // 打开推荐牛人页，等卡片加载完
    if (p === '/api/browser/open' && req.method === 'POST') {
      try {
        await engine.start();
        const r = await engine.openJobs();
        return ok(res, r);
      } catch (e) {
        return fail(res, 500, String(e?.message || e).slice(0, 160));
      }
    }

    /* ---------- 诊断：把 BOSS 页面的关键结构读出来 ---------- */
    // 临时排查用。返回当前 URL、页面文字片段、以及所有可能是「岗位下拉」的元素。
    if (p === '/api/browser/debug' && req.method === 'GET') {
      if (!engine.running) return ok(res, { running: false, note: '浏览器没启动' });
      try {
        // 这个接口是排查「读不到岗位 / 读不到卡片」的第一站。
        // BOSS 的列表和岗位下拉都在 iframe 里，所以必须按 frame 输出，只看主 frame 会误判。
        const perFrame = [];
        for (const f of engine._orderedFrames()) {
          let url = '';
          let cards = 0;
          let text = '';
          let scroll = null;
          try { url = String(f.url() || '').slice(0, 140); } catch {}
          try { cards = await engine._frameCardCount(f); } catch {}
          try {
            const t = await f.evaluate('document.body ? document.body.innerText.slice(0, 400) : ""');
            text = String(t || '').replace(/\s+/g, ' ').slice(0, 300);
          } catch {}
          // 滚动位置探针：调一次 scrollStep 前后对比这两个数，就能确认滚轮真的滚动了列表
          try {
            scroll = await f.evaluate(`(() => {
              const sc = document.scrollingElement || document.documentElement;
              const box = document.querySelector('.recommend-list, .card-list, ul.card-list');
              return {
                win: sc ? Math.round(sc.scrollTop) : 0,
                list: box ? Math.round(box.scrollTop) : null,
                listH: box ? Math.round(box.scrollHeight) : null,
              };
            })()`);
          } catch {}
          perFrame.push({ url, cards, scroll, text });
        }

        const labels = await engine.readJobLabelCandidates();
        const cardFrame = await engine.findCardFrame({ force: true });

        // 岗位下拉探针：把「那个标签元素」的真实结构摊出来。
        // 点不开下拉时，先看这里 —— 到底该点 label 本身还是它的父容器。
        let jobLabelProbe = null;
        try {
          const f = cardFrame || engine.page.mainFrame();
          jobLabelProbe = await f.evaluate(`(() => {
            const vw = window.innerWidth || 1440;
            const cands = [...document.querySelectorAll('.ui-dropmenu-label, [class*="job-select"] [class*="label"], [class*="dropdown"] [class*="current"]')]
              .filter((el) => {
                const r = el.getBoundingClientRect();
                if (r.width < 20 || r.height < 10) return false;
                if (r.top < 0 || r.top > window.innerHeight) return false;
                const t = String(el.textContent || '').trim();
                if (r.top < 60 && r.left > vw - 420 && t.length <= 6) return false;
                return true;
              });
            const el = cands[0];
            if (!el) return { found: false, count: cands.length };
            const r = el.getBoundingClientRect();
            const p = el.parentElement;
            const pr = p ? p.getBoundingClientRect() : null;
            return {
              found: true,
              count: cands.length,
              text: String(el.textContent || '').trim().slice(0, 60),
              rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
              cls: String(el.className || '').slice(0, 80),
              outer: String(el.outerHTML || '').slice(0, 300),
              parentCls: p ? String(p.className || '').slice(0, 80) : '',
              parentRect: pr ? { x: Math.round(pr.left), y: Math.round(pr.top), w: Math.round(pr.width), h: Math.round(pr.height) } : null,
              parentOuter: p ? String(p.outerHTML || '').slice(0, 500) : '',
            };
          })()`).catch(() => null);
        } catch {}

        return ok(res, {
          running: true,
          url: (() => { try { return engine.page.url(); } catch { return ''; } })(),
          frames: engine.frameList(),
          perFrame,
          cardFrameUrl: (() => { try { return cardFrame ? String(cardFrame.url()).slice(0, 140) : ''; } catch { return ''; } })(),
          cards: cardFrame ? await engine._frameCardCount(cardFrame) : 0,
          jobLabel: labels[0]?.text || '',
          labels,
          jobLabelProbe,
        });
      } catch (e) {
        return fail(res, 500, 'debug 出错：' + String(e && e.message ? e.message : e).slice(0, 200));
      }
    }

    /* ---------- 切换推荐页的「推荐 / 最新」列表（真实鼠标点击） ---------- */
    if (p === '/api/browser/switch-tab' && req.method === 'POST') {
      if (!engine.running) return fail(res, 400, '浏览器没启动');
      const input = await body(req).catch(() => ({}));
      const name = String(input.name || '').trim();
      if (!['推荐', '最新'].includes(name)) return fail(res, 400, '只支持「推荐」或「最新」');

      const before = await engine.listState();
      const r = await engine.switchListTab(name);
      const after = await engine.listState();

      return ok(res, {
        ok: !!r.ok,
        reason: r.reason || '',
        tab: name,
        before,
        after,
        hint: r.ok ? `已切到「${name}」，${after?.cards ?? 0} 张卡片` : '没切成功，看 reason',
      });
    }

    /* ---------- 只滚动、不采集：用来验证滚轮真的作用到了列表容器 ---------- */
    if (p === '/api/browser/scroll' && req.method === 'POST') {
      if (!engine.running) return fail(res, 400, '浏览器没启动');
      const input = await body(req).catch(() => ({}));
      const px = Math.max(-3000, Math.min(3000, Number(input.px) || 600));
      const f = await engine.findCardFrame();

      const readScroll = async () => {
        if (!f) return null;
        try {
          return await f.evaluate(`(() => {
            const sc = document.scrollingElement || document.documentElement;
            const box = document.querySelector('.recommend-list, .card-list, ul.card-list');
            return { win: sc ? Math.round(sc.scrollTop) : 0, list: box ? Math.round(box.scrollTop) : null };
          })()`);
        } catch { return null; }
      };

      const before = await readScroll();
      const scrolled = await engine.scrollStep(px);
      const after = await readScroll();

      const moved = !!(before && after && (
        before.win !== after.win || (before.list != null && before.list !== after.list)
      ));

      return ok(res, {
        scrolled,
        px,
        moved,
        before,
        after,
        hint: moved ? '滚轮生效' : '滚动位置没变 —— 鼠标可能没落在列表容器上，或列表已经滚到底',
      });
    }

    /* ---------- 自动采集：浏览器里滚 + 读卡片 + 截图 ---------- */
    if (p === '/api/browser/collect' && req.method === 'POST') {
      const input = await body(req);
      const rounds = Math.max(1, Math.min(200, Number(input.rounds) || 30));
      const job = activeJob();
      if (!job) return fail(res, 400, '还没有岗位配置，先去「岗位要求」建一个');

      try {
        const r = await runBrowserCollect(job, null, rounds);
        return ok(res, r);
      } catch (e) {
        return fail(res, 500, '采集出错：' + String(e?.message || e).slice(0, 160));
      }
    }
    /* ---------- 自动打招呼：浏览器里点 ---------- */
      if (p === '/api/browser/greet' && req.method === 'POST') {
        const input = await body(req);
        const id = String(input.id || '');

        const cand = store.db.candidates.find((c) => c.id === id);
        if (!cand) return fail(res, 400, '找不到这个候选人');

        // ── 节奏闸门：和旧流程用同一套规则 ──
        // 每日上限、最小间隔、连败熔断、工作时段都在 rhythm 里判断。
        // 没有这道闸，接口可以被无限连调，等于关掉了所有限速。
        const can = rhythm.canSend(Date.now());
        if (!can.ok) {
          return ok(res, { ok: false, blocked: true, reason: can.reason });
        }

        try {
            const opened = await engine.openJobs();
            if (!opened.ok) {
              return ok(res, { ok: false, reason: opened.captcha ? '页面出现验证' : '页面上没有候选人卡片，请确认已登录并停在推荐页' });
            }

            // ── 打招呼前核对岗位（只检查，不自动切）──
            // BOSS 上的岗位如果和工作台不一致，打招呼会打给错岗位的候选人。
            // 这里只做检查并拦下来，让用户自己去 BOSS 页面把岗位选对。
            // 不自动切换的原因：BOSS 的岗位下拉结构不稳定，自动点容易出错，
            // 而且万一误点成别的岗位，会打给完全不相干的候选人。
            const jobNow = activeJob();
            if (jobNow?.name) {
              try {
                const bossJob = await engine.readJobLabel();
                if (bossJob && !jobNameMatch(bossJob, jobNow.name)) {
                  await store.mutate(() => store.log('warn', `打招呼被拦：岗位不一致（BOSS=${bossJob}，工作台=${jobNow.name}）`));
                  return ok(res, {
                    ok: false,
                    jobMismatch: true,
                    bossJob,
                    jobName: jobNow.name,
                    reason: `岗位不一致：BOSS 上是「${bossJob}」，工作台是「${jobNow.name}」。请去 BOSS 页面把岗位选成一样的，再回来打。`,
                  });
                }
              } catch (e) {
                // 读不到岗位名不算失败（有些页面结构读不到），放行
                await store.mutate(() => store.log('warn', '打招呼前读岗位失败（放行）：' + String(e?.message || e).slice(0, 80)));
              }
            }

          const cards = await engine.collect();
          const wantName = String(cand.name || '').trim();
          const wantAge = String(cand.age || '').trim();
          const wantJob = String(cand.expectJob || '').trim();

          let target = -1;
          let bestScore = 0;
          for (let i = 0; i < cards.length; i++) {
            const txt = String(cards[i].rawText || '');
            if (!wantName || !txt.includes(wantName)) continue;   // 姓名必须对上

            let score = 10;                                        // 姓名命中给底分
            if (wantAge && new RegExp(wantAge + '\\s*岁').test(txt)) score += 5;
            if (wantJob && txt.includes(wantJob.slice(0, 6))) score += 3;
            // 期望城市也对上，再加分
            if (cand.expectCity && txt.includes(cand.expectCity)) score += 2;

            if (score > bestScore) { bestScore = score; target = i; }
          }

          // 姓名对上但年龄/职位都不对 → 可能是重名，要求人工确认
          if (target >= 0 && bestScore < 13) {
            return ok(res, {
              ok: false,
              ambiguous: true,
              reason: `页面上有同名的「${wantName}」，但年龄/职位对不上，可能是另一个人。请手动确认。`,
            });
          }
          if (target < 0) {
            // 当前这屏没有 —— 多半是采集时在「推荐」列表，现在切过「最新」又切回来了，
            // 列表回到顶部、DOM 重建，人不在视口里。自动翻找一遍再判定。
            await store.mutate(() => store.log('greet', `当前屏没看到「${wantName}」，开始自动翻找`));
            const foundIdx = await engine.scrollToFind(wantName, wantAge);
            if (foundIdx >= 0) {
              const r2 = await engine.greet(foundIdx);
              if (r2.ok) {
                await store.mutate(() => {
                  cand.status = 'greeted';
                  cand.greetedAt = Date.now();
                  store.db.counters.greeted += 1;
                  store.log('greet', `已打招呼（翻找定位）：${cand.name}`);
                });
                rhythm.markSent();
                pushSSE('rhythm', rhythm.status());
                return ok(res, { ok: true, foundBy: 'scroll' });
              }
              if (r2.needManual) {
                await store.mutate(() => {
                  rhythm.paused = true;
                  cand.error = String(r2.error || '').slice(0, 200);
                  store.log('warn', `自动暂停：${r2.error}`);
                });
                return ok(res, { ok: false, needManual: true, reason: r2.error });
              }
              return ok(res, { ok: false, reason: r2.error || '翻到了人，但打招呼没成功' });
            }
            return ok(res, { ok: false, reason: `翻遍了列表也没找到「${wantName}」，这个人可能已经不在推荐里了` });
          }

          // target 是 cards 数组下标，engine.greet 要的是 DOM 真实位置
          const r = await engine.greet(cards[target].domIndex);

          if (r.ok) {
            await store.mutate(() => {
              cand.status = 'greeted';
              cand.greetedAt = Date.now();
              store.db.counters.greeted += 1;
              store.log('greet', `已打招呼：${cand.name}`);
            });
            rhythm.markSent();
            pushSSE('rhythm', rhythm.status());
            return ok(res, { ok: true });
          }

          if (r.needManual) {
            await store.mutate(() => {
              rhythm.paused = true;
              cand.error = String(r.error || '').slice(0, 200);
              store.log('warn', `自动暂停：${r.error}`);
            });
            return ok(res, { ok: false, needManual: true, reason: r.error });
          }

          // 普通失败也记一次，让熔断能感知
          const br = rhythm.markFail(String(r.error || '打招呼失败'));
          if (br.tripped) {
            await store.mutate(() => store.log('warn', br.message));
          }
          pushSSE('rhythm', rhythm.status());
          return ok(res, { ok: false, reason: r.error });
        } catch (e) {
          return fail(res, 500, String(e?.message || e).slice(0, 160));
        }

    }


    /* ---------- 退出程序 ---------- */
    /* ---------- 工作台页面被关闭 / 刷新 ---------- */
    // 前端在 pagehide 时 sendBeacon 过来。真关掉 → 6 秒后结束所有任务并退出；
    // 只是刷新 → 新页面立刻发请求，schedulePageExit 里会看到 lastPageSeen 更新，不会退。
    if (p === '/api/page-closed' && req.method === 'POST') {
      schedulePageExit();
      return ok(res, { scheduled: true, seconds: PAGE_EXIT_DELAY / 1000 });
    }

    if (p === '/api/shutdown' && req.method === 'POST') {
      sendJSON(res, 200, { ok: true, data: { bye: true } });
      setTimeout(async () => {
        // 优雅关浏览器再退：强杀会让云端以为会话还在，名额要等 4 分钟
        let nice = false;
        try {
          const r = await engine.close();
          nice = !!(r && r.clean);
        } catch {}
        if (!nice) { try { await engine.killLeftovers(); } catch {} }
        try { unlinkSync(ENGINE_LOCK); } catch {}
        try { await store.flush(); } catch {}
        markUserExit('shutdown');   // 告诉 watchdog：这是主动退出，别拉起来
        process.exit(0);
      }, 400);
      return;
    }

    /* ---------- SSE ---------- */
    if (p === '/api/events') {
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 3000\n\n`);
      res.write(`event: hello\ndata: ${JSON.stringify({ version: store.version })}\n\n`);
      runtime.sse.add(res);
      const timer = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(timer); runtime.sse.delete(res); }
      }, 25000);
      req.on('close', () => { clearInterval(timer); runtime.sse.delete(res); });
      return;
    }

    /* ---------- 全量状态 ---------- */
    if (p === '/api/state') {
      const job = activeJob();
      const now = Date.now();
      const r = rhythm.status(now);
      const pending = store.db.queue.filter((q) => q.state === 'pending').length;
      const c = store.db.counters;
      // 只回传 800 条并去掉长文本，避免池子上万条后每次刷新都传几 MB。
      //
      // 注意：这里必须是「最近采的 + 分数高的」并集，不能用 slice(0,800)。
      // 采集是往数组末尾 push 的，取前 800 条等于永远只给最老的数据 ——
      // 之前界面看着"采集了但列表不动"就是这么来的。
      const allCands = store.db.candidates;
      const byRecent = allCands.slice(-600);
      const byScore = allCands.slice().sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 200);
      const merged = new Map();
      for (const cand of [...byRecent, ...byScore]) merged.set(cand.id, cand);
      const slim = [...merged.values()].map(({ rawText, ...rest }) => rest);
      return ok(res, {
        jobs: store.db.jobs,
        activeJobId: job?.id || '',
        candidates: slim,
        totalCandidates: allCands.length,
        queue: store.db.queue.slice(-500),
        settings: store.db.settings,
        logs: store.db.logs.slice(-120),
        counters: c,
        rhythm: { ...r, pending, nextAllowedAt: r.nextAllowedAt },
        clients: [],
        bossPage: runtime.bossPage,
        collect: {
          ...runtime.collect,
          // 45 秒没有新的采集活动就认为已经停了，避免界面一直显示"采集中"。
          // 暂停时不看这个超时 —— 暂停本来就长时间没动静，不能因此显示成"待命"。
          active: !!runtime.collect.active && (!!runtime.collect.paused || now - runtime.collect.lastSeen < 45000),
        },
        server: { version: VERSION, uptimeSec: Math.round((now - runtime.startedAt) / 1000), dbVersion: store.version },
        paths: { extension: path.join(__dirname, 'extension'), data: path.join(__dirname, 'data'), root: __dirname },
        // 筛选台 / 请求简历队列
        screened: store.db.screened.slice(-600),
        screen: {
          ...runtime.screen,
          active: !!runtime.screen.active,
        },
        // 总量给真数（不受下面的截断影响），界面上的「已筛选 / 队列总量」都用它
        screenedTotal: store.db.screened.length,
        resumeQueueTotal: store.db.resumeQueue.length,
        // 队列各状态的准确条数（列表可能被截断，统计不能跟着截）
        resumeStats: (() => {
          const list = store.db.resumeQueue;
          const s = { total: list.length, pending: 0, sending: 0, sent: 0, failed: 0 };
          for (const q of list) if (Object.prototype.hasOwnProperty.call(s, q.state)) s[q.state] += 1;
          return s;
        })(),
        resumeQueue: store.db.resumeQueue.slice(-1000),
        resumeState: runtime.resumeState,
      });
    }

    /* ---------- 岗位 ---------- */
    if (p === '/api/jobs' && req.method === 'POST') {
      const input = await body(req);
      const now = Date.now();
      let job = store.db.jobs.find((j) => j.id === input.id);
      const payload = {
        name: String(input.name || '未命名岗位').slice(0, 60),
        jd: String(input.jd || '').slice(0, 4000),
        city: Array.isArray(input.city) ? input.city.filter(Boolean).slice(0, 8) : String(input.city || '').split(/[,，\s]+/).filter(Boolean),
        salaryMin: Number(input.salaryMin) || 0,
        salaryMax: Number(input.salaryMax) || 0,
        ageMin: Number(input.ageMin) || 0,
        ageMax: Number(input.ageMax) || 0,
        eduMin: input.eduMin || '',
        expMin: Number(input.expMin) || 0,
        expMax: Number(input.expMax) || 0,
        gapMax: Number(input.gapMax) || 0,
        minTenure: Number(input.minTenure) || 0,
        wantStatus: ['off', 'on'].includes(input.wantStatus) ? input.wantStatus : '',
        wantGender: ['男', '女'].includes(input.wantGender) ? input.wantGender : '',
        mustTags: toArr(input.mustTags),
        plusTags: toArr(input.plusTags),
        excludeTags: toArr(input.excludeTags),
        // 期望职位关键词：只在「期望职位」那一栏里匹配，不看简历全文
        expectJobTags: toArr(input.expectJobTags),
        excludeCompanies: toArr(input.excludeCompanies).slice(0, 30),
        welfare: String(input.welfare || '').slice(0, 200),
        shift: String(input.shift || '').slice(0, 40),
        hardFilter: {
          age: !!input.hardFilter?.age,
          edu: !!input.hardFilter?.edu,
          salary: !!input.hardFilter?.salary,
          city: !!input.hardFilter?.city,
          exclude: input.hardFilter?.exclude !== false,
          must: !!input.hardFilter?.must,
          expectJob: !!input.hardFilter?.expectJob,
          exp: !!input.hardFilter?.exp,
          contacted: !!input.hardFilter?.contacted,
          recentJob: !!input.hardFilter?.recentJob,
          gap: !!input.hardFilter?.gap,
          stable: !!input.hardFilter?.stable,
          status: !!input.hardFilter?.status,
          gender: !!input.hardFilter?.gender,
          company: !!input.hardFilter?.company,
        },
        weights: {
          skill: num(input.weights?.skill, 30),
          exp: num(input.weights?.exp, 20),
          salary: num(input.weights?.salary, 15),
          stability: num(input.weights?.stability, 15),
          active: num(input.weights?.active, 10),
          location: num(input.weights?.location, 10),
        },
        updatedAt: now,
      };
      const skipRescore2 = input.rescore === false;
      await store.mutate(() => {
        if (job) Object.assign(job, payload);
        else {
          job = { id: uid('job'), createdAt: now, ...payload };
          store.db.jobs.push(job);
          if (!store.db.activeJobId) store.db.activeJobId = job.id;
        }
        if (!skipRescore2 && store.db.activeJobId === job.id) scoreAll(job);
        store.log('job', '保存岗位《' + job.name + '》' + (skipRescore2 ? '（不重算）' : ''));
      });
      return ok(res, { job, rescored: !skipRescore2 && store.db.activeJobId === job.id });
    }

    /* ---------- 二次筛选：按当前条件把所有简历重筛一遍，并给出变化 ---------- */
    if (p.startsWith('/api/jobs/') && p.endsWith('/rescreen') && req.method === 'POST') {
      const id = p.split('/')[3];
      const job = store.db.jobs.find((j) => j.id === id);
      if (!job) return fail(res, 404, '岗位不存在');

      const before = { ok: 0, bad: 0, judged: 0 };
      for (const c of store.db.candidates) {
        if (!c.hardFail) continue;
        if ((c.hardFail || []).length) before.bad++;
        else before.ok++;
      }

      await store.mutate(() => {
        scoreAll(job);
        store.log('job', `二次筛选完成：按《${job.name}》的最新条件重筛 ${store.db.candidates.length} 份简历`);
      });

      const after = { ok: 0, bad: 0 };
      const newReasons = {};
      for (const c of store.db.candidates) {
        const hf = c.hardFail || [];
        if (hf.length) {
          after.bad++;
          for (const r of hf) {
            const key = String(r).replace(/[（(].*$/, '').trim().slice(0, 20);
            newReasons[key] = (newReasons[key] || 0) + 1;
          }
        } else {
          after.ok++;
        }
      }
      const topReasons = Object.entries(newReasons)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([k, n]) => ({ reason: k, count: n }));

      return ok(res, {
        job: job.name,
        total: store.db.candidates.length,
        before,
        after,
        topReasons,
      });
    }

    if (p.startsWith('/api/jobs/') && p.endsWith('/activate') && req.method === 'POST') {
      const id = p.split('/')[3];
      const job = store.db.jobs.find((j) => j.id === id);
      if (!job) return fail(res, 404, '岗位不存在');
      await store.mutate(() => {
        store.db.activeJobId = id;
        scoreAll(job);
        store.log('job', `切换当前岗位为《${job.name}》，已重算 ${store.db.candidates.length} 份简历`);
      });

      // 只做提示，不碰 BOSS 页面：让用户自己去推荐牛人页把岗位选成一致
      let hint = '';
      const repNow = runtime.bossPage;
      if (repNow && repNow.jobLabel) {
        hint = jobNamesMatch(repNow.jobLabel, job.name)
          ? 'BOSS 岗位已经一致，可以直接采集'
          : `BOSS 上现在选的是「${repNow.jobLabel}」，采集前请在 BOSS 页面手动切换成「${job.name}」`;
      } else {
        hint = '还没读到 BOSS 岗位，等两秒再切一次试试';
      }

      return ok(res, { activeJobId: id, hint });
    }

    if (p.startsWith('/api/jobs/') && req.method === 'DELETE') {
      const id = p.split('/')[3];
      await store.mutate(() => {
        store.db.jobs = store.db.jobs.filter((j) => j.id !== id);
        if (store.db.activeJobId === id) store.db.activeJobId = store.db.jobs[0]?.id || '';
        scoreAll(activeJob());
      });
      return ok(res, {});
    }

    /* ---------- 候选人：导入 / 解析 ---------- */
    

        

    /* ---------- 候选人：批量操作（必须排在单条路由之前） ---------- */
    /* ---------- 用最新规则重新解析所有人的工作经历 ---------- */
    

    if (p === '/api/candidates/bulk' && req.method === 'POST') {
      const { ids = [], action } = await body(req);
      const list = ids.map((id) => store.db.candidates.find((c) => c.id === id)).filter(Boolean);
      let result = { count: 0, queued: 0 };
      await store.mutate(() => {
        if (action === 'greet') {
          const created = enqueueGreet(list.map((c) => c.id));
          result.queued = created.length;
        } else if (action === 'reject') {
          list.forEach((c) => { c.status = 'rejected'; });
        } else if (action === 'reset') {
          list.forEach((c) => { c.status = 'new'; });
        } else if (action === 'delete') {
          store.db.candidates = store.db.candidates.filter((c) => !ids.includes(c.id));
        }
        result.count = list.length;
        store.log('bulk', `批量${action}：${list.length} 人`);
      });
      return ok(res, result);
    }

    /* ---------- 候选人：单个操作 ---------- */
    if (p.startsWith('/api/candidates/') && req.method === 'POST') {
      const [, , , id, action] = p.split('/');
      const cand = store.db.candidates.find((c) => c.id === id);
      if (!cand) return fail(res, 404, '候选人不存在');
      const input = await body(req).catch(() => ({}));

      if (action === 'greet') {
        let created = [];
        await store.mutate(() => {
          created = enqueueGreet([id]);
          store.log('queue', `加入打招呼队列：${cand.name || cand.expectJob || id}`);
        });
        return ok(res, { queued: created.length, id: created[0]?.id || '' });
      }
      if (action === 'status') {
        const status = String(input.status || 'new');
        await store.mutate(() => {
          cand.status = status;
          if (status === 'rejected') store.db.counters.rejected++;
        });
        return ok(res, { status });
      }
      if (action === 'note') {
        await store.mutate(() => { cand.note = String(input.note || '').slice(0, 500); });
        return ok(res, { note: cand.note });
      }
      if (action === 'delete') {
        await store.mutate(() => {
          store.db.candidates = store.db.candidates.filter((c) => c.id !== id);
        });
        return ok(res, {});
      }
    }

    if (p === '/api/rescreen' && req.method === 'POST') {
      const job = activeJob();
      if (!job) return fail(res, 400, '请先创建岗位');
      await store.mutate(() => {
        scoreAll(job);
        store.log('rescreen', `按《${job.name}》重算 ${store.db.candidates.length} 份简历`);
      });
      return ok(res, { count: store.db.candidates.length });
    }

    /* ---------- 队列 ---------- */
    if (p === '/api/queue/clear' && req.method === 'POST') {
      await store.mutate(() => {
        // 清掉所有「没打成功」的：待发、发送中、失败
        const removed = store.db.queue.filter((q) => q.state !== 'sent').length;
        store.db.queue = store.db.queue.filter((q) => q.state === 'sent');
        store.log('queue', `清空待发队列 ${removed} 条`);
      });
      return ok(res, {});
    }

    if (p === '/api/queue/pause' && req.method === 'POST') {
      const { paused } = await body(req);
      rhythm.paused = !!paused;
      pushSSE('rhythm', rhythm.status());
      return ok(res, { paused: rhythm.paused });
    }

    if (p === '/api/queue/rest' && req.method === 'POST') {
      rhythm.markRest();
      pushSSE('rhythm', rhythm.status());
      return ok(res, rhythm.status());
    }

    if (p === '/api/queue/reset' && req.method === 'POST') {
      // 手动解除熔断 / 休息，让队列立刻恢复
      rhythm.resetRun();
      rhythm.fails = 0;
      rhythm.breakerUntil = 0;
      rhythm.restUntil = 0;
      rhythm.paused = false;
      await store.mutate(() => store.log('queue', '手动解除熔断与休息，队列已恢复'));
      pushSSE('rhythm', rhythm.status());
      return ok(res, rhythm.status());
    }

    if (p.startsWith('/api/queue/') && req.method === 'POST') {
      const [, , , id, action] = p.split('/');
      const q = store.db.queue.find((x) => x.id === id);
      if (!q) return fail(res, 404, '任务不存在');
      await store.mutate(() => {
        if (action === 'skip') { q.state = 'skipped'; runtime.leases.delete(q.id); }
        if (action === 'retry') { q.state = 'pending'; q.error = ''; runtime.leases.delete(q.id); }
      });
      return ok(res, { state: q.state });
    }

    /* ---------- 临时诊断：直接读当前会话的信息区 ---------- */
    

    /* ---------- 设置 ---------- */
    if (p === '/api/settings' && req.method === 'POST') {
      const input = await body(req);
      await store.mutate(() => {
        const s = store.db.settings;
        for (const k of Object.keys(DEFAULT_SETTINGS)) {
          if (k === 'llm') continue;
          if (input[k] !== undefined) s[k] = input[k];
        }
        if (input.llm) s.llm = { ...s.llm, ...input.llm };
        store.log('settings', '更新运行参数');
      });
      // 代理改了要立刻交给引擎，否则下次启动浏览器还是旧的
      engine.proxy = String(store.db.settings.browserProxy || '').trim();
      return ok(res, store.db.settings);
    }

    /* ---------- 恢复默认节奏（按当前项目情况定的那套） ---------- */
    if (p === '/api/settings/reset' && req.method === 'POST') {
      await store.mutate(() => {
        const s = store.db.settings;
        for (const k of Object.keys(DEFAULT_SETTINGS)) {
          if (k === 'llm') continue;
          s[k] = DEFAULT_SETTINGS[k];
        }
        store.log('settings', '节奏参数已恢复默认（每日 30 / 间隔 120 秒 / 连发 6 条）');
      });
      return ok(res, store.db.settings);
    }

    /* ---------- 岗位文本智能解析 ---------- */
    if (p === '/api/jobs/parse' && req.method === 'POST') {
      const { text } = await body(req);
      if (!text || String(text).trim().length < 4) return fail(res, 400, '先把岗位信息粘进来');
      return ok(res, parseJobText(text));
    }

    /* ---------- 抓取反馈：分析原因，给出参数调整建议 ---------- */
    if (p === '/api/feedback' && req.method === 'POST') {
      const input = await body(req);
      const cand = store.db.candidates.find((c) => c.id === input.candidateId) || null;
      const job = activeJob();
      const result = analyzeFeedback({ reason: input.reason, candidate: cand, job });
      await store.mutate(() => {
        if (cand) {
          cand.feedback = {
            reason: String(input.reason || '').slice(0, 300),
            at: Date.now(),
            issues: result.issues.map((i) => i.id),
          };
          if (input.markRejected) cand.status = 'rejected';
        }
        store.log('feedback', `反馈：${String(input.reason || '').slice(0, 50)}`);
      });
      return ok(res, result);
    }

    if (p === '/api/feedback/apply' && req.method === 'POST') {
      const { patch, candidateId } = await body(req);
      const job = activeJob();
      if (!job) return fail(res, 400, '还没有岗位配置');
      const next = applyFeedbackPatch(job, patch || {});
      await store.mutate(() => {
        Object.assign(job, next, { updatedAt: Date.now() });
        scoreAll(job);
        const c = store.db.candidates.find((x) => x.id === candidateId);
        if (c) c.feedback = { ...(c.feedback || {}), appliedAt: Date.now() };
        store.log('job', `按反馈自动调整《${job.name}》并重算全部简历`);
      });
      return ok(res, { job });
    }
    /* ---------- 一键安装扩展 ---------- */
    


    /* ---------- BOSS 连接检测 / 一键打开扫码页 / 切推荐页 ---------- */
    if (p === '/api/boss/status' && req.method === 'GET') {
      // 这个接口原本读扩展上报的数据（不碰 CDP）。
      // 现在扩展停用了，改成直接问 CloakBrowser 引擎要状态。
      const job = activeJob();
      let probe = { cdp: false, pages: [], boss: null, reason: '浏览器没启动' };

      if (engine.running) {
        try {
          const h = await engine.health();
          const url = h.url || '';
          const onRecommend = /\/web\/(chat\/recommend|frame\/recommend)/.test(url);
          const onLogin = /\/web\/user/.test(url);
          let cards = 0;
          let jobLabel = '';
          let labelCandidates = [];
            // 读 BOSS 右上角当前选的岗位名（跨 iframe + 打分，自动排除账号名/导航文字）
            labelCandidates = await engine.readJobLabelCandidates().catch(() => []);
            jobLabel = labelCandidates.length ? labelCandidates[0].text : '';

          if (onRecommend) {
            const list = await engine.collect();
            cards = list.length;
          }
          probe = {
            cdp: true,
            pages: [],
            boss: {
              url,
              loggedIn: !onLogin,
              onLogin,
              onRecommend,
              cards,
              jobLabel,
            },
            reason: '',
            fromEngine: true,
            labelCandidates,
          };
        } catch (e) {
          probe = { cdp: false, pages: [], boss: null, reason: '读取浏览器状态失败：' + String(e?.message || e).slice(0, 80) };
        }
      }

      const cards = probe?.boss?.cards || 0;

      let stage = 'unknown';
      if (!engine.running) stage = 'no-browser';
      else if (!probe.boss) stage = 'no-boss-tab';
      else if (probe.boss.onLogin) stage = 'need-login';
      else if (probe.boss.loggedIn && cards > 0) stage = 'ready';
      else if (probe.boss.loggedIn) stage = 'logged-in-no-list';
      else stage = 'need-login';

      // 岗位一致性：只有真正在推荐页并且有卡片时才算数
      const bossJobName = probe?.boss?.jobLabel || '';
      const jobMatch = (stage === 'ready' || stage === 'logged-in-no-list')
        && !!(job && bossJobName && jobNamesMatch(bossJobName, job.name));

      return ok(res, {
        ...probe,
        extensionOnline: false,
        engineRunning: engine.running,
        // 正在启动（授权校验 / 等名额）：前端据此显示「浏览器正在连接」
        starting: !!engine.starting,
        cards,
        stage,
        pageReport: null,
        jobName: job?.name || '',
        bossJobName,
        jobMatch,
        frames: engine.frameList?.() || [],
        // 浏览器起不来时把真实原因带出去（比如授权校验不过），前端才能给准话
        engineLastError: String(engine.lastError || ''),
        // 关掉之后名额要过一会儿才回收：左下角连接卡用这两个字段显示「还需等待 N 秒」
        lastCloseAt: engine.lastCloseAt || 0,
        seatCooldownSec: 20,
        proxy: engine.proxy || '',
      });
    }

    if (p === '/api/boss/open' && req.method === 'POST') {
      // 打开招聘端登录页。原来用 CDP 开新标签，现在改走 CloakBrowser。
      try {
        await engine.start();
        await engine.ensure('https://www.zhipin.com/web/user/?ka=bticket');
        return ok(res, { opened: true, url: 'https://www.zhipin.com/web/user/?ka=bticket' });
      } catch (e) {
        return fail(res, 500, '打开失败：' + String(e?.message || e).slice(0, 140));
      }
    }

    if (p === '/api/boss/recommend' && req.method === 'POST') {
      // 切到推荐牛人页 + 检查岗位是否一致。
      //
      // 【只检查，不自动切】
      // BOSS 的岗位下拉结构不稳定，自动点容易点错；
      // 万一误选成别的岗位，打招呼会打给完全不相干的候选人。
      // 所以这里只告诉用户「一致 / 不一致」，要换岗位由用户自己在 BOSS 页面选。
      const job = activeJob();
      try {
        await engine.start('https://www.zhipin.com/web/chat/recommend');
        const opened = await engine.openJobs();

        if (!opened.ok) {
          const why = opened.captcha ? '页面上出现安全验证'
            : opened.dropped ? '登录状态失效，请重新扫码'
              : '推荐页上没有卡片，可能岗位下暂时没人';
          return ok(res, { ok: false, cards: 0, match: false, reason: why, jobName: job?.name || '' });
        }

        // 读 BOSS 上当前选的岗位，和工作台对比（跨 iframe + 打分）
        const labelCands = await engine.readJobLabelCandidates().catch(() => []);
        const bossJob = labelCands.length ? labelCands[0].text : '';
        const match = !!(job?.name && bossJob && jobNameMatch(bossJob, job.name));

        if (job?.name && bossJob) {
          await store.mutate(() => store.log(
            match ? 'system' : 'warn',
            match
              ? `已到推荐页，岗位一致：${bossJob}`
              : `已到推荐页，但岗位不一致（BOSS=${bossJob}，工作台=${job.name}）`
          ));
        }

        // 数一下卡片
        let cards = 0;
        try {
          const list = await engine.collect();
          cards = list.length;
        } catch {}

        return ok(res, {
          ok: cards > 0 && match,
          cards,
          match,
          bossJob,
          jobName: job?.name || '',
          labelCandidates: labelCands,
          frames: engine.frameList?.() || [],
          reason: !job?.name
            ? '工作台还没选岗位'
            : !bossJob
              ? '读不到 BOSS 上的岗位名（页面还没加载完，或岗位下拉结构变了）。等列表出卡片后点「重新检测」。'
              : match
                ? ''
                : `岗位不一致：BOSS 上是「${bossJob}」，工作台是「${job.name}」。请在 BOSS 页面右上角的岗位下拉里把岗位选成一样的，然后点「重新检测」。`,
        });
      } catch (e) {
        return fail(res, 500, '切推荐页失败：' + String(e?.message || e).slice(0, 140));
      }
    }


    /* ---------- 岗位下拉探针：点一下标签，看列表到底有没有展开 ---------- */
    if (p === '/api/browser/probe-dropdown' && req.method === 'POST') {
      if (!engine.running) return fail(res, 400, '浏览器没启动');

      const frame = (await engine.findCardFrame()) || engine.page.mainFrame();
      const off = await engine._absOffset(frame);

      const readState = () => frame.evaluate(`(() => {
        const list = document.querySelector('.ui-dropmenu-list');
        const lr = list ? list.getBoundingClientRect() : null;
        const search = document.querySelector('input.chat-job-search');
        const opts = list
          ? [...list.querySelectorAll('li, .job-selecter-options > div, .job-selecter-options > li')]
              .map((el) => {
                const r = el.getBoundingClientRect();
                const t = String(el.innerText || '').trim().replace(/\\s+/g, ' ');
                if (!t || r.height < 10) return null;
                return { t: t.slice(0, 40), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), h: Math.round(r.height) };
              })
              .filter(Boolean)
          : [];
        return {
          listRect: lr ? { x: Math.round(lr.left), y: Math.round(lr.top), w: Math.round(lr.width), h: Math.round(lr.height) } : null,
          listDisplay: list ? getComputedStyle(list).display : null,
          listVisibility: list ? getComputedStyle(list).visibility : null,
          hasSearch: !!search,
          optCount: opts.length,
          opts: opts.slice(0, 15),
        };
      })()`).catch((e) => ({ err: String(e && e.message) }));

      const before = await readState();

      const label = await frame.evaluate(`(() => {
        const vw = window.innerWidth || 1440;
        const el = [...document.querySelectorAll('.ui-dropmenu-label')].find((e) => {
          const r = e.getBoundingClientRect();
          if (r.width < 20 || r.height < 10) return false;
          const t = String(e.textContent || '').trim();
          if (r.top < 60 && r.left > vw - 420 && t.length <= 6) return false;
          return true;
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`).catch(() => null);

      if (!label) return ok(res, { before, after: null, note: '找不到岗位标签' });

      await engine.page.mouse.move(off.x + label.x, off.y + label.y).catch(() => {});
      await engine.sleep(150);
      await engine.page.mouse.click(off.x + label.x, off.y + label.y).catch(() => {});
      await engine.sleep(1200);

      const after = await readState();
      return ok(res, {
        off,
        labelClick: { x: label.x, y: label.y, pageX: off.x + label.x, pageY: off.y + label.y },
        before,
        after,
        opened: !!(after && after.listRect && after.listRect.h > 20 && after.optCount > 0),
      });
    }

    /* ---------- 让工具在 BOSS 上切岗位（全程真实鼠标事件） ---------- */
    if (p === '/api/boss/switch' && req.method === 'POST') {
      // 坐标在 iframe 里量，点击用 page.mouse.click、翻列表用 page.mouse.wheel。
      // 违反 ARCHITECTURE.md 铁律的写法（el.click / scrollTop）一律不用。
      if (!engine.running) return fail(res, 400, '浏览器没启动，先点「打开招聘端」');

      const job = activeJob();
      const input = await body(req).catch(() => ({}));
      const want = String(input.name || job?.name || '').trim();
      if (!want) return fail(res, 400, '没指定要切到哪个岗位');

      try {
        const r = await engine.switchJob(want);
        await store.mutate(() => store.log(
          r.ok ? 'system' : 'warn',
          r.ok
            ? `已把 BOSS 岗位切到「${r.to}」${r.switched ? '' : '（本来就一致）'}`
            : `切换岗位失败：${r.reason || '未知原因'}`
        ));
        return ok(res, r);
      } catch (e) {
        return fail(res, 500, '切换岗位出错：' + String(e?.message || e).slice(0, 160));
      }
    }

    /* ---------- 一键对齐：切到推荐页 + 把岗位切成工作台这个 ---------- */
    if (p === '/api/boss/align' && req.method === 'POST') {
      // 扫码登录完点一次就到位：不用再去 BOSS 里手动翻岗位下拉。
      const job = activeJob();
      if (!job) return fail(res, 400, '还没有岗位配置，先去「岗位要求」建一个');

      try {
        await engine.start('https://www.zhipin.com/web/chat/recommend');

        const opened = await engine.openJobs();
        if (!opened.ok) {
          const why = opened.captcha
            ? '页面上出现安全验证，先去浏览器里处理一下'
            : opened.dropped
              ? '登录状态失效，请在浏览器里重新扫码'
              : '推荐页上没有候选人卡片（这个岗位下暂时没人，或页面还没加载完）';
          return ok(res, {
            ok: false, step: 'openJobs', reason: why,
            jobName: job.name, detail: opened, frames: engine.frameList?.() || [],
          });
        }

        const before = await engine.readJobLabel();
        let switched = false;
        let after = before;

        if (!jobNameMatch(before, job.name)) {
          const sw = await engine.switchJob(job.name);
          if (!sw.ok) {
            await store.mutate(() => store.log('warn', `一键对齐失败：${sw.reason || '未知原因'}`));
            return ok(res, {
              ok: false, step: 'switch',
              reason: '岗位没切过去：' + (sw.reason || '未知原因'),
              from: before, jobName: job.name, cards: opened.cards,
            });
          }
          switched = !!sw.switched;
          after = sw.to || job.name;
        }

        const match = !!jobNameMatch(after, job.name);
        await store.mutate(() => store.log(
          match ? 'system' : 'warn',
          match
            ? `已对齐：推荐牛人页 + 岗位「${after}」${switched ? '（刚切过去）' : ''}`
            : `对齐没完全成功：BOSS=${after}，工作台=${job.name}`
        ));

        return ok(res, {
          ok: match, switched, from: before, to: after,
          jobName: job.name, cards: opened.cards, match,
          reason: match ? '' : `切完读到的还是「${after}」，和工作台「${job.name}」对不上`,
        });
      } catch (e) {
        const le = String(engine.lastError || '');
        const reason = le.includes('license')
          ? '浏览器启动失败：CloakBrowser 需要联网校验授权，现在连不上它的服务器（检查网络 / 代理后重试）'
          : '一键对齐失败：' + String(e?.message || e).slice(0, 140);
        return fail(res, 500, reason);
      }
    }

    /* ---------- 候选人卡片截图 ---------- */
    if (p.startsWith('/api/shots/') && req.method === 'GET') {
      const id = path.basename(p.split('/')[3] || '').replace(/\.jpg$/, '');
      if (!/^[A-Za-z0-9_-]{3,40}$/.test(id)) return fail(res, 400, 'bad id');
      try {
        const buf = await readFile(path.join(SHOTS_DIR, `${id}.jpg`));
        cors(res);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
        return res.end(buf);
      } catch {
        return fail(res, 404, '没有这张截图');
      }
    }

    /* ---------- 扩展 ---------- */
    



    

    /* ---------- 只读页面探查：跑一段 (() => {...})() 并回结果 ---------- */
    // 只用来排查选择器。约定：脚本只能读，不能改页面。
    

    /* ---------- 筛选台只读探测：只看会话列表，不点开（点开会变成已读） ---------- */
    

    /* ---------- 筛选台诊断：点开某个会话，读右侧信息区 ---------- */
    

    /* ---------- 筛选台诊断：直接对某个名字发「求简历」 ---------- */
    

    /* ---------- 筛选台：消息页逐个看未读 ---------- */
    if (p === '/api/screen/start' && req.method === 'POST') {
      const job = activeJob();
      if (!job) return fail(res, 400, '还没有岗位配置，先去「岗位要求」建一个');

      // 开跑前先把历史记录的自相矛盾修掉：pass 必须等于「hardFail 为空」。
      // （否则会出现「写着性别不符却躺在符合一栏」的情况）
      const repaired = repairScreened();
      if (repaired) {
        await store.mutate(() => store.log('screen',
          `开跑前修正了 ${repaired} 条「有不符合原因却标成符合」的筛选记录`));
      }

      // 已经在跑的时候：如果只是「暂停中」，点开始应该是**继续**，不能当成重复启动挡回去。
      // 之前这里无脑返回「已经在筛选了」，用户点半天 BOSS 页面一点反应都没有。
      if (runtime.screen?.active) {
        if (runtime.screen.paused) {
          runtime.screen.paused = false;
          runtime.screen.lastSeen = Date.now();
          runtime.screen.note = '已恢复筛选';
          pushSSE('screen', runtime.screen);
          store.touch();
          return ok(res, { started: true, resumed: true, jobName: runtime.screen.jobName });
        }
        return ok(res, { started: false, reason: '已经在筛选了。如果要重来，先点「暂停」再点「开始」' });
      }

      const ctx = {
        active: true,
        paused: false,
        startedAt: Date.now(),
        lastSeen: Date.now(),
        jobName: job.name,
        note: '正在打开消息页',
        progress: { index: 0, total: 0, pass: 0, fail: 0 },
      };
      runtime.screen = ctx;
      pushSSE('screen', ctx);

      (async () => {
        try {
          await runScreenJob(job, ctx);
        } catch (e) {
          ctx.note = '筛选出错：' + String(e?.message || e).slice(0, 80);
          await store.mutate(() => store.log('warn', ctx.note));
        } finally {
          runtime.screen = { ...ctx, active: false, paused: false, lastSeen: Date.now() };
          pushSSE('screen', runtime.screen);
          store.touch();
        }
      })();

      return ok(res, { started: true, jobName: job.name });
    }

    if (p === '/api/screen/pause' && req.method === 'POST') {
      const { paused } = await body(req);
      const ctx = runtime.screen || {};

      // 浏览器已经关掉 / 这一轮已经结束：这时只翻标志位没有任何人会接着干活，
      // 必须让用户重新点「开始筛选」（和采集台一个规矩）。
      if (!paused && !ctx.active) {
        return ok(res, {
          paused: false,
          active: false,
          needStart: true,
          note: '现在没有在跑的筛选，请点「开始筛选」',
        });
      }

      ctx.paused = !!paused;
      ctx.note = paused ? '已暂停筛选' : '已恢复筛选';
      ctx.lastSeen = Date.now();
      runtime.screen = ctx;
      pushSSE('screen', ctx);
      store.touch();
      return ok(res, { paused: !!paused, note: ctx.note });
    }

    if (p.startsWith('/api/screened/') && p.endsWith('/verdict') && req.method === 'POST') {
      const id = decodeURIComponent(p.split('/')[3] || '');
      const { pass } = await body(req);
      const recCollected = store.db.screened.find((x) => x.id === id);
      if (!recCollected) return fail(res, 404, '这条筛选记录不存在');

      await store.mutate(() => {
        recCollected.pass = !!pass;
        recCollected.manual = true;
        recCollected.failReason = recCollected.pass
          ? ''
          : (recCollected.failReason || (recCollected.hardFail || []).join('；') || '人工判为不符合');
        store.log('screen', `人工改判「${recCollected.name}」为${recCollected.pass ? '符合' : '不符合'}`);
      });

      return ok(res, { id, pass: recCollected.pass });
    }

    /* ---------- 请求附件简历队列 ---------- */
    if (p === '/api/resume/queue' && req.method === 'POST') {
      const { ids } = await body(req);
      const list = Array.isArray(ids) ? ids : [];
      if (!list.length) return fail(res, 400, '没选人');

      let queued = 0;
      await store.mutate(() => {
        for (const id of list) {
          const rec = store.db.screened.find((x) => x.id === id);
          if (!rec) continue;
          const dup = store.db.resumeQueue.some((q) => q.screenedId === id && ['pending', 'sending'].includes(q.state));
          if (dup) continue;
          if (rec.resumeRequest?.state === 'sent') continue;

          store.db.resumeQueue.push({
            id: 'rq_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            screenedId: id,
            name: rec.name,
            state: 'pending',
            attempts: 0,
            createdAt: Date.now(),
            sentAt: null,
            error: '',
          });
          rec.resumeRequest = { state: 'queued', at: Date.now(), error: '' };
          queued++;
        }
        store.log('resume', `加入请求简历队列：${queued} 条`);
      });

      if (queued && !runtime.resumeState.active) runResumeQueue().catch(() => {});
      return ok(res, { queued });
    }

    // 手动启动队列。
    // 之前队列一旦停下（比如日志里 active=false）就再也没法重新跑起来 ——
    // 因为 runResumeQueue 只在「新加任务且没在跑」时才会被调用。
    // 队列里明明还有一堆 pending，界面上却推不动，加这个入口补上。
    // 「去查看」：跳到某个候选人的聊天页，同时把队列暂停（等人看完再手动恢复）
    if (p === '/api/resume/goto' && req.method === 'POST') {
      const { name } = await body(req);
      const who = String(name || '').trim();
      if (!who) return fail(res, 400, '没给候选人姓名');

      // 先把队列暂停 —— 用户正在看这个人，别让后台继续往下发
      if (runtime.resumeState.active && !runtime.resumeState.paused) {
        runtime.resumeState.paused = true;
        runtime.resumeState.note = '已暂停（你正在查看「' + who + '」的简历）';
        runtime.resumeState.lastSeen = Date.now();
        pushSSE('resume', runtime.resumeState);
      }

      try {
        const r = await engine.openChatByName(who);
        await store.mutate(() => store.log('resume', `去查看「${who}」的简历：${r.ok ? '已跳转' : (r.reason || '失败')}`));
        return ok(res, { ...r, paused: !!runtime.resumeState.paused });
      } catch (e) {
        return ok(res, { ok: false, reason: String(e?.message || e).slice(0, 100) });
      }
    }

    if (p === '/api/resume/start' && req.method === 'POST') {
      if (runtime.resumeState.active) {
        return ok(res, { started: false, reason: '队列已经在跑了' });
      }
      const pending = store.db.resumeQueue.filter((q) => q.state === 'pending').length;
      if (!pending) return ok(res, { started: false, reason: '队列里没有待发的简历请求' });

      if (runtime.resumeState.paused) {
        runtime.resumeState.paused = false;
      }
      runResumeQueue().catch(() => {});
      return ok(res, { started: true, pending });
    }

    if (p === '/api/resume/pause' && req.method === 'POST') {
      const { paused } = await body(req);
      runtime.resumeState.paused = !!paused;
      runtime.resumeState.note = paused ? '已暂停' : '已恢复';
      runtime.resumeState.lastSeen = Date.now();
      pushSSE('resume', runtime.resumeState);
      store.touch();
      return ok(res, { paused: !!paused });
    }

    if (p === '/api/resume/clear' && req.method === 'POST') {
      await store.mutate(() => {
        store.db.resumeQueue = store.db.resumeQueue.filter((q) => q.state !== 'pending');
        store.log('resume', '清空待发的简历请求');
      });
      return ok(res, {});
    }

    /* ---------- 采集：带岗位一致性闸门的启动 ---------- */
    if (p === '/api/collect/start' && req.method === 'POST') {
      // 工作台「开始采集」按钮走这里。
      // autoFix=true        岗位不一致时先自动切过去再采（弹窗里的「一键切换」）
      // ignoreMismatch=true 不管岗位对不对，照 BOSS 当前这个岗位往下采（弹窗里的「仍然采集」）
      const job = activeJob();
      if (!job) return fail(res, 400, '还没有岗位配置，先去「岗位要求」建一个');

      const input = await body(req).catch(() => ({}));
      const autoFix = !!input.autoFix;
      const ignoreMismatch = !!input.ignoreMismatch;

      if (runtime.collect?.active) {
        return ok(res, { started: false, check: { ok: false, reason: '已经在采集中了', bossJob: '', jobName: job.name } });
      }

      try {
        await engine.start();
        const opened = await engine.openJobs();
        if (!opened.ok) {
          const why = opened.captcha ? '页面上出现安全验证' : opened.dropped ? '登录状态失效，请重新扫码' : '页面上没有候选人卡片，可能不在推荐页或没登录';
          await store.mutate(() => store.log('warn', `采集被拦下：${why}`));
          return ok(res, { started: false, check: { ok: false, reason: why, bossJob: '', jobName: job.name } });
        }

        // 岗位一致性：读 BOSS 页面上当前选的岗位名比对
        // 岗位下拉在推荐页的 iframe 里，engine.readJobLabelCandidates 会扫所有 frame 并打分，
        // 自动排除「账号名 / 导航文字」这类假岗位名。
        let bossJob = '';
        let labelCandidates = [];
        try {
          labelCandidates = await engine.readJobLabelCandidates();
          bossJob = labelCandidates.length ? labelCandidates[0].text : '';
        } catch {}

        let autoFixed = null;

        if (!bossJob) {
          // 「仍然采集」也要读得到岗位名才有意义 —— 先把页面弄对
          if (ignoreMismatch) {
            const reason = '读不到 BOSS 上的岗位名，仍然采集也没法确定在采哪个岗位。先点「重新检测」，或者手动去 BOSS 推荐页刷一下。';
            return ok(res, { started: false, check: { ok: false, reason, bossJob: '', jobName: job.name } });
          }
          const reason = '读不到 BOSS 上的岗位名：页面可能还没加载完，或岗位下拉的结构变了。请确认 BOSS 停在「推荐牛人」页、列表里有候选人卡片，再点「重新检测」。';
          await store.mutate(() => store.log('warn', `采集被拦下：${reason}`));
          return ok(res, {
            started: false,
            check: { ok: false, reason, bossJob: '', jobName: job.name, labelCandidates, frames: engine.frameList?.() || [] },
          });
        }

        const mismatch = !jobNamesMatch(bossJob, job.name);

        if (mismatch && ignoreMismatch) {
          // 用户明确要求「不管岗位，照采」—— 记一条日志，采回来的人按工作台岗位重新打分
          await store.mutate(() => store.log('warn', `用户选择「仍然采集」：BOSS=${bossJob}，工作台=${job.name}，按工作台岗位打分`));
        } else if (mismatch) {
          // 允许一步到位：自动切岗位 → 切完再采
          if (autoFix) {
            const sw = await engine.switchJob(job.name);
            if (!sw.ok) {
              await store.mutate(() => store.log('warn', `自动切换岗位失败：${sw.reason || '未知原因'}`));
              return ok(res, {
                started: false,
                check: {
                  ok: false,
                  reason: '自动切换岗位没成功：' + (sw.reason || '未知原因'),
                  bossJob, jobName: job.name, autoFixFailed: true,
                },
              });
            }
            autoFixed = sw;
            bossJob = sw.to || job.name;
            await store.mutate(() => store.log('system', `自动切换岗位：${sw.from} → ${sw.to}`));

            // 切完复核一遍，别切错了还照采
            if (!jobNamesMatch(bossJob, job.name)) {
              return ok(res, {
                started: false,
                check: {
                  ok: false,
                  reason: `自动切到了「${bossJob}」，但和工作台「${job.name}」仍然对不上`,
                  bossJob, jobName: job.name, autoFixFailed: true,
                },
              });
            }
          } else {
            const reason = `岗位不一致：BOSS 上选的是「${bossJob}」，工作台是「${job.name}」`;
            await store.mutate(() => store.log('warn', `采集被拦下：${reason}`));
            return ok(res, {
              started: false,
              check: { ok: false, reason, bossJob, jobName: job.name, labelCandidates, frames: engine.frameList?.() || [], canAutoFix: true },
            });
          }
        }

        const ctx = {
          active: true,
          paused: false,
          startedAt: Date.now(),
          lastSeen: Date.now(),
          jobName: job.name,
          bossJob,
          note: '已开始，正在进入推荐页',
          progress: { round: 0, rounds: 30, scanned: 0, added: 0, passed: 0, shot: 0, cards: 0 },
        };
        runtime.collect = ctx;
        await store.mutate(() => store.log('collect', `开始采集（${bossJob} · 工作台 ${job.name}）`));
        pushSSE('collect', ctx);

        // 后台跑，接口立刻返回，避免前端等十分钟
        (async () => {
          try {
            // 这里以前写死 240 轮 —— 实测跑到 238 轮就差点被迫收工。
            // 现在交给函数默认值（9999），真正的停止条件是「今日任务完成」。
            const r = await runBrowserCollect(job, ctx);
            if (!r.ok) await store.mutate(() => store.log('warn', `采集中断：${r.reason}`));
          } catch (e) {
            await store.mutate(() => store.log('warn', '采集出错：' + String(e?.message || e).slice(0, 120)));
            ctx.note = '采集出错：' + String(e?.message || e).slice(0, 60);
          } finally {
            // 保留最后一轮的进度给界面看，只把 active 关掉
            runtime.collect = {
              active: false,
              paused: false,
              startedAt: 0,
              lastSeen: Date.now(),
              jobName: job.name,
              note: ctx.note || '采集已结束',
              progress: ctx.progress,
            };
            pushSSE('collect', runtime.collect);
            store.touch();
          }
        })();

        return ok(res, {
          started: true,
          check: { ok: true, reason: '', bossJob, jobName: job.name, autoFixed: !!autoFixed },
          engine: 'cloakbrowser',
        });
      } catch (e) {
        return fail(res, 500, '启动采集失败：' + String(e?.message || e).slice(0, 140));
      }
    }

    if (p === '/api/collect/trigger' && req.method === 'POST') {
      const { batches = 1 } = await body(req).catch(() => ({}));
      runtime.collectBatches += Math.max(1, Math.min(10, Number(batches) || 1));
      runtime.collect = { active: true, paused: false, startedAt: Date.now(), lastSeen: Date.now() };
      await store.mutate(() => store.log('collect', '已下发采集任务'));
      pushSSE('collect', runtime.collect);
      return ok(res, { queuedBatches: runtime.collectBatches, collect: runtime.collect });
    }

    if (p === '/api/collect/pause' && req.method === 'POST') {
      const { paused } = await body(req);
      const ctx = runtime.collect || {};
      ctx.paused = !!paused;
      ctx.lastSeen = Date.now();
      ctx.note = paused
        ? '收到暂停命令，正在停手（当前这张读完就停）'
        : '收到恢复命令，继续采集';
      runtime.collect = ctx;

      await store.mutate(() => store.log('collect', paused ? '⏸ 收到暂停命令' : '▶ 收到恢复命令'));
      pushSSE('collect', ctx);
      // 前端顶部状态栏直接读 state.collect，这里顺手让它刷新
      store.touch();

      return ok(res, { paused: !!paused, active: !!ctx.active, note: ctx.note, collect: ctx });
    }

    /* ---------- 导出：筛选台结果 ---------- */
    if (p === '/api/export/screened.csv') {
      const rows = [
        ['姓名', '年龄', '学历', '经验(年)', '判断', '不符合原因', '期望职位', '期望城市', '期望薪资', '沟通职位', '匹配分', '请求简历', '筛选时间'],
        ...store.db.screened.map((x) => [
          x.name || '', x.age ?? '', x.eduLabel || '', x.expYears ?? '',
          x.pass ? '符合' : '不符合',
          x.failReason || '',
          x.expectJob || '', x.expectCity || '', x.expectSalary || '', x.jobTitle || '',
          x.score ?? '',
          x.resumeRequest?.state === 'sent' ? '已请求' : (x.resumeRequest?.state === 'queued' ? '排队中' : (x.resumeRequest?.state === 'failed' ? '失败' : '')),
          x.screenedAt ? new Date(x.screenedAt).toLocaleString('zh-CN') : '',
        ]),
      ];
      const csv = '\ufeff' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="screened-${new Date().toISOString().slice(0, 10)}.csv"`,
      });
      return res.end(csv);
    }

    /* ---------- 导出 ---------- */
    if (p === '/api/export.csv') {
      const rows = [
        ['姓名', '性别', '年龄', '学历', '经验(年)', '期望职位', '期望薪资', '期望城市', '活跃度', '匹配分', '等级', '状态', '命中理由', '风险点', '采集时间'],
        ...store.db.candidates.map((c) => [
          c.name, c.gender, c.age ?? '', c.eduLabel, c.expYears ?? '', c.expectJob,
          fmtSalary(c.expectSalaryMin, c.expectSalaryMax), c.expectCity, c.activeText,
          c.score, c.grade, statusText(c.status),
          (c.reasons || []).join('；'), (c.risks || []).join('；'),
          new Date(c.collectedAt).toLocaleString('zh-CN'),
        ]),
      ];
      const csv = '\ufeff' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="candidates-${new Date().toISOString().slice(0, 10)}.csv"`,
      });
      return res.end(csv);
    }

    /* ---------- 备份 / 清空所有数据 ---------- */
    if (p === '/api/backup' && req.method === 'POST') {
      const target = await store.manualBackup('manual');
      store.log('system', `手动备份：${path.basename(target)}`);
      return ok(res, { file: path.basename(target) });
    }

    if (p === '/api/demo/clear' && req.method === 'POST') {
      // 清空前先整份存档，放在独立目录（不参与「保险闸」的自动恢复扫描）
      // 万一误点，还能从这里捞回来
      try {
        const snapDir = path.join(__dirname, 'data', 'wipe-snapshots');
        await mkdir(snapDir, { recursive: true });
        const snapFile = path.join(snapDir, 'before-wipe-' + Date.now() + '.json');
        await writeFile(snapFile, JSON.stringify(store.db, null, 2), 'utf8');
        console.log('[wipe] 清空前快照: ' + snapFile);
      } catch (e) {
        console.log('[wipe] 快照失败（继续清空）: ' + e.message);
      }
      await store.mutate(() => {
        store.db.candidates = [];
        store.db.queue = [];
        store.db.logs = [];
        store.db.counters = { collected: 0, greeted: 0, rejected: 0, runs: 0, startedAt: Date.now() };
      });
      return ok(res, {});
    }

    return fail(res, 404, `接口不存在: ${req.method} ${p}`);
  } catch (e) {
    // 堆栈只写服务端日志，界面只需要一句人话
    runtime.lastError = String(e?.message || e).slice(0, 300);
    console.error('[error]', e?.stack || e);
    console.error('[error]', e);
    return fail(res, 500, String(e?.message || e));
  }
});

function toArr(v) {
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean).slice(0, 40);
  return String(v || '').split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 40);
}

function pruneEmpty(o) {
  const r = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    r[k] = v;
  }
  return r;
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function statusText(s) {
  return { new: '待筛选', shortlist: '已入选', greeted: '已打招呼', rejected: '已淘汰', ignored: '已忽略' }[s] || s;
}

function toolKeyFor(c) {
  if (!c) return '';
  if (c.hrKey) return c.hrKey;
  return `hr-${c.id}`;
}

/* ------------------------------------------------------------------ *
 * 启动
 * ------------------------------------------------------------------ */
server.listen(PORT, HOST, () => {
  const banner = [
    '',
    '  ╭──────────────────────────────────────────────╮',
    '  │   boss-hr-radar  ·  蓝领招聘智能筛选台        │',
    '  ╰──────────────────────────────────────────────╯',
    `   本地地址:  http://${HOST}:${PORT}`,
    `   数据目录:  ${path.join(__dirname, 'data')}`,
    `   启动时间:  ${new Date().toLocaleString('zh-CN')}`,
    '',
  ].join('\n');
  console.log(banner);
  // 清理上次异常退出留下的浏览器会话（否则 CloakBrowser 会报 session limit）
  (async () => {
    try {
      await engine.close();
    } catch {}
  })();

  store.log('system', '服务工作台启动');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。可用 --port=5189 启动，例如： node server.mjs --port=5189`);
    process.exit(1);
  }
  console.error(e);
});

let closing = false;
  async function shutdown(sig) {
    if (closing) return;
    closing = true;
    console.log('收到 ' + sig + '，正在关闭浏览器并保存数据…');

    // 关键：先关浏览器。
    // CloakBrowser 免费版只给 1 个并发会话，如果进程被强杀而浏览器还开着，
    // 那个名额要等 4 分钟才回收 —— 下次启动就会报 session limit。
    try {
      if (engine.running) {
        await Promise.race([
          engine.close(),
          new Promise((r) => setTimeout(r, 8000)),   // 最多等 8 秒，别卡住退出
        ]);
        console.log('浏览器已关闭，名额已释放');
      }
    } catch (e) {
      console.error('关浏览器失败：', e?.message || e);
    }

    try { await store.flush(); } catch {}
    for (const res of runtime.sse) { try { res.end(); } catch {} }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
  }

  // 服务被强关（关窗口/任务管理器结束进程）时，也尽量把浏览器带走
  process.on('exit', () => {
    try { engine.context?.close?.(); } catch {}
  });
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => {
  // 堆栈只写服务端日志，界面只需要一句人话
  runtime.lastError = String(e?.message || e).slice(0, 300);
  console.error('[error]', e?.stack || e);
  console.error('[uncaught]', e);
});
process.on('unhandledRejection', (e) => {
  // 堆栈只写服务端日志，界面只需要一句人话
  runtime.lastError = String(e?.message || e).slice(0, 300);
  console.error('[error]', e?.stack || e);
  console.error('[unhandled]', e);
});

/* ══════════════════════════════════════════════════════════════════
 * 服务端直接驱动「打招呼」
 *
 * 为什么要有这段：
 *   以前打招呼任务只能靠浏览器扩展来领（/api/extension/poll），
 *   扩展不在就等于没人执行 —— 点了「批量打招呼」，队列里有数据、
 *   界面显示「正在打招呼」，但 BOSS 那边毫无动静。
 *
 *   现在由服务自己去做：回推荐页 → 按名字+年龄翻到卡片 → 点打招呼。
 * ══════════════════════════════════════════════════════════════════ */

let __greetBusy = false;

async function runGreetTick() {
  if (__greetBusy) return { ok: false, reason: '上一轮还没跑完' };
  if (!store.db.settings.autoGreet) return { ok: false, reason: '自动打招呼关着' };
  if (!engine.running) return { ok: false, reason: '浏览器没启动' };

  const can = rhythm.canSend(Date.now());
  if (!can.ok) return { ok: false, reason: can.reason || '节奏没到' };

  const task = store.db.queue.find((q) => q.state === 'pending');
  if (!task) return { ok: false, reason: '没有待发任务' };

  const cand = store.db.candidates.find((c) => c.id === task.candidateId);
  const name = String(task.name || cand?.name || '').trim();
  const age = task.age || cand?.age || null;
  if (!name) {
    await store.mutate(() => {
      task.state = 'failed';
      task.error = '任务里没有姓名';
      task.sentAt = Date.now();
    });
    return { ok: false, reason: '没有姓名' };
  }

  __greetBusy = true;
  try {
    // 打招呼按钮在推荐页的卡片上，先回去
    try {
      await engine.ensure('https://www.zhipin.com/web/chat/recommend');
      await sleep(1600);

      // 打招呼前必须把岗位对齐 —— 否则推荐页里全是别的岗位的人，怎么翻都翻不到
      const jobNow = activeJob();
      if (jobNow && jobNow.name) {
        const bossJob = await engine.readJobLabel().catch(() => '');
        if (bossJob && !jobNameMatch(bossJob, jobNow.name)) {
          store.log('system', '打招呼前切岗位：「' + bossJob + '」→「' + jobNow.name + '」');
          await engine.switchJob(jobNow.name).catch(() => {});
          await sleep(2000);
        }
      }
    } catch { /* 已经在推荐页也无妨 */ }

    let idx = -1;
    try { idx = await engine.scrollToFind(name, age); } catch { /* -1 */ }

    if (idx < 0) {
      await store.mutate(() => {
        task.state = 'failed';
        task.error = '推荐页里没翻到这个人的卡片';
        task.sentAt = Date.now();
        store.log('warn', `打招呼失败：推荐页里没找到「${name}」`);
      });
      return { ok: false, reason: '没翻到卡片' };
    }

    let r = { ok: false, error: '未知原因' };
    try { r = await engine.greet(idx); } catch (e) {
      r = { ok: false, error: String(e?.message || e).slice(0, 120) };
    }

    await store.mutate(() => {
      task.state = r.ok ? 'sent' : 'failed';
      task.sentAt = Date.now();
      if (!r.ok) {
        task.error = String(r.error || '').slice(0, 120);
      } else {
        if (cand) cand.status = 'greeted';
        store.db.counters.sentToday = (store.db.counters.sentToday || 0) + 1;
      }
      store.log(r.ok ? 'greet' : 'warn',
        r.ok ? `已打招呼：${name}` : `打招呼失败：${name}（${task.error || ''}）`);
    });

    return r;
  } finally {
    __greetBusy = false;
  }
}

// 每 25 秒看一次队列，节奏由 rhythm.canSend 把关
setInterval(() => { runGreetTick().catch(() => {}); }, 25000);

// 手动触发一次（界面上的「立即发送」/ 调试用）
globalThis.__runGreetTick = runGreetTick;


