/**
 * seats.mjs —— 查 CloakBrowser 的「会话名额」占用
 *
 * 为什么要这个：
 *   免费版只给 1 个并发会话。关掉浏览器后，云端要过一会儿才把名额还回来
 *   （实测约 17 秒，官方文档说最坏 4 分钟）。这段时间里启动会报
 *   session limit，而且**每次失败的启动尝试都会刷新占用**，越试越久。
 *
 *   所以正确做法不是盲目重试，而是先用它自己的接口查 active 数，
 *   等它真的归零再动手 —— 实测能把几分钟缩到十几秒。
 *
 * 接口：POST https://cloakbrowser.dev/api/license/session/count
 *   body: { license_key }
 *   resp: { valid, active, limit }
 *
 * 注意：这个域名国内直连不稳定，必须走本地解析修正代理（dnsfix）。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SEAT_URL = 'https://cloakbrowser.dev/api/license/session/count';

/** 读本地 license key（CloakBrowser 自己存在这） */
export function readLicenseKey() {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.cloakbrowser', 'license.key'), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 查当前占用了几个会话。
 * @returns {Promise<{active:number|null, limit:number|null, valid:boolean}|null>}
 */
export function getSeatCount(proxyUrl, { timeoutMs = 15000 } = {}) {
  const key = readLicenseKey();
  if (!key) return Promise.resolve(null);

  const args = [
    '-s',
    '-X', 'POST',
    '-H', 'Content-Type: application/json',
    '-d', JSON.stringify({ license_key: key }),
    '--max-time', String(Math.max(3, Math.round(timeoutMs / 1000))),
    SEAT_URL,
  ];
  if (proxyUrl) args.unshift('-x', proxyUrl);

  return new Promise((resolve) => {
    execFile('curl.exe', args, { timeout: timeoutMs + 4000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) { resolve(null); return; }
      try {
        const j = JSON.parse(String(stdout || ''));
        resolve({
          active: typeof j.active === 'number' ? j.active : null,
          limit: typeof j.limit === 'number' ? j.limit : null,
          valid: !!j.valid,
        });
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * 轮询等名额归零。
 *
 * @param {string} proxyUrl  走哪个代理查（通常是本地 dnsfix）
 * @param {object} opts
 *   timeoutMs  最多等多久，默认 180 秒
 *   intervalMs 多久查一次，默认 3 秒
 *   onTick     (seats, elapsedSeconds) => void
 * @returns {Promise<{ok:boolean, seconds?:number, last?:object}>}
 */
export async function waitSeatFree(proxyUrl, { timeoutMs = 180000, intervalMs = 3000, onTick } = {}) {
  const t0 = Date.now();
  let last = null;
  let nullCount = 0;

  while (Date.now() - t0 < timeoutMs) {
    const s = await getSeatCount(proxyUrl);
    last = s;
    const sec = Math.round((Date.now() - t0) / 1000);

    if (!s) {
      // 查不到（网络/代理问题）。**查不到不等于名额被占** ——
      // 连续几次都查不到就提前返回，让调用方直接去尝试启动，
      // 总比在这里干等 150 秒强。
      nullCount++;
      if (onTick) { try { onTick(null, sec); } catch {} }
      if (nullCount >= 5) return { ok: false, unknown: true, last: null };
    } else {
      nullCount = 0;
      if (onTick) { try { onTick(s, sec); } catch {} }
      if (s.active === 0) return { ok: true, seconds: sec, last: s };
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }

  return { ok: false, last };
}
