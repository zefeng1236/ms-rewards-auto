/**
 * 默认加速器升级迁移回归（2026-11-30）。
 * 目标版本 0.17.6：从低于目标的版本升级时覆盖一次 mirror；同版本重启/用户后来改设置不再覆盖。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const migrations = require(path.join(ROOT, "src/config-migrations.js"));
const SELF = "rewards.zefeng.dpdns.org";

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

(async () => {
  await test("① 跨过 0.17.6：旧 mirror 覆盖为自建加速器，标记落 0.17.6", () => {
    for (const prev of ["0.17.4", "0.17.5", ""]) {
      const r = migrations.migrateAccelerationConfig({ browser: { fingerprint: { mirror: "auto" } }, meta: { lastSeenVersion: prev } }, "0.17.6");
      assert.equal(r.config.browser.fingerprint.mirror, SELF);
      assert.equal(r.config.meta.lastSeenVersion, "0.17.6");
      assert.equal(r.changed, true);
    }
  });

  await test("② 未到目标版本不覆盖；同版本/更高版本保留用户选择", () => {
    const before = migrations.migrateAccelerationConfig({ browser: { fingerprint: { mirror: "auto" } }, meta: { lastSeenVersion: "0.17.4" } }, "0.17.5");
    assert.equal(before.config.browser.fingerprint.mirror, "auto");
    assert.equal(before.config.meta.lastSeenVersion, "0.17.5");
    for (const cur of ["0.17.6", "0.18.0"]) {
      const r = migrations.migrateAccelerationConfig({ browser: { fingerprint: { mirror: "gh-proxy.com" } }, meta: { lastSeenVersion: "0.17.6" } }, cur);
      assert.equal(r.config.browser.fingerprint.mirror, "gh-proxy.com");
    }
  });

  await test("③ 幂等：第二次应用迁移 changed=false，不覆盖用户新选择", () => {
    const first = migrations.migrateAccelerationConfig({ browser: { fingerprint: { mirror: "cdn.gh-proxy.org" } }, meta: { lastSeenVersion: "0.17.5" } }, "0.17.6");
    const second = migrations.migrateAccelerationConfig(first.config, "0.17.6");
    assert.equal(second.changed, false);
    const userChoice = { ...second.config, browser: { fingerprint: { mirror: "gh-proxy.com" } } };
    const third = migrations.migrateAccelerationConfig(userChoice, "0.17.6");
    assert.equal(third.config.browser.fingerprint.mirror, "gh-proxy.com");
    assert.equal(third.changed, false);
  });

  await test("④ global-config load/set 隔离存储：迁移落盘、重载不覆盖、用户后续设置保留", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mirror-migrate-"));
    const oldEnv = process.env.MS_REWARDS_STORAGE_DIR;
    const version = require(path.join(ROOT, "src/version.js"));
    const oldBase = version.baseVersion;
    process.env.MS_REWARDS_STORAGE_DIR = tmp;
    version.baseVersion = "0.17.6";
    try {
      const gc = require(path.join(ROOT, "src/global-config.js"));
      fs.writeFileSync(gc.GLOBAL_FILE, JSON.stringify({ browser: { fingerprint: { mirror: "auto" } }, meta: { lastSeenVersion: "0.17.5" } }), "utf8");
      gc.invalidate();
      assert.equal(gc.load().browser.fingerprint.mirror, SELF);
      const disk = JSON.parse(fs.readFileSync(gc.GLOBAL_FILE, "utf8"));
      assert.equal(disk.meta.lastSeenVersion, "0.17.6");
      gc.invalidate();
      assert.equal(gc.load().browser.fingerprint.mirror, SELF);
      gc.set({ browser: { fingerprint: { mirror: "gh-proxy.com" } } });
      assert.equal(gc.get().browser.fingerprint.mirror, "gh-proxy.com");
      gc.invalidate();
      assert.equal(gc.load().browser.fingerprint.mirror, "gh-proxy.com");
    } finally {
      version.baseVersion = oldBase;
      if (oldEnv === undefined) delete process.env.MS_REWARDS_STORAGE_DIR;
      else process.env.MS_REWARDS_STORAGE_DIR = oldEnv;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  });

  console.log(lines.join("\n"));
  console.log(`\nmirror-migration: ${lines.length - failed}/${lines.length} PASS`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
