/**
 * launcher.mjs —— 一键启动调度器
 *
 * 由 启动.vbs 以「无窗口」方式拉起，用户双击图标后看不到黑框。
 * 唯一职责：把服务工作台拉起来，然后退出。
 *
 * 【为什么删掉了原来的浏览器/扩展逻辑】
 * 以前的流程是：
 *   起服务 → 用 --remote-debugging-port=9222 启动 Chrome → 加载扩展
 *                   → 通过 CDP 遥控浏览器采集和打招呼
 *
 * 实测这条路的致命问题：
 *   CDP 端口开着的时候，页面里 navigator.webdriver === true。
 *   BOSS 一查就知道这个浏览器在被程序控制，点一次「立即沟通」就
 *   页面刷新、登录失效。连续三次就触发风控。
 *
 * 现在采集和打招呼全部交给 CloakBrowser（内核级反检测的 Chromium），
 * 那是个独立浏览器，由用户在界面上点「启动浏览器」时拉起，
 * 不需要调试端口，也不需要扩展。
 *
 * 所以启动器现在只管一件事：起服务。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendFileSync, mkdirSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const PORT = Number(process.env.PORT || 5188);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 无窗口运行，出问题时靠这个日志排查
const LOG_FILE = path.join(root, 'data', 'launcher.log');
function log(...args) {
  try {
    mkdirSync(path.join(root, 'data'), { recursive: true });
    appendFileSync(LOG_FILE, `[${new Date().toLocaleString('zh-CN')}] ${args.join(' ')}\n`, 'utf8');
  } catch { /* 日志写不进去也不该影响启动 */ }
}

async function alive(url, ms = 900) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function spawnDetached(cmd, args, opts = {}) {
  try {
    const p = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: root,
      ...opts,
    });
    p.unref();
    return true;
  } catch (e) {
    log('spawn failed:', cmd, e.message);
    return false;
  }
}

const healthUrl = `http://127.0.0.1:${PORT}/api/health`;

async function main() {
  log('=== launcher start ===');
  log('root =', root);
  log('node =', NODE);

  const svcUp = await alive(healthUrl, 500);
  log('service alive before =', svcUp);

  if (svcUp) {
    log('service already running, nothing to do');
    return;
  }

  const okSpawn = spawnDetached(NODE, [path.join(root, 'server.mjs')]);
  log('spawn server =', okSpawn);

  // 只等服务真正可用，不固定睡 N 秒
  let ok = false;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    if (await alive(healthUrl, 400)) { ok = true; break; }
  }
  log('service ready =', ok);

  if (!ok) {
    log('service failed to start');
    spawnDetached('mshta', [
      `javascript:alert('启动失败：服务工作台没起来。请检查 runtime 和 node_modules 是否完整。');close();`,
    ]);
    return;
  }

  log('=== launcher done ===');
}

main().catch((e) => {
  log('launcher error:', e?.message || e);
  try {
    spawnDetached('mshta', [
      `javascript:alert('启动异常，请查看 data\\launcher.log。');close();`,
    ]);
  } catch {}
});
