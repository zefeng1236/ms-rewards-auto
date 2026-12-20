/**
 * 桌面任务「自动运行时间段」离线回归（2026-12-14）。
 *
 * 全程离线：固定 now 驱动 desktop-window.js 纯函数；Module._load 打桩后驱动
 * 真实 runner.runDesktopTask，确认段外被闸门挡住、段内放行、forceDesktop 不受限。
 * 用法: npm run test:desktop-window
 */
"use strict";
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
const dw = require(path.join(ROOT, "src", "desktop-window.js"));

const { parseHHMM, normalizeRunWindow, desktopWindowAllows } = dw;
const at = (h, m = 0) => new Date(2026, 11, 14, h, m, 0, 0);
const WIN = { enabled: true, start: "09:00", end: "18:00" };
const OVERNIGHT = { enabled: true, start: "22:00", end: "06:00" };

/* ---------------- ① 纯函数：时刻判定 ---------------- */
assert.equal(parseHHMM("09:00"), 540);
assert.equal(parseHHMM("23:59"), 1439);
assert.equal(parseHHMM("0:05"), 5);
assert.equal(parseHHMM("24:00"), null, "小时越界");
assert.equal(parseHHMM("09:60"), null, "分钟越界");
assert.equal(parseHHMM(""), null);
assert.equal(parseHHMM(null), null);

assert.deepEqual(normalizeRunWindow(undefined), {
  enabled: false, start: "09:00", end: "23:00", startMin: null, endMin: null,
});
assert.equal(normalizeRunWindow(WIN).startMin, 540);
assert.equal(normalizeRunWindow(OVERNIGHT).endMin, 360);

// 未启用 = 不限制（老配置缺字段不能静默加限制）
for (const raw of [undefined, {}, { ...WIN, enabled: false }]) {
  const r = desktopWindowAllows(raw, at(3, 0));
  assert.equal(r.allowed, true);
  assert.equal(r.limited, false);
}
// 配置无效 = 不限制，避免把账号锁死在永远不跑的状态
for (const raw of [
  { enabled: true, start: "99:99", end: "18:00" },
  { enabled: true, start: "09:00", end: "" },
  { enabled: true, start: "09:00", end: "09:00" },
]) {
  const r = desktopWindowAllows(raw, at(3, 0));
  assert.equal(r.allowed, true);
  assert.equal(r.limited, false);
}

// 同日窗：含 start、不含 end
assert.equal(desktopWindowAllows(WIN, at(8, 59)).allowed, false);
assert.equal(desktopWindowAllows(WIN, at(9, 0)).allowed, true);
assert.equal(desktopWindowAllows(WIN, at(17, 59)).allowed, true);
assert.equal(desktopWindowAllows(WIN, at(18, 0)).allowed, false);
assert.equal(desktopWindowAllows(WIN, at(23, 30)).allowed, false);
assert.equal(desktopWindowAllows(WIN, at(9, 0)).limited, true);

// 跨午夜窗
assert.equal(desktopWindowAllows(OVERNIGHT, at(21, 59)).allowed, false);
assert.equal(desktopWindowAllows(OVERNIGHT, at(22, 0)).allowed, true);
assert.equal(desktopWindowAllows(OVERNIGHT, at(3, 0)).allowed, true);
assert.equal(desktopWindowAllows(OVERNIGHT, at(5, 59)).allowed, true);
assert.equal(desktopWindowAllows(OVERNIGHT, at(6, 0)).allowed, false);
assert.equal(desktopWindowAllows(OVERNIGHT, at(12, 0)).allowed, false);

/* ---------------- ② 打桩驱动真实 runner 路径 ---------------- */
function loadRunner(stubs) {
  const orig = Module._load;
  Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return orig.apply(this, arguments);
  };
  try {
    const p = require.resolve(path.join(ROOT, "src", "runner.js"));
    delete require.cache[p];
    return require(p);
  } finally {
    Module._load = orig;
  }
}

const stubLogger = {
  info: () => {}, warn: () => {}, error: () => {}, success: () => {},
  withContext: async (_id, _name, fn) => fn(),
};
const stubs = {
  "./account": {}, "./auth": {}, "./browser": {}, "./logger": stubLogger,
  "./notify": {}, "./rewards": {}, "./risk-signals": {}, "./rewards-activities": {},
  "./desktop-circuit": {},
  "./desktop-runtime": {
    normalizeIdleMinutes: (n) => n,
    // 段内放行后停在共享冷却，便于断言「没被时间段挡住」
    desktopInCooldown: () => true,
    shouldDeferForIdle: () => false,
    markDesktopRun: () => {},
  },
  "./tasks": {},
  // disabled 让内层跳过「记冷却 + stop()」收尾：那段会动态 require 真实 desktop-app，
  // 而打桩只在 loadRunner 期间生效，不能让测试碰到真实 Rewards 应用进程。
  "./plugins": { get: () => ({ module: { run: async () => ({ status: "done", disabled: true }) } }) },
  "./plugin-rules": { ensureRules: async () => ({ rules: {} }) },
  "./cancel": { sleep: async () => {}, throwIfAborted: () => {} },
  "./goals": {}, "./history": { STATUS: {} },
  "./desktop-app": { stop: async () => {} },
};
const runner = loadRunner(stubs);
const ctx = {
  id: "acc-test", name: "测试",
  config: { get: () => ({ desktopTask: { mode: "auto", idleMinutes: 5, activeWindow: WIN } }) },
};

/** 把 runner 里的 new Date() 固定到指定时刻，断言才与运行时钟无关。 */
async function withFixedNow(h, m, fn) {
  const RealDate = global.Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [2026, 11, 14, h, m, 0, 0])); }
    static now() { return new RealDate(2026, 11, 14, h, m, 0, 0).getTime(); }
  }
  global.Date = FakeDate;
  // ⚠️ 必须 await：runner 内层有 await ensureRules，微任务会在同步 finally 之后才
  //    跑到 desktopWindowAllows(new Date())，提前还原 Date 就取到真实时钟了。
  try { return await fn(); } finally { global.Date = RealDate; }
}

async function main() {
  const outside = await withFixedNow(20, 0, () => runner.runDesktopTask(ctx, {}));
  assert.equal(outside.status, "skip", "段外定时/空闲自动路径必须跳过");
  assert.equal(outside.deferred, true, "段外是时段性跳过，不能算熔断失效");
  assert.equal(outside.modeSkip, "运行时间段");
  assert.ok(/不在自动运行时间段/.test(outside.reason));

  const inside = await withFixedNow(10, 0, () => runner.runDesktopTask(ctx, {}));
  assert.notEqual(inside.modeSkip, "运行时间段", "段内不能被时间段挡住");
  assert.ok(/冷却中/.test(inside.reason || ""), "段内应继续走到共享冷却判定");

  // 手动执行（forceDesktop）不受时间段限制
  const manual = await withFixedNow(20, 0, () => runner.runDesktopTask(ctx, { forceDesktop: true }));
  assert.equal(manual.status, "done", "段外手动点「执行桌面任务」仍应照跑");

  // 未启用时间段的账号：段外照常走到共享冷却（老用户行为不变）
  const legacyCtx = {
    id: "acc-legacy", name: "老配置",
    config: { get: () => ({ desktopTask: { mode: "auto", idleMinutes: 5 } }) },
  };
  const legacy = await withFixedNow(20, 0, () => runner.runDesktopTask(legacyCtx, {}));
  assert.notEqual(legacy.modeSkip, "运行时间段", "未启用时间段不能给老用户加限制");
  assert.ok(/冷却中/.test(legacy.reason || ""));

  console.log(
    "test:desktop-window OK — 纯函数 30 例（同日窗/跨午夜/边界/非法配置/默认不限制）" +
    " / runner 真实路径 4 例（段外跳过、段内放行、手动不受限、老配置不限制）"
  );
}

// 2026-12-18：冷却收口改成 status==="done" 正白名单后，manual 用例会动态
// require("./desktop-app") 并 stop()。loadRunner 的桩只在加载期间生效，必须把这个
// 叶子桩保持到 runner 调用结束，否则测试会真的去结束用户开着的 Rewards 应用进程。
const realLoad = Module._load;
Module._load = function (request) {
  if (request === "./desktop-app") return { stop: async () => {} };
  return realLoad.apply(this, arguments);
};
(async () => {
  try { await main(); } finally { Module._load = realLoad; }
})().catch((e) => {
  console.error("test:desktop-window FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
