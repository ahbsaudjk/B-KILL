/**
 * scheduler.mjs —— 人工节奏调度器（降低风控命中率的核心）
 *
 * 设计原则：让机器的行为在「时间分布」上接近一个真实的 HR，
 * 而不是一个匀速打点的脚本。
 */

export function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

export function startOfToday(now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export class Rhythm {
  constructor(store) {
    this.store = store;
    this.fails = 0;
    this.breakerUntil = 0;
    this.restUntil = 0;
    this.run = { startedAt: Date.now(), sent: 0 };
    this.lastSentAt = 0;
    this.paused = false;
    this._gapMs = null;
  }

  settings() {
    return this.store.db.settings;
  }

  _rollGap() {
    const s = this.settings();
    const jitter = 1 + Math.random() * (Number(s.jitterPct || 0) / 100);
    return Number(s.minIntervalSec || 60) * 1000 * jitter;
  }

  /** 本次发送后固定下来的间隔，避免前端反复查询导致数值漂移 */
  _gap() {
    if (this._gapMs == null) this._gapMs = this._rollGap();
    return this._gapMs;
  }

  /**
   * 今日已打招呼数量（按本地自然日）
   *
   * ⚠️ 不能只数 queue：采集流程里打招呼是**直接调引擎**的，根本不入队，
   * 所以 queue 里永远是 0 条 —— 这就是「今日任务一直显示 0、进度条不动」的原因。
   * 现在以 counters.sentToday 为准（跨天自动归零），queue 那条路作为兼容取最大值。
   */
  sentToday(now = Date.now()) {
    const base = startOfToday(now);
    const c = this.store.db.counters || (this.store.db.counters = {});

    // 跨天归零。注意：**第一次运行（sentDay 还没有值）不要清**，
    // 否则升级那一刻会把当天已经打过的数量抹成 0。
    if (c.sentDay === undefined || c.sentDay === null) {
      c.sentDay = base;
    } else if (c.sentDay !== base) {
      c.sentDay = base;
      c.sentToday = 0;
    }

    const byCounter = Number(c.sentToday || 0);
    const byQueue = this.store.db.queue.filter((q) => q.state === 'sent' && (q.sentAt || 0) >= base).length;
    return Math.max(byCounter, byQueue);
  }

  windowState(now = Date.now()) {
    const s = this.settings();
    const open = parseHM(s.workStart) ?? 0;
    const close = parseHM(s.workEnd) ?? 24 * 60;
    const d = new Date(now);
    const cur = d.getHours() * 60 + d.getMinutes();
    const inWindow = cur >= open && cur < close;
    let nextOpenAt = null;
    if (!inWindow) {
      const t = new Date(now);
      t.setHours(0, 0, 0, 0);
      if (cur >= close) t.setDate(t.getDate() + 1);
      t.setMinutes(open);
      nextOpenAt = t.getTime();
    }
    return {
      inWindow,
      windowText: `${s.workStart}-${s.workEnd}`,
      nextOpenAt,
      nowText: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    };
  }

  /** 下一次允许发送的时间戳 */
  nextAllowedAt(now = Date.now()) {
    if (this.paused) return null;
    if (now < this.breakerUntil) return this.breakerUntil;
    if (now < this.restUntil) return this.restUntil;
    if (!this.lastSentAt) return now;
    const at = this.lastSentAt + this._gap();
    return Math.max(at, now);
  }

  /** 是否还能继续发（只看：暂停 / 今日任务量 / 熔断） */
  canSend(now = Date.now()) {
    const s = this.settings();
    if (this.paused) return { ok: false, reason: '手动暂停中' };
    if (this.sentToday(now) >= Number(s.dailyLimit || 40)) {
      return { ok: false, reason: '今日任务已完成', done: true };
    }
    if (now < this.breakerUntil) return { ok: false, reason: '连败熔断中，稍后自动恢复' };

    // ⚠️ 「本轮上限」和「连续工作时长」这两条**已经删掉**。
    //    以前 run.sent 只增不减（采集流程里没人调 markRest 重置它），
    //    所以打完第 6 个之后 canSend 永远返回 false —— 表现就是
    //    「等了 3 分钟还是没轮到（本轮已发完）」，然后采集直接停住。
    //    现在采集是严格串行的：每打一个都等够了间隔，不需要再强制休息。
    return { ok: true, reason: '' };
  }

  markSent() {
    this.lastSentAt = Date.now();
    this.run.sent += 1;
    this.fails = 0;
    this._gapMs = this._rollGap();
  }

  markFail(reason = '') {
    this.fails += 1;
    const limit = Number(this.settings().failBreaker || 3);
    if (this.fails >= limit) {
      this.breakerUntil = Date.now() + 30 * 60000;
      this.fails = 0;
      return { tripped: true, message: `连续失败达 ${limit} 次，队列自动熔断 30 分钟（${reason}）` };
    }
    return { tripped: false };
  }

  markRest() {
    const s = this.settings();
    this.restUntil = Date.now() + Number(s.breakMinutes || 8) * 60000;
    this.run = { startedAt: Date.now(), sent: 0 };
    this._gapMs = null;
  }

  resetRun() {
    this.run = { startedAt: Date.now(), sent: 0 };
    this.fails = 0;
    this._gapMs = null;
  }

  status(now = Date.now()) {
    const s = this.settings();
    const sent = this.sentToday(now);
    const w = this.windowState(now);
    const can = this.canSend(now);
    const next = this.nextAllowedAt(now);
    return {
      sentToday: sent,
      dailyLimit: s.dailyLimit,
      remaining: Math.max(0, Number(s.dailyLimit || 0) - sent),
      inWindow: w.inWindow,
      windowText: w.windowText,
      nowText: w.nowText,
      nextOpenAt: w.nextOpenAt,
      nextAllowedAt: next,
      canSend: can.ok,
      blockReason: can.reason,
      breaker: { failures: this.fails, until: this.breakerUntil, open: now < this.breakerUntil },
      restUntil: this.restUntil,
      paused: this.paused,
      rhythmHint: `${s.minIntervalSec}s ±${s.jitterPct}% 随机间隔，每日 ${s.dailyLimit} 条`,
    };
  }
}
