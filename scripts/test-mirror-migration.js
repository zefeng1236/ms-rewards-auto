/**
 * 停用加速节点死链清洗回归（2026-12-03）。
 *
 * 背景：0.17.6 曾把用户 mirror 强制写到 rewards.zefeng.dpdns.org，
 * 该节点随后被上游判定滥用而停用。清洗必须**无条件**执行 ——
 * 已升级到 0.17.6 的存量配置 lastSeenVersion 已是 0.17.6，
 * 任何版本门槛都触发不到，坏值会一直留在盘上。
 *
 * 覆盖：各版本/各写法的死链都被改回 cdn.gh-proxy.org、用户主动选择不被覆盖、
 * 幂等、global-config 的 load/set 双路径确实落盘、迁移不再依赖版本门槛。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const migrations = require(path.join(ROOT, "src/config-migrations.js"));
const DEAD = "rewards.zefeng.dpdns.org";
const RESTORED = "cdn.gh-proxy.org";

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

const cfgWith = (mirror, lastSeenVersion) => ({
  browser: { fingerprint: { mirror } },
  meta: { lastSeenVersion },
});

(async () => {
  await test("① 无条件清洗：任何 lastSeenVersion（含已是 0.17.6 的存量用户）都改回 gh-proxy", () => {
    for (const prev of ["", "0.17.4", "0.17.5", "0.17.6", "0.17.7", "0.18.0"]) {
      for (const cur of ["0.17.6", "0.17.7", "0.18.0"]) {
        const r = migrations.migrateAccelerationConfig(cfgWith(DEAD, prev), cur);
        assert.equal(r.config.browser.fingerprint.mirror, RESTORED, `prev=${prev} cur=${cur} 未清洗`);
        assert.equal(r.config.meta.lastSeenVersion, cur);
        assert.equal(r.changed, true);
      }
    }
  });

  await test("② 历史写法（完整 URL / 带斜杠 / 大小写）同样被识别为死链", () => {
    for (const v of [DEAD, DEAD.toUpperCase(), `https://${DEAD}/`, `https://${DEAD}`, `https://${DEAD}/some/path`, ` ${DEAD} `]) {
      assert.equal(migrations.isDeprecatedMirror(v), true, `${v} 未识别`);
      const r = migrations.migrateAccelerationConfig(cfgWith(v, "0.17.6"), "0.17.7");
      assert.equal(r.config.browser.fingerprint.mirror, RESTORED);
    }
    assert.equal(migrations.isDeprecatedMirror(`https://${DEAD}.evil.com/`), false);
    assert.equal(migrations.isDeprecatedMirror(`https://evil.com/${DEAD}`), false);
  });

  await test("③ 用户主动选择的节点/auto/ip-direct/direct 一律不动", () => {
    for (const choice of ["cdn.gh-proxy.org", "gh-proxy.com", "v4.gh-proxy.org", "gh-proxy.org", "axisnow.gh-proxy.org", "v6.gh-proxy.org", "auto", "ip-direct", "direct"]) {
      // 同版本重启：既不改 mirror，也不该标 changed
      const same = migrations.migrateAccelerationConfig(cfgWith(choice, "0.17.7"), "0.17.7");
      assert.equal(same.config.browser.fingerprint.mirror, choice, `${choice} 被误改`);
      assert.equal(same.changed, false, `${choice} 被误标 changed`);
      // 跨版本升级：changed 可以来自 lastSeenVersion 更新，但 mirror 必须原样保留
      const cross = migrations.migrateAccelerationConfig(cfgWith(choice, "0.17.6"), "0.17.7");
      assert.equal(cross.config.browser.fingerprint.mirror, choice, `${choice} 在升级时被误改`);
      assert.equal(cross.config.meta.lastSeenVersion, "0.17.7");
    }
  });

  await test("④ 幂等：清洗过一次后 changed=false，用户后续新选择不被覆盖", () => {
    const first = migrations.migrateAccelerationConfig(cfgWith(DEAD, "0.17.6"), "0.17.7");
    const second = migrations.migrateAccelerationConfig(first.config, "0.17.7");
    assert.equal(second.changed, false);
    assert.equal(second.config.browser.fingerprint.mirror, RESTORED);
    const userChoice = { ...second.config, browser: { fingerprint: { mirror: "gh-proxy.com" } } };
    const third = migrations.migrateAccelerationConfig(userChoice, "0.17.7");
    assert.equal(third.config.browser.fingerprint.mirror, "gh-proxy.com");
    assert.equal(third.changed, false);
  });

  await test("⑤ 迁移不再依赖「跨版本覆盖一次」的版本门槛", () => {
    const src = fs.readFileSync(path.join(ROOT, "src/config-migrations.js"), "utf8");
    assert.ok(/isDeprecatedMirror\(fingerprint\.mirror\)/.test(src), "缺少无条件死链清洗");
    assert.ok(!/compareVersion\(prev,\s*MIRROR_MIGRATION_TARGET\)/.test(src), "仍在用版本门槛，存量用户洗不到");
    assert.ok(!/MIRROR_MIGRATION_DEFAULT = "rewards/.test(src), "默认值仍是停用节点");
  });

  await test("⑥ global-config load/set 隔离存储：存量死链落盘清洗、重载不覆盖、用户后续设置保留", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mirror-migrate-"));
    const oldEnv = process.env.MS_REWARDS_STORAGE_DIR;
    const version = require(path.join(ROOT, "src/version.js"));
    const oldBase = version.baseVersion;
    process.env.MS_REWARDS_STORAGE_DIR = tmp;
    version.baseVersion = "0.17.7";
    try {
      const gc = require(path.join(ROOT, "src/global-config.js"));
      // 模拟「已经跑过 0.17.6、配置里写死了自建节点」的存量用户
      fs.writeFileSync(gc.GLOBAL_FILE, JSON.stringify(cfgWith(DEAD, "0.17.6")), "utf8");
      gc.invalidate();
      assert.equal(gc.load().browser.fingerprint.mirror, RESTORED);
      const disk = JSON.parse(fs.readFileSync(gc.GLOBAL_FILE, "utf8"));
      assert.equal(disk.browser.fingerprint.mirror, RESTORED, "清洗结果没落盘");
      assert.equal(disk.meta.lastSeenVersion, "0.17.7");
      gc.invalidate();
      assert.equal(gc.load().browser.fingerprint.mirror, RESTORED);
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
