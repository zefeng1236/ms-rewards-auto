"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const fpBrowser = require(path.join(ROOT, "src", "fingerprint-browser.js"));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name} — ${e && e.message ? e.message : e}`);
  }
}

(async () => {
  await test("① electron-main.js 防重入、句柄实例校验、取消与卸载暂停后台下载", () => {
    const src = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
    assert.match(src, /let fingerprintStagedPromise = null;/);
    assert.match(src, /let fingerprintBgPausedByUser = false;/);
    assert.match(src, /function pushFingerprintStatus\(opts\)/);
    assert.match(src, /if \(!\(opts && opts\.skipBgCheck\)\) \{\s*maybeStartBackgroundFingerprint\(\);\s*\}/);
    assert.match(src, /if \(fingerprintInstallBusy \|\| fingerprintBgPausedByUser\) return Promise\.resolve\(\);/);
    assert.match(src, /if \(fingerprintStagedController === stagedCtrl\)/);
    assert.match(src, /if \(fingerprintStagedPromise === stagedPromise\)/);
    assert.match(src, /const prevStagedPromise = fingerprintStagedPromise;/);
    assert.match(src, /pushFingerprintStatus\(\{ skipBgCheck: true \}\)/);
    assert.match(
      src,
      /ipcMain\.handle\("app:cancelFingerprintInstall"[\s\S]{0,400}?fingerprintBgPausedByUser = true;[\s\S]{0,200}?fingerprintInstallController\.abort\(\)[\s\S]{0,200}?fingerprintStagedController\.abort\(\)/
    );
    assert.match(
      src,
      /ipcMain\.handle\("app:uninstallFingerprint"[\s\S]{0,300}?fingerprintBgPausedByUser = true;[\s\S]{0,200}?fingerprintStagedController\.abort\(\)/
    );
  });

  await test("② fingerprint-browser.js 导出 hasActiveDownload / downloadAsset 且并发后台调用被单飞拦截", async () => {
    assert.equal(typeof fpBrowser.hasActiveDownload, "function");
    assert.equal(typeof fpBrowser.downloadAsset, "function");
    assert.equal(fpBrowser.hasActiveDownload(), false);

    // 用真实 abortable 的首次调用占位：先发起一次后台下载（随后立刻通过 signal 取消），
    // 并同步发起第二次后台下载，验证第二次绝不会同时开第二个下载任务。
    const ac1 = new AbortController();
    const p1 = fpBrowser.downloadAsset(
      fpBrowser.PINNED_VERSION,
      () => {},
      "direct",
      ac1.signal,
      { staged: true }
    );
    assert.equal(fpBrowser.hasActiveDownload(), true, "首次调用应立即占住单飞锁");

    let secondErr = null;
    try {
      await fpBrowser.downloadAsset(
        fpBrowser.PINNED_VERSION,
        () => {},
        "direct",
        new AbortController().signal,
        { staged: true }
      );
    } catch (e) {
      secondErr = e;
    }
    assert.ok(secondErr, "并发第二次后台下载必须被拒绝");
    assert.equal(secondErr.canceled, true);
    assert.match(secondErr.message, /跳过重复后台下载/);

    ac1.abort();
    await p1.catch(() => {});
    assert.equal(fpBrowser.hasActiveDownload(), false, "结束后必须释放单飞锁");
  });

  await test("③ fingerprint-browser.js 并发手动下载同样被单飞拒绝", async () => {
    const ac1 = new AbortController();
    const p1 = fpBrowser.downloadAsset(
      fpBrowser.PINNED_VERSION,
      () => {},
      "direct",
      ac1.signal,
      { staged: false }
    );
    let secondErr = null;
    try {
      await fpBrowser.downloadAsset(
        fpBrowser.PINNED_VERSION,
        () => {},
        "direct",
        new AbortController().signal,
        { staged: false }
      );
    } catch (e) {
      secondErr = e;
    }
    assert.ok(secondErr, "并发第二次手动下载必须被拒绝");
    assert.match(secondErr.message, /正在下载中/);

    ac1.abort();
    await p1.catch(() => {});
    assert.equal(fpBrowser.hasActiveDownload(), false);
  });

  console.log(`\nfp-singleflight: ${passed}/${passed + failed} PASS`);
  process.exit(failed === 0 ? 0 : 1);
})();
