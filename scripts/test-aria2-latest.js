"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  parseChecksum,
  noticeBlock,
  buildNotice,
  isUpToDate,
  ensureLatest,
} = require("./ensure-aria2-latest");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("① parseChecksum 从官方清单提取指定资产 SHA256", () => {
  const text = [
    "ceb4917735b1bbe42a5d462597cb9f61b714d1c742d54b59f5743e75b1622331  aria2-next-3.1.3-android-arm64",
    "a60ba810e74d99af122a86b4cdd6b034f29bff791c2b39ef8101823a66aaafb6  aria2-next-3.1.3-windows-x86_64.exe",
    "efcd83fc5d04b0d2a2a0fa5f0ced5ad29f2d651744b3270237952d8dd67463ef  aria2-next-3.1.3-windows-arm64.exe",
  ].join("\n");
  assert.equal(
    parseChecksum(text, "aria2-next-3.1.3-windows-x86_64.exe"),
    "a60ba810e74d99af122a86b4cdd6b034f29bff791c2b39ef8101823a66aaafb6"
  );
  assert.throws(() => parseChecksum(text, "not-there.exe"), /找不到/);
});

test("② noticeBlock 含版本、哈希、源码与 GPLv2 声明", () => {
  const meta = {
    version: "3.1.3",
    tag: "v3.1.3",
    publishedAt: "2026-11-30T06:33:44Z",
    assetName: "aria2-next-3.1.3-windows-x86_64.exe",
    assetSize: 18380800,
    sha256: "a60ba810e74d99af122a86b4cdd6b034f29bff791c2b39ef8101823a66aaafb6",
    tarballUrl: "https://api.github.com/repos/AnInsomniacy/aria2-next/tarball/v3.1.3",
    zipballUrl: "https://api.github.com/repos/AnInsomniacy/aria2-next/zipball/v3.1.3",
    sourceArchiveUrl: "https://codeload.github.com/AnInsomniacy/aria2-next/tar.gz/refs/tags/v3.1.3",
    htmlUrl: "https://github.com/AnInsomniacy/aria2-next/releases/tag/v3.1.3",
  };
  const block = noticeBlock(meta);
  assert.ok(block.includes("### aria2-next — 3.1.3"));
  assert.ok(block.includes("GNU GPL v2"));
  assert.ok(block.includes(meta.sha256));
  assert.ok(block.includes(meta.sourceArchiveUrl));
  assert.ok(block.includes("MIT"));
  assert.ok(buildNotice(meta).startsWith("# aria2-next 第三方声明"));
});

test("③ 元数据字段不齐时 isUpToDate 拒绝放行", () => {
  const latest = {
    tag: "v3.1.3",
    assetName: "aria2-next-3.1.3-windows-x86_64.exe",
  };
  const sha = "a60ba810e74d99af122a86b4cdd6b034f29bff791c2b39ef8101823a66aaafb6";
  assert.equal(isUpToDate({ tag: "v3.1.2", assetName: latest.assetName, sha256: sha }, latest, sha), false);
  assert.equal(isUpToDate({ tag: "v3.1.3", assetName: "wrong.exe", sha256: sha }, latest, sha), false);
});

test("④ 同步脚本、元数据与许可证文件已落盘", () => {
  const root = path.join(__dirname, "..");
  const files = [
    "scripts/ensure-aria2-latest.js",
    "third_party/aria2-next/win32-x64/aria2-next.exe",
    "third_party/aria2-next/metadata.json",
    "third_party/aria2-next/COPYING",
    "third_party/aria2-next/checksums.sha256",
    "third_party/aria2-next/SOURCE_URL.txt",
    "third_party/aria2-next/NOTICE.md",
  ];
  for (const f of files) assert.ok(fs.existsSync(path.join(root, f)), `缺少 ${f}`);
  const meta = JSON.parse(fs.readFileSync(path.join(root, "third_party/aria2-next/metadata.json"), "utf8"));
  assert.ok(meta.tag && meta.sha256 && meta.sourceArchiveUrl);
  assert.equal(typeof ensureLatest, "function");
});

(async () => {
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS ${t.name}`);
    } catch (e) {
      console.error(`FAIL ${t.name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`aria2-latest: ${tests.length} tests`);
})();
