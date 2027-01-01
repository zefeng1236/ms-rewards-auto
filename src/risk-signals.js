/**
 * 风控信号解析（2026-11-17 竞品分析后第一批增强）。
 *
 * 微软会在 rewards dashboard / dapi/me 响应里下发机器人评分（serpbotscore）与
 * userWarnings。命中 Fraud_UserWarning_BotScore_UX 说明该账号已被降权，继续
 * 自动跑任务只会加重风控 —— 应当整轮暂停并明确告知用户。
 *
 * 纯字符串/对象解析：不联网、不依赖浏览器，可离线打桩测试。
 * 判据刻意保守：只有「明确的风控警告名」才暂停；未知警告、高分值只记录不拦截，
 * 避免把一次误判变成「账号整天不跑」。
 */
"use strict";

const BOT_WARNING = "Fraud_UserWarning_BotScore_UX";
const IMPLICIT_BOT_WARNING = "Implicit_BotScore_CollapsedActivities";
const KNOWN_WARNINGS = [BOT_WARNING, "Fraud_UserWarning_BotScore", "Fraud_UserWarning"];
const SCORE_KEYS = ["serpbotscore", "serpBotScore", "SerpBotScore"];
const SCORE_UPDATED_KEYS = ["serpbotscore_upd", "serpBotScore_upd", "SerpBotScore_upd"];

function getAttrCI(attrs, target) {
  if (!attrs || typeof attrs !== "object") return undefined;
  const low = String(target).toLowerCase();
  for (const k of Object.keys(attrs)) {
    if (k.toLowerCase() === low) return attrs[k];
  }
  return undefined;
}

function sumCounterMax(counters) {
  if (!Array.isArray(counters) || !counters.length) return null;
  return counters.reduce(
    (sum, c) => sum + Math.max(0, Number(c && (c.pointProgressMax ?? c.max ?? c.originalMax)) || 0),
    0
  );
}

/**
 * 隐性 Bot 风控交叉判定（参考 FlyoutDashboard 信号模型）：
 * 仅当「画像标记齐备（rbs=1 + SerpBotScore_upd + AdsBotScore_upd）」
 * 与「活动配额坍缩（ActivityAndQuizMax=0 且 dailyPointMax === pcSearchMax）」
 * 两个条件同时成立时才判 likelyLimited=true，避免单凭某个标记误伤正常账号。
 */
function detectImplicitBotLimit(payload) {
  const empty = {
    likelyLimited: false,
    hasBotProfileMarkers: false,
    hasCollapsedActivities: false,
    pcSearchMax: null,
    activityAndQuizMax: null,
    dailyPointMax: null,
  };
  if (!payload || typeof payload !== "object") return empty;
  const attrs =
    (payload.userInfo && payload.userInfo.profile && payload.userInfo.profile.attributes) ||
    (payload.profile && payload.profile.attributes) ||
    (payload.dashboard && payload.dashboard.userProfile && payload.dashboard.userProfile.attributes) ||
    null;
  const counters =
    (payload.flyoutResult && payload.flyoutResult.userStatus && payload.flyoutResult.userStatus.counters) ||
    (payload.dashboard && payload.dashboard.userStatus && payload.dashboard.userStatus.counters) ||
    (payload.userStatus && payload.userStatus.counters) ||
    null;

  const hasBotProfileMarkers =
    String(getAttrCI(attrs, "rbs") ?? "").trim() === "1" &&
    Boolean(getAttrCI(attrs, "SerpBotScore_upd")) &&
    Boolean(getAttrCI(attrs, "AdsBotScore_upd"));

  const pcSearchMax = counters ? sumCounterMax(counters.PCSearch ?? counters.pcSearch) : null;
  const activityAndQuizMax = counters ? sumCounterMax(counters.ActivityAndQuiz ?? counters.activityAndQuiz) : null;
  const dailyPointMax = counters ? sumCounterMax(counters.DailyPoint ?? counters.dailyPoint) : null;
  const hasCollapsedActivities =
    activityAndQuizMax === 0 &&
    pcSearchMax !== null &&
    dailyPointMax !== null &&
    dailyPointMax === pcSearchMax;

  return {
    likelyLimited: hasBotProfileMarkers && hasCollapsedActivities,
    hasBotProfileMarkers,
    hasCollapsedActivities,
    pcSearchMax,
    activityAndQuizMax,
    dailyPointMax,
  };
}

/** 从任意嵌套对象里收集警告名（只认常见的 warnings 容器，避免全量深挖） */
function collectWarningNames(value, out = new Set(), depth = 0) {
  if (value == null || depth > 6) return out;
  if (Array.isArray(value)) {
    for (const v of value) collectWarningNames(v, out, depth + 1);
    return out;
  }
  if (typeof value === "object") {
    if (typeof value.name === "string" && /warning|fraud|botscore/i.test(value.name)) out.add(value.name);
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (v && typeof v === "object") collectWarningNames(v, out, depth + 1);
      else if (typeof v === "string" && /warning|fraud|botscore/i.test(k)) collectWarningNames(v, out, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    for (const name of KNOWN_WARNINGS) if (value.includes(name)) out.add(name);
  }
  return out;
}

function findNumberByKeys(obj, keys, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return null;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (keys.includes(k) && v != null && Number.isFinite(Number(v))) return Number(v);
    if (v && typeof v === "object") {
      const found = findNumberByKeys(v, keys, depth + 1);
      if (found != null) return found;
    }
  }
  return null;
}

/**
 * @param {object|string} input JSON 对象、JSON 文本或 earn 页 HTML/RSC 文本
 * @returns {{warnings:string[], botScore:number|null, scoreUpdated:string|null,
 *            limited:boolean, observed:boolean}}
 */
function parseRiskSignals(input) {
  let data = input;
  let text = "";
  if (typeof input === "string") {
    text = input;
    try { data = JSON.parse(input); } catch { data = null; }
  } else if (input && typeof input === "object") {
    try { text = JSON.stringify(input); } catch { text = ""; }
  } else {
    data = null;
  }

  const warnings = new Set();
  collectWarningNames(data, warnings);
  // HTML / RSC 里警告名常常只以裸字符串出现，JSON.parse 会失败
  for (const name of KNOWN_WARNINGS) if (text.includes(name)) warnings.add(name);

  let score = findNumberByKeys(data, SCORE_KEYS);
  if (score == null) {
    const m = /"?(?:serpbotscore|SerpBotScore|serpBotScore)"?\s*[:=]\s*"?(-?\d+(?:\.\d+)?)/i.exec(text);
    if (m) score = Number(m[1]);
  }
  let scoreUpdated = null;
  for (const key of SCORE_UPDATED_KEYS) {
    const m = new RegExp(`"?${key}"?\\s*[:=]\\s*"?([^",}\\s]+)`, "i").exec(text);
    if (m) { scoreUpdated = m[1]; break; }
  }

  const implicit = detectImplicitBotLimit(data);
  const textHasProfileMarkers =
    /"rbs"\s*:\s*"?1"?/i.test(text) &&
    /"SerpBotScore_upd"\s*:/i.test(text) &&
    /"AdsBotScore_upd"\s*:/i.test(text);
  const list = [...warnings];
  return {
    warnings: list,
    botScore: score,
    scoreUpdated,
    limited: list.some((w) => KNOWN_WARNINGS.includes(w)),
    implicitLimited: implicit.likelyLimited,
    implicitDetail: implicit,
    observed:
      list.length > 0 ||
      score != null ||
      scoreUpdated != null ||
      implicit.hasBotProfileMarkers ||
      implicit.likelyLimited ||
      textHasProfileMarkers,
  };
}

/** 是否暂停该账号本轮任务。只有明确警告才暂停。 */
function shouldPauseAccount(signals, opts = {}) {
  const s = signals || {};
  const hits = (s.warnings || []).filter((w) => KNOWN_WARNINGS.includes(w));
  if (!hits.length) return { pause: false, reason: "", warnings: [] };
  const scoreText = s.botScore != null ? `（机器人评分 ${s.botScore}）` : "";
  return {
    pause: true,
    warnings: hits,
    reason:
      `检测到微软风控警告 ${hits.join("、")}${scoreText}，已暂停本轮任务；` +
      "继续自动化只会加重降权。请先在浏览器里人工正常使用该账号，" +
      "确认警告消除后再恢复自动运行。",
  };
}

/**
 * 综合风控评估：显式警告优先；可选叠加隐性 Bot 交叉判定（默认开启）。
 */
function evaluateAccountRisk(signals, opts = {}) {
  const explicit = shouldPauseAccount(signals, opts);
  if (explicit.pause) return { ...explicit, kind: "explicit" };
  const s = signals || {};
  if (s.implicitLimited && opts.pauseOnImplicit !== false) {
    return {
      pause: true,
      kind: "implicit",
      warnings: [IMPLICIT_BOT_WARNING],
      reason:
        "检测到隐性 Bot 风控信号（rbs=1 + 评分更新 + 活动配额坍缩为 0），已提前暂停本轮任务；" +
        "请先在浏览器里人工正常使用该账号，待活动额度恢复后再继续自动运行。",
    };
  }
  return { pause: false, kind: "none", reason: "", warnings: [] };
}

module.exports = {
  BOT_WARNING,
  IMPLICIT_BOT_WARNING,
  KNOWN_WARNINGS,
  parseRiskSignals,
  detectImplicitBotLimit,
  shouldPauseAccount,
  evaluateAccountRisk,
};
