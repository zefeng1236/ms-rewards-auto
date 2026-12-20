"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const TMP = path.join(ROOT, ".workbuddy", "tmp");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

const tests = [
  ["① 四处默认配置均为 aria2 + 8 并发", () => {
    const files = [
      "src/config.js",
      "src/global-config.js",
      "src-renderer/src/types/index.ts",
      "src-renderer/src/api/mock.ts",
    ];
    for (const f of files) {
      const s = read(f);
      assert.ok(/downloader/.test(s), `${f} 缺少 downloader`);
      assert.ok(s.includes('"aria2"') || s.includes("'aria2'"), `${f} 默认引擎不是 aria2`);
      assert.ok(/aria2Connections\??:\s*(number|8)/.test(s) || /aria2Connections:\s*8/.test(s), `${f} 默认并发不是 8`);
    }
  }],
  ["② 项目脚本不写死本机代理地址", () => {
    const files = [
      "scripts/ensure-aria2-latest.js",
      "scripts/beforePack.js",
      ".github/workflows/ci.yml",
      ".workbuddy/tmp/aria2-download-evaluation/evaluate.ps1",
      ".workbuddy/tmp/aria2-download-evaluation/README.txt",
      ".workbuddy/tmp/nodejs-download-evaluation/README.txt",
    ];
    for (const f of files) {
      const s = read(f);
      assert.ok(!/127\.0\.0\.1:\d{2,5}|ARIA2_[A-Z_]*PROXY|--all-proxy=/.test(s), `${f} 含项目级代理入口`);
    }
  }],
  ["③ 两套评估包默认只跑 8 线程", () => {
    const aria = read(".workbuddy/tmp/aria2-download-evaluation/evaluate.ps1");
    const node = read(".workbuddy/tmp/nodejs-download-evaluation/evaluate.js");
    assert.ok(/ThreadCounts\s*=\s*@\(8\)/.test(aria), "aria2 评估包默认不是 8");
    assert.ok(/threads:\s*\[8\]/.test(node), "Node.js 评估包默认不是 8");
    assert.ok(/MSR_EVAL_THREADS/.test(node), "Node.js 评估包缺少显式覆盖入口");
  }],
  ["④ aria2 同步二进制与 metadata 版本/哈希自洽", () => {
    // ⚠️ 这里刻意不钉死具体版本号：`beforePack` 每次打包都会同步 aria2-next 最新正式版，
    // 钉死版本会让「打包 → 跑测试」必然假红（2026-12-20 发 0.18.0 时踩到，打包把
    // 3.1.3 自动升到 3.1.5）。要钉的是「metadata 自洽 + 实际二进制哈希 == 声明哈希」。
    const meta = JSON.parse(read("third_party/aria2-next/metadata.json"));
    assert.ok(/^v\d+\.\d+\.\d+$/.test(meta.tag), `tag 格式异常: ${meta.tag}`);
    assert.equal(`v${meta.version}`, meta.tag, "version 与 tag 不一致");
    assert.equal(meta.assetName, `aria2-next-${meta.version}-windows-x86_64.exe`, "assetName 与版本不一致");
    const crypto = require("crypto");
    const binPath = path.join(ROOT, "third_party/aria2-next/win32-x64/aria2-next.exe");
    const actual = crypto.createHash("sha256").update(fs.readFileSync(binPath)).digest("hex");
    assert.equal(actual, meta.sha256, "实际二进制哈希与 metadata 声明不符");
    assert.equal(fs.statSync(binPath).size, meta.assetSize, "实际字节数与 metadata 声明不符");
  }],
];

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (e) {
      console.error(`FAIL ${name}: ${e.message}`);
      failed++;
    }
  }
  console.log(`aria2-default: ${tests.length} tests`);
  if (failed) process.exitCode = 1;
})();
