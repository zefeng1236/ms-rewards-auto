/**
 * 托盘菜单动态化回归（2026-12-03，参考 MRS助手 26.12.2.1 的托盘右键菜单）。
 *
 * 覆盖：空闲/运行两态的模板结构、开始/停止互斥、状态行、tooltip、回调绑定，
 * 以及主进程接线（状态源用 taskRunning、setRunning 刷新、IPC 与托盘共用入口）。
 * 反例：把状态源换回 running、删掉刷新调用、恢复静态模板，都应让断言变红。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const { buildTrayMenuTemplate, trayToolTip } = require(path.join(ROOT, "src/tray-menu.js"));

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}
const labels = (tpl) => tpl.map((i) => i.label).filter(Boolean);
const item = (tpl, label) => tpl.find((i) => i.label === label);

function actions() {
  const calls = [];
  return {
    calls,
    showWindow: () => calls.push("show"),
    startTasks: () => calls.push("start"),
    stopTasks: () => calls.push("stop"),
    quit: () => calls.push("quit"),
  };
}

(async () => {
  await test("① 空闲：开始可用、停止禁用、状态行为空闲", () => {
    const tpl = buildTrayMenuTemplate({ taskRunning: false, actions: actions() });
    assert.deepEqual(labels(tpl), ["显示主窗口", "○ 空闲", "开始任务", "停止任务", "退出"]);
    assert.equal(item(tpl, "开始任务").enabled, true);
    assert.equal(item(tpl, "停止任务").enabled, false);
    assert.equal(item(tpl, "○ 空闲").enabled, false);
    assert.equal(tpl.filter((i) => i.type === "separator").length, 2);
  });

  await test("② 运行：开始禁用、停止可用、状态行为运行中", () => {
    const tpl = buildTrayMenuTemplate({ taskRunning: true, actions: actions() });
    assert.deepEqual(labels(tpl), ["显示主窗口", "● 正在运行任务", "开始任务", "停止任务", "退出"]);
    assert.equal(item(tpl, "开始任务").enabled, false);
    assert.equal(item(tpl, "停止任务").enabled, true);
  });

  await test("③ 四个动作回调都绑定到注入的 handler", () => {
    const a = actions();
    const tpl = buildTrayMenuTemplate({ taskRunning: false, actions: a });
    item(tpl, "显示主窗口").click();
    item(tpl, "开始任务").click();
    item(tpl, "停止任务").click();
    item(tpl, "退出").click();
    assert.deepEqual(a.calls, ["show", "start", "stop", "quit"]);
  });

  await test("④ tooltip 随运行态变化（点开始后不弹窗也有反馈）", () => {
    assert.equal(trayToolTip(false), "MS Rewards 自动任务");
    assert.match(trayToolTip(true), /正在运行/);
    assert.notEqual(trayToolTip(true), trayToolTip(false));
  });

  await test("⑤ 状态判据是 taskRunning 而不是 running", () => {
    const src = fs.readFileSync(path.join(ROOT, "src/tray-menu.js"), "utf8");
    assert.match(src, /function buildTrayMenuTemplate\(\{ taskRunning, actions \}\)/);
    assert.match(src, /const busy = !!taskRunning/);
    assert.ok(!/const busy = !!running\b/.test(src));
    const main = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
    assert.match(main, /buildTrayMenuTemplate\(\{\s*taskRunning,/);
  });

  await test("⑥ 主进程接线：setRunning 刷新菜单、runIds 先置 taskRunning", () => {
    const main = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
    const start = main.indexOf("function setRunning(v)");
    const body = main.slice(start, start + 420);
    assert.match(body, /refreshTrayMenu\(\)/, "setRunning 没刷新托盘菜单");
    assert.match(main, /taskRunning = true;\s*setRunning\(true\);/, "runIds 里赋值顺序反了");
    assert.match(main, /taskRunning = false;\s*setRunning\(false\);/, "runIds 收尾顺序反了");
  });

  await test("⑦ IPC 与托盘共用 startAllTasks / stopTasks，无第二份闸门逻辑", () => {
    const main = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
    assert.match(main, /ipcMain\.handle\("app:runAll", async \(_e, opts\) => startAllTasks\(opts\)\)/);
    assert.match(main, /ipcMain\.handle\("app:stop", \(\) => stopTasks\(\)\)/);
    assert.match(main, /startTasks: \(\) => trayStartTasks\(\)/);
    assert.match(main, /stopTasks: \(\) => trayStopTasks\(\)/);
    const runAll = main.slice(main.indexOf('ipcMain.handle("app:runAll"'), main.indexOf('ipcMain.handle("app:runSelected"'));
    assert.ok(!/vaultGuard|if \(running\)|accounts\.list\(\)/.test(runAll), "runAll handler 里又抄了一遍闸门逻辑");
    assert.match(main, /async function startAllTasks\(opts = \{\}\)/);
    assert.match(main, /function stopTasks\(\)/);
  });

  await test("⑧ createTray 用 refreshTrayMenu 初始化，旧的静态模板已删", () => {
    const main = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
    assert.ok(!/function buildTrayMenu\(\)/.test(main), "旧的静态 buildTrayMenu 还在");
    const create = main.slice(main.indexOf("function createTray()"), main.indexOf("function createTray()") + 700);
    assert.match(create, /refreshTrayMenu\(\)/);
  });

  console.log(lines.join("\n"));
  console.log(`\n托盘菜单回归: ${lines.length - failed} 通过 / ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
})();
