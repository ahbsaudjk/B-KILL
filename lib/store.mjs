/**
 * store.mjs —— 持久化层（为长期运行设计）
 *
 * 稳定性设计要点：
 * 1. 原子写：先写 .tmp 再 rename，断电不会留下半个 JSON。
 * 2. 串行写：所有写操作串到一条 Promise 链，避免并发覆盖。
 * 3. 三级恢复：db.json → db.json.tmp → backups/ 最新备份。
 * 4. 自动备份：每天首次写入时落一份快照，保留最近 N 份。
 * 5. 写入重试：Windows 上杀软/索引器偶发占用文件，做退避重试。
 * 6. 版本号：每次变更 +1，供 SSE 推送前端刷新。
 */
import { readFile, writeFile, rename, mkdir, readdir, copyFile, unlink, stat } from 'node:fs/promises';
import path from 'node:path';

const KEEP_BACKUPS = 10;
const MAX_LOGS = 800;
const MAX_CANDIDATES = 20000;

export const DEFAULT_SETTINGS = {
  // —— 风控节奏（真正会拦人的只有这几项）——
  dailyLimit: 30,          // 一天最多打 30 个招呼
  minIntervalSec: 60,      // 两条之间至少 60 秒
  jitterPct: 60,           // 间隔随机浮动 ±60%，避免机械节奏
  workStart: '08:30',
  workEnd: '20:30',
  breakMinutes: 10,        // 「进入休息」持续多久
  failBreaker: 3,          // 连败 3 次熔断 30 分钟
  // —— 采集 ——
  collectBatch: 60,
  scrollDelayMin: 600,     // 滚动间隔（真实滚轮，600~1300ms 比较像手滑）
  scrollDelayMax: 1300,
  maxScrollPerRun: 60,
  // —— 筛选（和采集分开设置，互不影响）——
  resumeHelloText: '',     // 求简历前说的话（空 = 用默认「您好」）
  screenDelayMin: 1500,    // 两个会话之间最少等这么久
  screenDelayMax: 3000,
  // —— 打招呼 ——
  autoGreet: true,         // 点了「打招呼」就真的去 BOSS 点
  // —— 服务端 ——
  // CloakBrowser 启动要联网校验授权；网络不通就填代理，形如 http://127.0.0.1:7890
  browserProxy: '',
  // —— 可选 LLM 语义复核 ——
  llm: { enabled: false, baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-chat' },
};

function emptyDb() {
  return {
    version: 0,
    savedAt: Date.now(),
    jobs: [],
    activeJobId: '',
    candidates: [],
    queue: [],
    logs: [],
    settings: { ...DEFAULT_SETTINGS },
    counters: { collected: 0, greeted: 0, rejected: 0, runs: 0, startedAt: Date.now() },
    // 筛选台：消息页里逐个看过的人
    screened: [],
    // 请求附件简历队列
    resumeQueue: [],
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.tmp = this.file + '.tmp';
    this.backupDir = path.join(dataDir, 'backups');
    this.db = emptyDb();
    this.listeners = new Set();
    this._chain = Promise.resolve();
    this._lastBackupDay = '';
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.backupDir, { recursive: true });
    const loaded = await this._loadWithRecovery();
    this.db = { ...emptyDb(), ...loaded };
    this.db.settings = { ...DEFAULT_SETTINGS, ...(loaded.settings || {}) };
    this.db.settings.llm = { ...DEFAULT_SETTINGS.llm, ...(loaded.settings?.llm || {}) };
    // 清掉已废弃的设置项（历史上存下来的 maxPerRun / sessionMinutes 之类，现在已经没有任何代码读）
    try {
      let dropped = 0;
      for (const k of Object.keys(this.db.settings)) {
        if (!(k in DEFAULT_SETTINGS)) { delete this.db.settings[k]; dropped += 1; }
      }
      if (dropped) console.log('[store] 清掉 ' + dropped + ' 个废弃设置项');
    } catch { /* 忽略 */ }
    this.db.counters = { ...emptyDb().counters, ...(loaded.counters || {}) };
    if (!Array.isArray(this.db.candidates)) this.db.candidates = [];
    if (!Array.isArray(this.db.queue)) this.db.queue = [];
    if (!Array.isArray(this.db.logs)) this.db.logs = [];
    if (!Array.isArray(this.db.jobs)) this.db.jobs = [];
    if (!Array.isArray(this.db.screened)) this.db.screened = [];
    if (!Array.isArray(this.db.resumeQueue)) this.db.resumeQueue = [];

    // 节奏默认值升级：只有「整组还是老默认值」才动，用户自己调过的一律不碰
    {
      const s = this.db.settings;
      const isOldDefaults =
        Number(s.dailyLimit) === 18 &&
        Number(s.minIntervalSec) === 180 &&
        Number(s.breakMinutes) === 12 &&
        Number(s.scrollDelayMin) === 520;
      if (isOldDefaults) {
        s.dailyLimit = DEFAULT_SETTINGS.dailyLimit;
        s.minIntervalSec = DEFAULT_SETTINGS.minIntervalSec;
        s.jitterPct = DEFAULT_SETTINGS.jitterPct;
        s.breakMinutes = DEFAULT_SETTINGS.breakMinutes;
        s.scrollDelayMin = DEFAULT_SETTINGS.scrollDelayMin;
        s.scrollDelayMax = DEFAULT_SETTINGS.scrollDelayMax;
        console.log('[store] 节奏参数是老默认值，已升级（每日 ' + s.dailyLimit + ' 条 / 间隔 ' + s.minIntervalSec + ' 秒）');
      }
    }

    // 数据保护：**只在主库读不出来时**才用备份兜底（见上面 try/catch）。
    //
    // 这里以前还有一道「保险闸」：发现当前人数比备份里最多那份少一半，
    // 就当成"数据被写坏了"，自动从备份恢复。
    // 结果很糟糕 —— 用户点「批量清除」删掉一批人之后，下次启动人数变少，
    // 保险闸就把删掉的人又恢复回来了，看起来像"永远删不掉"。
    // 用户主动删数据是正常操作，不该被当成故障，所以这道闸已经拆掉。

    this.on('__boot__', () => {});
    return this.db;
  }

  /** 在备份目录里找候选人最多的那份，用来救场 */
  async _rescueBiggestBackup() {
    try {
      const files = (await readdir(this.backupDir)).filter((f) => f.endsWith('.json'));
      let best = null;
      for (const f of files) {
        try {
          const raw = await readFile(path.join(this.backupDir, f), 'utf8');
          const obj = JSON.parse(raw);
          const n = Array.isArray(obj.candidates) ? obj.candidates.length : 0;
          if (n > 0 && (!best || n > best.n)) best = { n, obj, f };
        } catch { /* 单份坏了就跳过 */ }
      }
      if (!best || best.n < 10) return null;
      best.obj.__from = best.f;
      return best.obj;
    } catch {
      return null;
    }
  }


  async _loadWithRecovery() {
    const tryParse = async (p) => {
      const raw = await readFile(p, 'utf8');
      if (!raw.trim()) throw new Error('empty file');
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') throw new Error('bad shape');
      return obj;
    };
    try {
      return await tryParse(this.file);
    } catch (e) {
      // 1) 试 .tmp
      try {
        const obj = await tryParse(this.tmp);
        await this._atomicWrite(this.file, obj);
        return obj;
      } catch {}
      // 2) 试最新备份
      try {
        const files = (await readdir(this.backupDir)).filter((f) => f.endsWith('.json')).sort();
        for (const f of files.reverse()) {
          try {
            const obj = await tryParse(path.join(this.backupDir, f));
            await this._atomicWrite(this.file, obj);
            return obj;
          } catch {}
        }
      } catch {}
      // 3) 全新的库，但把坏文件留档
      try {
        const bad = await readFile(this.file, 'utf8').catch(() => null);
        if (bad) await writeFile(path.join(this.dataDir, `db.corrupt.${Date.now()}.json`), bad, 'utf8');
      } catch {}
      return emptyDb();
    }
  }

  async _atomicWrite(target, obj) {
    const body = JSON.stringify(obj, null, 2);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await writeFile(this.tmp, body, 'utf8');
        await rename(this.tmp, target);
        return;
      } catch (e) {
        if (attempt === 3) throw e;
        await sleep(60 * (attempt + 1));
      }
    }
  }

  on(evt, fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(evt, payload) {
    for (const fn of this.listeners) {
      try { fn(evt, payload); } catch {}
    }
  }

  get version() {
    return this.db.version;
  }

  snapshot() {
    return this.db;
  }

  /** 所有变更都走这里，保证串行 + 落盘 + 通知 */
  async mutate(fn, { silent = false } = {}) {    this._chain = this._chain.then(async () => {
      const result = fn(this.db);
      this.db.version = (this.db.version || 0) + 1;
      this.db.savedAt = Date.now();
      if (this.db.logs.length > MAX_LOGS) this.db.logs = this.db.logs.slice(-MAX_LOGS);
      if (this.db.candidates.length > MAX_CANDIDATES) {
        // 只保留最近的数据，避免无限膨胀
        this.db.candidates = this.db.candidates.slice(-MAX_CANDIDATES);
      }
      await this._dailyBackup();
      await this._atomicWrite(this.file, this.db);
      if (!silent) this._emit('change', { version: this.db.version });
      return result;
    }).catch((e) => {
      this._emit('error', { message: String(e?.message || e) });
      throw e;
    });
    return this._chain;
  }

  /**
   * 只通知前端刷新，不落盘。
   *
   * 采集过程中每采到几个人就要让界面动一下，但 db.json 有 5MB，
   * 每张卡片都原子写一次会把磁盘和 CPU 吃满。所以高频用这个，
   * 真正落盘按批次走 mutate。
   */
  touch() {
    this.db.version = (this.db.version || 0) + 1;
    this.db.savedAt = Date.now();
    this._emit('change', { version: this.db.version, soft: true });
  }

  async _dailyBackup() {
    const day = new Date().toISOString().slice(0, 10);
    if (this._lastBackupDay === day) return;
    this._lastBackupDay = day;
    try {
      const name = `db-${day}-${Date.now()}.json`;
      await copyFile(this.file, path.join(this.backupDir, name)).catch(() => {});
      const files = (await readdir(this.backupDir)).filter((f) => f.startsWith('db-')).sort();
      while (files.length > KEEP_BACKUPS) {
        const f = files.shift();
        await unlink(path.join(this.backupDir, f)).catch(() => {});
      }
    } catch {}
  }

  async manualBackup(label = 'manual') {
    await mkdir(this.backupDir, { recursive: true });
    const name = `db-${label}-${Date.now()}.json`;
    const target = path.join(this.backupDir, name);
    await this._atomicWrite(target, this.db);
    return target;
  }

  log(kind, message, extra = {}) {
    this.db.logs.push({ t: Date.now(), kind, message, ...extra });
    if (this.db.logs.length > MAX_LOGS) this.db.logs = this.db.logs.slice(-MAX_LOGS);
  }

  async flush() {
    await this._chain.catch(() => {});
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function uid(prefix = 'c') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export async function fileSize(p) {
  try {
    const s = await stat(p);
    return s.size;
  } catch {
    return 0;
  }
}
