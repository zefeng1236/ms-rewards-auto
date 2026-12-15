/**
 * 桌面任务收尾「浏览器窗口清理」离线回归（2026-12-14）。
 * 全程离线：纯函数 + 注入 PowerShell 执行桩，不拉起任何浏览器、不关任何真实窗口。
 * 用法: npm run test:desktop-browser-cleanup
 */
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
const cleanup = require(path.join(ROOT, "src", "desktop-browser-cleanup.js"));
const { parseSnapshotLine, diffWindows, snapshot, closeNew, PS_SNAPSHOT } = cleanup;

/* ---------------- ① 纯函数 ---------------- */
assert.deepEqual(parseSnapshotLine("1234:5678"), { pid: 1234, hwnd: "5678" });
assert.equal(parseSnapshotLine(""), null);
assert.equal(parseSnapshotLine("abc:5678"), null);
assert.equal(parseSnapshotLine("0:5678"), null, "PID 0 非法");
assert.equal(parseSnapshotLine("1234:0"), null, "句柄 0 = 无主窗口");
assert.deepEqual(parseSnapshotLine("  1234:5678  "), { pid: 1234, hwnd: "5678" }, "容忍 CRLF / 空白");

const BEFORE = [{ pid: 100, hwnd: "111" }, { pid: 101, hwnd: "222" }];
assert.deepEqual(diffWindows(BEFORE, [
  { pid: 100, hwnd: "111" }, { pid: 200, hwnd: "333" }, { pid: 200, hwnd: "444" },
]), [{ pid: 200, hwnd: "333" }], "只认新增 PID，同 PID 多窗口只收一次");
assert.deepEqual(diffWindows(BEFORE, BEFORE), [], "没有新增就不关");
assert.deepEqual(diffWindows([], [{ pid: 300, hwnd: "555" }]), [{ pid: 300, hwnd: "555" }]);
assert.deepEqual(
  diffWindows([{ pid: 100, hwnd: "111" }], [{ pid: 100, hwnd: "999" }]), [],
  "用户浏览器已运行、只开新标签页（句柄变、PID 不变）→ 绝不碰用户窗口"
);
assert.ok(PS_SNAPSHOT.includes("MainWindowHandle"), "快照必须只看有主窗口的进程");

/** PowerShell 执行桩：记录每次调用，按命令类型返回结果 */
function fakeRun(lines) {
  const calls = [];
  return {
    calls,
    run: async (args) => {
      assert.ok(Array.isArray(args) && args[0] === "-NoProfile", "必须走 -NoProfile/-NonInteractive/-Command");
      calls.push(args);
      const cmd = String(args[args.length - 1]);
      // -Command 后的脚本必须作为单个参数传入，不能被空格拆碎
      assert.equal(args.length, 4, "命令脚本必须是单个字符串参数");
      return cmd.startsWith("Get-Process -Name") ? lines : "";
    },
  };
}

async function main() {
  // ② 有新增窗口：只对新增 PID 请求 CloseMainWindow
  const f = fakeRun("100:111\r\n200:333\r\n");
  await snapshot({ run: async (args) => { f.calls.push(args); return "100:111\n"; } });
  const closed = await closeNew(BEFORE, { run: f.run });
  assert.deepEqual(closed, [200]);
  const closeCmd = f.calls[f.calls.length - 1][3];
  assert.ok(closeCmd.includes("-Id 200"), "要关的只能是新增 PID");
  assert.ok(!closeCmd.includes("-Id 100"), "绝不碰用户原有 PID");
  assert.ok(closeCmd.includes("CloseMainWindow"), "优雅关窗，不用 taskkill / Stop-Process");

  // ③ 无新增：不发起任何关闭命令
  const f2 = fakeRun("100:111\r\n101:222\r\n");
  assert.deepEqual(await closeNew(BEFORE, { run: f2.run }), []);
  assert.equal(f2.calls.length, 1, "只做一次快照，不调关闭命令");

  // ④ 用户浏览器已运行、只开新标签页：句柄变化但 PID 不变 → 不关
  const f3 = fakeRun("100:999\r\n101:222\r\n");
  assert.deepEqual(await closeNew(BEFORE, { run: f3.run }), []);
  assert.equal(f3.calls.length, 1);

  // ⑤ PowerShell 失败：fail-open，一个窗口都不关
  const f4 = { run: async () => { throw new Error("powershell blocked"); } };
  assert.deepEqual(await closeNew(BEFORE, { run: f4.run }), []);
  assert.deepEqual(await snapshot({ run: f4.run }), []);

  console.log(
    "test:desktop-browser-cleanup OK — 纯函数 12 例 / 打桩路径 5 例" +
    "（只关新增 PID、无新增不动、标签页安全边界、优雅关窗、探针失败 fail-open）"
  );
}

main().catch((e) => {
  console.error("test:desktop-browser-cleanup FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
