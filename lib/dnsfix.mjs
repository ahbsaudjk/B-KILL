/**
 * dnsfix.mjs —— 本地「解析修正代理」
 *
 * 要解决的问题：
 *   cloakbrowser.dev 在 Cloudflare 后面，DNS 有时返回一个连不通的边缘 IP
 *   （实测 172.67.208.193 完全超时、104.21.53.44 只要 3.7 秒）。
 *   CloakBrowser 启动前必须访问这个域名校验授权，解析到死 IP 就会
 *   报 "couldn't verify your license"，浏览器根本起不来。
 *
 *   改 hosts 能解决，但要管理员权限，而且 Cloudflare 的 IP 会变。
 *
 * 做法：
 *   在本地起一个 HTTP CONNECT 代理，只对 cloakbrowser.dev 强制连到
 *   探测出的可用 IP，其它域名原样转发。给 CloakBrowser 传
 *   launch({ proxy: 'http://127.0.0.1:<port>' }) 即可 —— 不需要任何权限，
 *   也不影响系统其它程序。
 *
 * 注意：这只是修 DNS 选路，不碰授权本身，证书和 SNI 都是原样的。
 */
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 需要修正解析的域名 */
const TARGET_HOSTS = new Set(['cloakbrowser.dev', 'www.cloakbrowser.dev', 'api.cloakbrowser.dev']);

/** 已知的 Cloudflare 边缘 IP，配合 DNS 结果一起挑 */
const KNOWN_IPS = [
  '104.21.53.44', '104.21.53.45', '104.21.53.46',
  '172.67.208.193', '172.67.208.194',
  '104.16.132.229', '104.17.0.1',
];

let server = null;
let listenPort = 0;
let pinnedIp = '';
let pinnedHost = '';
let lastProbe = null;
/** 探测出来的可用 IP，按响应速度排序；连接失败会自动剔除并换下一个 */
let ipPool = [];

/* ── 上次成功的 IP 记到文件里，下次启动先用它试 ──
 * 全量探测要扫 13 个候选（约 6 秒），而 IP 一小时内的变化通常不大。
 * 先单独试一次缓存（约 2 秒），通了就省下 3~4 秒启动时间。 */
const IP_CACHE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', '.dnsfix-ip.json');
const IP_CACHE_TTL = 15 * 60 * 1000;   // 15 分钟（实测 1 小时的缓存经常已经失效，试它反而更慢）

function readIpCache(host) {
  try {
    const j = JSON.parse(fs.readFileSync(IP_CACHE_FILE, 'utf8'));
    if (!j || j.host !== host || !j.ip) return '';
    if (Date.now() - Number(j.at || 0) > IP_CACHE_TTL) return '';
    return String(j.ip);
  } catch {
    return '';
  }
}

function writeIpCache(host, ip) {
  try {
    fs.mkdirSync(path.dirname(IP_CACHE_FILE), { recursive: true });
    fs.writeFileSync(IP_CACHE_FILE, JSON.stringify({ host, ip, at: Date.now() }), 'utf8');
  } catch { /* 写不了就算了 */ }
}

function tcpProbe(ip, port = 443, timeout = 2200) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(ok);
    };
    s.setTimeout(timeout);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
    try { s.connect(port, ip); } catch { fin(false); }
  });
}

/**
 * TLS 层探测：必须能完成 TLS 握手才算真的能用。
 *
 * 为什么不能只测 TCP：Cloudflare 有些边缘 IP 三次握手能成，
 * 但 TLS 阶段直接被 reset —— 实测 172.67.208.193 就是这样，
 * curl 要卡满 10 秒才失败。只测 TCP 会把它误判成"可用"。
 */
function tlsProbe(ip, servername, timeout = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (ok, socket) => {
      if (done) return;
      done = true;
      try { socket?.destroy(); } catch {}
      resolve(ok);
    };
    let s;
    try {
      s = tls.connect({
        host: ip,
        port: 443,
        servername,           // SNI 必须是真域名，Cloudflare 才能回对应证书
        rejectUnauthorized: false,  // 这里只验证"能握手"，证书校验交给浏览器
        timeout,
      });
    } catch {
      resolve(false);
      return;
    }
    s.once('secureConnect', () => fin(true, s));
    s.once('error', () => fin(false, s));
    s.once('timeout', () => fin(false, s));
  });
}

/**
 * 应用层探测：真的发一次 HTTP 请求，拿到响应码才算能用。
 *
 * 为什么不能只测 TLS：Cloudflare 有些边缘 IP 能完成 TLS 握手，
 * 但请求打过去就不回（实测 172.67.208.193 就是这样，curl 要卡满 10 秒）。
 * 只测 TLS 会把它当成好 IP，结果授权校验照样超时。
 */
function httpProbe(ip, host, timeout = 5000) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (ok) => { if (done) return; done = true; resolve(ok); };

    let req;
    try {
      req = https.request({
        host: ip,
        port: 443,
        path: '/',
        method: 'HEAD',
        servername: host,
        rejectUnauthorized: false,
        timeout,
        headers: { Host: host, 'User-Agent': 'Mozilla/5.0' },
      }, (res) => {
        const code = res.statusCode || 0;
        // 只认 2xx/3xx。403 是 Cloudflare 直接拒（这种 IP 对我们不友好），
        // 授权校验走它必失败 —— 之前把 4xx 也算通过，结果总挑中这种 IP。
        fin(code >= 200 && code < 400);
        try { res.resume(); } catch {}
      });
    } catch {
      fin(false);
      return;
    }
    req.on('error', () => fin(false));
    req.on('timeout', () => { try { req.destroy(); } catch {}; fin(false); });
    req.end();
  });
}

/**
 * 挑一个能连上的 IP。
 * 候选 = DNS 解析结果 + 已知 Cloudflare 段；按 HTTP 响应耗时取最快。
 *
 * 并行探测：13 个候选串行最坏要 28 秒，并行只要一个周期（~6 秒）。
 *
 * 加速：先用上次成功过的 IP 试一把（单独一次探测 ~2 秒），
 * 通了就直接用，不用把 13 个候选全扫一遍。
 */
export async function pickBestIp(host = 'cloakbrowser.dev') {
  // ① 缓存命中（1 小时内有效）—— 单独试一次，比全量扫描快 3~4 秒
  const cached = readIpCache(host);
  if (cached) {
    const t = Date.now();
    if (await httpProbe(cached, host)) {
      ipPool = [cached];
      lastProbe = { host, tried: [{ ip: cached, ok: true, ms: Date.now() - t }], picked: cached, ms: Date.now() - t, fromCache: true };
      return lastProbe;
    }
  }

  const candidates = new Set(KNOWN_IPS);
  try {
    const addrs = await dns.resolve4(host);
    for (const a of addrs) candidates.add(a);
  } catch { /* DNS 挂了也不影响，还有已知列表 */ }

  const list = [...candidates];
  const t0 = Date.now();
  const results = await Promise.all(list.map(async (ip) => {
    const s = Date.now();
    // 应用层验证：能拿到 HTTP 响应才算真的可用
    const ok = await httpProbe(ip, host);
    return { ip, ok, ms: Date.now() - s };
  }));
  const elapsed = Date.now() - t0;

  const alive = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
  const best = alive[0] || null;

  // 把可用的都记下来，代理层可以做故障切换
  ipPool = alive.map((r) => r.ip);

  // 把最快的那个存起来，下次启动先用它试（省 3~4 秒）
  if (best) writeIpCache(host, best.ip);

  const tried = results.map((r) => ({ ip: r.ip, ok: r.ok, ms: r.ok ? r.ms : null }));
  lastProbe = {
    host,
    tried,
    picked: best ? best.ip : '',
    ms: best ? best.ms : null,
    alive: alive.length,
    parallelMs: elapsed,
  };
  return lastProbe;
}

/**
 * 启动本地修正代理。
 * 幂等：重复调用返回同一个端口。
 */
export async function startDnsFixProxy() {
  if (server && listenPort) return { port: listenPort, ip: pinnedIp, host: pinnedHost };

  // 先挑 IP（挑不到也能起代理，只是退化成普通转发）
  try {
    const r = await pickBestIp('cloakbrowser.dev');
    if (r.picked) {
      pinnedIp = r.picked;
      pinnedHost = 'cloakbrowser.dev';
    }
  } catch { /* 忽略 */ }

  server = http.createServer((req, res) => {
    // 不需要处理普通 HTTP 请求，只做 CONNECT
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('CONNECT only');
  });

  // 兜底：代理本身出错别把服务带崩
  server.on('error', (e) => {
    console.log('[dnsfix] 代理错误：' + String(e?.message || e).slice(0, 100));
  });

  server.on('connect', (req, clientSocket, head) => {
    const raw = String(req.url || '');
    const idx = raw.lastIndexOf(':');
    const host = idx > 0 ? raw.slice(0, idx) : raw;
    const portNum = idx > 0 ? Number(raw.slice(idx + 1)) || 443 : 443;

    const isTarget = TARGET_HOSTS.has(host);
    // 目标域名：按优先级依次试池子里的 IP，一个不通就换下一个
    const targets = (isTarget && ipPool.length) ? ipPool.slice(0, 4) : [host];

    let done = false;
    const failAll = () => {
      if (done) return;
      done = true;
      try { clientSocket.destroy(); } catch {}
    };

    const attempt = (i) => {
      if (done) return;
      if (i >= targets.length) {
        // 池子里的 IP 全试完了都连不上 —— 说明线路又变了（国内访问这个域名
        // 可用性一直在变），后台重新探测一遍，下次请求用新的。
        if (isTarget) {
          refreshDnsFix().catch(() => {});
        }
        failAll();
        return;
      }

      const target = targets[i];
      const up = net.connect(portNum, target);

      const onErr = () => {
        try { up.destroy(); } catch {}
        // 这个 IP 不行 → 从池子里剔掉，换下一个
        if (isTarget) {
          const k = ipPool.indexOf(target);
          if (k >= 0) ipPool.splice(k, 1);
        }
        attempt(i + 1);
      };

      up.setTimeout(8000, onErr);
      up.once('error', onErr);
      up.once('connect', () => {
        if (done) { try { up.destroy(); } catch {}; return; }
        done = true;
        up.setTimeout(0);
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length) up.write(head);
          up.pipe(clientSocket);
          clientSocket.pipe(up);
          up.on('error', () => { try { clientSocket.destroy(); } catch {} });
          clientSocket.on('error', () => { try { up.destroy(); } catch {} });
        } catch {
          try { up.destroy(); } catch {}
        }
      });
    };

    attempt(0);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  listenPort = server.address().port;
  return { port: listenPort, ip: pinnedIp, host: pinnedHost };
}

export function dnsFixProxyUrl() {
  return listenPort ? `http://127.0.0.1:${listenPort}` : '';
}

/**
 * 重新挑一次 IP。
 *
 * 为什么要能重挑：Cloudflare 的边缘 IP 会变，一次挑中的 IP 过一会儿可能就
 * 不通了（压测里就遇到过：前 9 轮能过，第 10 轮又报 license 校验失败）。
 * 所以启动失败时要能立刻换一个再试。
 */
export async function refreshDnsFix() {
  const r = await pickBestIp('cloakbrowser.dev');
  if (r.picked) {
    pinnedIp = r.picked;
    pinnedHost = 'cloakbrowser.dev';
  }
  return r;
}

export function dnsFixStatus() {
  return { port: listenPort, pinnedIp, pinnedHost, lastProbe };
}

export function stopDnsFixProxy() {
  try { server?.close(); } catch {}
  server = null;
  listenPort = 0;
}
