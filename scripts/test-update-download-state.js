/**
 * 应用更新下载快照回归（2026-11-29）。
 * 覆盖主进程 reducer 的 start/progress/finish(success/error/cancel)，以及
 * UpdateDialog 的阶段恢复（active→downloading、success→downloaded、error→dl-error）。
 * 反例：若先判 result 再判 active，带旧 result 的 active 会话会被误判为已下载。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const ROOT = path.resolve(__dirname, "..");
const { createUpdateDownloadState, reduceUpdateDownloadState } = require(path.join(ROOT, "src/update-download-state.js"));

function compileTs(mod, filename) {
  const out = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  mod._compile(out, filename);
}
require.extensions[".ts"] = compileTs;
const { phaseFromUpdateDownloadState } = require(path.join(ROOT, "src-renderer/src/utils/updateDownload.ts"));

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

(async () => {
  await test("① 初始为空闲，start 清空旧 progress/result/error", () => {
    const s0 = createUpdateDownloadState();
    assert.deepEqual(s0, { active: false, progress: null, result: null, error: null });
    const dirty = { active: false, progress: { pct: 99 }, result: { ok: true }, error: "旧错误" };
    assert.deepEqual(reduceUpdateDownloadState(dirty, { type: "start" }), { active: true, progress: null, result: null, error: null });
  });

  await test("② active 时 progress 更新，finish success 保留结果并清 error", () => {
    let s = reduceUpdateDownloadState(createUpdateDownloadState(), { type: "start" });
    s = reduceUpdateDownloadState(s, { type: "progress", progress: { loaded: 5, total: 10, pct: 50 } });
    assert.equal(s.active, true);
    assert.equal(s.progress.pct, 50);
    const r = { ok: true, path: "C:/updates/setup.exe", bytes: 10 };
    s = reduceUpdateDownloadState(s, { type: "finish", result: r });
    assert.equal(s.active, false);
    assert.deepEqual(s.result, r);
    assert.equal(s.error, null);
    assert.equal(s.progress.pct, 50);
  });

  await test("③ finish error/canceled 正确落 error；非 active 的 progress 被忽略", () => {
    let s = reduceUpdateDownloadState(createUpdateDownloadState(), { type: "start" });
    s = reduceUpdateDownloadState(s, { type: "finish", result: { ok: false, error: "网络中断" } });
    assert.equal(s.error, "网络中断");
    const canceled = reduceUpdateDownloadState(s, { type: "finish", result: { ok: false, canceled: true } });
    assert.equal(canceled.error, null);
    assert.equal(canceled.result.canceled, true);
    const after = reduceUpdateDownloadState(canceled, { type: "progress", progress: { pct: 100 } });
    assert.equal(after.progress, null, "已结束后不得再接收进度");
  });

  await test("④ 快照恢复阶段：active→downloading，success→downloaded，error→dl-error，空闲→null", () => {
    assert.equal(phaseFromUpdateDownloadState({ active: true, progress: { pct: 50 }, result: null, error: null }), "downloading");
    assert.equal(phaseFromUpdateDownloadState({ active: false, progress: null, result: { ok: true }, error: null }), "downloaded");
    assert.equal(phaseFromUpdateDownloadState({ active: false, progress: null, result: { ok: false }, error: "网络中断" }), "dl-error");
    assert.equal(phaseFromUpdateDownloadState(createUpdateDownloadState()), null);
  });

  await test("⑤ 反例：active 必须优先于旧 result，不能误判为已下载", () => {
    const st = { active: true, progress: { pct: 30 }, result: { ok: true, path: "旧包" }, error: null };
    assert.equal(phaseFromUpdateDownloadState(st), "downloading");
    const wrongOrder = (x) => x.result && x.result.ok ? "downloaded" : x.active ? "downloading" : null;
    assert.equal(wrongOrder(st), "downloaded", "反例应证明错误优先级会误判");
  });

  console.log(lines.join("\n"));
  console.log(`\nupdate-download-state: ${lines.length - failed}/${lines.length} PASS`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
