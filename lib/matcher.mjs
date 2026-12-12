/**
 * matcher.mjs —— 蓝领招聘「人岗匹配」引擎
 * 纯函数、零依赖。所有输入输出都是普通对象，方便单测与前端复用。
 */

export const EDU_RANK = {
  小学: 1, 初中: 1, 高中: 2, 中专: 2, 中技: 2, 技校: 2, 职高: 2, 高职: 3,
  大专: 3, 专科: 3, 本科: 4, 硕士: 5, 博士: 6, 不限: 0,
};

const EDU_WORDS = [
  ['博士', 6], ['硕士', 5], ['研究生', 5], ['本科', 4], ['大专', 3], ['专科', 3], ['高职', 3],
  ['中专', 2], ['中技', 2], ['技校', 2], ['职高', 2], ['高中', 2], ['初中', 1], ['小学', 1],
];

export const ACTIVE_SCORE = [
  [/刚刚活跃|在线|刚刚在线/, 100, '刚刚活跃'],
  [/今日活跃|今天活跃|今日在线/, 88, '今日活跃'],
  [/3日内活跃|三日内活跃|本周活跃/, 68, '近期活跃'],
  [/本周内活跃/, 58, '本周活跃'],
  [/月内活跃|1月内活跃/, 40, '月内活跃'],
  [/.*/, 32, '活跃度未知'],
];

const CITY_HINTS = [
  '北京', '上海', '广州', '深圳', '天津', '重庆', '杭州', '南京', '苏州', '无锡', '常州', '南通',
  '徐州', '扬州', '镇江', '泰州', '盐城', '淮安', '连云港', '宿迁', '宁波', '温州', '嘉兴', '湖州',
  '绍兴', '金华', '台州', '合肥', '芜湖', '福州', '厦门', '泉州', '南昌', '济南', '青岛', '烟台',
  '潍坊', '淄博', '临沂', '济宁', '泰安', '威海', '日照', '德州', '聊城', '滨州', '菏泽', '枣庄',
  '东营', '郑州', '洛阳', '武汉', '长沙', '株洲', '成都', '绵阳', '西安', '咸阳', '太原', '石家庄',
  '唐山', '保定', '廊坊', '沧州', '邯郸', '沈阳', '大连', '鞍山', '长春', '哈尔滨', '大庆', '昆明',
  '贵阳', '南宁', '柳州', '海口', '兰州', '银川', '西宁', '乌鲁木齐', '呼和浩特', '东莞', '佛山',
  '中山', '珠海', '惠州', '汕头', '揭阳', '江门', '肇庆', '湛江', '茂名', '昆山', '常熟', '张家港',
  '太仓', '吴江', '慈溪', '余姚', '义乌', '诸暨', '晋江', '慈利', '章丘', '胶州', '即墨', '平度',
];

/* ------------------------------------------------------------------ *
 * 文本归一化
 * ------------------------------------------------------------------ */
export function norm(input) {
  if (input == null) return '';
  return String(input)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ *
 * 字段解析器
 * ------------------------------------------------------------------ */
export function parseEdu(text) {
  const t = norm(text);
  for (const [word, rank] of EDU_WORDS) {
    if (t.includes(word)) return { label: word, rank };
  }
  return { label: '', rank: 0 };
}

export function parseAge(text) {
  const t = norm(text);
  const m = t.match(/(\d{2})\s*岁/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 15 && n <= 70) return n;
  }
  return null;
}

export function parseGender(text) {
  const t = norm(text);
  if (/性别[:：]?\s*男|^男\b|\b男\b/.test(t)) return '男';
  if (/性别[:：]?\s*女|^女\b|\b女\b/.test(t)) return '女';
  if (t.includes('先生')) return '男';
  if (t.includes('女士')) return '女';
  return '';
}

/** 解析 6-8K / 6000-8000元/月 / 8千-1万 / 面议 */
export function parseSalary(text) {
  const t = norm(text);
  if (!t) return { min: null, max: null, negotiable: false, raw: '' };
  if (/面议|电话沟通|薪资面谈/.test(t)) {
    return { min: null, max: null, negotiable: true, raw: t };
  }
  const unitMap = (u, n) => {
    if (!u) return n >= 1000 ? n : n * 1000;
    if (u === '万') return n * 10000;
    if (/[kK千]/.test(u)) return n * 1000;
    return n;
  };
  let m = t.match(/(\d+(?:\.\d+)?)\s*(?:-|~|到|至)\s*(\d+(?:\.\d+)?)\s*([kK千万]?)/);
  if (m) {
    const min = unitMap(m[3], Number(m[1]));
    const max = unitMap(m[3], Number(m[2]));
    return { min, max: Math.max(min, max), negotiable: false, raw: m[0] };
  }
  m = t.match(/(\d+(?:\.\d+)?)\s*([kK千万]?)\s*(?:以上|起)/);
  if (m) {
    const min = unitMap(m[2], Number(m[1]));
    return { min, max: null, negotiable: false, raw: m[0] };
  }
  m = t.match(/(\d+(?:\.\d+)?)\s*([kK千万])\s*(?:\/月|\/每个月|每月)?/);
  if (m) {
    const v = unitMap(m[2], Number(m[1]));
    return { min: v, max: v, negotiable: false, raw: m[0] };
  }
  return { min: null, max: null, negotiable: false, raw: '' };
}

/** 解析经验年限：3年 / 3年以上 / 应届 / 无经验 */
export function parseExpYears(text) {
  const t = norm(text);
  if (/应届|无经验|在校生/.test(t)) return 0;
  const m = t.match(/(\d{1,2})\s*年(?:以上)?(?:经验|工作经验)?/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 0 && n <= 45) return n;
  }
  return null;
}

export function parseCity(text) {
  const t = norm(text);
  const hits = CITY_HINTS.filter((c) => t.includes(c));
  if (!hits.length) return '';
  // 取最长（更具体）的城市名，例如「潍坊」优先于「潍」
  hits.sort((a, b) => b.length - a.length);
  return hits[0];
}

export function matchActive(text) {
  const t = norm(text);
  for (const [re, score, label] of ACTIVE_SCORE) {
    if (re.test(t)) return { score, label };
  }
  return { score: 32, label: '活跃度未知' };
}

export function splitTags(text) {
  return norm(text)
    .split(/[，,、/|;；\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 12);
}

/* ------------------------------------------------------------------ *
 * 卡片文本解析（粘贴导入 / 扩展兜底）
 * ------------------------------------------------------------------ */
const NOISE = /^(详情|查看|沟通|打招呼|立即沟通|收藏|举报|展开|收起|更多|换一批|刷新|下一页|上一页)$/;
const NAME_STOP = new Set([
  '在线', '刚刚活跃', '今日活跃', '本周活跃', '月内活跃', '热搜牛人推荐', '推荐', '最新', '筛选',
  '大专', '本科', '中专', '高中', '初中', '硕士', '博士', '中技', '技校', '职高', '小学',
  '离职', '在职', '期望', '优势', '牛人', '新牛人', '已认证', '实名认证', '在线简历', '面议',
  '打招呼', '立即沟通', '沟通', '收藏', '不合适', '更多', '详情', '查看更多', '热搜', '推荐牛人',
]);

/** 从卡片行里挑出姓名：BOSS 卡片第一行常是薪资标签，姓名在「姓名 在线」这一行 */
function pickName(lines) {
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    const tokens = String(lines[i] || '').split(/[\s|｜·,，]+/).filter(Boolean);
    for (const t of tokens) {
      if (!/^[\u4e00-\u9fa5·]{2,4}$/.test(t)) continue;
      if (NAME_STOP.has(t)) continue;
      if (/^[¥￥]/.test(t)) continue;
      return t;
    }
  }
  return '';
}

export function parseCardBlock(block) {
  // 兼容两种入参：
  //   字符串 = 卡片纯文本
  //   对象   = { rawText, contacted, avatar, profileUrl, domIndex }
  // 之前只支持字符串，浏览器那边算好的 contacted 到这里就丢了，
  // 所以「之前沟通过的直接淘汰」开关永远不生效。
  const isObj = block && typeof block === 'object';
  const src = isObj ? String(block.rawText || '') : String(block || '');

  const lines = src
    .split(/\r?\n/)
    .map((l) => norm(l))
    .filter(Boolean)
    .filter((l) => !NOISE.test(l));

  const raw = lines.join('\n');
  const cand = {
    name: '', gender: '', age: null, eduLabel: '', eduRank: 0,
    expYears: null, expectJob: '', expectSalaryMin: null, expectSalaryMax: null,
    salaryNegotiable: false, expectCity: '', activeText: '', activeScore: 32,
    jobStatus: '', jobStatusType: '',
    advantageTags: [], workHistory: [], rawText: raw, profileUrl: '', avatar: '',
    contacted: false,
  };

  // 浏览器侧算好的字段直接用，别在文本里再猜一遍
  if (isObj) {
    cand.contacted = !!block.contacted;
    if (block.avatar) cand.avatar = block.avatar;
    if (block.profileUrl) cand.profileUrl = block.profileUrl;
    if (block.domIndex != null) cand.domIndex = block.domIndex;
    if (block.gender) cand.gender = block.gender;
  }

  // 姓名：逐行挑，跳过薪资标签与状态词
  cand.name = pickName(lines);

  cand.age = parseAge(raw);
  cand.gender = parseGender(raw);
  const edu = parseEdu(raw.replace(/期望|薪资|职位/g, ''));
  cand.eduLabel = edu.label;
  cand.eduRank = edu.rank;

  // 经验：优先「N年经验」或整行就是「N年」
  const expLine = lines.find((l) => /^\d{1,2}年(?:以上)?$/.test(l));
  cand.expYears = expLine ? Number(expLine.match(/\d+/)[0]) : parseExpYears(raw.match(/\d{1,2}\s*年(?:以上)?(?:经验)?/)?.[0] || '');

  // 期望职位：BOSS 卡片是「期望」单独一行，下一行是「城市 职位」
  let jobText = '';
  const labeled = lines.find((l) => /^(期望职位|期望岗位|求职意向)[:：]/.test(l));
  if (labeled) {
    jobText = labeled.replace(/^(期望职位|期望岗位|求职意向)[:：]?/, '').trim();
  } else {
    const i = lines.findIndex((l) => /^期望[:：]?$/.test(l));
    if (i >= 0 && lines[i + 1]) jobText = lines[i + 1];
    else {
      const j = lines.find((l) => /^期望/.test(l) && l.length < 60);
      if (j) jobText = j.replace(/^期望[:：]?/, '').trim();
    }
  }
  if (jobText) {
    // 「东莞 质量管理/测试工程师」→ 第一段是期望城市，其余是职位
    const seg = jobText.split(/\s+/);
    if (seg.length > 1 && /^[\u4e00-\u9fa5]{2,4}$/.test(seg[0])) {
      if (!cand.expectCity) cand.expectCity = seg[0];
      jobText = seg.slice(1).join(' ');
    }
    const c = parseCity(jobText);
    if (c) jobText = jobText.replace(c, '').trim();
    jobText = jobText.replace(/^[|｜·\-\s]+/, '').trim();
    cand.expectJob = jobText.slice(0, 40);
  }
  if (!cand.expectJob) {
    const idx = lines.findIndex((l) => /普工|操作工|技工|叉车|焊工|电工|质检|仓管|包装|组装|数控|钳工|司机|保安|厨师|缝纫|注塑|冲压|打磨|喷涂|学徒|机修|维修|班长|组长|生产|车间|流水线|质量|品质|工程师|测试/.test(l));
    if (idx >= 0) cand.expectJob = lines[idx].slice(0, 40);
  }

  // 薪资
  const sal = parseSalary(raw);
  cand.expectSalaryMin = sal.min;
  cand.expectSalaryMax = sal.max;
  cand.salaryNegotiable = sal.negotiable;

  // 城市（期望行里已经取到的话就不覆盖）
  if (!cand.expectCity) {
    const cityLine = lines.find((l) => /^(期望城市|期望地点|所在地|现居)[:：]/.test(l));
    cand.expectCity = parseCity(cityLine || raw);
  }

  // 活跃
  const act = matchActive(raw);
  cand.activeText = act.label;
  cand.activeScore = act.score;

  // 在职状态：卡片上形如「在职-月内到岗」「离职-随时到岗」
  const stM = String(raw || '').match(/(离职|在职)\s*[-—–]\s*([^\s\n]{2,10})/);
  if (stM) {
    cand.jobStatusType = stM[1];
    cand.jobStatus = stM[1] + '-' + stM[2];
  }

  // 优势标签：BOSS 卡片同样是「优势」单独一行，后面接一段文字或若干短标签
  const tagIdx = lines.findIndex((l) => /^(优势|标签|个人优势|亮点)[:：]?$/.test(l));
  if (tagIdx >= 0) {
    const after = lines.slice(tagIdx + 1, tagIdx + 10);
    const short = after.filter((l) => l.length >= 2 && l.length <= 14 && !/^\d+[.、]/.test(l));
    cand.advantageTags = short.length ? short.slice(0, 8) : (after[0] ? [after[0].slice(0, 36)] : []);
  } else {
    const tagLine = lines.find((l) => /^(优势|标签|个人优势|亮点)[:：]/.test(l));
    if (tagLine) cand.advantageTags = splitTags(tagLine.replace(/^(优势|标签|个人优势|亮点)[:：]?/, ''));
  }
  if (!cand.advantageTags.length) {
    const short = lines.filter((l) => l.length <= 12 && /[\u4e00-\u9fa5]/.test(l) && !/岁|年|学历|期望|薪资|活跃|中专|大专|本科|高中|初中/.test(l));
    if (short.length) cand.advantageTags = short.slice(0, 6);
  }

  // 工作经历：BOSS 卡片有两种排版
  //   A. 「2022.10 - 2026.11  公司 · 职位」（同一行）
  //   B. 「2022.10 2026.11」一行，下一行才是「公司 职位」（用空格分隔，没有横杠）
  const workRe = /(\d{4}[.\-/年]\d{1,2})\s*(?:-|~|—|–|至|到)?\s*(\d{4}[.\-/年]\d{1,2}|至今)/;
  const isDateLine = (l) => !!String(l).match(workRe) && String(l).replace(workRe, '').trim().length < 2;
  for (let li = 0; li < lines.length; li++) {
    const l = lines[li];
    const m = l.match(workRe);
    if (!m) continue;
    const dur = estimateMonths(m[1], m[2]);
    const rest = l.replace(workRe, '').trim();
    if (rest.length >= 2) {
      cand.workHistory.push({ text: rest, months: dur, start: m[1], end: m[2] });
    } else {
      // 日期单独一行 → 公司职位在下一行
      const next = String(lines[li + 1] || '').trim();
      if (next && !isDateLine(next) && next.length <= 40 && !/^(打招呼|期望|优势)$/.test(next)) {
        cand.workHistory.push({ text: next, months: dur, start: m[1], end: m[2] });
        li++;
      }
    }
  }

  // 补充：把「像公司名」的短行也收进来（很多卡片没有日期，只有厂名一行）
  const seenWork = new Set(workTexts(cand).map((w) => String(w || '').trim()));
  for (const l of lines) {
    if (seenWork.has(l)) continue;
    if (l.length < 2 || l.length > 30) continue;
    if (/岁|学历|期望|优势|活跃|中专|大专|本科|高中|初中|年经验|月薪|面议|打招呼/.test(l)) continue;
    if (workRe.test(l)) continue;
    if (/(有限公司|工厂|厂|集团|车间|科技|实业|股份|电子|精密|模具|塑胶|五金|新能源|医疗|半导体|家具|纺织|机械|包装|印刷|CNC|SMT|PCB|LED)/i.test(l)) {
      cand.workHistory.push({ text: l, months: null });
      seenWork.add(l);
    }
  }
  return cand;
}

function estimateMonths(startText, endText) {
  const toYm = (s) => {
    if (!s) return null;
    if (/至今/.test(s)) return null;
    const m = String(s).match(/(\d{4})[.\-/年]?(\d{1,2})?/);
    if (!m) return null;
    return { y: Number(m[1]), m: Number(m[2] || 6) };
  };
  const a = toYm(startText);
  let b = toYm(endText);
  if (!b) {
    const now = new Date();
    b = { y: now.getFullYear(), m: now.getMonth() + 1 };
  }
  if (!a) return null;
  const months = (b.y - a.y) * 12 + (b.m - a.m);
  return months > 0 && months < 600 ? months : null;
}

/** 一段文本里可能包含多张卡片（空行分隔） */
export function parseCardText(text) {
  const blocks = String(text || '')
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter((b) => b.length >= 8);
  const pool = blocks.length > 1 ? blocks : chunkByCard(text);
  return pool.map(parseCardBlock).filter((c) => c.name || c.age || c.expectJob);
}

/** 没有空行时，用「姓名 + N岁」重新切分 */
function chunkByCard(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let buf = [];
  const isHead = (l) => /^[\u4e00-\u9fa5·]{2,5}$/.test(norm(l));
  for (const l of lines) {
    if (isHead(l) && buf.length >= 3) {
      out.push(buf.join('\n'));
      buf = [];
    }
    buf.push(l);
  }
  if (buf.length) out.push(buf.join('\n'));
  return out;
}

/* ------------------------------------------------------------------ *
 * 打分
 * ------------------------------------------------------------------ */
function clamp(n, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, n));
}

function normalizeTag(s) {
  return norm(s).toLowerCase();
}

/**
 * 取出工作经历的文本数组。
 *
 * ⚠️ workHistory 里存的可能是**字符串**（parseChatProfile 直接 push 文本），
 *    也可能是对象 { text, months }（后来补的解析结果）。
 *    以前到处无脑 .map((w) => w.text)，字符串取 .text 得到 undefined，
 *    整段工作经历变成空 —— 于是「履历里明明写着 SQE」被判成「缺少必备项 SQE」，
 *    甚至被判成「简历没有工作经历」。
 */
function workTexts(c) {
  return (c.workHistory || [])
    .map((w) => (typeof w === 'string' ? w : (w && w.text) || ''))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
}

function candidateCorpus(c) {
  return normalizeTag(
    [
      c.expectJob,
      (c.advantageTags || []).join(' '),
      workTexts(c).join(' '),
      c.rawText,
      c.rawChatText,   // 采集时存的是这个字段名，之前漏了
      c.jobTitle,      // 沟通职位本身也可能带关键词
    ].filter(Boolean).join(' '),
  );
}

function hitTags(tags, corpus) {
  const hit = [];
  for (const tag of tags || []) {
    const t = normalizeTag(tag);
    if (!t) continue;
    // 支持「A|B」任一命中
    const alts = t.split(/[|｜]/).filter(Boolean);
    if (alts.some((a) => corpus.includes(a))) hit.push(tag);
  }
  return hit;
}

/* ---------- 岗位关键词与同义词（用于「最近一份工作是否匹配」） ---------- */

// 同一个意思的不同写法，命中任一个就算相关
const JOB_SYNONYMS = [
  ['质量', '品质', 'qe', 'qa', 'qc', 'sqe', '品保', '品控'],
  ['工程师', '技术员', '技工', '主管', '领班'],
  ['生产', '产线', '车间', '制造', '组长', '拉长'],
  ['仓库', '仓储', '库房', '物流', '物料'],
  ['销售', '业务', '客户经理', '渠道'],
  ['普工', '操作工', '作业员', '操作员'],
  ['设备', '维修', '机修', '保养'],
  ['采购', '供应商', '供应链'],
];

/** 从岗位配置里提炼关键词：岗位名 + 必备项 + 加分项 */
function jobKeywords(job) {
  const set = new Set();
  const raw = String(job.name || '').replace(/[（(][^）)]*[）)]/g, ' ');
  for (const seg of raw.split(/[\s_\/·\-]+/).filter((x) => x && x.length >= 2)) set.add(seg);
  for (const t of [...(job.mustTags || []), ...(job.plusTags || [])]) {
    const s = String(t || '').trim();
    if (s.length >= 2) set.add(s);
  }
  return [...set];
}

/** 算「最近一份工作」结束到现在的空窗期（月）。返回 null 表示判断不了 */
function gapMonthsSinceLastJob(workHistory) {
  const w = (workHistory || [])[0];
  if (!w) return null;
  const end = String(w.end || '').trim();
  if (!end) return null;
  if (/至今|现在|目前/.test(end)) return 0;          // 还在职，没有空窗
  const m = end.match(/(\d{4})[.\-/年]?(\d{1,2})?/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2] || 6);
  if (!y) return null;
  const now = new Date();
  const months = (now.getFullYear() - y) * 12 + (now.getMonth() + 1 - mo);
  return months > 0 ? months : 0;
}
/** 这段文字（最近一份工作）和岗位是否算相关 */
function recentJobMatches(text, keywords) {
  const t = String(text || '').toLowerCase();
  if (!t) return true;                          // 没写工作内容，不判
  for (const k of keywords) {
    const kk = String(k).toLowerCase();
    if (kk && t.includes(kk)) return true;
    // 同义词组：关键词属于某组、且文字里出现同组任一词，就算命中
    for (const group of JOB_SYNONYMS) {
      if (group.some((w) => kk.includes(w)) && group.some((w) => t.includes(w))) return true;
    }
  }
  return false;
}
export function scoreCandidate(c, job) {
  const reasons = [];
  const risks = [];
  const hardFail = [];
  const parts = [];

  const W = { skill: 30, exp: 20, salary: 15, stability: 15, active: 10, location: 10, ...(job.weights || {}) };
  const sumW = Object.values(W).reduce((a, b) => a + b, 0) || 1;
  const corpus = candidateCorpus(c);

  /* --- 硬性条件 --- */
  const hf = job.hardFilter || {};
  if (hf.age && c.age != null) {
    if (job.ageMax && c.age > job.ageMax) hardFail.push(`年龄 ${c.age} 岁 > 上限 ${job.ageMax} 岁`);
    if (job.ageMin && c.age < job.ageMin) hardFail.push(`年龄 ${c.age} 岁 < 下限 ${job.ageMin} 岁`);
  }
  if (hf.edu && job.eduMin) {
    const need = EDU_RANK[job.eduMin] ?? 0;
    if (need > 0 && (c.eduRank || 0) < need) {
      hardFail.push(`学历 ${c.eduLabel || '未知'} 低于 ${job.eduMin}`);
    }
  }
  if (hf.exclude && (job.excludeTags || []).length) {
    // 排除项有两种用途，得分开放：
    //   ① 不想看的**期望职位**关键词（比如「销售」）→ 只看期望职位，
    //      因为履历里提到销售不代表他求职方向是销售；
    //   ② 不想碰的**公司名**（比如「欣旺达」「富士康」）→ 必须看工作经历，
    //      不然设了等于没设（之前只查期望职位，「欣旺达」永远命中不了）。
    const expText = normalizeTag(c.expectJob || '');
    const workText = normalizeTag(workTexts(c).join(' '));

    const hitExp = [];
    const hitWork = [];
    for (const t of job.excludeTags) {
      const tag = normalizeTag(t);
      if (!tag) continue;
      const alts = tag.split(/[|｜]/).filter(Boolean);
      if (alts.some((a) => expText.includes(a))) hitExp.push(t);
      else if (alts.some((a) => workText.includes(a))) hitWork.push(t);
    }

    if (hitExp.length) hardFail.push(`期望职位命中排除项：${hitExp.join('、')}`);
    if (hitWork.length) hardFail.push(`工作经历命中排除公司：${hitWork.join('、')}`);
  }
  if (hf.must && (job.mustTags || []).length) {
    const missing = (job.mustTags || []).filter((t) => !hitTags([t], corpus).length);
    if (missing.length) hardFail.push(`缺少必备项：${missing.join('、')}`);
  }
  if (hf.city && (job.city || []).length && c.expectCity) {
    if (!job.city.some((city) => c.expectCity.includes(city) || city.includes(c.expectCity))) {
      hardFail.push(`期望城市 ${c.expectCity} 不在 ${job.city.join('/')}`);
    }
  }

  // 期望职位精确匹配：只看候选人「期望」那一栏的职位名，不扫简历全文。
  // 为什么单独做：mustTags 是全简历搜索，简历里顺口提一句也会命中，容易误判。
  const expectJobTags = (job.expectJobTags || []).filter(Boolean);
  let expectJobHits = [];
  if (expectJobTags.length) {
    const ej = String(c.expectJob || '');
    expectJobHits = expectJobTags.filter((t) => ej.includes(t));
    if (hf.expectJob && !expectJobHits.length) {
      hardFail.push(`期望职位「${ej || '未填'}」不含 ${expectJobTags.join('/')}`);
    }
  }

  /* --- 技能/标签匹配 --- */
  const mustHits = hitTags(job.mustTags || [], corpus);
  const plusHits = hitTags(job.plusTags || [], corpus);
  const mustTotal = (job.mustTags || []).length;
  const plusTotal = (job.plusTags || []).length;
  let skill = 55;
  if (mustTotal) skill = 40 + (mustHits.length / mustTotal) * 45;
  if (plusTotal) skill += (plusHits.length / plusTotal) * 18;
  if (!mustTotal && !plusTotal) skill = 60;
  // 期望职位命中：硬性开关关着的时候，这是「想干这行」的最强信号
  if (expectJobHits.length) skill += 12;
  skill = clamp(skill);
  if (mustHits.length) reasons.push(`匹配必备：${mustHits.join('、')}`);
  if (plusHits.length) reasons.push(`加分项：${plusHits.join('、')}`);
  if (expectJobHits.length) reasons.push(`期望职位命中：${expectJobHits.join('、')}`);
  parts.push(['skill', skill]);

  /* --- 经验 --- */
  let expScore = 60;
  const needMin = Number(job.expMin || 0);
  const needMax = Number(job.expMax || 0);
  if (c.expYears != null) {
    if (c.expYears >= needMin && (!needMax || c.expYears <= needMax)) {
      expScore = 100;
      reasons.push(`经验 ${c.expYears} 年，符合 ${needMin}${needMax ? '-' + needMax : '+'} 年要求`);
    } else if (c.expYears < needMin) {
      const gap = needMin - c.expYears;
      expScore = clamp(100 - gap * 22);
      risks.push(`经验 ${c.expYears} 年，低于要求 ${needMin} 年`);
    } else {
      expScore = 82;
      reasons.push(`经验 ${c.expYears} 年，属熟手`);
    }
  } else if (needMin === 0) {
    expScore = 70;
    risks.push('经验年限未标注');
  } else {
    risks.push('经验年限未标注，需电话确认');
  }
  parts.push(['exp', expScore]);

  /* --- 薪资 --- */
  let salScore = 70;
  const budgetMax = Number(job.salaryMax || 0);
  const budgetMin = Number(job.salaryMin || 0);
  const want = c.expectSalaryMax ?? c.expectSalaryMin;
  if (c.salaryNegotiable) {
    salScore = 78;
    reasons.push('薪资可面议，议价空间大');
  } else if (want && budgetMax) {
    if (want <= budgetMax) {
      salScore = 100;
      reasons.push(`期望 ${fmtSalary(c.expectSalaryMin, c.expectSalaryMax)}，在预算内`);
    } else {
      const over = (want - budgetMax) / budgetMax;
      salScore = clamp(100 - over * 180);
      risks.push(`期望 ${fmtSalary(c.expectSalaryMin, c.expectSalaryMax)}，高于预算上限 ${budgetMax} 元`);
    }
    if (budgetMin && want < budgetMin * 0.75) {
      salScore = Math.min(salScore, 72);
      risks.push('期望偏低，留意稳定性/真实性');
    }
  } else if (!want) {
    salScore = 65;
    risks.push('未标注期望薪资');
  }
  parts.push(['salary', salScore]);

  /* --- 需要算完薪资才能判的硬性条件 --- */
  if (hf.salary && budgetMax && want && want > budgetMax) {
    hardFail.push(`期望 ${fmtSalary(c.expectSalaryMin, c.expectSalaryMax)}，高于上限 ${budgetMax} 元`);
  }
  if (hf.exp && Number(job.expMin || 0) > 0 && c.expYears != null && c.expYears < Number(job.expMin)) {
    hardFail.push(`经验 ${c.expYears} 年，低于下限 ${job.expMin} 年`);
  }
  if (hf.contacted && c.contacted) {
    hardFail.push('之前已经沟通过');
  }

  // 排除任职企业：只要在任何一段工作经历里出现过这些企业名，就判不符
  if (hf.company && Array.isArray(job.excludeCompanies) && job.excludeCompanies.length) {
    const works = workTexts(c);
    const allText = works.join(' | ') + ' | ' + String(c.rawText || '');
    const hit = job.excludeCompanies.find((name) => {
      const n = String(name || '').trim();
      return n.length >= 2 && allText.includes(n);
    });
    if (hit) hardFail.push('曾在「' + hit + '」任职');
  }

  // 性别筛选：wantGender = '' 不限 / '男' / '女'（拿不到性别的卡片不判，避免误杀）
  if (hf.gender && job.wantGender) {
    const g = String(c.gender || '');
    if (g && g !== job.wantGender) {
      hardFail.push('性别不符（' + g + '），岗位要的是' + job.wantGender);
    }
  }

  // 在职状态筛选：wantStatus = '' 不限 / 'off' 只要离职 / 'on' 只要在职
  if (hf.status && job.wantStatus) {
    const t = String(c.jobStatusType || '');
    if (t) {
      if (job.wantStatus === 'off' && t === '在职') {
        hardFail.push('目前在职（' + c.jobStatus + '），只要随时到岗的');
      } else if (job.wantStatus === 'on' && t === '离职') {
        hardFail.push('目前离职（' + c.jobStatus + '），只要在职的');
      }
    }
  }

  // 稳定性：平均每份工作的时长低于下限就淘汰（至少要有 2 段经历才判）
  if (hf.stable && Number(job.minTenure || 0) > 0) {
    // 字符串类型的经历没有 months，用 0 顶上会被过滤掉，等同于「没法判」，这是对的
    const durs = (c.workHistory || [])
      .map((w) => (typeof w === 'string' ? null : w && w.months))
      .filter((m) => typeof m === 'number' && m > 0);
    if (durs.length >= 2) {
      const avg = durs.reduce((a, b) => a + b, 0) / durs.length;
      if (avg < Number(job.minTenure)) {
        hardFail.push('平均在职 ' + Math.round(avg) + ' 个月，低于 ' + job.minTenure + ' 个月（不够稳定）');
      }
    }
  }

  // 空窗期上限：最近一份工作结束到现在，超过这个月数就淘汰
  if (hf.gap && Number(job.gapMax || 0) > 0) {
    const gap = gapMonthsSinceLastJob(c.workHistory);
    if (gap != null && gap > Number(job.gapMax)) {
      hardFail.push('空窗期 ' + gap + ' 个月，超过上限 ' + job.gapMax + ' 个月');
    }
  }

  // 最近一份工作是否要和岗位匹配（默认关闭，开关打开才判）
  // 只比对「最近一份」。
  if (hf.recentJob) {
    const works2 = workTexts(c).map((t) => ({ text: t }));
    if (!works2.length) {
      // ⚠️ 不能一读不到就判死。
      // BOSS 的工作经历有时在卡片上、有时在右侧信息区，解析偶尔抓不到；
      // 但「经验 N 年」这个字段基本都读得到。所以：
      //   有经验年数 → 说明人家确实干过活，只是经历明细没解析出来 → 记风险，不淘汰
      //   连经验年数都没有 → 才是真的没工作经历 → 淘汰
      const years = Number(c.expYears);
      if (Number.isFinite(years) && years > 0) {
        risks.push(`工作经历明细没读到（本人填写经验 ${years} 年），按有经历处理`);
      } else {
        hardFail.push('简历没有工作经历');
      }
    } else {
      const recent = String(works2[0].text || '');
      const kws = jobKeywords(job);
      if (kws.length && !recentJobMatches(recent, kws)) {
        hardFail.push('最近一份工作「' + recent.slice(0, 24) + '」与岗位不匹配');
      }
    }
  }

  /* --- 稳定性 --- */
  let stab = 72;
  const works = workTexts(c).map((t) => ({ text: t }));
  const durs = works.map((w) => w.months).filter((m) => typeof m === 'number' && m > 0);
  if (durs.length >= 2) {
    const avg = durs.reduce((a, b) => a + b, 0) / durs.length;
    const shortJobs = durs.filter((d) => d < 6).length;
    stab = clamp(40 + Math.min(avg, 36) * 1.6 - shortJobs * 12);
    if (avg >= 18 && shortJobs === 0) reasons.push(`平均在职 ${Math.round(avg)} 个月，稳定性好`);
    if (shortJobs >= 2) risks.push(`有 ${shortJobs} 段不足半年的经历，关注离职原因`);
  } else if (works.length === 0) {
    // 列表页卡片通常只有年限、没有逐段明细，不因此扣分
    if (c.expYears != null && c.expYears >= 3) stab = 72;
    else if (c.expYears != null) stab = 64;
    else { stab = 58; risks.push('工作经历信息较少'); }
  }
  if (/频繁跳槽|多次离职/.test(c.rawText || '')) {
    stab = clamp(stab - 15);
    risks.push('简历含跳槽相关描述');
  }
  parts.push(['stability', stab]);

  /* --- 活跃度 --- */
  parts.push(['active', clamp(c.activeScore ?? 45)]);
  if ((c.activeScore ?? 0) >= 88) reasons.push(`沟通意愿高（${c.activeText}）`);

  /* --- 地点 --- */
  let loc = 70;
  if ((job.city || []).length && c.expectCity) {
    if (job.city.some((city) => c.expectCity.includes(city) || city.includes(c.expectCity))) {
      loc = 100;
      reasons.push(`地点匹配（${c.expectCity}）`);
    } else {
      loc = 32;
      risks.push(`期望地点 ${c.expectCity}，与岗位城市不一致`);
    }
  } else if ((job.city || []).length && !c.expectCity) {
    loc = 55;
  }
  // 住宿/通勤相关关键词
  if (/包住|提供住宿|住厂|宿舍/.test(corpus) && /包住|住宿|宿舍/.test(normalizeTag(job.welfare || ''))) {
    loc = Math.min(100, loc + 6);
  }
  parts.push(['location', loc]);

  /* --- 加权 --- */
  let score = parts.reduce((acc, [k, v]) => acc + v * (W[k] || 0), 0) / sumW;
  if (hardFail.length) score = Math.min(score, 35);
  score = Math.round(clamp(score));

  /* --- 信息完整度：字段残缺的卡片不该排在前面 --- */
  const filled = ['name', 'age', 'eduLabel', 'expYears', 'expectJob', 'expectSalaryMin', 'expectCity']
    .filter((k) => c[k] !== null && c[k] !== undefined && c[k] !== '');
  const completeness = filled.length / 7;
  if (completeness <= 0.42 && !hardFail.length) {
    score = Math.min(score, 52);
    risks.push('简历信息残缺，建议打开详情再判断');
  } else if (completeness <= 0.7 && !hardFail.length) {
    score = Math.round(score * 0.94);
  }
  score = Math.round(clamp(score));

  const grade = hardFail.length ? 'C' : score >= 80 ? 'A' : score >= 62 ? 'B' : 'C';
  // 只分两类：过没过硬性条件（不再区分优先/可以考虑）
  const tag = hardFail.length ? '不符合' : '符合条件';

  return {
    score, grade, tag,
    reasons: dedupe(reasons).slice(0, 4),
    risks: dedupe(risks).slice(0, 3),
    hardFail,
    breakdown: Object.fromEntries(parts.map(([k, v]) => [k, Math.round(v)])),
  };
}

function dedupe(arr) {
  return [...new Set(arr.filter(Boolean))];
}

export function fmtSalary(min, max) {
  const k = (n) => (n == null ? '' : n >= 1000 ? `${Math.round(n / 1000)}K` : `${n}`);
  if (min != null && max != null && min !== max) return `${k(min)}-${k(max)}`;
  if (min != null) return `${k(min)}起`;
  return '未标注';
}

/** 批量打分 + 排序 */
export function rankCandidates(candidates, job) {
  return candidates
    .map((c) => {
      const r = scoreCandidate(c, job);
      return { ...c, ...r, updatedAt: Date.now() };
    })
    .sort((a, b) => b.score - a.score);
}
