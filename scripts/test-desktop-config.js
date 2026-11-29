/**
 * 桌面任务空闲阈值配置持久化回归（2026-11-29，0.17.5）。
 * 隔离临时 storage，验证 480 分钟能原样落盘/重载，旧配置 120/240 不被截回 60，
 * 缺字段仍由默认值补 5。全程离线。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-desktop-cfg-"));
const oldEnv = process.env.MS_REWARDS_STORAGE_DIR;
process.env.MS_REWARDS_STORAGE_DIR = tmp;

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

(async () => {
  const gc = require(path.join(ROOT, "src/global-config.js"));
  const file = gc.GLOBAL_FILE;

  await test("① set 480 → invalidate → load 仍为 480", async () => {
    gc.set({ desktopTask: { idleMinutes: 480 } });
    gc.invalidate();
    assert.equal(gc.load().desktopTask.idleMinutes, 480);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(raw.desktopTask.idleMinutes, 480, "落盘 JSON 也必须是 480");
  });

  await test("② 旧配置 120/240 原样保留，不被截回 60", async () => {
    for (const n of [120, 240]) {
      fs.writeFileSync(file, JSON.stringify({ desktopTask: { idleMinutes: n } }), "utf8");
      gc.invalidate();
      assert.equal(gc.load().desktopTask.idleMinutes, n);
    }
  });

  await test("③ 缺 idleMinutes 字段仍回落默认 5", async () => {
    fs.writeFileSync(file, JSON.stringify({ desktopTask: { mode: "auto" } }), "utf8");
    gc.invalidate();
    assert.equal(gc.load().desktopTask.idleMinutes, 5);
  });

  console.log(lines.join("\n"));
  console.log(`\ndesktop-config: ${lines.length - failed}/${lines.length} PASS`);
})().catch((e) => { console.error(e); failed++; }).finally(() => {
  if (oldEnv === undefined) delete process.env.MS_REWARDS_STORAGE_DIR;
  else process.env.MS_REWARDS_STORAGE_DIR = oldEnv;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exitCode = failed ? 1 : 0;
});
