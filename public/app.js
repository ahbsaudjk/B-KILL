/* 工作经历可能是字符串，也可能是 { text, months } 对象 —— 统一取出文本 */
function workText(w) {
  if (!w) return '';
  return typeof w === 'string' ? w : String(w.text || '');
}
/* =====================================================================
 * 招聘雷达 · 前端应用
 * 纯原生 JS，无构建步骤 —— 保证十年后还能跑
 * ===================================================================== */
const S = {
  data: null,
  view: 'desk',
  filter: 'all',
  q: '',
  selected: new Set(),
  jobDraft: null,
  editingJobId: '',
  sse: null,
  retry: 0,
  lastRender: 0,
  // 筛选台
  screenVerdict: 'pass',
  screenQ: '',
  screenSelected: new Set(),
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function fmtSalary(min, max) {
  const k = (n) => (n == null ? '' : n >= 1000 ? `${Math.round(n / 100) / 10}K` : `${n}`);
  if (min != null && max != null && min !== max) return `${k(min)}-${k(max)}`;
  if (min != null) return `${k(min)}起`;
  return '面议';
}

/* ---------------------------------- API --------------------------------- */
async function api(path, opts = {}) {
  const ctrl = new AbortController();
  // 默认 60 秒。采集这类慢接口可以传 opts.timeoutMs 覆盖。
  const timer = setTimeout(() => ctrl.abort(), Number(opts.timeoutMs) || 60000);
  try {
    const res = await fetch(path, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const text = await res.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`服务返回异常（${res.status}）`); }
    if (!j.ok) throw new Error(j.error || '请求失败');
    return j.data;
  } finally {
    clearTimeout(timer);
  }
}

function toast(msg, kind = '') {
  const wrap = $('#toast-wrap');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateX(18px)';
    setTimeout(() => el.remove(), 320);
  }, 3200);
}

/**
 * 弹窗。
 *
 * actions 不传就是默认的「取消 / 确定」两个按钮；
 * 传了就按数组渲染多个按钮，每个可以有自己的处理函数（点完自动关窗）。
 * 例：actions: [{ text:'一键切换', kind:'primary', onClick }, { text:'仍然采集', kind:'ghost', onClick }]
 */
function modal({ title, body, confirmText = '确定', onConfirm, actions = null }) {
  const wrap = $('#modal-wrap');
  const foot = Array.isArray(actions) && actions.length
    ? actions.map((a, i) => `<button class="btn ${a.kind || 'ghost'} mini" data-act="${i}">${esc(a.text)}</button>`).join('')
    : `<button class="btn ghost mini" data-close>取消</button><button class="btn primary mini" data-ok>${esc(confirmText)}</button>`;

  wrap.innerHTML = `
    <div class="modal">
      <div class="modal-head">${esc(title)}</div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot">${foot}</div>
    </div>`;
  wrap.classList.add('on');

  const close = () => {
    wrap.classList.remove('on');
    wrap.innerHTML = '';
    wrap.onclick = null;
  };

  // ⚠️ 之前这里写的是 `$('[data-close]', wrap).onclick = close;`
  // 在「自定义按钮」模式下根本不存在 [data-close] 元素 → 取到 null → 赋值抛错，
  // 结果后面绑定按钮的那一整段代码根本没执行，三个按钮全成了死的。
  // 现在统一用事件委托：一个监听器管所有按钮，不再依赖元素是否存在。
  wrap.onclick = async (e) => {
    const btn = e.target.closest('button');

    if (!btn) {
      if (e.target === wrap) close();   // 点遮罩关闭
      return;
    }

    // 取消
    if (btn.hasAttribute('data-close')) { close(); return; }

    // 默认「确定」
    if (btn.hasAttribute('data-ok')) {
      try { await onConfirm?.(); close(); }
      catch (err) { toast(err.message || String(err), 'err'); }
      return;
    }

    // 自定义动作
    const idx = btn.getAttribute('data-act');
    if (idx == null) return;
    const a = actions && actions[Number(idx)];
    if (!a) return;
    if (!a.onClick) { close(); return; }

    // 立刻给反馈：不然点完像没反应
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '处理中…';
    let done = false;

    try {
      await a.onClick();
      done = true;
    } catch (err) {
      toast(err.message || String(err), 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }

    // 成功才关闭；失败留在原地让用户重试
    if (done) close();
  };
}

/* --------------------------------- 状态加载 -------------------------------- */
async function load({ silent = true } = {}) {
  try {
    const data = await api('/api/state');
    S.data = data;
    S.retry = 0;
    S.lastLoadAt = Date.now();   // 兜底轮询靠它判断「刚拿到数据，别重复拉」
    renderAll();
  } catch (e) {
    S.retry++;
    if (!silent) toast(`加载失败：${e.message}`, 'err');
    if (S.retry < 3) setTimeout(() => load({ silent: true }), 1200 * S.retry);
  }
}

function connectSSE() {
  if (S.sse) S.sse.close();
  const es = new EventSource('/api/events');
  S.sse = es;
  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => load({ silent: true }), 260);
  };
  es.addEventListener('change', schedule);
  es.addEventListener('rhythm', schedule);
  es.addEventListener('collect', schedule);
  es.addEventListener('screen', schedule);
  es.addEventListener('resume', schedule);
  es.onerror = () => {
    // EventSource 自带重连；这里只做兜底轮询
    setTimeout(() => { if (es.readyState === 2) connectSSE(); }, 3000);
  };
}

/* --------------------------------- 渲染入口 -------------------------------- */
function renderAll() {
  renderJobSelect();
  renderJobEditSelect();
  renderCollectStatus();
  renderConn();
  if (S.view === 'desk') renderDesk();
  if (S.view === 'queue') renderQueue();
  if (S.view === 'screen') renderScreen();
  if (S.view === 'resume') renderResumeQueue();
  if (S.view === 'settings') renderSettings();
  if (S.view === 'manual') renderManual();
  if (S.view === 'job' && !S.jobDraft) renderJob();
  // 导航上的「打招呼队列」项已经删了，这里要判空，
  // 不然 null.textContent 抛错会把后面所有的渲染都中断掉。
  const qc = $('#nav-queue-count');
  if (qc) qc.textContent = String(pendingCount());
  const rc = $('#nav-resume-count');
  if (rc) rc.textContent = String((S.data?.resumeQueue || []).filter((q) => q.state === 'pending').length);
}

/**
 * 顶部采集状态条（原来这里是「沟通中 08:30-20:30」）。
 * 直接读 /api/state 的 collect.progress，采集时每采到人就会刷新一次。
 */
function renderCollectStatus() {
  const c = S.data?.collect || {};
  const p = c.progress || {};
  const chip = $('#cs-chip');
  const text = $('#cs-text');
  const btn = $('#btn-pause-collect');

  if (chip) {
    if (c.paused) {
      chip.textContent = '已暂停';
      chip.className = 'cs-chip paused';
    } else if (c.active) {
      chip.textContent = '采集中';
      chip.className = 'cs-chip running';
    } else if ((p.added || p.scanned) && c.note) {
      chip.textContent = '已结束';
      chip.className = 'cs-chip done';
    } else {
      chip.textContent = '待命';
      chip.className = 'cs-chip';
    }
  }

  if (text) {
    if (c.active) {
      text.textContent = `${c.jobName || ''} · 「${p.tab || '推荐'}」第 ${p.round || 0} 屏 · 已扫 ${p.scanned || 0} 张 · 新增 ${p.added || 0} · 符合 ${p.passed || 0} · 截图 ${p.shot || 0}`;
    } else {
      text.textContent = c.note || '还没开始采集';
    }
  }

  if (btn) {
    btn.textContent = c.paused ? '恢复采集' : '暂停采集';
    btn.classList.toggle('on', !!c.paused);
    btn.disabled = !c.active && !c.paused;
    btn.title = c.active ? '停手后当前这张读完就停，已采到的都保留' : '采集没在跑';
  }

  // 采集时提醒别最小化 BOSS 窗口（截图依赖窗口渲染）
  const hint = $('#collect-hint');
  if (hint) hint.style.display = (c.active && !c.paused) ? '' : 'none';
}

function pendingCount() {
  return (S.data?.queue || []).filter((q) => q.state === 'pending').length;
}

/** 顶部当前岗位下拉 */
function renderJobSelect() {
  const sel = $('#job-select');
  if (!sel) return;
  const jobs = S.data?.jobs || [];
  if (!jobs.length) {
    sel.innerHTML = '<option value="">（还没有岗位，去「岗位要求」新建）</option>';
    return;
  }
  const activeId = S.data.activeJobId || jobs[0].id;
  sel.innerHTML = jobs.map((j) => `<option value="${esc(j.id)}" ${j.id === activeId ? 'selected' : ''}>${esc(j.name)}</option>`).join('');
}

/** 岗位要求页里「选择要修改的岗位」下拉 */
function renderJobEditSelect() {
  const sel = $('#job-edit-select');
  if (!sel) return;
  const jobs = S.data?.jobs || [];
  const hint = $('#job-edit-hint');

  if (!jobs.length) {
    sel.innerHTML = '<option value="">（还没有保存过的岗位）</option>';
    if (hint) hint.textContent = '点右上角「新建岗位」，或在上面的框里粘贴岗位信息自动生成';
    return;
  }

  const activeId = S.data.activeJobId || jobs[0].id;
  sel.innerHTML = jobs.map((j) => {
    const city = (j.city || []).join('/') || '未设城市';
    const salary = j.salaryMax ? `≤${j.salaryMax}` : '不限薪';
    return `<option value="${esc(j.id)}" ${j.id === activeId ? 'selected' : ''}>${esc(j.name)} · ${esc(city)} · ${salary}</option>`;
  }).join('');

  if (hint) {
    const j = jobs.find((x) => x.id === activeId);
    hint.textContent = j ? `正在编辑：${j.name}（改完点「保存」才生效）` : '选一个岗位载入到下面';
  }
}

function renderRhythmStrip() {
  // 顶部那条 rhythm-strip 已经移除（换成了采集状态条），这里只更新还能用到的元素
  const r = S.data?.rhythm;
  if (!r) return;
  if ($('#r-window')) $('#r-window').textContent = r.inWindow ? `沟通中 ${r.windowText}` : `休息时段 ${r.windowText}`;
  if ($('#r-used')) $('#r-used').textContent = String(r.sentToday);
  if ($('#r-limit')) $('#r-limit').textContent = String(r.dailyLimit);
  if ($('#r-fill')) $('#r-fill').style.width = `${Math.min(100, (r.sentToday / Math.max(1, r.dailyLimit)) * 100)}%`;
}

/* 冷却倒计时：关掉浏览器后要等名额回收才能再启动（实测约 17 秒） */
let cooldownTimer = null;

function renderCooldown(st) {
  const box = $('#browser-cooldown');
  const secEl = $('#cooldown-sec');
  const btn = $('#btn-start-browser');
  if (!box) return;

  const stop = () => {
    box.style.display = 'none';
    if (cooldownTimer) { clearInterval(cooldownTimer); cooldownTimer = null; }
  };

  // 已经在跑、或者从没关过，就不用倒计时
  if (st.engineRunning || !st.lastCloseAt) { stop(); return; }

  const total = Number(st.seatCooldownSec) || 20;

  const tick = () => {
    const left = Math.max(0, total - Math.round((Date.now() - st.lastCloseAt) / 1000));
    if (left <= 0) {
      stop();
      if (btn && !st.engineRunning) {
        btn.disabled = false;
        btn.textContent = '打开专用浏览器';
      }
      return;
    }
    box.style.display = '';
    if (secEl) secEl.textContent = String(left);
    // 冷却期内按钮上直接显示还要等多久，避免用户反复点
    if (btn && !st.engineRunning) {
      btn.disabled = true;
      btn.textContent = `等待 ${left} 秒`;
    }
  };

  tick();
  if (cooldownTimer) clearInterval(cooldownTimer);
  cooldownTimer = setInterval(tick, 500);
}

/* ── 浏览器连接三态 ──
 *   浏览器未连接 / 浏览器正在连接 / 浏览器已连接
 *   启动过程（授权校验、等会话名额）都算「正在连接」，副标题提示用户耐心等待。
 *   原来左下角那张「名额状态」卡片已按需求删掉，名额信息只出现在启动提示里。
 */
function browserConnState() {
  const st = bossStatus || {};
  if (st.engineRunning) return 'online';
  if (S.browserStarting || st.starting || st.engineStarting) return 'connecting';
  return 'offline';
}

function renderConn() {
  const st = bossStatus || {};
  const online = !!st.engineRunning;
  const conn = browserConnState();   // offline / connecting / online
  const card = $('#conn-card');
  if (!card) return;

  card.classList.toggle('online', online);
  card.classList.toggle('connecting', conn === 'connecting');

  const t = $('#conn-text');
  const sub = $('#conn-sub');

  if (t) {
    t.textContent = conn === 'online'
      ? '浏览器已连接'
      : conn === 'connecting'
        ? '浏览器正在连接'
        : '浏览器未连接';
  }

  if (sub) {
    if (conn === 'online') {
      sub.textContent = st.jobMatch
        ? `岗位已对齐：${st.bossJobName || ''}`
        : '点下面的按钮打开专用 BOSS 浏览器';
    } else if (conn === 'connecting') {
      // 名额还没释放 / 授权校验中：引擎会把进度写进 lastError，直接透给用户
      const hint = String(S.connectHint || '').replace(/\s+/g, ' ').trim();
      sub.textContent = hint
        ? `启动中，请耐心等待（${hint.slice(0, 40)}）`
        : '启动中，请耐心等待';
    } else {
      sub.textContent = '点下面的按钮打开专用 BOSS 浏览器';
    }
  }

  // 侧边栏按钮：没启动 → 打开专用浏览器；已在跑 → 也用它把 BOSS 窗口叫到前面
  const btn = $('#btn-start-browser');
  if (btn) {
    btn.dataset.mode = online ? 'focus' : 'start';
    btn.textContent = conn === 'connecting' ? '连接中…' : '打开专用浏览器';
    btn.disabled = conn === 'connecting';
  }

  renderCooldown(st);

  const dot = $('#nav-screen-dot');
  if (dot) dot.classList.toggle('ok', online);
}

/* --------------------------------- 工作台 --------------------------------- */
const FILTERS = {
  // 「符合条件」= 硬性条件一条都没踩（原来的「优先沟通」和「可以考虑」合并）
  all: () => true,
  ok: (c) => !(c.hardFail?.length),
  // A / B / hard 是旧版本的值，保留兼容，避免浏览器里存的旧状态让列表变空
  A: (c) => !(c.hardFail?.length),
  B: (c) => !(c.hardFail?.length),
  hard: (c) => (c.hardFail?.length || 0) > 0,
  greeted: (c) => c.status === 'greeted',
  rejected: (c) => c.status === 'rejected',
};

function visibleCandidates() {
  const list = S.data?.candidates || [];
  const q = S.q.trim().toLowerCase();
  // 采集进行中：新采的排最前面。
  // 不这么排的话，刚进来的人会被高分老数据压到列表底部，看着就像"采集了但界面没动"。
  const collecting = !!S.data?.collect?.active;

  // 采集台现在只做一件事：显示「打招呼列表」。
  // 原来的「全部 / 符合条件 / 已打招呼 / 已淘汰」四个筛子已经删了 ——
  // 反正不符合的人根本不会入库，筛不筛都一样。
  return list
    .filter((c) => !q || [c.name, c.expectJob, c.expectCity, c.eduLabel, (c.advantageTags || []).join(' ')].join(' ').toLowerCase().includes(q))
    .sort((a, b) => {
      if (collecting) {
        const t = (b.collectedAt || 0) - (a.collectedAt || 0);
        if (t) return t;
      }
      return (b.score || 0) - (a.score || 0);
    });
}

function renderDesk() {
  const c = S.data?.candidates || [];
  const rhythm = S.data?.rhythm || {};

  // 只留一个卡：今日任务（目标条数可直接改，进度条实时走）
  const kpi = $('#greet-kpi');
  if (kpi) {
    const sent = rhythm.sentToday ?? 0;
    const goal = rhythm.dailyLimit ?? 30;
    const pct = Math.min(100, (sent / Math.max(1, goal)) * 100);

    let foot = '今天想打多少条，直接在上面改';
    if (rhythm.paused) foot = '已暂停 —— 点上面「暂停」恢复';
    else if (!rhythm.canSend && rhythm.blockReason) foot = rhythm.blockReason;

    // 结构只建一次。之后只改数字和进度条宽度 ——
    // 每次都重建 innerHTML 的话，正打字的目标条数会被 8 秒轮询冲掉。
    if (!$('#goal-sent')) {
      kpi.innerHTML = `
        <div class="kpi amber">
          <div class="kpi-label">今日任务</div>
          <div class="kpi-value" style="display:flex;align-items:baseline;gap:6px">
            <span id="goal-sent">0</span>
            <small>/</small>
            <input class="goal-input" id="goal-input" type="number" min="1" max="500" value="${goal}" />
            <small>条</small>
          </div>
          <div class="kpi-progress"><i id="goal-bar" style="width:0%"></i></div>
          <div class="kpi-foot" id="goal-foot"></div>
        </div>`;

      const gi = $('#goal-input');
      if (gi) {
        const save = async () => {
          const n = Math.max(1, Math.min(500, Number(gi.value) || 1));
          gi.value = String(n);
          try {
            await api('/api/settings', { method: 'POST', body: JSON.stringify({ dailyLimit: n }) });
            toast(`今日任务改为 ${n} 条`);
            await load();
          } catch (e) { toast(e.message, 'err'); }
        };
        gi.onchange = save;
        gi.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); gi.blur(); } };
      }
    }

    // 局部刷新：数字 + 进度条 + 副标题
    const sentEl = $('#goal-sent');
    const barEl = $('#goal-bar');
    const footEl = $('#goal-foot');
    const gi2 = $('#goal-input');
    if (sentEl) sentEl.textContent = String(sent);
    if (barEl) barEl.style.width = pct + '%';
    if (footEl) footEl.textContent = foot;
    // 用户正在输入时不要打断它
    if (gi2 && document.activeElement !== gi2 && gi2.value !== String(goal)) {
      gi2.value = String(goal);
    }
  }

  const list = visibleCandidates();
  const box = $('#card-list');
  if (!list.length) {
    const st = bossStatus || {};
    const busy = !!S.data?.collect?.active || !!S.data?.collect?.paused;
    const jobName = st.jobName || S.data?.jobName || '工作台当前岗位';
    box.innerHTML = `
      <div class="empty">
        <h3>还没有打招呼记录</h3>
        <p>
          ① 先在左下角点「启动浏览器」，用手机扫码登录 BOSS（连上后左下角会显示「浏览器已连接」）<br/>
          ② 点下面这个按钮：自动切到「推荐牛人」页、把 BOSS 岗位对成「<b>${esc(jobName)}</b>」<br/>
          ③ 采集时每读到一个人就当场判断，<b>符合岗位要求的直接打招呼</b>，并实时出现在下面
        </p>
        <button class="btn primary" id="btn-empty-start">${busy ? '正在采集…' : '开始采集并打招呼'}</button>
      </div>`;
    const b = $('#btn-empty-start');
    if (b) {
      b.disabled = busy;
      b.onclick = () => triggerCollect({ autoFix: true });
    }
    updateBulkButtons();
    return;
  }
  box.innerHTML = list.map(candCard).join('');
  updateBulkButtons();
}

function candCard(c) {
  const hard = (c.hardFail?.length || 0) > 0;
  const g = hard ? 'C' : c.grade || 'C';
  const sel = S.selected.has(c.id);
  const inQueue = (S.data?.queue || []).some((q) => q.candidateId === c.id && ['pending', 'sending'].includes(q.state));
  const chips = [
    ...(c.reasons || []).slice(0, 2).map((r) => `<span class="chip good">✓ ${esc(r)}</span>`),
    ...(c.risks || []).slice(0, 2).map((r) => `<span class="chip warn">! ${esc(r)}</span>`),
    ...(c.hardFail || []).slice(0, 2).map((r) => `<span class="chip bad">× ${esc(r)}</span>`),
  ].join('');
  const tags = (c.advantageTags || []).slice(0, 4).map((t) => `<span class="chip">${esc(t)}</span>`).join('');
  const lastWork = (c.workHistory || []).map(workText).filter(Boolean)[0];
  const shot = c.shot
    ? `<img class="cand-shot" src="${esc(c.shot)}?t=${c.collectedAt || 0}" alt="卡片截图" data-view-shot="${esc(c.shot)}" loading="lazy"/>`
    : `<div class="shot-empty">未截到图<br/>下次采集自动补</div>`;

  // 直接打招呼：加进队列，由引擎按节奏点 BOSS 上的「打招呼」
  const greetBtn = c.status === 'greeted'
    ? `<button class="btn mini" disabled>已打招呼</button>`
    : inQueue
      ? `<button class="btn mini" disabled>已在队列</button>`
      : `<button class="btn mini primary" data-act="greet" data-id="${c.id}">打招呼</button>`;

  return `
  <article class="cand with-shot g${g} ${hard ? 'hard' : ''} ${c.status === 'rejected' ? 'rejected' : ''} ${sel ? 'selected' : ''}" data-id="${c.id}">
    <label class="pick">
      <input type="checkbox" data-check="${c.id}" ${sel ? 'checked' : ''}/>
    </label>
    ${shot}
    <div class="cand-main">
      <div class="cand-title">
        <h3>${esc(c.name || '未留姓名')}</h3>
        <span class="cand-meta">${[c.age ? c.age + '岁' : '', c.eduLabel, c.expYears != null ? c.expYears + '年经验' : ''].filter(Boolean).join(' · ') || '信息不全'}</span>
        <span class="badge ${g}">${esc(c.tag || '')}</span>
        ${c.contacted ? '<span class="badge chat">已沟通</span>' : ''}
        ${c.status === 'greeted' ? '<span class="badge grey">已打招呼</span>' : ''}
        ${c.status === 'rejected' ? '<span class="badge grey">已淘汰</span>' : ''}
      </div>
      <div class="cand-sub">
        <span>期望 <em>${esc(c.expectJob || '未填')}</em></span>
        <span><em>${fmtSalary(c.expectSalaryMin, c.expectSalaryMax)}</em></span>
        <span>${esc(c.expectCity || '地点未填')}</span>
        <span class="muted">${esc(c.activeText || '')}</span>
      </div>
      ${chips || tags ? `<div class="chips">${chips}${chips ? '' : tags}</div>` : ''}
      ${lastWork ? `<div class="cand-work">最近：<b>${esc(lastWork.slice(0, 46))}</b></div>` : ''}
    </div>
    <div class="cand-actions">
      ${greetStateBadge(c)}
    </div>
  </article>`;
}

/**
 * 卡片右侧的打招呼状态（原来这里是「打招呼 / 淘汰」两个按钮）
 *   已打招呼 → 打招呼成功
 *   有错误   → 打招呼失败（hover 看原因）
 *   其他     → 等待中
 */
function greetStateBadge(c) {
  if (c.status === 'greeted') {
    return `<span class="greet-state ok"${c.greetNote ? ` title="${esc(c.greetNote)}"` : ''}>打招呼成功</span>`;
  }
  if (c.greetError) {
    const why = esc(String(c.greetError).slice(0, 80));
    return `<span class="greet-state bad" title="${why}">打招呼失败</span>`;
  }
  if (c.greetSkip) {
    // 被跳过 ≠ 等待中。最常见原因是「卡片上没有打招呼按钮」，
    // 而那往往代表这个人早就打过招呼了（按钮已变成「继续沟通」）。
    // 显示成「等待中」会让人以为还没处理，所以单独标出来。
    const why = esc(String(c.greetSkip).slice(0, 80));
    return `<span class="greet-state skip" title="${why}">已跳过</span>`;
  }
  return `<span class="greet-state wait">等待中</span>`;
}

function updateBulkButtons() {
  const n = S.selected.size;
  const b = $('#btn-bulk-clear');
  if (b) { b.disabled = n === 0; b.textContent = n ? `批量清除 (${n})` : '批量清除'; }
}

/* --------------------------------- 岗位表单 -------------------------------- */
function emptyJob() {
  return {
    id: '', name: '', jd: '', city: [], salaryMin: 5500, salaryMax: 7500,
    ageMin: 18, ageMax: 45, eduMin: '初中', expMin: 0, expMax: 20, gapMax: 0, minTenure: 0, wantStatus: '', wantGender: '',
    mustTags: [], plusTags: [], excludeTags: [], excludeCompanies: [], welfare: '', shift: '',
    hardFilter: {
      age: true, edu: false, salary: false, city: true, exclude: true, must: false,
      expectJob: false, exp: false, contacted: false, recentJob: false,
      gap: false, stable: false, status: false, gender: false, company: false,
    },    weights: { skill: 30, exp: 20, salary: 15, stability: 15, active: 10, location: 10 },
  };
}

function currentJob() {
  const jobs = S.data?.jobs || [];
  return jobs.find((j) => j.id === (S.data?.activeJobId || '')) || jobs[0] || null;
}

function renderJob() {
  const job = currentJob() || emptyJob();
  S.jobDraft = JSON.parse(JSON.stringify(job));
  S.editingJobId = job.id || '';
  paintJobForm();
}

function paintJobForm() {
  const j = S.jobDraft;
  const eduOpts = ['', '小学', '初中', '高中', '中专', '中技', '高中/中专', '大专', '本科'];
  const eduList = ['初中', '高中', '中专', '中技', '大专', '本科'];
  const w = j.weights || {};
  const hf = j.hardFilter || {};

  $('#job-form').innerHTML = `
    <div class="section-title">核心条件（决定要不要这个人）</div>
    <div class="form-grid">
      <div class="field wide">
        <label>岗位名称</label>
        <input class="input" id="f-name" value="${esc(j.name)}" placeholder="例如：普工/操作工（潍坊·两班倒）"/>
      </div>
      <div class="field wide">
        <label>必备条件 <span class="hint">命中任一即可；勾上「必备条件必须满足」就变成硬性淘汰</span></label>
        <textarea class="ta" id="f-must" placeholder="生产, 质量管理, SQE">${esc((j.mustTags || []).join('，'))}</textarea>
      </div>
      <div class="field">
        <label>年龄范围（岁）</label>
        <div class="form-row">
          <input class="input" id="f-age-min" type="number" value="${j.ageMin || ''}" placeholder="18"/>
          <span class="sep">—</span>
          <input class="input" id="f-age-max" type="number" value="${j.ageMax || ''}" placeholder="45"/>
        </div>
      </div>
      <div class="field">
        <label>性别要求</label>
        <select class="input" id="f-want-gender">
          <option value="" ${!j.wantGender ? 'selected' : ''}>不限</option>
          <option value="男" ${j.wantGender === '男' ? 'selected' : ''}>只要男</option>
          <option value="女" ${j.wantGender === '女' ? 'selected' : ''}>只要女</option>
        </select>
      </div>
      <div class="field">
        <label>期望工作地点 <span class="hint">多个用逗号分隔，命中任一即可</span></label>
        <input class="input" id="f-city" value="${esc((j.city || []).join(','))}" placeholder="潍坊,青岛"/>
      </div>
    </div>

    <div class="section-title">次要条件（影响排序与进一步收窄）</div>
    <div class="form-grid">
      <div class="field">
        <label>最低学历</label>
        <select class="select" id="f-edu">
          <option value="">不限</option>
          ${eduList.map((e) => `<option value="${e}" ${j.eduMin === e ? 'selected' : ''}>${e}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>经验要求下限（年）</label>
        <input class="input" id="f-exp-min" type="number" value="${j.expMin ?? 0}" placeholder="0"/>
      </div>
      <div class="field">
        <label>薪资上限（K/月）</label>
        <input class="input" id="f-sal-max" type="number" step="0.5" value="${j.salaryMax ? j.salaryMax / 1000 : ''}" placeholder="7.5"/>
      </div>
      <div class="field">
        <label>在职状态</label>
        <select class="input" id="f-want-status">
          <option value="" ${!j.wantStatus ? 'selected' : ''}>不限</option>
          <option value="off" ${j.wantStatus === 'off' ? 'selected' : ''}>只要离职（随时到岗）</option>
          <option value="on" ${j.wantStatus === 'on' ? 'selected' : ''}>只要在职</option>
        </select>
      </div>
      <div class="field wide">
        <label>期望职位匹配 <span class="hint">只看候选人「期望」那一栏的职位名，不扫简历全文</span></label>
        <input class="input" id="f-expect-job-tags" value="${esc((j.expectJobTags || []).join('，'))}" placeholder="生产组长，车间主任，拉长"/>
      </div>
    </div>

    <div class="section-title">稳定性与企业排除</div>
    <div class="form-grid">
      <div class="field">
        <label>空窗期上限（月）</label>
        <input class="input" id="f-gap-max" type="number" value="${j.gapMax ?? 0}" placeholder="0 = 不限制"/>
      </div>
      <div class="field">
        <label>平均在职下限（月）</label>
        <input class="input" id="f-min-tenure" type="number" value="${j.minTenure ?? 0}" placeholder="0 = 不限制，建议 12"/>
      </div>
      <div class="field wide">
        <label>排除任职企业 <span class="hint">简历里出现过这些企业名就淘汰，多个用逗号分隔</span></label>
        <input class="input" id="f-exclude-companies" value="${esc((j.excludeCompanies || []).join('，'))}" placeholder="欣旺达, 比亚迪, 富士康"/>
      </div>
    </div>

    <div class="section-title">硬性条件开关 <span class="hint" style="text-transform:none;letter-spacing:0">打开后不满足直接判为"硬性不符"；按重要程度排列</span></div>
    <div class="form-grid" style="grid-template-columns:repeat(3,1fr)">
      ${[
        ['age', '年龄超范围即淘汰'],
        ['gender', '性别不符即淘汰'],
        ['must', '必备条件必须满足'],
        ['city', '期望城市不匹配即淘汰'],
        ['edu', '学历不达标即淘汰'],
        ['salary', '薪资超上限即淘汰'],
        ['exp', '经验不到下限即淘汰'],
        ['company', '曾在排除企业任职即淘汰'],
        ['contacted', '之前沟通过的直接淘汰'],
        ['status', '在职状态不符即淘汰'],
        ['gap', '空窗期超上限即淘汰'],
        ['stable', '平均在职太短即淘汰'],
        ['expectJob', '期望职位不匹配即淘汰'],
        ['recentJob', '最近一份工作要与岗位匹配'],
      ].map(([k, label]) => `
        <label class="switch"><input type="checkbox" data-hf="${k}" ${hf[k] ? 'checked' : ''}/><span class="track"></span>${label}</label>
      `).join('')}
    </div>

    <div style="margin-top:20px;display:flex;gap:9px;align-items:center">
      <button class="btn primary" id="btn-save-job2">保存</button>
      <button class="btn" id="btn-rescreen">二次筛选</button>
      ${j.id ? `<button class="btn ghost danger" id="btn-del-job">删除此岗位</button>` : ''}
      <span class="tagline">对话式调参：改完保存，右侧评分会立刻按新权重重排</span>
    </div>
  `;
  bindJobForm();
}

function bindJobForm() {
  const j = S.jobDraft;
  const bind = (sel, fn) => { const el = $(sel); if (el) el.addEventListener('input', fn); };
  bind('#f-name', (e) => { j.name = e.target.value; });
  bind('#f-city', (e) => { j.city = e.target.value.split(/[,，\s]+/).filter(Boolean); });  bind('#f-sal-max', (e) => { j.salaryMax = Math.round(Number(e.target.value || 0) * 1000); });
  bind('#f-age-min', (e) => { j.ageMin = Number(e.target.value || 0); });
  bind('#f-age-max', (e) => { j.ageMax = Number(e.target.value || 0); });
  bind('#f-edu', (e) => { j.eduMin = e.target.value; });
  bind('#f-exp-min', (e) => { j.expMin = Number(e.target.value || 0); });
  bind('#f-gap-max', (e) => { j.gapMax = Number(e.target.value || 0); });
  bind('#f-min-tenure', (e) => { j.minTenure = Number(e.target.value || 0); });
  const wsEl = document.getElementById('f-want-status');
  if (wsEl) wsEl.addEventListener('change', (e) => { j.wantStatus = e.target.value; });
  const wgEl = document.getElementById('f-want-gender');
  if (wgEl) wgEl.addEventListener('change', (e) => { j.wantGender = e.target.value; });
  bind('#f-must', (e) => { j.mustTags = splitList(e.target.value); });
  bind('#f-expect-job-tags', (e) => { j.expectJobTags = splitList(e.target.value); });
  bind('#f-exclude-companies', (e) => { j.excludeCompanies = splitList(e.target.value); });

  // 硬性条件开关：勾选状态直接写进 draft，保存时一起提交
  $$('[data-hf]').forEach((el) => {
    el.addEventListener('change', () => { j.hardFilter[el.dataset.hf] = el.checked; });
  });

  // 只保留「薪资上限」和「经验下限」，另一端固定为不限制；
  // 福利/班制/岗位描述不参与判定，保存时也一并清空（以前就是这么做的）
  j.salaryMin = 0;
  j.expMax = 0;
  j.welfare = '';
  j.jd = '';

  document.getElementById('btn-save-job2').onclick = saveJob;
  const rs = document.getElementById('btn-rescreen');
  if (rs) rs.onclick = () => rescreenJob(j.id);
  const del = $('#btn-del-job');
  if (del) del.onclick = () => confirmDeleteJob(j.id);
}

/** 二次筛选：按当前岗位的最新条件把所有简历重筛一遍 */
async function rescreenJob(jobId) {
  if (!jobId) return toast('先把岗位保存一下', 'warn');
  const j = S.jobDraft;
  if (!j) return toast('没有可筛选的岗位', 'warn');

  // 先把当前的改动存下来，否则筛的是旧条件
  try {
    await api('/api/jobs', { method: 'POST', body: JSON.stringify({ ...j, rescore: false }) });
  } catch (e) {
    return toast('保存条件失败：' + e.message, 'err');
  }

  try {
    toast('正在按最新条件重筛…');
    const r = await api(`/api/jobs/${jobId}/rescreen`, { method: 'POST', body: '{}' });

    const okBefore = r.before?.ok ?? 0;
    const okAfter = r.after?.ok ?? 0;
    const delta = okAfter - okBefore;
    const sign = delta > 0 ? '+' : '';
    const reasons = (r.topReasons || [])
      .map((x) => `${esc(x.reason)}（${x.count} 人）`)
      .join('　');

    modal({
      title: '二次筛选完成',
      body: `
        <p>按《<b>${esc(r.job)}</b>》的最新条件，重筛了 <b>${r.total}</b> 份简历。</p>
        <div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(148,163,184,.06);border:1px solid var(--line);line-height:2">
          <div>筛选前符合：<b>${okBefore}</b> 人</div>
          <div>筛选后符合：<b style="color:var(--green)">${okAfter}</b> 人　<span class="muted">（${sign}${delta}）</span></div>
          <div>被淘汰：<b style="color:var(--rose)">${r.after?.bad ?? 0}</b> 人</div>
        </div>
        ${reasons ? `<p class="muted" style="margin-top:12px;line-height:1.9"><b style="color:var(--text)">主要淘汰原因：</b><br/>${reasons}</p>` : ''}
      `,
      confirmText: '知道了',
      onConfirm: async () => {
        S.jobDraft = null;
        await load();
        renderJob();
      },
    });
  } catch (e) {
    toast('二次筛选失败：' + e.message, 'err');
  }
}

function splitList(v) {
  return String(v || '').split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean);
}

async function saveJob() {
  const j = S.jobDraft;
  if (!j.name?.trim()) return toast('先给岗位起个名字', 'warn');
  try {
    // 只保存配置，不重算 —— 重算交给「二次筛选」
    await api('/api/jobs', { method: 'POST', body: JSON.stringify({ ...j, rescore: false }) });
    toast('条件已保存。要让筛选生效，点「二次筛选」');
    await load();
    renderJob();
  } catch (e) { toast(e.message, 'err'); }
}

function confirmDeleteJob(id) {
  modal({
    title: '删除岗位',
    body: '<p>删除后该岗位的配置不会保留，候选人数据不受影响。确定删除？</p>',
    confirmText: '删除',
    onConfirm: async () => {
      await api(`/api/jobs/${id}`, { method: 'DELETE' });
      S.jobDraft = null;
      await load();
      renderJob();
      toast('已删除');
    },
  });
}

/* --------------------------------- 队列页 --------------------------------- */
/**
 * 打招呼记录（原来是独立的「打招呼队列」页，已合并到采集台底部）
 *
 * 现在打招呼是采集时当场完成的，这里只负责把记录列出来。
 * 原来的 hero / 暂停 / 恢复发送那些控件都删了，所以这里只碰 #queue-list。
 */
function renderQueue() {
  const q = S.data?.queue || [];
  const list = $('#queue-list');
  if (!list) return;

  if (!q.length) {
    list.innerHTML = `<div class="empty"><h3>还没有打招呼记录</h3>
      <p>开始采集后，符合岗位要求的人会被当场打招呼，记录会出现在这里</p></div>`;
    return;
  }

  const rows = [...q].reverse().slice(0, 200).map((x) => `
    <tr>
      <td>${esc(x.name || '—')}</td>
      <td class="muted">${esc(x.jobTitle || '')}</td>
      <td><span class="state ${x.state}">${({ pending: '排队中', sending: '发送中', sent: '已打招呼', failed: '失败', skipped: '已跳过' })[x.state] || x.state}</span></td>
      <td class="muted">${fmtTime(x.sentAt || x.createdAt)}</td>
      <td class="muted" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.error || '')}</td>
      <td>${x.state === 'failed' ? `<button class="btn mini ghost" data-qact="retry" data-qid="${x.id}">重试</button>` : ''}</td>
    </tr>`).join('');

  list.innerHTML = `
    <table class="qtable">
      <thead><tr><th>候选人</th><th>应聘岗位</th><th>状态</th><th>时间</th><th>备注</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

/* --------------------------------- 设置页 --------------------------------- */
/* ============================ 风控节奏（独立页面） ============================ */
/** 把风控节奏页里所有 data-s 输入收起来提交 */
async function saveRhythmFields() {
  const patch = {};
  $$('#view-rhythm [data-s]').forEach((el) => {
    const k = el.dataset.s;
    if (!k) return;
    if (el.type === 'checkbox') patch[k] = el.checked;
    else if (el.type === 'number') patch[k] = Number(el.value);
    else patch[k] = el.value;
  });

  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(patch) });
    toast('节奏参数已保存');
    await load();
  } catch (e) {
    toast(e.message, 'err');
  }
}

function renderSettings() {
  const s = S.data?.settings || {};
  const row = (label, desc, inner) => `
    <div class="set-row">
      <div class="lbl">${label}${desc ? `<small>${desc}</small>` : ''}</div>
      <div>${inner}</div>
    </div>`;

  $('#settings-data').innerHTML = `<div class="set-body">
    ${row('候选人总数', '', `<div class="num-mark" style="text-align:right;font-size:14px">${S.data?.totalCandidates ?? S.data?.candidates?.length ?? 0} 人</div>`)}
    ${row('当前加载', '界面一次最多展示 800 条，可导出全量', `<div class="num-mark" style="text-align:right;font-size:14px">${S.data?.candidates?.length ?? 0} 条</div>`)}
    ${row('队列记录', '', `<div class="num-mark" style="text-align:right;font-size:14px">${S.data?.queue?.length ?? 0} 条</div>`)}
    ${row('数据库版本', '每次改动 +1，用于校验写入', `<div class="num-mark" style="text-align:right;font-size:14px">v${S.data?.server?.dbVersion ?? 0}</div>`)}
    ${row('服务运行时长', '', `<div style="text-align:right;font-size:13px">${Math.floor((S.data?.server?.uptimeSec ?? 0) / 60)} 分钟</div>`)}
    <div style="margin-top:14px;display:flex;gap:9px;flex-wrap:wrap">
      <button class="btn mini" id="btn-backup">立即备份数据</button>
      <button class="btn mini ghost" id="btn-export2">导出候选人 Excel</button>
      <button class="btn mini ghost danger" id="btn-wipe">清空所有数据</button>
    </div>
    <div class="tip" style="margin-top:14px"><b>长期使用建议：</b>每周点一次「立即备份」，数据在 <code>data/backups</code> 里留 10 份；电脑重启后用「启动雷达.bat」重新拉起服务，数据不会丢。</div>
  </div>`;

  $('#log-list').innerHTML = (S.data?.logs || []).slice().reverse().slice(0, 80).map((l) => `
    <div class="log-row k-${esc(l.kind)}">
      <span class="t">${fmtTime(l.t)}</span>
      <span class="k">${esc(l.kind)}</span>
      <span>${esc(l.message)}</span>
    </div>`).join('') || '<div class="empty" style="padding:24px">暂无日志</div>';


  $('#btn-backup').onclick = async () => {
    try { const d = await api('/api/backup', { method: 'POST', body: '{}' }); toast(`已备份：${d.file}`); await load(); }
    catch (e) { toast(e.message, 'err'); }
  };
  $('#btn-export2').onclick = () => { window.location.href = '/api/export.csv'; };

  $('#btn-wipe').onclick = () => modal({
    title: '清空所有数据',
    body: '<p>会删除全部候选人、队列和日志，<b>不可恢复</b>。岗位配置会保留。</p><p class="muted">建议先点一次「立即备份」。</p>',
    confirmText: '确认清空',
    onConfirm: async () => {
      await api('/api/demo/clear', { method: 'POST', body: '{}' });
      toast('已清空');
      await load();
      renderSettings();
    },
  });
}

/* --------------------------------- 使用手册 -------------------------------- */
/**
 * 使用手册：纯静态内容，不依赖后端数据。
 * 位置在左侧导航「运行数据」下面。
 */
function renderManual() {
  const box = $('#manual-body');
  if (!box) return;

  const steps = [
    ['① 打开专用浏览器', '左下角点「打开专用浏览器」。第一次要等 10~60 秒（要过授权校验、等云端名额）。等不住先看状态卡：变「浏览器已连接」就好了。'],
    ['② 手机扫码登录 BOSS', '在专用浏览器里登录，登录后进「推荐牛人」页。扩展不用装，界面也不用配置。'],
    ['③ 建/选岗位', '「岗位要求」页把 BOSS 上的岗位描述整段粘进最上面的框，点「智能识别并填写」，再核对下面几栏。带 ● 的顺序就是重要程度：核心条件 > 次要条件 > 稳定性。'],
    ['④ 开始采集', '回「采集台」点「开始采集并打招呼」。会先校验 BOSS 上的岗位对不对得上：一致就开跑，不一致会弹窗让你一键切换。'],
    ['⑤ 采集时看什么', '每读到一个人当场判断：符合的立刻打招呼（按节奏排队），不符合的直接跳过、不入库。截图和分数实时出来。'],
    ['⑥ 筛选台复筛', '消息页里对方回你话的人，在「筛选台」点「开始筛选」，会逐个打开会话、读信息、判合不合要求，并截信息区图。'],
    ['⑦ 请求简历', '在「筛选台」勾选「符合要求」的人 → 「批量请求简历」→ 到「请求简历队列」页点「开始队列」，它会自动切消息页、发一句话、点求简历。'],
    ['⑧ 复核简历', '对方发来简历后，回「筛选台」看那一批人，确认后再约面。'],
  ];

  const notes = [
    ['尽量别关浏览器窗口', '关了之后云端名额要回收，再打开可能要等几十秒到几分钟。一天只开一次最省事。'],
    ['别最小化 BOSS 窗口', '截图是从渲染结果里裁的，最小化会拍不到卡片。切到别的软件没关系，别最小化。'],
    ['采集/筛选时别刷新 BOSS 页面', '刷新会把列表滚回顶部，正在跑的那一轮会漏人；工具靠页面上的 DOM 定位，翻不到就会跳过。'],
    ['暂停 ≠ 关窗口', '「暂停采集 / 暂停筛选」后浏览器还开着，点「恢复」能原地接着跑；一旦关掉浏览器，这一轮就结束了，只能重新点开始。'],
    ['关闭工作台页面 = 收工', '关掉这个网页标签（或确认关闭浏览器标签）后，服务会在 6 秒内结束所有进行中的任务并退出。刷新不算关闭（会自动重新连上）。'],
    ['别改节奏参数太猛', '界面已经按经验给了保守值（间隔、每日上限、熔断）。把间隔调到 30 秒以内是封号最快的路。'],
    ['出现安全验证立刻停', '一旦页面上出现「安全验证 / 操作过于频繁」，工具会自动熔断 30 分钟。这时候去 BOSS 手动处理，别硬闯。'],
    ['数据在本机', '全部在 data 目录：db.json 是主库，backups 每天留一份（保留 10 份）。每周去「运行数据」点一次「立即备份」。'],
    ['清空数据有后悔药', '「清空所有数据」前会先在 data/wipe-snapshots 存整份快照，误点能从那里捞回来。'],
    ['岗位条件空着 = 不判', '硬性开关打开但对应条件栏是空的（比如没填城市、没选性别），这一条就不会淘汰任何人。'],
  ];

  const faq = [
    ['点了「开始采集」没反应 / 提示岗位不一致', '先看顶部状态条：橙色说明 BOSS 上选的岗位和工作台不是一个。点弹窗里的「一键切换」让它自动切；切不动就去 BOSS 页面手动点右上角岗位下拉，选成工作台这个，再点「重新检测」。'],
    ['采集到的人很少', '① 先手动在 BOSS 页往下滚几屏，让卡片先渲染出来；② 确认「推荐」和「最新」两个列表都有内容；③ 岗位条件是不是卡太严（年龄上限、必备条件、排除企业）。'],
    ['一直显示「浏览器正在连接」', '说明在等授权校验或等云端名额。副标题会写「会话名额占用 1/1，已等 N 秒」。先等 1~2 分钟；超过 3 分钟就看是不是代理没开 —— 点「运行数据 → 检测代理」或手动填代理地址。'],
    ['浏览器起不来，报 license / 授权失败', 'CloakBrowser 启动前必须能连上 cloakbrowser.dev，而且它不读系统代理。把 Clash / v2ray 打开，回「打开专用浏览器」重试；端口不常见就在设置里手填 http://127.0.0.1:7890。'],
    ['提示「会话名额被占用」/ session limit', '说明上一个会话还没被云端回收（关窗/崩溃后最长 4 分钟）。别反复点启动（每失败一次都会刷新占用）。等一会儿，或调一次 POST /api/browser/release 让工具关干净并等名额归零。'],
    ['打招呼显示「页面上找不到该候选人卡片」', '推荐页是实时流，人滚走就翻不到了。让 BOSS 停在推荐列表页、别刷新，再重试；或者这个人在当前岗位的推荐流里已经不出现了，跳过就行。'],
    ['打招呼失败连续 3 次', '工具会自动熔断 30 分钟（防封）。先去 BOSS 看看：是不是登录掉了、页面弹了验证、或者对方关了沟通。处理完在「运行数据」或采集台点「立即恢复发送 / 解除熔断」。'],
    ['分数和我判断的不一样', '分数只是排序参考，真正决定要不要的是「硬性条件」。想更严就打开对应开关（年龄、性别、必备条件、薪资…），改完必须点「二次筛选」才会重算。'],
    ['筛选台里这个人明明写着不符合，却在「符合」一栏', '已经修了：只要「不符合原因」里有任何一条，就一定归到「不符合」。如果你看到旧数据还错位，点一次「开始筛选」或重启服务会自动校正。'],
    ['筛选台提示「这个岗位没有未读消息」', 'BOSS 消息页里这个岗位确实没人找你。换一个有未读的岗位，或者先去 BOSS 主动打招呼攒几条会话。'],
    ['请求简历一直失败', '多半是 BOSS 要求「双方都发过消息」才能求简历。在「请求简历队列」页把「求简历前说的话」填一句（比如「您好，简历发我看看？」），工具会先发这句再点求简历。'],
    ['对方发来的是图片简历，读不到内容', '目前只认页面上的文本/附件预览，图片简历需要你自己点开看。看完在筛选台手动改判即可。'],
    ['端口 5188 被占用，服务起不来', '先关掉旧的 node 进程（任务管理器结束 node.exe），或者用 node server.mjs --port=5189 换个端口启动。'],
    ['数据会不会丢', '写入是「先写临时文件再替换」，断电不会写出半个文件；主库读坏了会自动从 db.json.tmp 或最近备份恢复，坏文件另存为 db.corrupt.时间戳.json。'],
    ['关了网页以后服务还在吗', '不在。关闭工作台页面 6 秒后服务会自动结束（浏览器也一起关）。想重新用：双击桌面图标，或重新打开工作台地址。'],
  ];

  box.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>一、五分钟上手 <span class="sub">按顺序做一遍就会了</span></h2></div>
      <div class="manual-list">
        ${steps.map(([t, d]) => `<div class="manual-item"><b>${t}</b><p>${d}</p></div>`).join('')}
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>二、必须注意的事 <span class="sub">踩过的坑都在这</span></h2></div>
      <div class="manual-list">
        ${notes.map(([t, d]) => `<div class="manual-item warn"><b>${t}</b><p>${d}</p></div>`).join('')}
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>三、常见问题 FAQ <span class="sub">左边是现象，右边是解决办法</span></h2></div>
      <div class="faq-list">
        ${faq.map(([q, a], i) => `
          <div class="faq-item">
            <b>Q${i + 1}. ${q}</b>
            <p>${a}</p>
          </div>`).join('')}
      </div>
    </div>
  `;
}

/* --------------------------------- 接入页 --------------------------------- */

/* ------------------------------ BOSS 状态栏 ------------------------------ */
let bossStatus = null;
let bossBusy = false;

async function refreshBossStatus(manual = false) {
  if (bossBusy) return;
  bossBusy = true;

  // 状态栏现在是两条（采集台一条、筛选台一条）。
  // 之前这里还引用着已经删掉的 $('#boss-bar')，manual=true 时
  // bar.className 直接抛 TypeError → bossBusy 卡死 → 之后再也不刷新。
  const setBars = (cls, text) => {
    for (const bar of [$('#boss-bar-desk'), $('#boss-bar-screen')]) {
      if (!bar) continue;
      if (cls != null) bar.className = 'boss-bar' + (cls ? ' ' + cls : '');
      if (text != null) {
        const el = bar.querySelector('[data-barbar-text]');
        if (el) el.textContent = text;
      }
    }
  };

  if (manual) setBars('', '正在检测 BOSS 连接…');

  try {
    const st = await api('/api/boss/status');
    bossStatus = st;
    renderBossBar(st);
    renderConn();
  } catch (e) {
    setBars('err', '检测失败：' + (e.message || e));
  } finally {
    bossBusy = false;
  }
}

/**
 * 顶部唯一的显示栏。
 * 右侧只有两个按钮：需要时才出现的「一键对齐」，和常驻的「重新检测」。
 */
function renderBossBar(st) {
  // 采集台和筛选台各有一条状态栏，内容一样、状态共用
  const bars = [$('#boss-bar-desk'), $('#boss-bar-screen')].filter(Boolean);
  if (!bars.length) return;

  let cls = '';
  let txtStr = '';
  let metaStr = '';
  const cards = st.cards || 0;

  // ── 有任务在跑，状态栏就显示任务进度（这才叫实时状态）──
  const col = S.data?.collect || {};
  const scr = S.data?.screen || {};
  const cp = col.progress || {};
  const sp = scr.progress || {};

  if (col.active) {
    if (col.paused) {
      cls = 'warn';
      txtStr = '采集已暂停';
      metaStr = col.note || '点「恢复采集」继续';
    } else {
      cls = 'ok';
      txtStr = `正在采集 · 第 ${cp.screen || 0} 屏 · 扫描 ${cp.scanned || 0} 张 · 新增 ${cp.added || 0} · 符合 ${cp.passed || 0}`;
      metaStr = col.note || '滚推荐页中…';
    }
  } else if (scr.active) {
    if (scr.paused) {
      cls = 'warn';
      txtStr = '筛选已暂停';
      metaStr = scr.note || '点「恢复筛选」继续';
    } else {
      cls = 'ok';
      txtStr = `正在筛选 · 第 ${sp.index || 0}/${sp.total || 0} 个会话 · 符合 ${sp.pass || 0} · 不符合 ${sp.fail || 0}`;
      metaStr = scr.note || '逐个点开会话中…';
    }
  } else if (!st.engineRunning) {
    cls = 'err';
    const le = String(st.engineLastError || '');
    if (/license/i.test(le)) {
      // 授权校验不过 —— 说清楚到底该干什么，别让用户以为是程序坏了
      txtStr = '浏览器起不来：CloakBrowser 授权校验不通过';
      metaStr = '它启动前必须连上 cloakbrowser.dev（国内直连不稳，也不吃系统代理）。'
        + '先在左下角点「启动浏览器」，工具会自动换线路重试。';
    } else {
      txtStr = '浏览器没启动';
      metaStr = st.proxy
        ? `已配代理 ${st.proxy} · 点左下角「启动浏览器」`
        : '点左下角「启动浏览器」会打开浏览器并切到 BOSS';
    }
  } else if (!st.boss || st.stage === 'no-boss-tab') {
    cls = 'warn';
    txtStr = '浏览器开着，还没打开 BOSS 招聘端';
    metaStr = '点「开始采集」或「开始筛选」会自动打开对应页面';
  } else if (st.stage === 'need-login' || st.boss?.onLogin) {
    cls = 'warn';
    txtStr = '等扫码登录';
    metaStr = '浏览器里用手机扫码并选「我要招聘」，登录完再点开始';
  } else if (!cards) {
    cls = 'warn';
    txtStr = '已登录，但推荐页上还没有卡片';
    metaStr = '点「开始采集」会切到推荐页并等卡片加载出来';
  } else if (st.jobMatch) {
    cls = 'ok';
    txtStr = `✅ 岗位已对齐：${st.bossJobName || ''}`;
    metaStr = `${cards} 张卡片 · 可以直接「开始采集」`;
  } else {
    cls = 'warn';
    txtStr = `岗位不一致：BOSS「${st.bossJobName || '读不到'}」／工作台「${st.jobName || '未设置'}」`;
    metaStr = '采集会让你选：一键切换 / 仍然采集；筛选会先自动切岗，切不动就中止';
  }

  for (const bar of bars) {
    bar.className = 'boss-bar' + (cls ? ' ' + cls : '');
    const t = bar.querySelector('[data-barbar-text]');
    const m = bar.querySelector('[data-barbar-meta]');
    if (t) t.textContent = txtStr;
    if (m) m.textContent = metaStr;
  }
}

/**
 * 一键对齐：切到推荐页 → 把岗位切成工作台这个 → 复核。
 * 扫码登录完点它，或者岗位不一致时点它。
 */
async function alignBossFlow({ silent = false } = {}) {
  const jobName = bossStatus?.jobName || S.data?.jobName || '';
  if (!jobName) {
    toast('先去「岗位要求」建一个岗位', 'warn');
    return null;
  }

  if (!silent) toast('正在对齐：切推荐页 + 切岗位…');
  try {
    const r = await api('/api/boss/align', {
      method: 'POST',
      body: JSON.stringify({ name: jobName }),
      timeoutMs: 180000,
    });
    if (r.ok) toast(`已对齐：${r.to || jobName}`);
    else toast(r.reason || '没对齐成功', 'warn');
    await refreshBossStatus(true);
    await load();
    return r;
  } catch (e) {
    toast(e.message, 'err');
    return null;
  }
}

/**
 * 让工具在 BOSS 页面上把岗位切到工作台当前岗位。
 *
 * 页面上的点击全部走服务端 page.mouse.click（坐标在 iframe 内测量），
 * 翻岗位列表用真实滚轮 —— 这是 ARCHITECTURE.md 的铁律，不许用 el.click()。
 */
/* --------------------------------- 动作 --------------------------------- */
function showShot(url) {
  const d = document.createElement('div');
  d.className = 'shot-viewer';
  d.innerHTML = `<img src="${esc(url)}?t=${Date.now()}" alt="候选人卡片截图"/>`;
  d.onclick = () => d.remove();
  document.body.appendChild(d);
}

/**
 * 点「开始采集」。
 *
 * 先让服务端校验「在推荐页 + 岗位一致」：
 *   · 一致     → 直接开跑
 *   · 不一致   → 弹窗给三个选择：一键切换 / 仍然采集 / 取消
 *   · 读不到   → 同上，一键切换会先把浏览器开到推荐页再切岗位
 *
 * opts.ignoreMismatch：跳过岗位校验，BOSS 上是哪个岗位就采哪个
 */
async function triggerCollect(opts = {}) {
  const autoFix = !!opts.autoFix;
  const ignoreMismatch = !!opts.ignoreMismatch;
  const btn = $('#btn-collect');
  const originHTML = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = autoFix ? '自动切换中…' : '校验岗位中…';
  }

  try {
    const d = await api('/api/collect/start', {
      method: 'POST',
      body: JSON.stringify({ autoFix, ignoreMismatch }),
      timeoutMs: 240000,
    });
    const chk = d.check || {};

    if (!d.started) {
      const readFail = !chk.bossJob;

      modal({
        title: ignoreMismatch ? '还是没开始' : (readFail ? '没读到 BOSS 上的岗位' : '岗位和工作台对不上'),
        body: `
          <p style="color:var(--amber);line-height:1.8">${esc(chk.reason || '岗位校验没通过')}</p>
          <p class="muted" style="margin-top:10px">
            工作台当前岗位：<b style="color:var(--text)">${esc(chk.jobName || '未设置')}</b><br/>
            BOSS 上选中的：<b style="color:var(--text)">${esc(chk.bossJob || '读不到')}</b>
          </p>
          <div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(148,163,184,.06);border:1px solid var(--line);font-size:12.5px;line-height:2">
            <b style="color:var(--text)">两个按钮的区别：</b><br/>
            <b style="color:var(--teal)">一键切换</b> —— 让工具在 BOSS 上把岗位切到「${esc(chk.jobName || '')}」，
            切完复核，对上就直接开始采集。<br/>
            <b style="color:var(--amber)">仍然采集</b> —— 不管你 BOSS 上现在是哪个岗位，照它当前这个岗位往下采。
            采回来的人会按工作台岗位的要求重新打分，可能大量不符合。
          </div>`,
        actions: [
          {
            text: '一键切换',
            kind: 'primary',
            onClick: async () => {
              const r = await alignBossFlow({ silent: true });
              if (r && r.ok) await triggerCollect();
              else toast(r?.reason || '切换没成功，先点「重新检测」看看状态', 'warn');
            },
          },
          {
            text: '仍然采集',
            kind: 'ghost',
            onClick: async () => { await triggerCollect({ ignoreMismatch: true }); },
          },
          { text: '取消', kind: 'ghost', onClick: null },
        ],
      });

      if (!chk.bossJob) setTimeout(() => refreshBossStatus(true), 600);
      return;
    }

    toast(autoFix && chk.autoFixed
      ? `已自动切到「${chk.bossJob}」，开始采集`
      : `开始采集（${chk.bossJob || chk.jobName}）`);
    setTimeout(() => { refreshBossStatus(true); load(); }, 900);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = originHTML; }
  }
}

async function greet(id) {
  try {
    const d = await api(`/api/candidates/${id}/greet`, { method: 'POST', body: '{}' });
    if (d.queued) toast('已加入打招呼队列，按节奏自动发送');
    else toast('这个候选人已经在队列里了', 'warn');
    await load();
  } catch (e) { toast(e.message, 'err'); }
}

async function setStatus(id, status) {
  try {
    await api(`/api/candidates/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) });
    await load();
  } catch (e) { toast(e.message, 'err'); }
}

async function bulk(action) {
  if (!S.selected.size) return;

  try {
    const ids = [...S.selected];
    const d = await api('/api/candidates/bulk', { method: 'POST', body: JSON.stringify({ ids, action }) });
    if (action === 'greet') toast(`已加入打招呼队列：${d.queued} 人`);
    else toast(`已处理 ${d.count} 人`);
    S.selected.clear();
    const all = $('#select-all'); if (all) all.checked = false;
    await load();
  } catch (e) { toast(e.message, 'err'); }
}


async function parseJobPaste() {
  const text = $('#job-paste').value.trim();
  if (!text) return toast('先把岗位信息粘进来', 'warn');
  const btn = $('#btn-parse-job');
  btn.disabled = true;
  btn.textContent = '识别中…';
  try {
    const r = await api('/api/jobs/parse', { method: 'POST', body: JSON.stringify({ text }) });
    const base = S.jobDraft || emptyJob();
    S.jobDraft = {
      ...base,
      ...r.fields,
      id: base.id || '',
      name: r.fields.name || base.name || '未命名岗位',
    };
    paintJobForm();
    $('#pj-result').innerHTML = `识别到 ${r.matched.length} 项：${esc(r.matched.join('、'))}`
      + (r.missing.length ? ` <span style="color:var(--muted-2)">· 未识别：${esc(r.missing.join('、'))}</span>` : '');
    toast('已填入下方表单，核对后点保存');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '智能识别并填写到下面';
  }
}

/* ------------------------------ 筛选台（消息页） ------------------------------ */
//
// 数据来自 /api/state 的 screened[]（后端逐个会话判定后写进来的）。
// 页面结构和采集台一样：KPI + 两个标签 + 卡片列表（截图 + 信息 + 操作）。

function screenVisible() {
  const list = S.data?.screened || [];
  const want = S.screenVerdict || 'pass';
  const q = (S.screenQ || '').trim().toLowerCase();
  return list
    .filter((x) => (want === 'pass' ? screenIsPass(x) : !screenIsPass(x)))
    .filter((x) => !q || [x.name, x.expectJob, x.expectCity, x.failReason, (x.hardFail || []).join(' ')]
      .join(' ').toLowerCase().includes(q))
    .sort((a, b) => (b.screenedAt || 0) - (a.screenedAt || 0));
}

function renderScreen() {
  const scr = S.data?.screen || {};
  const p = scr.progress || {};
  const list = S.data?.screened || [];

  // 两种情况各弹一次窗：
  //   noUnread   → 这个岗位的未读都筛完了（正常收工）
  //   noMessages → 这个岗位在 BOSS 消息页里没有会话，筛不了（需要换岗位）
  if (scr.finishReason && scr.finishText
      && ['noUnread', 'noMessages', 'switchFailed'].includes(scr.finishReason)) {
    const key = String(scr.finishReason) + '|' + String(p.index || 0) + '|' + String(scr.finishText);
    if (S._lastScreenDone !== key) {
      S._lastScreenDone = key;

      const noMsg = scr.finishReason === 'noMessages' || scr.finishReason === 'switchFailed';
      modal({
        title: noMsg ? (scr.finishReason === 'switchFailed' ? '岗位没切过去' : '没有可筛选的消息') : '筛选完成',
        body: `<p style="margin:0 0 10px">${esc(scr.finishText)}</p>
               <p class="muted" style="margin:0;font-size:12.5px">${noMsg
                 ? '去「岗位要求」换一个岗位，或者先去 BOSS 给这个岗位拉几个候选人聊起来，再来筛选。'
                 : '去「筛选台」看结果；想继续就去 BOSS 处理新来的未读。'}</p>`,
        confirmText: '知道了',
      });
    }
  }

  const chip = $('#screen-chip');
  if (chip) {
    if (scr.paused) { chip.textContent = '已暂停'; chip.className = 'cs-chip paused'; }
    else if (scr.active) { chip.textContent = '筛选中'; chip.className = 'cs-chip running'; }
    else if (list.length) { chip.textContent = '已结束'; chip.className = 'cs-chip done'; }
    else { chip.textContent = '待命'; chip.className = 'cs-chip'; }
  }

  const note = $('#screen-note');
  if (note) {
    if (scr.active) {
      // 和采集台那条状态一样：一行说清楚现在到哪了
      note.textContent = `${scr.jobName || ''} · 第 ${p.index || 0}/${p.total || 0} 个会话 · 符合 ${p.pass || 0} · 不符合 ${p.fail || 0}`;
    } else {
      note.textContent = scr.note || '还没开始筛选';
    }
  }

  const pauseBtn = $('#btn-screen-pause');
  if (pauseBtn) {
    pauseBtn.textContent = scr.paused ? '恢复筛选' : '暂停筛选';
    pauseBtn.disabled = !scr.active && !scr.paused;
  }

  const passList = list.filter((x) => screenIsPass(x));
  const failList = list.filter((x) => !screenIsPass(x));
  const requested = list.filter((x) => x.resumeRequest?.state === 'sent').length;
  // 已筛选用服务端给的全量数（列表只传最近 600 条，统计不能跟着截）
  const screenedAll = typeof S.data?.screenedTotal === 'number' ? S.data.screenedTotal : list.length;

  const kpi = $('#screen-kpi');
  if (kpi) {
    kpi.innerHTML = `
      <div class="kpi teal">
        <div class="kpi-label">已筛选</div>
        <div class="kpi-value">${screenedAll}<small>人</small></div>
        <div class="kpi-foot">来自消息页未读</div>
      </div>
      <div class="kpi green">
        <div class="kpi-label">符合要求</div>
        <div class="kpi-value">${passList.length}<small>人</small></div>
        <div class="kpi-foot">可以直接请求简历</div>
      </div>
      <div class="kpi amber">
        <div class="kpi-label">不符合要求</div>
        <div class="kpi-value">${failList.length}<small>人</small></div>
        <div class="kpi-foot">觉得判错了可以改成符合</div>
      </div>
      <div class="kpi indigo">
        <div class="kpi-label">已请求简历</div>
        <div class="kpi-value">${requested}<small>人</small></div>
        <div class="kpi-foot">待发 ${(S.data?.resumeQueue || []).filter((q) => q.state === 'pending').length} 条</div>
      </div>`;
  }

  const box = $('#screen-list');
  if (box) {
    const arr = screenVisible();
    box.innerHTML = arr.length
      ? arr.map(screenCard).join('')
      : `<div class="empty">
           <h3>这里还没有人</h3>
           <p>① 先扫码登录 BOSS<br/>② 点上面的「开始筛选」，工具会自己去消息页逐个看未读</p>
         </div>`;

    $$('#screen-list [data-sel]').forEach((el) => {
      el.onchange = () => {
        const id = el.dataset.sel;
        if (el.checked) S.screenSelected.add(id); else S.screenSelected.delete(id);
        updateScreenButtons();
      };
    });
    $$('#screen-list [data-toggle-verdict]').forEach((btn) => {
      btn.onclick = () => setScreenVerdict(btn.dataset.toggleVerdict);
    });

    // 单个人「请求简历」
    $$('#screen-list [data-resume]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.resume;
        if (!id) return;
        btn.disabled = true;
        btn.textContent = '加入中…';
        try {
          const d = await api('/api/resume/queue', { method: 'POST', body: JSON.stringify({ ids: [id] }) });
          toast(`已加入请求简历队列（${d.queued ?? 0} 条）`);
          await load();
        } catch (e) {
          toast(e.message, 'err');
          btn.disabled = false;
          btn.textContent = '请求简历';
        }
      };
    });

    // 点截图看大图（和采集台一样）
    $$('#screen-list [data-view-shot]').forEach((img) => {
      img.onclick = () => showShot(img.dataset.viewShot);
    });
  }

  updateScreenButtons();
}

/**
 * 一条筛选记录到底算不算「符合」。
 *
 * 铁律：只要 hardFail 里有任何一条，就不算符合 —— 哪怕库里 pass 字段写着 true。
 * （历史问题：pass 是另存的派生字段，曾经出现过「写着性别不符却躺在符合一栏」）
 * 人工改判过的（manual=true）听人工的。
 */
function screenIsPass(x) {
  if (!x) return false;
  if (x.manual) return !!x.pass;
  return !(x.hardFail || []).length;
}

function screenCard(c) {
  const sel = S.screenSelected.has(c.id);
  const reasons = (c.reasons || []).slice(0, 3).map((r) => `<span class="chip good">✓ ${esc(r)}</span>`).join('');
  const fails = (c.hardFail || []).slice(0, 3).map((r) => `<span class="chip bad">✗ ${esc(r)}</span>`).join('');
  const risks = (c.risks || []).slice(0, 2).map((r) => `<span class="chip warn">! ${esc(r)}</span>`).join('');
  const manual = c.manual ? '<span class="badge grey">人工改判</span>' : '';
  const rq = c.resumeRequest || {};
  const ok = screenIsPass(c);
  const g = ok ? 'ok' : 'no';

  const shot = c.shot
    ? `<img class="cand-shot" src="${esc(c.shot)}?t=${c.screenedAt || 0}" alt="信息区截图" data-view-shot="${esc(c.shot)}" loading="lazy"/>`
    : `<div class="shot-empty">未截到图<br/>下次筛选自动补</div>`;

  const meta = [c.age ? c.age + '岁' : '', c.eduLabel, c.expYears != null ? c.expYears + '年经验' : '']
    .filter(Boolean).join(' · ');

  // 排版和采集台完全一致：左截图 / 中间信息 / 右侧操作
  return `
  <article class="cand with-shot ${ok ? '' : 'rejected'}" data-id="${esc(c.id)}">
    <label class="pick">
      <input type="checkbox" data-sel="${esc(c.id)}" ${sel ? 'checked' : ''}/>
    </label>
    ${shot}
    <div class="cand-main">
      <div class="cand-title">
        <h3>${esc(c.name || '未识别')}</h3>
        <span class="cand-meta">${meta || '信息不全'}</span>
        <span class="badge ${g}">${ok ? '符合' : '不符合'}</span>
        ${manual}
        ${rq.state === 'sent' ? '<span class="badge chat">已请求简历</span>' : ''}
        ${rq.state === 'failed' ? '<span class="badge grey">请求失败</span>' : ''}
      </div>
      <div class="cand-sub">
        <span>期望 <em>${esc(c.expectJob || '未填')}</em></span>
        <span><em>${esc(c.expectSalary || '')}</em></span>
        <span>${esc(c.expectCity || '')}</span>
        ${c.jobTitle ? `<span class="muted">沟通职位：${esc(c.jobTitle)}</span>` : ''}
      </div>
      ${(c.workHistory || []).length ? `<div class="cand-work">最近：<b>${esc(workText((c.workHistory || [])[0]).slice(0, 46))}</b></div>` : ''}
      ${(c.hardFail || []).length ? `<div class="cand-work" style="color:var(--rose)">不符合原因：<b>${esc((c.failReason || (c.hardFail || []).join('；')).slice(0, 60))}</b></div>` : ''}
      ${(reasons || fails || risks) ? `<div class="chips">${reasons}${fails}${risks}</div>` : ''}
    </div>
    <div class="cand-actions">
      <button class="btn mini ${ok ? 'primary' : 'ghost'}" data-resume="${esc(c.id)}" ${rq.state === 'sent' ? 'disabled' : ''}>
        ${rq.state === 'sent' ? '已请求简历' : '请求简历'}
      </button>
      <button class="btn mini ghost" data-toggle-verdict="${esc(c.id)}">${ok ? '改为不符合' : '改为符合'}</button>
    </div>
  </article>`;
}

function updateScreenButtons() {
  const n = S.screenSelected.size;
  const r = $('#btn-bulk-resume');
  const v = $('#btn-bulk-verdict');
  if (r) { r.disabled = n === 0; r.textContent = n ? `批量请求简历 (${n})` : '批量请求简历'; }
  if (v) { v.disabled = n === 0; v.textContent = n ? `批量改判 (${n})` : '批量改判'; }
}

async function setScreenVerdict(id) {
  const c = (S.data?.screened || []).find((x) => x.id === id);
  if (!c) return;
  try {
    await api(`/api/screened/${encodeURIComponent(id)}/verdict`, {
      method: 'POST',
      body: JSON.stringify({ pass: !c.pass }),
    });
    toast(c.pass ? '已改成「不符合」' : '已改成「符合」');
    await load();
  } catch (e) { toast(e.message, 'err'); }
}

async function startScreen() {
  const btn = $('#btn-screen-start');
  if (btn) { btn.disabled = true; btn.textContent = '启动中…'; }
  try {
    const d = await api('/api/screen/start', { method: 'POST', body: '{}', timeoutMs: 240000 });
    if (d.started) toast('开始筛选，工具正在切到消息页');
    else toast(d.reason || '没开始', 'warn');
    await load();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '开始筛选'; }
  }
}

async function requestResume() {
  const ids = [...S.screenSelected];
  if (!ids.length) return;
  try {
    const d = await api('/api/resume/queue', { method: 'POST', body: JSON.stringify({ ids }) });
    S.screenSelected.clear();
    toast(`已加入请求简历队列：${d.queued} 条`);
    await load();
  } catch (e) { toast(e.message, 'err'); }
}

/* ------------------------------ 请求简历队列 ------------------------------ */
function renderResumeQueue() {
  const q = S.data?.resumeQueue || [];
  const rq = S.data?.resumeState || {};

  // 求简历前说的话：把已保存的值填回输入框。
  // 用户正在输入时不要覆盖，否则打字打到一半会被刷掉。
  const helloInput = $('#hello-text');
  if (helloInput && document.activeElement !== helloInput) {
    const saved = String(S.data?.settings?.resumeHelloText || '');
    if (helloInput.value !== saved) helloInput.value = saved;
  }
  const helloTip = $('#hello-tip');
  if (helloTip) {
    const saved = String(S.data?.settings?.resumeHelloText || '').trim();
    helloTip.textContent = saved ? ('当前会发送：「' + saved + '」') : '留空就用默认的「您好」。';
  }

  // 统计一律用服务端给的准确数：哪怕列表只传了最近 1000 条，「队列总量」也是真数，
  // 不设上限 —— 用户不停加，队列就一直涨、一直往下跑。
  const stats = S.data?.resumeStats || {};
  const qAll = typeof stats.total === 'number' ? stats.total : (S.data?.resumeQueueTotal ?? q.length);
  const pending = typeof stats.pending === 'number' ? stats.pending : q.filter((x) => x.state === 'pending').length;
  const sending = typeof stats.sending === 'number' ? stats.sending : q.filter((x) => x.state === 'sending').length;
  const sent = typeof stats.sent === 'number' ? stats.sent : q.filter((x) => x.state === 'sent').length;
  const failed = typeof stats.failed === 'number' ? stats.failed : q.filter((x) => x.state === 'failed').length;
  const total = Math.max(1, qAll);

  // 排版和打招呼队列保持一致：统计卡 + 一张明细表
  const hero = $('#resume-hero');
  if (hero) {
    hero.innerHTML = `
      <div class="qcard">
        <div class="kpi-label">当前状态</div>
        <div class="qbig" style="font-size:19px;color:${rq.paused ? 'var(--rose)' : rq.active ? 'var(--green)' : 'var(--muted)'}">
          ${rq.paused ? '已暂停' : (sending ? '发送中' : (rq.active ? '执行中' : '待命'))}
        </div>
        <div class="kpi-foot" style="margin-top:6px">${esc(rq.paused ? '手动暂停中' : (rq.note || '还没开始'))}</div>
      </div>
      <div class="qcard">
        <div class="kpi-label">待发 / 失败</div>
        <div class="qbig">${pending}<small>/ ${failed}</small></div>
        <div class="qprog"><i style="width:${Math.min(100, (failed / total) * 100)}%"></i></div>
        <div class="kpi-foot" style="margin-top:6px">每条之间隔 12~20 秒</div>
      </div>
      <div class="qcard">
        <div class="kpi-label">请求成功</div>
        <div class="qbig">${sent}<small>人</small></div>
        <div class="kpi-foot" style="margin-top:6px">对方发来简历后去筛选台复筛</div>
      </div>`;
  }

  const note = $('#resume-note');
  if (note) {
    note.innerHTML = `<b>这个队列在做什么：</b>
      给符合要求的人发「求简历」——自动切到 BOSS 消息页，按名字搜到人，
      进会话点「求简历」，再点弹窗确定。每条之间隔 12~20 秒，避免被判成异常操作。`;
  }

  const btn = $('#btn-resume-pause');
  if (btn) {
    // 三种状态，按钮文字跟着变：
    //   跑着 → 暂停队列   暂停中 → 恢复队列   没跑 → 开始队列
    if (rq.paused) {
      btn.textContent = '恢复队列';
      btn.disabled = false;
    } else if (rq.active) {
      btn.textContent = '暂停队列';
      btn.disabled = false;
    } else {
      btn.textContent = '开始队列';
      btn.disabled = pending === 0;   // 没有待发的就没什么可开始
    }
    btn.classList.toggle('on', !!rq.paused);
  }

  const list = $('#resume-list');
  if (!list) return;

  if (!q.length) {
    list.innerHTML = `<div class="empty"><h3>队列是空的</h3>
      <p>在筛选台勾选「符合要求」的人，点「批量请求简历」就会排到这里</p></div>`;
    return;
  }

  // 明细不设条数上限：用户加多少就显示多少（列表本身按加入顺序倒序）
  const rows = [...q].reverse().map((x) => {
    // 简历已经在页面上时单独标清楚，方便判断要不要点「去查看」
    const onPage = x.resultBy === 'resume-on-page'
      || x.resultBy === 'attachment-exists'
      || x.resultBy === 'attachment-added';

    const stateText = ({
      pending: '待发送', sending: '发送中', sent: '已发送', failed: '失败',
    })[x.state] || x.state;

    const stateCell = onPage
      ? `<span class="state sent">已发送</span> <span class="muted" style="font-size:11px">附件简历已在页面</span>`
      : `<span class="state ${x.state}">${stateText}</span>`;

    // 「去查看」只在简历确实已经在页面上时给（点它跳过去，并把队列暂停）
    const gotoBtn = onPage && x.name
      ? `<button class="btn mini ghost" data-goto="${esc(x.name)}">去查看</button>`
      : '';

    const noteText = x.error || (onPage ? '附件简历已在页面' : (x.note || ''));

    return `
    <tr>
      <td>${esc(x.name || '—')}</td>
      <td class="muted">${esc(x.jobTitle || '')}</td>
      <td>${stateCell}</td>
      <td class="muted">${fmtTime(x.sentAt || x.createdAt)}</td>
      <td class="muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(noteText)}</td>
      <td>${gotoBtn}</td>
    </tr>`;
  }).join('');

  list.innerHTML = `
    <table class="qtable">
      <thead><tr><th>候选人</th><th>应聘岗位</th><th>状态</th><th>时间</th><th>备注</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${q.length < qAll ? `<div class="muted" style="padding:8px 4px;font-size:12px">上面是最近 ${q.length} 条，队列里一共 ${qAll} 条（总量和统计按全量算）</div>` : ''}`;

  // 「去查看」：跳到对方聊天页，同时把队列暂停（你看完再手动恢复）
  list.onclick = async (e) => {
    const btn = e.target.closest('[data-goto]');
    if (!btn) return;
    const name = btn.getAttribute('data-goto');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '跳转中…';
    try {
      const r = await api('/api/resume/goto', { method: 'POST', body: JSON.stringify({ name }) });
      if (r.data?.ok) toast('已跳到「' + name + '」的聊天页，队列已暂停');
      else toast(r.data?.reason || '跳转失败', 'err');
      await load();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  };
}

const VIEWS = ['desk', 'job', 'screen', 'resume', 'settings', 'manual'];

function switchView(v, { silent = false } = {}) {
  if (!VIEWS.includes(v)) v = 'desk';
  S.view = v;
  if (!silent && location.hash !== `#/${v}`) location.hash = `#/${v}`;
  $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  $$('.view').forEach((s) => s.classList.toggle('active', s.id === `view-${v}`));
  if (v === 'desk') renderDesk();
  if (v === 'job') renderJob();
  if (v === 'desk') renderQueue();   // 打招呼记录已经并进采集台
  if (v === 'screen') renderScreen();
  if (v === 'resume') renderResumeQueue();
  if (v === 'settings') renderSettings();
  if (v === 'manual') renderManual();
}

function currentHashView() {
  const v = (location.hash || '').replace(/^#\/?/, '');
  return VIEWS.includes(v) ? v : 'desk';
}

window.addEventListener('hashchange', () => {
  const v = currentHashView();
  if (v !== S.view) switchView(v, { silent: true });
});




/* --------------------------------- 事件绑定 -------------------------------- */
/**
 * 【安全模式】不再自动打招呼。
 * 点「复制 · 去打招呼」时，把候选人的关键信息复制到剪贴板，
 * 你自己去 BOSS 搜索这个名字、手动点打招呼。
 * 这样工具完全不碰 BOSS 的「发送消息」动作，被检测的概率降到最低。
 */
document.addEventListener('click', async (e) => {
  const shotEl = e.target.closest('[data-view-shot]');
  if (shotEl) { showShot(shotEl.dataset.viewShot); return; }

  const nav = e.target.closest('.nav-item');
  if (nav) { switchView(nav.dataset.view); return; }

  const act = e.target.closest('[data-act]');
  if (act) {
    const { act: a, id } = act.dataset;
    if (a === 'greet') greet(id);
    if (a === 'greet') { act.disabled = true; await greet(id); }
    if (a === 'reject') await setStatus(id, 'rejected');
    if (a === 'restore') await setStatus(id, 'new');
    return;
  }

  const qact = e.target.closest('[data-qact]');
  if (qact) {
    await api(`/api/queue/${qact.dataset.qid}/${qact.dataset.qact}`, { method: 'POST', body: '{}' }).catch((err) => toast(err.message, 'err'));
    await load();
    return;
  }

  const tab = e.target.closest('#filter-tabs button');
  if (!tab) return;
  if (tab) {
    $$('#filter-tabs button').forEach((b) => b.classList.toggle('on', b === tab));
    S.filter = tab.dataset.filter;
    S.selected.clear();
    renderDesk();
  }
});

document.addEventListener('change', (e) => {
  const cb = e.target.closest('[data-check]');
  if (cb) {
    const id = cb.dataset.check;
    if (cb.checked) S.selected.add(id); else S.selected.delete(id);
    cb.closest('.cand')?.classList.toggle('selected', cb.checked);
    updateBulkButtons();
  }
});

$('#job-select').addEventListener('change', async (e) => {
  try {
    const r = await api(`/api/jobs/${e.target.value}/activate`, { method: 'POST', body: '{}' });
    toast(r.hint || '已切换岗位并重算评分', r.hint && r.hint.includes('不一致') ? 'warn' : '');
    S.jobDraft = null;
    await load();
    refreshBossStatus(true);
  } catch (err) { toast(err.message, 'err'); }
});

$('#btn-refresh').onclick = () => load({ silent: false }).then(() => toast('已刷新'));

$('#search').addEventListener('input', (e) => { S.q = e.target.value; renderDesk(); });

$('#select-all').addEventListener('change', (e) => {
  const list = visibleCandidates();
  S.selected.clear();
  if (e.target.checked) list.forEach((c) => S.selected.add(c.id));
  renderDesk();
});

const __bulkClear = $('#btn-bulk-clear');
if (__bulkClear) __bulkClear.onclick = () => bulk('delete');

$('#btn-collect').onclick = () => triggerCollect();

$('#btn-pause-collect').onclick = async () => {
  const c = S.data?.collect || {};
  const next = !c.paused;
  try {
    await api('/api/collect/pause', { method: 'POST', body: JSON.stringify({ paused: next }) });
    await load();
    toast(next ? '已发暂停命令，当前这张读完就停；已采到的都保留' : '已发恢复命令，接着往下采');
  } catch (e) { toast(e.message, 'err'); }
};
$('#btn-export').onclick = () => { window.location.href = '/api/export.csv'; };

$('#btn-new-job').onclick = () => {
  S.jobDraft = emptyJob();
  S.editingJobId = '';
  paintJobForm();
  toast('新岗位草稿，填完保存');
};

document.getElementById('btn-save-job').onclick = saveJob;
const rstTop = document.getElementById('btn-rescreen-top');
if (rstTop) rstTop.onclick = () => {
  const jd = S.jobDraft;
  const id = (jd && jd.id) || S.data?.activeJobId;
  if (!id) return toast('先把岗位保存一下', 'warn');
  rescreenJob(id);
};

const __btnRest = $('#btn-rest'); if (__btnRest) __btnRest.onclick = async () => {
  await api('/api/queue/rest', { method: 'POST', body: '{}' }).catch((e) => toast(e.message, 'err'));
  await load();
  toast('已进入休息，稍后自动恢复');
};

const __btnResetBreaker = $('#btn-reset-breaker'); if (__btnResetBreaker) __btnResetBreaker.onclick = async () => {
  try {
    await api('/api/queue/reset', { method: 'POST', body: '{}' });
    await load();
    toast('已解除熔断，队列恢复');
  } catch (e) { toast(e.message, 'err'); }
};

const __btnPauseQ = $('#btn-pause'); if (__btnPauseQ) __btnPauseQ.onclick = async () => {
  const paused = !(S.data?.rhythm?.paused);
  await api('/api/queue/pause', { method: 'POST', body: JSON.stringify({ paused }) }).catch((e) => toast(e.message, 'err'));
  await load();
  toast(paused ? '队列已暂停' : '队列已恢复');
};

// 这个按钮属于已删除的「打招呼记录」面板，加保护避免 null 抛错
const __btnClearQueue = $('#btn-clear-queue');
if (__btnClearQueue) {
  __btnClearQueue.onclick = () => modal({
    title: '清空待发队列',
    body: '<p>只会清掉「还没发出去」的任务，已经打招呼的记录保留。</p>',
    confirmText: '清空',
    onConfirm: async () => {
      await api('/api/queue/clear', { method: 'POST', body: '{}' });
      await load();
      toast('已清空待发队列');
    },
  });
}

$('#btn-parse-job').onclick = parseJobPaste;

$('#btn-toggle-paste').onclick = () => {
  const body = $('#paste-job-body');
  body.classList.toggle('hidden');
  $('#btn-toggle-paste').textContent = body.classList.contains('hidden') ? '展开' : '收起';
};

$$('[data-barbar-refresh]').forEach((b) => { b.onclick = () => refreshBossStatus(true); });

/* --------------------------- 侧边栏「打开专用浏览器」 --------------------------- */
// 浏览器被关掉后，点这里重新拉起来；已经在跑时点它会把 BOSS 窗口叫到推荐页。
// 启动期间左下角显示「浏览器正在连接」+「启动中，请耐心等待」（名额没释放时也会写清楚）。
const btnStartBrowserEl = $('#btn-start-browser');
if (btnStartBrowserEl) {
  btnStartBrowserEl.onclick = async () => {
    const mode = btnStartBrowserEl.dataset.mode || 'start';
    const t0 = Date.now();
    let timer = null;

    try {
      if (mode === 'focus') {
        btnStartBrowserEl.disabled = true;
        btnStartBrowserEl.textContent = '切换中…';
        const r = await api('/api/boss/recommend', { method: 'POST', body: '{}', timeoutMs: 150000 });
        if (r?.cards > 0) toast(`已切到推荐页（${r.cards} 张卡片）`);
        else toast('已切到推荐页，但还没读到卡片', 'warn');
      } else {
        // 启动可能要几十秒（要等 CloakBrowser 授权校验 + 会话名额）。
        // 这里把「正在连接」这件事交给左下角的状态卡显示，按钮上只显示已等秒数。
        S.browserStarting = true;
        S.connectHint = '';
        renderConn();

        timer = setInterval(async () => {
          const sec = Math.round((Date.now() - t0) / 1000);
          if (btnStartBrowserEl) btnStartBrowserEl.textContent = `连接中… ${sec}s`;
          try {
            const s = await api('/api/browser/status');
            // 名额没释放时引擎会写「会话名额占用 1/1，已等 N 秒…」，交给状态卡显示
            if (s?.lastError) S.connectHint = String(s.lastError);
            renderConn();
          } catch { /* 忽略 */ }
        }, 2000);

        const r = await api('/api/browser/start', { method: 'POST', body: '{}', timeoutMs: 400000 });
        if (r?.started) {
          toast(r.proxy ? `浏览器已连接（代理 ${r.proxy}）` : '浏览器已连接');
        }
      }
      await refreshBossStatus(true);
      await load();
    } catch (e) {
      toast(e.message, 'err');
      await refreshBossStatus(true);
    } finally {
      if (timer) clearInterval(timer);
      S.browserStarting = false;
      S.connectHint = '';
      renderConn();
    }
  };
}

/* --------------------------- 筛选台 / 请求简历队列 --------------------------- */
$$('#screen-tabs button').forEach((b) => {
  b.onclick = () => {
    S.screenVerdict = b.dataset.verdict || 'pass';
    $$('#screen-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    renderScreen();
  };
});

const screenSearchEl = $('#screen-search');
if (screenSearchEl) {
  screenSearchEl.addEventListener('input', (e) => { S.screenQ = e.target.value; renderScreen(); });
}

const screenAllEl = $('#screen-select-all');
if (screenAllEl) {
  screenAllEl.addEventListener('change', (e) => {
    const arr = screenVisible();
    S.screenSelected.clear();
    if (e.target.checked) arr.forEach((c) => S.screenSelected.add(c.id));
    renderScreen();
  });
}

const btnScreenStartEl = $('#btn-screen-start');
if (btnScreenStartEl) btnScreenStartEl.onclick = startScreen;

const btnScreenPauseEl = $('#btn-screen-pause');
if (btnScreenPauseEl) {
  btnScreenPauseEl.onclick = async () => {
    const scr = S.data?.screen || {};
    try {
      await api('/api/screen/pause', { method: 'POST', body: JSON.stringify({ paused: !scr.paused }) });
      await load();
      toast(scr.paused ? '已恢复筛选' : '已暂停筛选');
    } catch (e) { toast(e.message, 'err'); }
  };
}

const btnBulkResumeEl = $('#btn-bulk-resume');
if (btnBulkResumeEl) btnBulkResumeEl.onclick = requestResume;

const btnBulkVerdictEl = $('#btn-bulk-verdict');
if (btnBulkVerdictEl) {
  btnBulkVerdictEl.onclick = async () => {
    const ids = [...S.screenSelected];
    if (!ids.length) return;
    // 批量把当前列表里的这些人判到「另一边」
    const want = (S.screenVerdict || 'pass') !== 'pass';
    try {
      for (const id of ids) {
        await api(`/api/screened/${encodeURIComponent(id)}/verdict`, {
          method: 'POST',
          body: JSON.stringify({ pass: want }),
        });
      }
      S.screenSelected.clear();
      toast(`已批量改判 ${ids.length} 人为「${want ? '符合' : '不符合'}」`);
      await load();
    } catch (e) { toast(e.message, 'err'); }
  };
}

const btnExportScreenEl = $('#btn-export-screen');
if (btnExportScreenEl) {
  btnExportScreenEl.onclick = () => { window.location.href = '/api/export/screened.csv'; };
}

const btnResumePauseEl = $('#btn-resume-pause');
if (btnResumePauseEl) {
  btnResumePauseEl.onclick = async () => {
    const rq = S.data?.resumeState || {};
    try {
      if (rq.active && !rq.paused) {
        // 正在跑 → 暂停（当前这条做完就停）
        await api('/api/resume/pause', { method: 'POST', body: JSON.stringify({ paused: true }) });
      } else if (rq.paused) {
        // 暂停中 → 恢复，从下一条待发继续
        await api('/api/resume/pause', { method: 'POST', body: JSON.stringify({ paused: false }) });
      } else {
        // 没在跑 → 直接开始
        const r = await api('/api/resume/start', { method: 'POST', body: '{}' });
        if (r.data && r.data.started === false) toast(r.data.reason || '启动失败', 'err');
      }
      await load();
    } catch (e) { toast(e.message, 'err'); }
  };
}

const btnResumeClearEl = $('#btn-resume-clear');
if (btnResumeClearEl) {
  btnResumeClearEl.onclick = async () => {
    try {
      await api('/api/resume/clear', { method: 'POST', body: '{}' });
      await load();
      toast('已清空待发');
    } catch (e) { toast(e.message, 'err'); }
  };
}

/* ── 求简历前说的话 ── */
const btnHelloSave = $('#btn-hello-save');
if (btnHelloSave) {
  btnHelloSave.onclick = async () => {
    const input = $('#hello-text');
    const text = String(input?.value || '').trim();
    try {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ resumeHelloText: text }),
      });
      await load();
      toast(text ? '已保存：' + text : '已恢复默认「您好」');
    } catch (e) { toast(e.message, 'err'); }
  };
}

const btnHelloReset = $('#btn-hello-reset');
if (btnHelloReset) {
  btnHelloReset.onclick = async () => {
    const input = $('#hello-text');
    if (input) input.value = '';
    try {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ resumeHelloText: '' }),
      });
      await load();
      toast('已恢复默认：您好');
    } catch (e) { toast(e.message, 'err'); }
  };
}

// 岗位要求页：选一个已保存的岗位 → 载入到表单
const jobEditSel = $('#job-edit-select');
if (jobEditSel) {
  jobEditSel.onchange = async () => {
    const id = jobEditSel.value;
    if (!id) return;
    try {
      await api(`/api/jobs/${encodeURIComponent(id)}/activate`, { method: 'POST', body: '{}' });
      S.jobDraft = null;
      await load();
      renderJob();
      toast('已载入该岗位，改完点「保存」');
    } catch (e) { toast(e.message, 'err'); }
  };
}

const btnJobReload = $('#btn-job-reload');
if (btnJobReload) {
  btnJobReload.onclick = async () => {
    S.jobDraft = null;
    await load();
    renderJob();
    toast('已重新载入当前岗位的保存内容');
  };
}

const btnJobDelTop = $('#btn-job-del-top');
if (btnJobDelTop) {
  btnJobDelTop.onclick = () => {
    const j = currentJob();
    if (!j) return toast('没有可删除的岗位', 'warn');
    confirmDeleteJob(j.id);
  };
}

/* ------------------------- 导航：可拖动排序 ------------------------- */
// 顺序存在 localStorage，下次打开还是你调过的样子。
function initNavSort() {
  const nav = $('#nav');
  if (!nav) return;
  const KEY = 'bkill.navOrder';

  // 恢复上次的顺序
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '[]');
    if (Array.isArray(saved) && saved.length) {
      for (const v of saved) {
        const el = nav.querySelector(`.nav-item[data-view="${v}"]`);
        if (el) nav.appendChild(el);
      }
    }
  } catch { /* 读不出来就用默认顺序 */ }

  let dragEl = null;

  const saveOrder = () => {
    const order = [...nav.querySelectorAll('.nav-item')].map((x) => x.dataset.view);
    try { localStorage.setItem(KEY, JSON.stringify(order)); } catch {}
  };

  $$('.nav-item', nav).forEach((item) => {
    item.addEventListener('dragstart', (e) => {
      dragEl = item;
      item.classList.add('dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', item.dataset.view);
      } catch {}
    });

    item.addEventListener('dragend', () => {
      item.classList.remove('dragging');
      dragEl = null;
      saveOrder();
      toast('导航顺序已保存');
    });

    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!dragEl || dragEl === item) return;
      const r = item.getBoundingClientRect();
      const after = (e.clientY - r.top) > r.height / 2;
      nav.insertBefore(dragEl, after ? item.nextSibling : item);
    });
  });
}

/* --------------------------------- 启动 --------------------------------- */
/* 关闭/刷新工作台页面 ------------------------------------------------
 * ① 先弹确认框：告诉用户「关掉就立刻结束所有进行中的任务」
 * ② 真关掉（pagehide）时 sendBeacon 通知服务端：6 秒内没有新页面上线就收工
 *    —— 刷新不会误伤：新页面一打开就会请求 /api/state，退出被撤销
 */
let __closingNotice = false;
window.addEventListener('beforeunload', (e) => {
  // 浏览器原生确认框（文案由浏览器决定，按钮是「离开 / 取消」）
  e.preventDefault();
  e.returnValue = '关闭后所有正在进行的采集 / 筛选 / 请求简历会立刻结束。确定关闭？';
  return e.returnValue;
});
window.addEventListener('pagehide', () => {
  try {
    __closingNotice = true;
    navigator.sendBeacon('/api/page-closed', new Blob([JSON.stringify({ at: Date.now() })], { type: 'application/json' }));
  } catch { /* 忽略 */ }
});

(async function boot() {
  initNavSort();
  const initView = currentHashView();
  if (initView !== 'desk') {
    S.view = initView;
    $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === initView));
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === `view-${initView}`));
  }
  await load({ silent: false });
  connectSSE();
  refreshBossStatus();
  // BOSS 连接状态每 10 秒复查一次（页面可见时）—— 切完岗位能马上看到变化
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshBossStatus();
  }, 10000);
  // 兜底轮询：SSE 挂了才靠它。刚有数据进来（SSE/手动刷新）就跳过，别白拉 160KB
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - (S.lastLoadAt || 0) < 6000) return;
    load({ silent: true });
  }, 8000);
  // 每分钟刷新节奏条上的倒计时
  setInterval(() => { if (S.view === 'queue' || S.view === 'desk') renderRhythmStrip(); }, 20000);
})();
