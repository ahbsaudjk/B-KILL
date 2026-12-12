/**
 * 全面自测：按真实接口清单挨个调一遍。
 */
const BASE = 'http://127.0.0.1:5188';
const results = [];

async function call(name, method, path, body, expect) {
  const t0 = Date.now();
  let status = 0;
  let note = '';
  try {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch(BASE + path, opts);
    status = res.status;
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    note = String(j?.error || j?.data?.reason || '').slice(0, 36);
    const ms = Date.now() - t0;
    const pass = expect ? expect(status, j) : (res.ok && j && j.ok !== false);
    results.push({ name, method, path, status, ms, pass, note });
  } catch (e) {
    results.push({ name, method, path, status: 0, ms: Date.now() - t0, pass: false, note: e.message.slice(0, 36) });
  }
}

console.log('══════════ 接口自测（真实清单）══════════\n');

// ── 只读类：应该全部 200 ──
await call('健康检查', 'GET', '/api/health');
await call('全局状态', 'GET', '/api/state');
await call('BOSS 状态', 'GET', '/api/boss/status');
await call('引擎状态', 'GET', '/api/browser/status');

// ── 危险接口：应该 410 ──
await call('CDP 截图', 'POST', '/api/shot/take', { hrKey: 'x', rect: {} }, (s) => s === 410);
await call('CDP 点击', 'POST', '/api/click', { x: 1, y: 1 }, (s) => s === 410);
await call('CDP 滚轮', 'POST', '/api/wheel', { deltaY: 100 }, (s) => s === 410);

// ── 扩展接口：应该返回空任务而不是报错 ──
await call('扩展轮询', 'GET', '/api/extension/poll', undefined, (s, j) => s === 200 && Array.isArray(j?.data?.tasks));
await call('扩展上报', 'POST', '/api/extension/report', { type: 'page', pageInfo: { url: 'x' } }, (s) => s === 200);

// ── 截图读取：不存在的应该 404 ──
await call('截图读取(不存在)', 'GET', '/api/shots/not-exist-xxx.jpg', undefined, (s) => s === 404);

// ── 写类：用安全参数，不破坏数据 ──
const st = await fetch(BASE + '/api/state').then((r) => r.json()).catch(() => null);
const job = st?.data?.jobs?.[0];
if (job) {
  await call('切岗位(切回自己)', 'POST', '/api/jobs/' + job.id + '/activate', {}, (s) => s === 200);
}

// ── 节奏控制 ──
await call('暂停采集', 'POST', '/api/collect/pause', { paused: false }, (s) => s === 200);

console.log('接口'.padEnd(20) + '方法'.padEnd(7) + '结果'.padEnd(12) + '耗时'.padEnd(9) + '备注');
console.log('─'.repeat(88));
for (const r of results) {
  const icon = r.pass ? '✅' : '❌';
  const label = r.status === 410 ? '410 已拦' : String(r.status);
  console.log(
    (r.name || '').padEnd(18) +
    (r.method || '').padEnd(7) +
    (icon + ' ' + label).padEnd(12) +
    (r.ms + 'ms').padEnd(9) +
    (r.note ? String(r.note).slice(0, 34) : '')
  );
}

const fail = results.filter((r) => !r.pass);
console.log('\n══════════ 汇总 ══════════');
console.log(`  总数: ${results.length}   通过: ${results.length - fail.length}   失败: ${fail.length}`);
if (fail.length) {
  console.log('\n  ❌ 失败项:');
  for (const f of fail) console.log(`     ${f.name}  ${f.method} ${f.path}  → ${f.status}  ${f.note}`);
} else {
  console.log('  ✅ 全部通过');
}

// ── 数据完整性检查 ──
console.log('\n══════════ 数据检查 ══════════');
if (st?.data) {
  const d = st.data;
  console.log(`  候选人:     ${d.totalCandidates}`);
  console.log(`  岗位:       ${d.jobs?.length || 0}`);
  console.log(`  队列:       ${d.queue?.length || 0}`);
  console.log(`  今日已打:   ${d.rhythm?.sentToday}/${d.rhythm?.dailyLimit}`);
  console.log(`  节奏可发:   ${d.rhythm?.canSend}`);
  console.log(`  熔断:       ${d.rhythm?.breaker?.open ? '开启' : '关闭'}`);
  console.log(`  有截图的人: ${(d.candidates || []).filter((c) => c.shot).length} / ${(d.candidates || []).length}（只算返回的前800）`);
}
