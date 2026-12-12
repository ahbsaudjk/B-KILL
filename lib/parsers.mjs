/**
 * parsers.mjs —— 两个「人话 → 结构化」的解析器
 *
 * 1. parseJobText：把 HR 粘上来的一大段岗位信息，拆成页面上的各个输入框
 */

/* ================================================================== *
 * 一、岗位信息解析
 * ================================================================== */

const CITY_LIST = [
  '北京', '上海', '广州', '深圳', '天津', '重庆', '杭州', '南京', '苏州', '无锡', '常州', '南通',
  '徐州', '扬州', '镇江', '泰州', '盐城', '淮安', '连云港', '宿迁', '宁波', '温州', '嘉兴', '湖州',
  '绍兴', '金华', '台州', '合肥', '芜湖', '蚌埠', '福州', '厦门', '泉州', '南昌', '济南', '青岛',
  '烟台', '潍坊', '淄博', '临沂', '济宁', '泰安', '威海', '日照', '德州', '聊城', '滨州', '菏泽',
  '枣庄', '东营', '郑州', '洛阳', '武汉', '长沙', '株洲', '成都', '绵阳', '西安', '咸阳', '太原',
  '石家庄', '唐山', '保定', '廊坊', '沧州', '邯郸', '沈阳', '大连', '鞍山', '长春', '哈尔滨', '大庆',
  '昆明', '贵阳', '南宁', '柳州', '海口', '兰州', '银川', '西宁', '乌鲁木齐', '呼和浩特', '东莞',
  '佛山', '中山', '珠海', '惠州', '汕头', '揭阳', '江门', '肇庆', '湛江', '茂名', '昆山', '常熟',
  '张家港', '太仓', '吴江', '慈溪', '余姚', '义乌', '诸暨', '晋江', '德阳', '南充', '绵竹',
];

const EDU_ORDER = ['小学', '初中', '高中', '中专', '中技', '技校', '职高', '高职', '大专', '专科', '本科', '硕士', '博士'];

/** 蓝领 + 质量岗常见技能词，用于从大段文字里抽关键词 */
const SKILL_LEXICON = [
  // 质量管理
  '质量管理', 'SQE', 'IQC', 'OQC', 'IPQC', 'QE', 'QC', '8D', 'FMEA', 'PPAP', 'MSA', 'SPC', 'APQP',
  'QC七大手法', '来料检验', '供应商管理', '客诉处理', '制程管控', '质量体系', 'ISO9001', 'IATF16949',
  '过程审核', '体系审核', '异常处理', '不良分析', '抽样检验', '品质管理', '检验标准',
  // 蓝领工种
  '普工', '操作工', '装配', '包装', '质检', '叉车', '叉车证', '焊工', '电工', '机修', '数控',
  '注塑', '冲压', '打磨', '喷涂', '缝纫', '仓管', '物料', '搬运', '学徒', '流水线', '机台', '组装',
  // 劳动条件
  '两班倒', '长白班', '三班倒', '夜班', '站班', '坐班', '能加班', '加班多', '能吃苦', '稳定性',
  '包住', '包吃', '住宿', '五险一金', '五险', '社保', '工时', '计件',
];

const FIELD_ALIASES = {
  name: ['岗位名称', '职位名称', '招聘岗位', '岗位', '职位', '工种'],
  city: ['工作地点', '上班地点', '工作城市', '城市', '地点', '所在地', '地址'],
  salary: ['薪资范围', '薪资', '工资', '月薪', '待遇', '薪酬', '综合薪资', '到手'],
  age: ['年龄要求', '年龄', '年纪'],
  edu: ['学历要求', '学历', '文化程度'],
  exp: ['经验要求', '工作经验', '经验', '年限'],
  skill: ['技能要求', '任职要求', '岗位要求', '加分项', '要求', '技能', '优先'],
  welfare: ['福利待遇', '福利', '补贴'],
  shift: ['班制', '班次', '作息', '工作时间'],
  duty: ['岗位职责', '工作内容', '职位描述', '岗位描述', '职责', '描述'],
};

function matchAlias(line) {
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const a of aliases) {
      const re = new RegExp(`^\\s*[【\\[]?\\s*${a}\\s*[】\\]]?\\s*[:：]\\s*`, 'i');
      if (re.test(line)) {
        return { field, value: line.replace(re, '').trim() };
      }
    }
  }
  // "【岗位职责】" 这种标题行
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const a of aliases) {
      if (new RegExp(`^\\s*[【\\[]\\s*${a}\\s*[】\\]]\\s*$`).test(line)) return { field, value: '' };
    }
  }
  return null;
}

function parseRange(text) {
  let m = text.match(/(\d{1,2})\s*[-~～到至]\s*(\d{1,2})/);
  if (m) return { min: Number(m[1]), max: Number(m[2]) };
  m = text.match(/(\d{1,2})\s*(?:岁)?\s*(?:以下|以内)/);
  if (m) return { min: 0, max: Number(m[1]) };
  m = text.match(/(\d{1,2})\s*(?:岁)?\s*(?:以上)/);
  if (m) return { min: Number(m[1]), max: 0 };
  m = text.match(/(\d{1,2})\s*(?:岁)?/);
  if (m) return { min: Number(m[1]), max: 0 };
  return null;
}

function parseSalaryText(text) {
  const t = String(text || '');
  if (/面议/.test(t)) return { min: 0, max: 0, negotiable: true };
  let m = t.match(/(\d+(?:\.\d+)?)\s*[-~～到至]\s*(\d+(?:\.\d+)?)\s*([kK千万])/);
  if (m) {
    const u = m[3] === '万' ? 10000 : 1000;
    const v1 = Number(m[1]) * u;
    const v2 = Number(m[2]) * u;
    return { min: Math.round(v1), max: Math.round(v2), negotiable: false };
  }
  m = t.match(/(\d{4,6})\s*[-~～到至]\s*(\d{4,6})/);
  if (m) return { min: Number(m[1]), max: Number(m[2]), negotiable: false };
  m = t.match(/(\d+(?:\.\d+)?)\s*([kK千万])/);
  if (m) {
    const v = Math.round(Number(m[1]) * (m[2] === '万' ? 10000 : 1000));
    return { min: v, max: 0, negotiable: false };
  }
  m = t.match(/(\d{4,6})/);
  if (m) return { min: Number(m[1]), max: 0, negotiable: false };
  return { min: 0, max: 0, negotiable: false };
}

function parseEduText(text) {
  const t = String(text || '');
  for (const e of EDU_ORDER) {
    if (t.includes(e)) return e === '专科' ? '大专' : e === '高职' ? '大专' : e;
  }
  return '';
}

function parseExpText(text) {
  const t = String(text || '');
  if (/不限|无要求|均可/.test(t)) return { min: 0, max: 0 };
  const m = t.match(/(\d{1,2})\s*[-~～到至]\s*(\d{1,2})\s*年/);
  if (m) return { min: Number(m[1]), max: Number(m[2]) };
  const m2 = t.match(/(\d{1,2})\s*年以上/);
  if (m2) return { min: Number(m2[1]), max: 0 };
  const m3 = t.match(/(\d{1,2})\s*年/);
  if (m3) return { min: Number(m3[1]), max: 0 };
  return { min: 0, max: 0 };
}

function pickCities(text) {
  const found = [];
  for (const c of CITY_LIST) {
    if (String(text || '').includes(c) && !found.includes(c)) found.push(c);
  }
  return found.slice(0, 4);
}

function pickSkills(text) {
  const t = String(text || '').toUpperCase();
  const hits = [];
  for (const w of SKILL_LEXICON) {
    const key = w.toUpperCase();
    if (t.includes(key) && !hits.includes(w)) hits.push(w);
  }
  return hits;
}

/**
 * 主入口：把一大段岗位信息拆成结构化字段
 * @returns {{fields:object, matched:string[], missing:string[], confidence:number}}
 */
export function parseJobText(raw) {
  const text = String(raw || '').replace(/\r/g, '');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  const slots = { name: '', city: '', salary: '', age: '', edu: '', exp: '', skill: '', welfare: '', shift: '', duty: '' };
  let current = '';

  for (const line of lines) {
    const hit = matchAlias(line);
    if (hit) {
      current = hit.field;
      if (hit.value) slots[hit.field] = slots[hit.field] ? `${slots[hit.field]} ${hit.value}` : hit.value;
      continue;
    }
    if (current) {
      slots[current] = slots[current] ? `${slots[current]}\n${line}` : line;
    }
  }

  const out = {
    name: '', city: [], salaryMin: 0, salaryMax: 0,
    ageMin: 0, ageMax: 0, eduMin: '', expMin: 0, expMax: 0,
    mustTags: [], plusTags: [], excludeTags: [], welfare: '', shift: '', jd: '',
  };
  const matched = [];
  const missing = [];

  /* ---- 岗位名称 ---- */
  if (slots.name) {
    out.name = slots.name.split(/\n/)[0].replace(/^[【\[]|[】\]]$/g, '').trim().slice(0, 50);
  } else {
    // 没有显式字段：先看「招聘/招 XX」句式，再找第一行像岗位名的短句
    const hire = text.match(/(?:招聘|急招|诚聘|聘请|招收|招)\s*([\u4e00-\u9fa5A-Za-z/]{2,12})/);
    if (hire) out.name = hire[1].trim();
  }
  if (!out.name) {
    const cand = lines.find((l) => l.length <= 30 && /(工|师|员|主管|经理|技术员|操作|学徒|组长|班长)$/.test(l));
    if (cand) out.name = cand.replace(/^[【\[]|[】\]]$/g, '').trim();
  }
  if (!out.name && lines[0] && lines[0].length <= 24) out.name = lines[0].slice(0, 24);
  out.name ? matched.push('岗位名称') : missing.push('岗位名称');

  /* ---- 城市 ---- */
  let cities = pickCities(slots.city);
  if (!cities.length) cities = pickCities(text);
  out.city = cities;
  cities.length ? matched.push('城市') : missing.push('城市');

  /* ---- 薪资 ---- */
  let sal = parseSalaryText(slots.salary);
  if (!sal.min && !sal.negotiable) sal = parseSalaryText(text);
  out.salaryMin = sal.min;
  out.salaryMax = sal.max;
  (sal.min || sal.negotiable) ? matched.push('薪资') : missing.push('薪资');

  /* ---- 年龄 ---- */
  const ageRange = parseRange(slots.age || (text.match(/\d{2}\s*[-~～到至]\s*\d{2}\s*岁/)?.[0] || ''));
  if (ageRange) {
    out.ageMin = ageRange.min;
    out.ageMax = ageRange.max;
    matched.push('年龄');
  } else missing.push('年龄');

  /* ---- 学历 ---- */
  out.eduMin = parseEduText(slots.edu || text);
  out.eduMin ? matched.push('学历') : missing.push('学历');

  /* ---- 经验 ---- */
  const expRange = parseExpText(slots.exp || (text.match(/\d{1,2}\s*[-~～到至]?\s*\d{0,2}\s*年(?:以上)?/)?.[0] || ''));
  if (slots.exp || expRange.min) {
    out.expMin = expRange.min;
    out.expMax = expRange.max;
    matched.push('经验');
  } else missing.push('经验');

  /* ---- 关键词 ---- */
  const skillText = [slots.skill, slots.duty, text].join(' ');
  const skills = pickSkills(skillText);
  out.plusTags = skills.slice(0, 12);
  skills.length ? matched.push('关键词') : missing.push('关键词');

  /* ---- 福利 / 班制 ---- */
  out.welfare = (slots.welfare || '').replace(/\n/g, ' ').slice(0, 120);
  if (!out.welfare) {
    const wk = ['包住', '包吃', '五险一金', '五险', '社保', '双休', '住宿', '餐补', '加班费'].filter((w) => text.includes(w));
    out.welfare = wk.join(' ');
  }
  out.welfare ? matched.push('福利') : missing.push('福利');

  const shiftMatch = text.match(/(两班倒|长白班|三班倒|白夜班|白班|夜班|坐班|站班)/);
  out.shift = slots.shift || shiftMatch?.[1] || '';
  out.shift ? matched.push('班制') : missing.push('班制');

  /* ---- 排除词：只采纳用户明确写的「不考虑/不要/排除」 ---- */
  const ex = text.match(/(?:不考虑|不要|排除|不接受|谢绝)[:：]?\s*([^\n。；;]{2,40})/);
  if (ex) {
    out.excludeTags = ex[1].split(/[、,，/\s]+/).filter((s) => s.length >= 2).slice(0, 8);
  }

  /* ---- 岗位描述 ---- */
  out.jd = slots.duty ? slots.duty.slice(0, 800) : text.slice(0, 800);

  const total = 9;
  const confidence = Math.round((matched.length / total) * 100) / 100;
  return { fields: out, matched, missing, confidence };
}

/* ================================================================== */
/* 二、抓取反馈 → 参数调整建议                                          */
/* ================================================================== */

const FEEDBACK_RULES = [
  {
    re: /姓名|名字|认错/,
    id: 'name',
    advice: '姓名多半是被卡片上的薪资标签或状态词挤掉了，检查一下抓取区域',
  },
  {
    re: /年龄/,
    id: 'age',
    advice: '年龄范围可以上下各放宽两岁看看',
  },
  {
    re: /学历/,
    id: 'edu',
    advice: '学历门槛卡太严，可以往下降一档',
  },
  {
    re: /经验|年限|工作几年/,
    id: 'exp',
    advice: '经验下限可以少一年',
  },
  {
    re: /薪资|工资|待遇/,
    id: 'salary',
    advice: '薪资上限可以上调 20%',
  },
  {
    re: /城市|地点|异地|外地/,
    id: 'city',
    advice: '城市这条建议关掉硬性拦截，只作为加分',
  },
  {
    re: /不该推荐|不合适|不匹配|招错/,
    id: 'exclude',
    advice: '把这类人期望的岗位加进排除词，以后不再推荐',
  },
  {
    re: /漏|没找到|好的人|错过/,
    id: 'miss',
    advice: '把这人的优势关键词加进加分项，让同类人更容易冒头',
  },
];

const EDU_STEPS = ['初中', '高中', '中专', '中技', '大专', '本科'];

/**
 * 分析一条反馈，返回诊断 + 可执行的参数补丁
 * 返回结构要和前端 openFeedback 对上：{ summary, changes, issues, patch }
 */
export function analyzeFeedback({ reason, candidate, job }) {
  const text = String(reason || '');
  const summary = [];
  const changes = [];
  const issues = [];
  const patch = {};
  const j = job || {};

  for (const rule of FEEDBACK_RULES) {
    if (!rule.re.test(text)) continue;
    issues.push({ id: rule.id, advice: rule.advice });

    if (rule.id === 'age') {
      const lo = Number(j.ageMin || 0);
      const hi = Number(j.ageMax || 0);
      if (lo > 0 || hi > 0) {
        patch.ageMin = Math.max(16, lo - 2);
        patch.ageMax = hi + 2;
        summary.push(`当前年龄范围 ${lo}-${hi} 岁`);
        changes.push(`年龄放宽到 ${patch.ageMin}-${patch.ageMax} 岁`);
      }
    }

    if (rule.id === 'edu' && j.eduMin) {
      const i = EDU_STEPS.indexOf(j.eduMin);
      if (i > 0) {
        patch.eduMin = EDU_STEPS[i - 1];
        summary.push(`当前学历要求 ${j.eduMin}`);
        changes.push(`学历门槛降到 ${patch.eduMin}`);
      }
    }

    if (rule.id === 'exp') {
      const v = Number(j.expMin || 0);
      if (v > 0) {
        patch.expMin = Math.max(0, v - 1);
        summary.push(`当前经验下限 ${v} 年`);
        changes.push(`经验下限降到 ${patch.expMin} 年`);
      }
    }

    if (rule.id === 'salary') {
      const v = Number(j.salaryMax || 0);
      if (v > 0) {
        patch.salaryMax = Math.round(v * 1.2);
        summary.push(`当前薪资上限 ${Math.round(v / 1000)}K`);
        changes.push(`薪资上限提到 ${Math.round(patch.salaryMax / 1000)}K`);
      }
    }

    if (rule.id === 'city') {
      const hf = { ...(j.hardFilter || {}) };
      if (hf.city) {
        hf.city = false;
        patch.hardFilter = hf;
        summary.push('城市条件现在是「硬性拦截」');
        changes.push('城市改成非硬性：不匹配只提示，不再直接淘汰');
      }
    }

    if (rule.id === 'exclude' && candidate) {
      const tag = String(candidate.expectJob || '').trim();
      if (tag && tag.length >= 2) {
        const list = Array.isArray(j.excludeTags) ? [...j.excludeTags] : [];
        if (!list.includes(tag)) {
          list.push(tag);
          patch.excludeTags = list.slice(0, 20);
          summary.push(`这人期望岗位是「${tag}」`);
          changes.push(`把「${tag}」加入排除词`);
        }
      }
    }

    if (rule.id === 'miss' && candidate) {
      const tags = (candidate.advantageTags || []).filter((t) => t && String(t).length >= 2);
      if (tags.length) {
        const list = Array.isArray(j.plusTags) ? [...j.plusTags] : [];
        let added = 0;
        for (const t of tags.slice(0, 3)) {
          if (!list.includes(t)) { list.push(t); added++; }
        }
        if (added) {
          patch.plusTags = list.slice(0, 30);
          summary.push(`这人身上有 ${tags.slice(0, 3).join('、')}`);
          changes.push(`把这些关键词加成加分项（共 ${added} 个）`);
        }
      }
    }
  }

  if (!issues.length) {
    summary.push('没从这句话里认出具体哪一项不对');
    summary.push('可以点上面的常见问题标签，或者写得更具体一点，比如「城市卡太严」');
  }

  return { summary, changes, issues, patch };
}

/** 把反馈得出的补丁合并进岗位配置，返回新对象（不改原对象） */
export function applyFeedbackPatch(job, patch) {
  const next = { ...(job || {}) };
  const p = patch || {};
  if (p.hardFilter) next.hardFilter = { ...(job.hardFilter || {}), ...p.hardFilter };
  if (p.salaryMax) next.salaryMax = Number(p.salaryMax);
  if (p.salaryMin != null) next.salaryMin = Number(p.salaryMin);
  if (p.ageMin != null) next.ageMin = Number(p.ageMin);
  if (p.ageMax != null) next.ageMax = Number(p.ageMax);
  if (p.expMin != null) next.expMin = Number(p.expMin);
  if (p.eduMin) next.eduMin = String(p.eduMin);
  if (Array.isArray(p.excludeTags)) next.excludeTags = p.excludeTags.slice(0, 20);
  if (Array.isArray(p.plusTags)) next.plusTags = p.plusTags.slice(0, 30);
  return next;
}
