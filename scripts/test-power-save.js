/**
 * 「阻止计算机休眠」回归（2026-12-03）。
 *
 * 覆盖：
 *   ① shouldBlockSleep 真值表（主开关 / 仅插电 / 电池态）
 *   ② createPowerSaveController 打桩跑真实启停路径（去重、AC/电池切换、dispose）
 *   ③ launch.js / setup.js 打桩跑真实读写（老配置缺字段默认关、增量保存不丢字段）
 *   ④ 主进程 / preload / 前端 API 与界面的接线断言
 * 反例：状态源写错、漏接线、老配置被补成 true，都要能让断言变红。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const ROOT = path.resolve(__dirname, "..");
const ps = require(path.join(ROOT, "src/power-save.js"));

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 260)); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** 打桩 storage-path / logger，在临时目录里跑真实的 get/set */
function loadStorageModule(rel, dir) {
  const original = Module._load;
  const stubs = {
    "./storage-path": { resolve: (f) => path.join(dir, f), storageRoot: dir, globalConfigFile: path.join(dir, "global-config.json") },
    "./logger": { warn() {}, info() {}, ok() {}, error() {} },
  };
  Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return original.apply(this, arguments);
  };
  try {
    const full = path.join(ROOT, rel);
    delete require.cache[require.resolve(full)];
    return require(full);
  } finally {
    Module._load = original;
  }
}

function fakeElectron() {
  const calls = [];
  const listeners = {};
  let nextId = 1;
  return {
    calls,
    listeners,
    blocker: {
      start(type) { calls.push(["start", type]); return nextId++; },
      stop(id) { calls.push(["stop", id]); return true; },
    },
    monitor: {
      on(ev, fn) { (listeners[ev] ||= []).push(fn); },
      removeListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
      emit(ev) { for (const f of listeners[ev] || []) f(); },
    },
    logger: { info() {}, warn() {} },
  };
}

(async () => {
  await test("① 真值表：主开关关闭一律不阻止", () => {
    assert.equal(ps.shouldBlockSleep({ preventSleep: false }), false);
    assert.equal(ps.shouldBlockSleep({ preventSleep: false, preventSleepOnlyOnAc: true, onBatteryPower: false }), false);
    assert.equal(ps.shouldBlockSleep(), false);
  });

  await test("② 真值表：开了主开关，仅插电 + 用电池时不阻止", () => {
    assert.equal(ps.shouldBlockSleep({ preventSleep: true }), true);
    assert.equal(ps.shouldBlockSleep({ preventSleep: true, onBatteryPower: true }), true, "没勾仅插电 → 用电池照样阻止");
    assert.equal(ps.shouldBlockSleep({ preventSleep: true, preventSleepOnlyOnAc: true, onBatteryPower: false }), true);
    assert.equal(ps.shouldBlockSleep({ preventSleep: true, preventSleepOnlyOnAc: true, onBatteryPower: true }), false);
  });

  await test("③ 控制器：只 start 一次，重复 sync 不叠加", () => {
    const e = fakeElectron();
    let battery = false;
    const c = ps.createPowerSaveController({
      powerSaveBlocker: e.blocker, powerMonitor: e.monitor, logger: e.logger,
      isOnBatteryPower: () => battery,
    });
    assert.equal(c.sync({ preventSleep: true }), true);
    c.sync({ preventSleep: true });
    c.sync({ preventSleep: true });
    assert.equal(e.calls.filter((x) => x[0] === "start").length, 1);
    assert.equal(c.isStarted(), true);
    c.dispose();
  });

  await test("④ 控制器：关开关 / 切到电池 / 插回电源都能正确启停", () => {
    const e = fakeElectron();
    let battery = false;
    const c = ps.createPowerSaveController({
      powerSaveBlocker: e.blocker, powerMonitor: e.monitor, logger: e.logger,
      isOnBatteryPower: () => battery,
    });
    c.sync({ preventSleep: true, preventSleepOnlyOnAc: true });
    assert.equal(c.isStarted(), true, "插电且开启 → 应阻止");
    battery = true;
    e.monitor.emit("on-battery");
    assert.equal(c.isStarted(), false, "切到电池应放开");
    battery = false;
    e.monitor.emit("on-ac");
    assert.equal(c.isStarted(), true, "插回电源应恢复");
    c.sync({ preventSleep: false, preventSleepOnlyOnAc: true });
    assert.equal(c.isStarted(), false, "关主开关应放开");
    assert.equal(e.calls.filter((x) => x[0] === "stop").length, 2, "切电池 1 次 + 关主开关 1 次");
    assert.equal(e.calls.filter((x) => x[0] === "start").length, 2, "初始 1 次 + 插回电源 1 次");
    c.dispose();
  });

  await test("⑤ 控制器：dispose 清掉 blocker 与事件监听", () => {
    const e = fakeElectron();
    const c = ps.createPowerSaveController({
      powerSaveBlocker: e.blocker, powerMonitor: e.monitor, logger: e.logger,
      isOnBatteryPower: () => false,
    });
    c.sync({ preventSleep: true });
    c.dispose();
    assert.equal(c.isStarted(), false);
    assert.equal((e.listeners["on-ac"] || []).length, 0);
    assert.equal((e.listeners["on-battery"] || []).length, 0);
  });

  await test("⑥ launch.js 真实读写：老配置缺字段默认关，增量保存不丢字段", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-sleep-"));
    try {
      fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ closeAction: "tray" }));
      const launch = loadStorageModule("src/launch.js", dir);
      assert.equal(launch.get().preventSleep, false, "老配置缺字段不能补成 true");
      assert.equal(launch.get().preventSleepOnlyOnAc, false);
      const next = launch.set({ preventSleep: true, preventSleepOnlyOnAc: true });
      assert.equal(next.preventSleep, true);
      assert.equal(next.preventSleepOnlyOnAc, true);
      assert.equal(next.closeAction, "tray", "增量保存把原有 closeAction 冲掉了");
      assert.equal(launch.get().preventSleep, true, "没真正落盘");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test("⑦ setup.js 真实读写：向导初始选择同样默认关且能落盘", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-sleep-"));
    try {
      fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify({ done: true, liquidGlass: false }));
      const setup = loadStorageModule("src/setup.js", dir);
      assert.equal(setup.get().preventSleep, false);
      assert.equal(setup.get().preventSleepOnlyOnAc, false);
      setup.set({ preventSleep: true });
      assert.equal(setup.get().preventSleep, true);
      assert.equal(setup.get().liquidGlass, false, "增量保存把原有选择冲掉了");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test("⑧ 电池探测：查 Win32_Battery、隐藏控制台、有超时、失败按 false", () => {
    const src = read("src/power-save.js");
    assert.match(src, /Win32_Battery/);
    assert.match(src, /windowsHide: true/);
    assert.match(src, /timeout: 6000/);
    assert.match(src, /if \(err\) return resolve\(false\)/);
    assert.match(src, /process\.platform !== "win32"\) return resolve\(false\)/);
    assert.equal(typeof ps.detectHasBattery, "function", "应导出探测函数（不在单测里真起 PowerShell）");
  });

  await test("⑨ 主进程接线：三处都必须同步电源守卫", () => {
    const main = read("src/electron-main.js");
    assert.match(main, /powerSaveBlocker } = require\("electron"\)/);
    assert.match(main, /powerSave = require\("\.\/power-save"\)/);
    assert.match(main, /function syncSleepGuard\(cfg\)/);
    assert.match(main, /syncSleepGuard\(next\)/, "launch:set 没同步");
    assert.match(main, /p\.preventSleep !== undefined \|\| p\.preventSleepOnlyOnAc !== undefined/);
    assert.match(main, /syncSleepGuard\(launchCfg\)/, "启动恢复没做");
    assert.match(main, /ipcMain\.handle\("app:hasBattery"/);
  });

  await test("⑩ API 三处对齐 + 类型四处对齐", () => {
    assert.match(read("src/electron-preload.js"), /hasBattery: \(\) => ipcRenderer\.invoke\("app:hasBattery"\)/);
    assert.match(read("src-renderer/src/types/electron.d.ts"), /hasBattery\(\): Promise<boolean>/);
    assert.match(read("src-renderer/src/api/mock.ts"), /hasBattery: async \(\) => false/);
    assert.match(read("src-renderer/src/api/web.ts"), /hasBattery: \(\) => Promise\.resolve\(false\)/);
    const types = read("src-renderer/src/types/index.ts");
    assert.equal((types.match(/preventSleep: boolean/g) || []).length, 2);
    assert.equal((types.match(/preventSleepOnlyOnAc: boolean/g) || []).length, 2);
    assert.match(read("src-renderer/src/App.tsx"), /preventSleep: false, preventSleepOnlyOnAc: false/);
  });

  await test("⑪ 界面：设置页与引导页都按 hasBattery 条件显示「仅在插电时生效」", () => {
    const settings = read("src-renderer/src/views/LaunchSettings.tsx");
    assert.match(settings, /api\s*\.hasBattery\(\)/);
    assert.match(settings, /\{hasBattery && \(/);
    assert.match(settings, /label="仅在插电时生效"/);
    assert.match(settings, /label="阻止计算机休眠"/);
    const wiz = read("src-renderer/src/views/SetupWizard.tsx");
    assert.match(wiz, /api\.hasBattery\(\)/);
    assert.match(wiz, /hasBattery=\{hasBattery\}/);
    assert.match(wiz, /\{hasBattery && \(/);
    assert.match(wiz, /仅在插电时生效/);
    assert.match(wiz, /阻止计算机休眠/);
  });

  console.log(lines.join("\n"));
  console.log(`\n阻止休眠回归: ${lines.length - failed} 通过 / ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
})();
