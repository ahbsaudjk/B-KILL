/**
 * 扫描孤儿数据：找出「没有用的老数据」，先列清单不动手。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DATA = path.join(ROOT, 'data');

console.log('══════════ 扫描孤儿数据 ══════════\n');

// ── 1. 候选人 & 截图对照 ──
const db = JSON.parse(readFileSync(path.join(DATA, 'db.json'), 'utf8'));
const cands = db.candidates || [];
console.log('【基础数据】');
console.log(`  候选人: ${cands.length}`);
console.log(`  队列:   ${(db.queue || []).length}`);
console.log(`  岗位:   ${(db.jobs || []).length}`);
console.log(`  日志:   ${(db.logs || []).length}`);

// 候选人引用的截图文件名
const referenced = new Set();
for (const c of cands) {
  if (c.shot) {
    // shot 格式: /api/shots/xxx.jpg
    const m = String(c.shot).match(/\/api\/shots\/(.+)$/);
    if (m) referenced.add(m[1]);
  }
}

// 磁盘上的截图
const shotsDir = path.join(DATA, 'shots');
let diskShots = [];
if (existsSync(shotsDir)) {
  diskShots = readdirSync(shotsDir).filter((f) => /\.(jpg|jpeg|png)$/i.test(f));
}

const orphanShots = diskShots.filter((f) => !referenced.has(f));
const missingShots = [...referenced].filter((f) => !diskShots.includes(f));

console.log('\n【截图】');
console.log(`  磁盘文件:       ${diskShots.length}`);
console.log(`  候选人引用:     ${referenced.size}`);
console.log(`  孤儿截图(没人要): ${orphanShots.length}`);
console.log(`  缺失截图(引用但没文件): ${missingShots.length}`);

if (orphanShots.length > 0) {
  let size = 0;
  for (const f of orphanShots) {
    try { size += statSync(path.join(shotsDir, f)).size; } catch {}
  }
  console.log(`  孤儿截图占用:   ${(size / 1024 / 1024).toFixed(1)} MB`);
}

// ── 2. 队列里的孤儿任务 ──
const candIds = new Set(cands.map((c) => c.id));
const queue = db.queue || [];
const orphanQueue = queue.filter((q) => q.candidateId && !candIds.has(q.candidateId));

console.log('\n【队列】');
console.log(`  任务数:         ${queue.length}`);
console.log(`  孤儿任务(人已删): ${orphanQueue.length}`);
for (const q of orphanQueue.slice(0, 5)) {
  console.log(`    ${q.id}  ${q.name || q.candidateId}  state=${q.state}`);
}

// 已发送/失败的老任务（可以清理）
const doneQueue = queue.filter((q) => q.state === 'sent' || q.state === 'failed' || q.state === 'skipped');
console.log(`  已完成任务:     ${doneQueue.length}（sent/failed/skipped）`);

// ── 3. 目录占用 ──
function dirSize(p) {
  if (!existsSync(p)) return 0;
  let total = 0;
  const walk = (d) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const fp = path.join(d, f.name);
      if (f.isDirectory()) walk(fp);
      else { try { total += statSync(fp).size; } catch {} }
    }
  };
  walk(p);
  return total;
}

console.log('\n【目录占用】');
const dirs = ['data', 'data/shots', 'data/backups', 'chrome-profile', 'extension', 'node_modules', 'runtime', 'browser-profile'];
for (const d of dirs) {
  const p = path.join(ROOT, d);
  if (existsSync(p)) {
    console.log(`  ${d.padEnd(20)} ${(dirSize(p) / 1024 / 1024).toFixed(1).padStart(8)} MB`);
  } else {
    console.log(`  ${d.padEnd(20)} （不存在）`);
  }
}

// ── 4. 不再使用的文件 ──
console.log('\n【可能没用的文件】');
const candidatesToCheck = [
  { p: 'chrome-profile', why: 'CDP 时代的 Chrome 用户数据，现在用 CloakBrowser 的 browser-profile' },
  { p: 'extension', why: 'Chrome 扩展，接口已停用' },
  { p: 'tools/load-ext.mjs', why: '加载扩展的脚本' },
  { p: 'tools/cdp.mjs', why: 'CDP 封装（lib/cdp.mjs 才是服务端用的）' },
  { p: 'tools/shot.mjs', why: 'CDP 截图脚本' },
  { p: 'chrome-dump.png', why: '调试截图' },
];
for (const item of candidatesToCheck) {
  const p = path.join(ROOT, item.p);
  if (existsSync(p)) {
    const isDir = statSync(p).isDirectory();
    const size = isDir ? dirSize(p) : statSync(p).size;
    console.log(`  ⚠️ ${item.p.padEnd(26)} ${(size / 1024 / 1024).toFixed(1).padStart(7)} MB`);
    console.log(`      ${item.why}`);
  }
}

// ── 5. 汇总可清理量 ──
console.log('\n══════════ 汇总 ══════════');
let cleanable = 0;
if (orphanShots.length) {
  for (const f of orphanShots) { try { cleanable += statSync(path.join(shotsDir, f)).size; } catch {} }
}
if (existsSync(path.join(ROOT, 'chrome-profile'))) cleanable += dirSize(path.join(ROOT, 'chrome-profile'));
console.log(`  孤儿截图 + chrome-profile 约 ${(cleanable / 1024 / 1024).toFixed(1)} MB`);
console.log(`  孤儿队列任务: ${orphanQueue.length} 条`);
console.log(`  旧工具文件: 3 个`);
