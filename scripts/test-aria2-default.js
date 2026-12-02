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
  ["④ aria2 同步二进制为官方 v3.1.3 且哈希匹配", () => {
    const meta = JSON.parse(read("third_party/aria2-next/metadata.json"));
    assert.equal(meta.tag, "v3.1.3");
    assert.equal(meta.sha256, "a60ba810e74d99af122a86b4cdd6b034f29bff791c2b39ef8101823a66aaafb6");
    const crypto = require("crypto");
    const bin = read;
    const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, "third_party/aria2-next/win32-x64/aria2-next.exe"))).digest("hex");
    assert.equal(actual, meta.sha256);
    void bin;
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
