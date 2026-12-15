/**
 * 桌面应用专属任务的「自动运行时间段」闸门（2026-12-14 用户新增需求）。
 *
 * 需求原话：「支持仅在设定的时间段内开启自动运行，其余时间不会运行包括闲置检测在内的一系列任务」。
 * ⇒ 闸门必须挡在**整条链路最前端**：30 秒巡检定时器一开始就判，段外连
 *   readUserIdleMinutes()（会拉起 query.exe）/ 通知限流结算 / notify 探针都不启动。
 *
 * 【为什么默认不启用】老配置没有 activeWindow 字段，补默认值时绝不能给老用户
 *   静默加上时间限制（项目里「deepMerge 补默认值把用户关闭意图复活」踩过）。
 *   启用必须是用户显式打开 enabled=true。
 *
 * 【纯函数】不碰 Electron、不读配置文件、不取当前时刻以外的状态；now 必须可注入，
 *   便于离线断言（守纪律：断言「某时刻应该运行」必须传固定 now）。
 */
"use strict";

const HHMM_RE = /^(\d{1,2}):(\d{2})$/;
const DEFAULT_START = "09:00";
const DEFAULT_END = "23:00";

/** "HH:MM" → 当天分钟数；非法返回 null。刻意不用 new Date("...T..")：那个按 UTC 解释。 */
function parseHHMM(v) {
  const m = HHMM_RE.exec(String(v == null ? "" : v).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

function toHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** 收口成可直接用的结构；缺字段回落 09:00–23:00（与四处默认配置一致）。 */
function normalizeRunWindow(raw) {
  const w = raw && typeof raw === "object" ? raw : {};
  const startMin = parseHHMM(w.start);
  const endMin = parseHHMM(w.end);
  return {
    enabled: w.enabled === true,
    start: startMin == null ? DEFAULT_START : toHHMM(startMin),
    end: endMin == null ? DEFAULT_END : toHHMM(endMin),
    startMin,
    endMin,
  };
}

/**
 * 是否允许「桌面任务自动运行」整条链路启动。
 *   未启用 / 配置无效 → 不限制（保持老行为，且不会把账号锁死在永远不跑的状态）；
 *   start < end  → 同日窗，含 start 不含 end；
 *   start > end  → 跨午夜窗（如 22:00–06:00）；
 *   start == end → 视为配置无效，不限制。
 *
 * @param {object} raw desktopTask.activeWindow
 * @param {Date|number|string} now 可注入固定时刻，离线回归用
 * @returns {{allowed:boolean, limited:boolean, reason:string, window?:object}}
 */
function desktopWindowAllows(raw, now = new Date()) {
  const w = normalizeRunWindow(raw);
  if (!w.enabled) return { allowed: true, limited: false, reason: "未启用自动运行时间段" };
  if (w.startMin == null || w.endMin == null || w.startMin === w.endMin) {
    return { allowed: true, limited: false, reason: "时间段配置无效，按不限制处理" };
  }
  const d = now instanceof Date ? now : new Date(now);
  const m = d.getHours() * 60 + d.getMinutes();
  const inside = w.startMin < w.endMin
    ? m >= w.startMin && m < w.endMin
    : m >= w.startMin || m < w.endMin;
  return {
    allowed: inside,
    limited: true,
    reason: inside
      ? `当前在自动运行时间段 ${w.start}–${w.end} 内`
      : `当前不在自动运行时间段 ${w.start}–${w.end} 内`,
    window: w,
  };
}

module.exports = {
  parseHHMM,
  normalizeRunWindow,
  desktopWindowAllows,
  DEFAULT_START,
  DEFAULT_END,
};
