"use strict";
/**
 * 配置迁移：把已停用的自建加速节点清洗回 gh-proxy 默认值。
 *
 * 背景（2026-12-03）：0.17.6 曾用「跨版本覆盖一次」把用户 mirror 强制切到
 * rewards.zefeng.dpdns.org；该自建节点随后被上游判定滥用而停用。
 *
 * ⚠️ 为什么不能再用版本门槛：已经升级到 0.17.6 的用户
 *    meta.lastSeenVersion 已经是 0.17.6，任何「跨过某版本才覆盖」的判断
 *    都触发不到他们，坏配置会一直留在盘上。所以这里改成**无条件死链清洗**：
 *    只要 mirror 明确指向停用节点，任何版本、任何 lastSeenVersion 都改回默认值。
 *
 * 只清洗「明确指向死链」的值；用户后来主动选的 gh-proxy 节点 / auto /
 * ip-direct / direct 一律不动 —— 不再重演「每次启动覆盖用户选择」。
 */

/** 已停用的自建节点（标识与完整 URL 两种历史写法都算） */
const DEPRECATED_MIRRORS = [
  "rewards.zefeng.dpdns.org",
  "https://rewards.zefeng.dpdns.org/",
];
/** 恢复后的默认值，必须与 fingerprint-browser.js 的 DEFAULT_MIRROR 一致 */
const RESTORED_MIRROR = "cdn.gh-proxy.org";

// 保留这两个导出名，供自检守卫与离线测试锁定「默认值已回到 gh-proxy」。
const MIRROR_MIGRATION_DEFAULT = RESTORED_MIRROR;
const MIRROR_MIGRATION_TARGET = "0.17.7";

function parseVersion(v) {
  const m = String(v || "").trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [0, 1, 2, 3].map((i) => Number(m[i + 1] || 0)) : null;
}

function compareVersion(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 4; i++) {
    const x = va[i] || 0;
    const y = vb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

const DEPRECATED_HOSTS = new Set(["rewards.zefeng.dpdns.org"]);

function isDeprecatedMirror(value) {
  const key = String(value == null ? "" : value).trim().toLowerCase();
  if (!key) return false;
  if (DEPRECATED_MIRRORS.some((d) => key === d || key === `${d}/`)) return true;
  try {
    const parsed = new URL(key);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      DEPRECATED_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * @param {object} cfg 已合并默认值的全局配置
 * @param {string} currentVersion 当前运行版本（package.json version）
 * @returns {{config: object, changed: boolean}}
 */
function migrateAccelerationConfig(cfg, currentVersion) {
  const source = cfg && typeof cfg === "object" ? cfg : {};
  const browser = source.browser && typeof source.browser === "object" ? { ...source.browser } : {};
  const fingerprint = browser.fingerprint && typeof browser.fingerprint === "object" ? { ...browser.fingerprint } : {};
  const meta = source.meta && typeof source.meta === "object" ? { ...source.meta } : {};
  const cur = parseVersion(currentVersion) ? String(currentVersion) : "";
  let changed = false;

  // 死链清洗：无条件执行，覆盖所有已升级到 0.17.6 的存量配置。
  if (isDeprecatedMirror(fingerprint.mirror)) {
    fingerprint.mirror = RESTORED_MIRROR;
    changed = true;
  }
  if (cur && meta.lastSeenVersion !== cur) {
    meta.lastSeenVersion = cur;
    changed = true;
  }

  const out = { ...source, browser: { ...browser, fingerprint }, meta };
  return { config: out, changed };
}

module.exports = {
  DEPRECATED_MIRRORS,
  RESTORED_MIRROR,
  MIRROR_MIGRATION_TARGET,
  MIRROR_MIGRATION_DEFAULT,
  parseVersion,
  compareVersion,
  isDeprecatedMirror,
  migrateAccelerationConfig,
};
