"use strict";

/**
 * 配置迁移：跨版本只执行一次，避免每次启动覆盖用户后来选择的加速源。
 * 目标版本 = 下一个发布版 0.17.6；从低于该版本的配置升级时，强制切到自建加速器。
 */
const MIRROR_MIGRATION_TARGET = "0.17.6";
const MIRROR_MIGRATION_DEFAULT = "rewards.zefeng.dpdns.org";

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
  const prev = parseVersion(meta.lastSeenVersion) ? String(meta.lastSeenVersion) : "0.0.0";
  const cur = parseVersion(currentVersion) ? String(currentVersion) : "";
  let changed = false;

  // 只有「跨过目标版本」才覆盖；同版本重启/后续改设置都不再动。
  if (cur && compareVersion(prev, MIRROR_MIGRATION_TARGET) < 0 && compareVersion(cur, MIRROR_MIGRATION_TARGET) >= 0) {
    if (fingerprint.mirror !== MIRROR_MIGRATION_DEFAULT) {
      fingerprint.mirror = MIRROR_MIGRATION_DEFAULT;
      changed = true;
    }
  }
  if (cur && meta.lastSeenVersion !== cur) {
    meta.lastSeenVersion = cur;
    changed = true;
  }

  const out = { ...source, browser: { ...browser, fingerprint }, meta };
  return { config: out, changed };
}

module.exports = {
  MIRROR_MIGRATION_TARGET,
  MIRROR_MIGRATION_DEFAULT,
  parseVersion,
  compareVersion,
  migrateAccelerationConfig,
};
