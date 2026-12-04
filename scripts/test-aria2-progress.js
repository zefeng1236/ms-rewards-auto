"use strict";
/**
 * aria2 进度条回归（2026-12-03 用户实测「进度条在 4% / 100% 来回跳」）。
 *
 * 根因：aria2 多连接分片会预先把 destFile 扩到总长（高偏移先写、中间留空洞），
 * fs.statSync(dest).size 从下载一开始就是 total。旧代码每秒用这个 size 覆盖
 * loaded，于是摘要行给出的真实进度（5MB）与文件体积（206MB）交替上报。
 *
 * 本测试打桩 spawn / statSync，跑 downloadWithAria2 的真实路径：
 *   - 摘要行只给 5~6MiB 的真实进度；
 *   - statSync 恒返回 total（模拟稀疏预分配）；
 *   - 断言中间进度里绝不出现 loaded≈total 的假满值。
 *
 * ⚠️ spawn 打桩必须在 require aria2-downloader 之前：模块内是
 * `const { spawn } = require("child_process")`，解构后改属性无效。
 */
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

const ROOT = path.resolve(__dirname, "..");
const TOTAL = Math.round(206.6 * 1024 * 1024);
const cp = require("child_process");
const realSpawn = cp.spawn;

// 模拟 aria2 进程：每隔约 1 秒输出一条摘要行，1.35 秒后正常退出。
// 期间 statTimer（修复前）会至少跑一次，把 loaded 拉成文件体积。
cp.spawn = function fakeSpawn() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  setTimeout(() => {
    child.stdout.write("[#a1b2c3 5.0MiB/206.6MiB(2%) CN:8 DL:1.2MiB ETA:2m]\n");
  }, 40);
  setTimeout(() => {
    child.stdout.write("[#a1b2c3 6.0MiB/206.6MiB(2%) CN:8 DL:1.2MiB ETA:2m]\n");
  }, 1150);
  setTimeout(() => child.emit("close", 0), 1350);
  return child;
};

const aria2 = require(path.join(ROOT, "src", "aria2-downloader"));

async function main() {
  const info = await aria2.getAria2Info({ force: true });
  assert.ok(info.ok, `随包 aria2-next 不可用：${info.error}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aria2-progress-"));
  const dest = path.join(dir, "payload.bin");
  // 真实文件只写 1KB；statSync 打桩后逻辑大小显示为 total（aria2 稀疏预分配）
  fs.writeFileSync(dest, Buffer.alloc(1024));

  const realStat = fs.statSync;
  fs.statSync = function (p, opts) {
    if (String(p) === dest) return { ...realStat.call(fs, p, opts), size: TOTAL };
    return realStat.call(fs, p, opts);
  };

  const ticks = [];
  let result;
  try {
    result = await aria2.downloadWithAria2({
      url: "https://example.invalid/big.bin",
      destFile: dest,
      total: TOTAL,
      connections: 8,
      onProgress: (p) => ticks.push({ loaded: p.loaded, total: p.total, pct: p.pct, speed: p.speed }),
    });
  } finally {
    fs.statSync = realStat;
    cp.spawn = realSpawn;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.ok(result.ok, `下载路径未正常结束：${result.error}`);
  // 结束后的 100% 是正常补发（pct=100），只看中间进度
  const mid = ticks.filter((t) => t.pct < 100);
  assert.ok(mid.length > 0, "没有收到任何中间进度");
  assert.ok(
    mid.some((t) => t.loaded > 0 && t.loaded < 20 * 1024 * 1024),
    "aria2 摘要行给出的真实进度没有出现"
  );
  const fakeFull = mid.filter((t) => t.loaded >= TOTAL * 0.99);
  assert.equal(
    fakeFull.length,
    0,
    `出现 ${fakeFull.length} 次「文件体积被当成已下载字节」的假满值进度（进度条会在 4%/100% 来回跳）`
  );
  for (let i = 1; i < mid.length; i++) {
    assert.ok(mid[i].loaded >= mid[i - 1].loaded, `第 ${i} 条进度倒退：${mid[i - 1].loaded} → ${mid[i].loaded}`);
  }
  // 顺带锁死：aria2 失败时 stdoutTail 首段常是 "iB ETA:25s]" 这类进度残片，
  // 不能混进「退出码 19」的错误文案（用户日志里出现过）。
  const src = fs.readFileSync(path.join(ROOT, "src/aria2-downloader.js"), "utf8");
  assert.match(src, /ETA:\|CN:\\d\|DL:/, "错误详情过滤没覆盖进度残片");
  console.log(`  ✅ 中间进度 ${mid.length} 条，loaded 范围 ${Math.min(...mid.map((t) => t.loaded))} ~ ${Math.max(...mid.map((t) => t.loaded))} B，无假满值`);
}

main().catch((e) => {
  cp.spawn = realSpawn;
  console.error("  ❌ " + (e && e.message ? e.message : e));
  process.exit(1);
});
