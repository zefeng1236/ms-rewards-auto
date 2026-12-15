/**
 * 桌面任务收尾：关闭任务期间由 open_in_app 拉起的浏览器窗口（2026-12-14 用户要求）。
 *
 * ## 安全边界（这是本模块存在的全部理由）
 * 只处理「任务开始之后才出现的浏览器进程主窗口」，绝不碰用户原有窗口或标签页：
 *   ① 任务前用 Get-Process 记一份浏览器进程 / 主窗口句柄基线；
 *   ② 任务后再取一份，只对**新增 PID** 调 CloseMainWindow()（优雅关窗，不 taskkill）；
 *   ③ 非 Windows / PowerShell 探针失败 / 解析不了 → fail-open，一个窗口都不关。
 *
 * ⚠️ 已知边界：若系统浏览器本来就在运行，ShellExecute 可能只在现有实例里开一个
 *    **新标签页**（没有新进程、也没有新顶层窗口），差集为空 → 不关。绝不为此去关
 *    用户窗口，更不按窗口标题猜标签页（那会误关用户正在看的页面）。
 *
 * ⚠️ 刻意不做「用新进程打开」：那需要改系统默认浏览器关联（侵入全局）或拦截
 *    open_in_app 的落地 URL 自己 spawn（程序化导航带 dmreload=1，永不计分，
 *    见 desktop-app.js 文件头）。两条路都会破坏真实点击计分链路。
 *
 * 【纯函数】diffWindows / parseSnapshotLine 可离线断言；网络/进程调用全走注入。
 */
"use strict";

const path = require("node:path");

/** 会被 ShellExecute 拉起的主流浏览器进程名（不含 WebView2：那是应用自己的进程）。 */
const BROWSER_NAMES = ["msedge", "chrome", "firefox", "brave", "opera", "vivaldi"];

/** 作为 -Command 的**单个字符串参数**传入，不能再按空格拆（命令本身含空格）。 */
const PS_SNAPSHOT = `Get-Process -Name ${BROWSER_NAMES.join(",")} -ErrorAction SilentlyContinue | ` +
  "Where-Object { $_.MainWindowHandle -ne 0 } | " +
  "ForEach-Object { \"$($_.Id):$($_.MainWindowHandle)\" }";

const psArgs = (command) => ["-NoProfile", "-NonInteractive", "-Command", command];

function powershellExe() {
  return process.env.WINDIR
    ? path.join(process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

/** "12345:67890" → { pid:12345, hwnd:"67890" }；非法行返回 null。 */
function parseSnapshotLine(line) {
  const m = /^(\d{1,10}):(\d{1,20})$/.exec(String(line || "").trim());
  if (!m) return null;
  const pid = Number(m[1]);
  const hwnd = m[2];
  if (!Number.isFinite(pid) || pid <= 0 || hwnd === "0") return null;
  return { pid, hwnd };
}

/** 新增 PID 的窗口（纯函数）：只认「基线里没有的 PID」，不按句柄变化猜。 */
function diffWindows(before, after) {
  const base = new Set((before || []).map((x) => Number(x && x.pid)).filter((n) => n > 0));
  const seen = new Set();
  const out = [];
  for (const x of after || []) {
    const pid = Number(x && x.pid);
    if (pid > 0 && !base.has(pid) && !seen.has(pid)) {
      seen.add(pid);
      out.push({ pid, hwnd: String(x.hwnd || "") });
    }
  }
  return out;
}

function runPs(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      const { spawn } = require("node:child_process");
      child = spawn(powershellExe(), args, {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve("");
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (c) => { out += String(c); });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
    child.on("close", () => { clearTimeout(timer); resolve(out); });
  });
}

/** 取一份浏览器窗口快照；失败返回空数组（fail-open）。 */
async function snapshot(opts = {}) {
  if (process.platform !== "win32") return [];
  const run = typeof opts.run === "function" ? opts.run : runPs;
  const out = await run(psArgs(PS_SNAPSHOT)).catch(() => "");
  return String(out || "")
    .split(/\r?\n/)
    .map(parseSnapshotLine)
    .filter(Boolean);
}

/**
 * 关闭「基线之后新增」的浏览器窗口。
 * @returns {Promise<number[]>} 实际请求过 CloseMainWindow 的 PID 列表
 */
async function closeNew(baseline, opts = {}) {
  if (process.platform !== "win32") return [];
  const run = typeof opts.run === "function" ? opts.run : runPs;
  const after = await snapshot({ run });
  const added = diffWindows(baseline, after);
  if (!added.length) return [];
  const ids = added.map((x) => x.pid).join(",");
  const cmd = `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ` +
    "ForEach-Object { [void]$_.CloseMainWindow() }";
  await run(psArgs(cmd)).catch(() => {});
  return added.map((x) => x.pid);
}

module.exports = {
  BROWSER_NAMES,
  PS_SNAPSHOT,
  parseSnapshotLine,
  diffWindows,
  snapshot,
  closeNew,
};
