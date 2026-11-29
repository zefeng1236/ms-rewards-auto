/**
 * 桌面任务日志归属账号的离线回归（2026-11-28 用户报障）。
 *
 * 背景：桌面任务有三个独立入口（空闲触发 / 通知授权 / 手动按钮）都不经
 * runAccountGuarded，从未调用 logger.setContext。logger.write() 只在
 * currentAccount 非空时给条目打 accountId，所以这些日志只落 app.log，
 * 既不进账号环形缓冲，也不落 logs/accounts/<id>/<date>.jsonl，
 * 更不会通过 account-log 推给详情页 —— 用户看到「运行日志里没有桌面任务」。
 *
 * 本测试全程离线：把 logger 的 storage 根打桩到临时目录，不写真实 app.log；
 * 既验证运行时归属 / 嵌套恢复，也用旧写法注入确认静态守卫会变红。
 * 用法: npm run test:desktop-log-context
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const ROOT = path.resolve(__dirname, "..");

/* ---------- 隔离：logger 的日志根指向临时目录 ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-desktop-log-"));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const fromLogger = parent && /logger\.js$/.test(parent.filename || "");
  if (fromLogger && request === "./storage-path") return { storageRoot: path.join(tmp, "storage") };
  if (fromLogger && request === "./global-config") return { get: () => ({}) };
  return origLoad.apply(this, arguments);
};
let logger;
try {
  logger = require(path.join(ROOT, "src", "logger.js"));
} finally {
  Module._load = origLoad;
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const loggerSrc = read("src/logger.js");
const runnerSrc = read("src/runner.js");
const mainSrc = read("src/electron-main.js");
const webSrc = read("src/web-api.js");
const selfcheckSrc = read("scripts/selfcheck.js");

/** 与 selfcheck 里的守卫同形 */
const guards = {
  logger: (s) =>
    /withContext: async \(id, name, fn\)/.test(s) &&
    /const prevAccount = currentAccount \? \{ \.\.\.currentAccount \} : null;/.test(s) &&
    /currentTag = prevTag;/.test(s),
  runner: (s) =>
    /async function runDesktopTask\(ctx, opts = \{\}\) \{[\s\S]{0,320}?logger\.withContext\(/.test(s) &&
    /async function runDesktopManual\(ctx\) \{[\s\S]{0,320}?logger\.withContext\(/.test(s),
  callers: (main, web) =>
    /async function executeDesktopIdleRun\([\s\S]{0,1600}?logger\.withContext\(/.test(main) &&
    /ipcMain\.handle\("account:desktopRunManual"[\s\S]{0,700}?logger\.withContext\(/.test(main) &&
    /desktopRunManual\(id\) \{[\s\S]{0,700}?logger\.withContext\(/.test(web),
};

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push(`  ✅ ${name}`); }
  catch (e) { failed++; lines.push(`  ❌ ${name} — ${String((e && e.message) || e).slice(0, 220)}`); }
}

const entries = [];
const unsub = logger.onEntry((e) => entries.push(e));
const last = () => entries[entries.length - 1];
const at = (msg) => entries.find((e) => e.msg === msg);
// logger.write() 会往 stdout 打整行日志；测试输出里只保留断言结果
const origLog = console.log;

async function main() {
  console.log = () => {};
  await test("① 无上下文时日志不归属账号（复现报障：只有 app.log 有）", async () => {
    logger.clearContext();
    logger.info("全局调度日志");
    assert.equal(last().accountId, null);
    assert.equal(last().accountName, null);
  });

  await test("② withContext 内日志带 accountId / 标签，且进账号环形缓冲", async () => {
    await logger.withContext("acc-1", "账号一", async () => {
      logger.info("桌面任务：已重启应用");
    });
    const e = at("桌面任务：已重启应用");
    assert.ok(e, "结构化条目未产生");
    assert.equal(e.accountId, "acc-1");
    assert.equal(e.accountName, "账号一");
    assert.ok(e.line.includes("[账号一]"));
    assert.ok(logger.getAccountLogs("acc-1").some((x) => x.msg === "桌面任务：已重启应用"));
  });

  await test("③ 退出后恢复全局上下文（不把桌面任务外的日志误归账号）", async () => {
    logger.info("桌面任务之后的全局日志");
    assert.equal(last().accountId, null);
  });

  await test("④ 嵌套不破坏外层：任务链里 runAccountGuarded 的上下文必须保住", async () => {
    await logger.withContext("acc-1", "账号一", async () => {
      await logger.withContext("acc-2", "账号二", async () => { logger.info("内层桌面日志"); });
      logger.info("外层后续任务日志");
    });
    assert.equal(at("内层桌面日志").accountId, "acc-2");
    assert.equal(at("外层后续任务日志").accountId, "acc-1", "内层结束时 clearContext 会清掉外层账号");
  });

  await test("⑤ 异常路径也恢复上下文", async () => {
    await assert.rejects(
      logger.withContext("acc-3", "账号三", async () => { throw new Error("boom"); }),
      /boom/
    );
    logger.info("异常之后的全局日志");
    assert.equal(last().accountId, null);
  });

  await test("⑥ 真实源码满足三条静态守卫，且 selfcheck 里守卫都在", async () => {
    assert.equal(guards.logger(loggerSrc), true);
    assert.equal(guards.runner(runnerSrc), true);
    assert.equal(guards.callers(mainSrc, webSrc), true);
    assert.ok(selfcheckSrc.includes("桌面任务日志归属账号"));
  });

  // —— 反例注入：还原成 2026-11-28 之前的写法，守卫必须变红 ——
  await test("⑦ 反例：logger 只 clearContext 不保存旧上下文 → 守卫变红", async () => {
    const old = loggerSrc
      .replace(/const prevAccount = currentAccount \? \{ \.\.\.currentAccount \} : null;/, "const prevAccount = null;")
      .replace("currentTag = prevTag;", "// 旧写法：不恢复标签");
    assert.notEqual(old, loggerSrc, "注入失败：没找到恢复逻辑");
    assert.equal(guards.logger(old), false);
  });
  await test("⑧ 反例：两个 runner 入口直调执行体 → 守卫变红", async () => {
    const old = runnerSrc.replace(
      /return logger\.withContext\(ctx && ctx\.id, ctx && ctx\.name, \(\) => runDesktopTaskInner\(ctx, opts\)\);/,
      "return runDesktopTaskInner(ctx, opts);"
    ).replace(
      /return logger\.withContext\(ctx && ctx\.id, ctx && ctx\.name, \(\) => runDesktopManualInner\(ctx\)\);/,
      "return runDesktopManualInner(ctx);"
    );
    assert.notEqual(old, runnerSrc, "注入失败：没找到 wrapper");
    assert.equal(guards.runner(old), false);
  });
  await test("⑨ 反例：独立调用点不绑上下文 → 守卫变红", async () => {
    const oldMain = mainSrc.replace(/await logger\.withContext\(ctx\.id, ctx\.name, async \(\) => \{/, "if (true) {")
      .replace(/logger\.withContext\(id, acc\.name, \(\) => runner\.runDesktopManual\(accounts\.context\(id\)\)\)/, "runner.runDesktopManual(accounts.context(id))");
    const oldWeb = webSrc.replace(/logger\.withContext\(id, acc\.name, \(\) => require\("\.\/runner"\)\.runDesktopManual\(accounts\.context\(id\)\)\)/, "require(\"./runner\").runDesktopManual(accounts.context(id))");
    assert.notEqual(oldMain, mainSrc, "注入失败：没找到主进程调用点");
    assert.notEqual(oldWeb, webSrc, "注入失败：没找到 Web 调用点");
    assert.equal(guards.callers(oldMain, oldWeb), false);
  });

  unsub();
  console.log = origLog;
  console.log(lines.join("\n"));
  console.log(`\ndesktop-log-context: ${lines.length - failed}/${lines.length} PASS`);
}

main()
  .catch((e) => { console.log = origLog; console.error(e); failed++; })
  .finally(() => {
    console.log = origLog;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    if (failed) process.exit(1);
  });
