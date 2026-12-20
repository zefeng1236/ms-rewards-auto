/**
 * 桌面任务「执行失败不得记冷却 / 不得消耗当日额度」离线回归（2026-12-18 真机日志）。
 *
 * 现场：EPERM 启动被系统拒绝 → 插件返回 {status:"retry"} → 旧负黑名单
 * (!disabled && !delayed) 把它当成真跑过，写 30 分钟共享冷却并 stop() 掉用户
 * 原本开着的 Rewards 应用；下一轮提示「近期已执行（冷却中）」，像失败被判完成。
 *
 * 全程离线：Module._load 打桩后驱动真实 runner.runDesktopTask / runDesktopManual，
 * 绝不碰真实 Rewards 应用进程、不发 IPC、不启浏览器。
 */
"use strict";
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");

let pluginResult = { status: "done", gained: 1, points: 10 };
let pluginThrows = false;
let markCalls = 0;
let stopCalls = 0;
let cleanupCalls = 0;
const logs = [];
let lastRunAt = 0;

const stubLogger = {
  info: (m) => logs.push(String(m)),
  warn: (m) => logs.push(String(m)),
  error: (m) => logs.push(String(m)),
  success: () => {},
  withContext: async (_id, _name, fn) => fn(),
};
const stubs = {
  "./account": {}, "./auth": {}, "./browser": {}, "./logger": stubLogger,
  "./notify": {}, "./rewards": {}, "./risk-signals": {}, "./rewards-activities": {},
  "./desktop-circuit": {},
  "./desktop-runtime": {
    normalizeIdleMinutes: (n) => n,
    desktopInCooldown: () => lastRunAt > 0,
    shouldDeferForIdle: () => false,
    readUserIdleMinutes: () => 99,
    markDesktopRun: () => { markCalls++; lastRunAt = Date.now(); },
  },
  "./tasks": {},
  "./plugins": {
    get: () => ({
      module: {
        run: async () => {
          if (pluginThrows) throw new Error("spawn EPERM");
          return pluginResult;
        },
      },
    }),
  },
  "./plugin-rules": { ensureRules: async () => ({ rules: {} }) },
  "./cancel": { sleep: async () => {}, throwIfAborted: () => {} },
  "./goals": {}, "./history": { STATUS: {} },
  "./desktop-browser-cleanup": {
    snapshot: async () => [],
    closeNew: async () => { cleanupCalls++; return []; },
  },
  "./desktop-app": { stop: async () => { stopCalls++; } },
};

const origLoad = Module._load;
Module._load = function (request) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return origLoad.apply(this, arguments);
};
const runner = require(path.join(ROOT, "src", "runner.js"));

const ctx = {
  id: "acc-test", name: "测试",
  config: { get: () => ({ desktopTask: { mode: "auto", idleMinutes: 5 } }) },
  state: {
    get: () => ({}),
    set: () => {},
    save: () => {},
    getDateNum: () => 20261218,
  },
};

function reset(next, throwing = false) {
  pluginResult = next;
  pluginThrows = throwing;
  markCalls = 0;
  stopCalls = 0;
  cleanupCalls = 0;
  logs.length = 0;
  lastRunAt = 0;
}

const lines = [];
async function test(name, fn) {
  try { await fn(); lines.push("PASS " + name); }
  catch (e) { lines.push("FAIL " + name + " — " + (e && e.message)); process.exitCode = 1; }
}

(async () => {
  await test("① 唯一判据 desktopRunSucceeded 是正白名单", () => {
    const f = runner.desktopRunSucceeded;
    assert.equal(f({ status: "done" }), true);
    for (const r of [
      undefined, null, { status: "retry" }, { status: "error" },
      { status: "skip", disabled: true }, { status: "skip", delayed: true },
      { status: "skip", notInstalled: true }, { status: "skip", notLoggedIn: true },
    ]) assert.equal(f(r), false, JSON.stringify(r));
    assert.equal(f({ status: "done", disabled: true }), true, "status 是唯一判据，冲突字段不参与");
  });

  await test("② EPERM 启动失败（retry）：不记冷却、不 stop、收尾仍执行", async () => {
    reset({ status: "retry", reason: "系统拒绝启动 Rewards 桌面应用（EPERM）" });
    const r = await runner.runDesktopTask(ctx, { forceDesktop: true });
    assert.equal(r.status, "retry");
    assert.equal(markCalls, 0, "失败绝不能写 30 分钟共享冷却");
    assert.equal(stopCalls, 0, "失败绝不能 stop() 掉用户原有 Rewards 应用");
    assert.equal(cleanupCalls, 1, "try/finally 收尾清理仍要跑，别残留浏览器窗口");
    assert.ok(logs.some((l) => l.includes("不记运行冷却")), "日志要能自证没记冷却");
    assert.match(runner.formatDesktopLine(r), /未完成/);
  });

  await test("③ 失败后下一轮不应被冷却挡住", async () => {
    reset({ status: "retry", reason: "EPERM" });
    await runner.runDesktopTask(ctx, { forceDesktop: true });
    assert.equal(lastRunAt, 0);
    // 非 force 路径：mode=auto / 空闲 99 分钟 / 无时间段限制 → 应再次进插件，而非返回「冷却中」
    pluginResult = { status: "done", gained: 1, points: 10 };
    const again = await runner.runDesktopTask(ctx, {});
    assert.equal(again.status, "done", "失败不该留下冷却，下一轮要能重试");
    assert.equal(markCalls, 1, "这次真跑通才记冷却");
  });

  await test("④ 真跑通（done）：记一次冷却、stop 一次", async () => {
    reset({ status: "done", gained: 1, points: 10 });
    const r = await runner.runDesktopTask(ctx, { forceDesktop: true });
    assert.equal(r.status, "done");
    assert.equal(markCalls, 1);
    assert.equal(stopCalls, 1);
    assert.equal(cleanupCalls, 1);
  });

  await test("⑤ 插件抛异常：外层 catch 返回 error，不记冷却/不 stop", async () => {
    reset(null, true);
    const r = await runner.runDesktopTask(ctx, { forceDesktop: true });
    assert.equal(r.status, "error");
    assert.equal(markCalls, 0);
    assert.equal(stopCalls, 0);
    assert.equal(cleanupCalls, 1);
  });

  await test("⑥ 手动入口：失败不消耗当日额度", async () => {
    reset({ status: "retry", reason: "EPERM" });
    const manual = await runner.runDesktopManual(ctx);
    assert.equal(manual.ran, false);
    assert.equal(manual.ok, false);
    assert.equal(markCalls, 0);
    assert.equal(stopCalls, 0);
    assert.match(manual.message, /未完成/);
  });

  console.log(lines.join("\n"));
  console.log(`\ndesktop-cooldown: ${lines.filter((l) => l.startsWith("PASS")).length}/${lines.length} PASS`);
})().catch((e) => {
  Module._load = origLoad;
  console.error("test:desktop-cooldown FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
