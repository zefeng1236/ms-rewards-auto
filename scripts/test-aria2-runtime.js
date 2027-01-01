"use strict";
/**
 * aria2-next 运行时接线测试（离线，可进 CI）
 *
 * 覆盖三件事：
 *   ① 随包二进制确实存在且哈希与 metadata.json 一致（不一致必须禁用）；
 *   ② 进度解析 / 单位换算 / 代理环境变量去重；
 *   ③ 三条接线点都在源码里（app-update 分派、electron-main 传参、
 *      fingerprint-browser 接入 + 回退清场）——防止「配置写好了但没人消费」的死配置回归。
 *
 * 在线下载冒烟不放在这里（CI 不该联网下 100MB），由发版前手动验证。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const aria2 = require(path.join(ROOT, "src", "aria2-downloader"));
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

async function main() {
  // ---- ① 二进制与钉死哈希 ----
  const info = await aria2.getAria2Info({ force: true });
  assert.ok(info.ok, `随包 aria2-next 不可用：${info.error}`);
  assert.ok(fs.existsSync(info.exe), `二进制不存在：${info.exe}`);
  assert.match(info.sha256, /^[a-f0-9]{64}$/, "sha256 格式不对");
  assert.ok(info.version, "metadata 缺少版本号");

  // 反例：把 metadata 的哈希改坏，必须立刻判定不可用（绝不能静默执行来路不明的 exe）
  const metaPath = path.join(info.dir, "metadata.json");
  const original = fs.readFileSync(metaPath, "utf8");
  try {
    const bad = JSON.parse(original);
    bad.sha256 = "0".repeat(64);
    fs.writeFileSync(metaPath, JSON.stringify(bad, null, 2) + "\n");
    const badInfo = await aria2.getAria2Info({ force: true });
    assert.strictEqual(badInfo.ok, false, "哈希不符时未禁用 aria2");
    assert.match(badInfo.error, /哈希不符/, "错误信息应指出哈希不符");
  } finally {
    fs.writeFileSync(metaPath, original);
    aria2.resetAria2Info();
  }
  const restored = await aria2.getAria2Info({ force: true });
  assert.ok(restored.ok, "恢复 metadata 后应重新可用");

  // ---- ② 纯函数 ----
  assert.strictEqual(aria2.parseSize("108MiB"), 108 * 1024 * 1024);
  assert.strictEqual(aria2.parseSize("1.5GiB"), Math.round(1.5 * 1024 ** 3));
  assert.strictEqual(aria2.parseSize("512"), 512);
  assert.strictEqual(aria2.parseSize("0B"), 0);
  assert.strictEqual(aria2.parseSize("garbage"), 0);

  const p = aria2.parseProgressLine("[#a1b2c3 12MiB/108MiB(11%) CN:8 DL:1.4MiB ETA:1m]");
  assert.ok(p, "解析不出 aria2 摘要行");
  assert.strictEqual(p.pct, 11);
  assert.strictEqual(p.connections, 8);
  assert.strictEqual(p.total, 108 * 1024 * 1024);
  assert.ok(p.loaded > 0 && p.speed > 0);
  assert.strictEqual(aria2.parseProgressLine("FILE: /tmp/x.exe"), null);

  // 大小写重复代理键必须收敛成一个，且不能注入任何硬编码代理地址
  const envKeys = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];
  const saved = {};
  for (const k of Object.keys(process.env)) {
    if (/proxy/i.test(k) && !envKeys.includes(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  for (const k of envKeys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.http_proxy = "http://example.invalid:1";
  process.env.https_proxy = "http://example.invalid:3";
  try {
    const cleaned = aria2.cleanEnv({
      ...process.env,
      HTTP_PROXY: "http://example.invalid:2",
      http_proxy: "http://example.invalid:1",
      HTTPS_PROXY: "http://example.invalid:4",
      https_proxy: "http://example.invalid:3",
    });
    for (const lower of ["http_proxy", "https_proxy"]) {
      const keys = Object.keys(cleaned).filter((k) => k.toLowerCase() === lower);
      assert.strictEqual(keys.length, 1, `${lower} 仍有重复大小写键`);
      assert.strictEqual(keys[0], lower.toUpperCase(), `${lower} 应统一成大写键`);
    }
    // 只检查代理键本身，且先隔离宿主 ALL_PROXY 等环境，避免宿主 7897 代理假红
    const proxyEntries = Object.entries(cleaned).filter(([k]) => /proxy/i.test(k));
    assert.ok(!JSON.stringify(proxyEntries).includes("7897"), "不得硬编码本机代理端口");
    // 反例：模块源码本身也不得出现 7897 硬编码
    assert.ok(!read("src/aria2-downloader.js").includes("7897"), "aria2-downloader.js 源码不得硬编码 7897");
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  // ---- ③ 接线点：防止死配置回归 ----
  const appUpdate = read("src/app-update.js");
  const mainSrc = read("src/electron-main.js");
  const fpSrc = read("src/fingerprint-browser.js");
  const modSrc = read("src/aria2-downloader.js");

  assert.match(appUpdate, /require\("\.\/aria2-downloader"\)/, "app-update 未引入 aria2 模块");
  assert.match(appUpdate, /aria2\.getAria2Info\(\)/, "app-update 未校验二进制可用性");
  assert.match(appUpdate, /aria2\.downloadWithAria2\(/, "app-update 未调用 aria2 下载");
  assert.match(appUpdate, /engine !== "node"/, "app-update 缺少 engine 分派");
  assert.match(appUpdate, /回退 Node\.js/, "app-update 缺少故障回退");
  assert.match(appUpdate, /partFile \+ "\.aria2"/, "回退前未清理 aria2 控制文件/半成品");
  assert.match(appUpdate, /expectedSha256: trusted/, "未把验签哈希作为传输层 checksum");
  assert.match(appUpdate, /headOk = got === 2 && head\[0\] === 0x4d/, "app-update 缺少 MZ 公共校验（错误页会被当安装包）");

  assert.match(mainSrc, /dlCfg\.engine/, "electron-main 未从全局配置读取引擎");
  assert.match(mainSrc, /dlCfg\.aria2Connections/, "electron-main 未读取并发数");
  assert.match(mainSrc, /expectedSha256: trustedSha/, "electron-main 未传验签哈希");

  assert.match(fpSrc, /require\("\.\/aria2-downloader"\)/, "fingerprint-browser 未引入 aria2 模块");
  assert.match(fpSrc, /aria2\.downloadWithAria2\(/, "fingerprint-browser 未调用 aria2 下载");
  assert.match(fpSrc, /if \(!r\)/, "fingerprint-browser 缺少 aria2 失败后回退 Node.js");
  assert.match(fpSrc, /dest \+ "\.aria2"/, "fingerprint-browser 未清理 aria2 控制文件");
  assert.match(fpSrc, /return \{ file: dest, size, total \}/, "downloadParallel 未返回 total，长度双校验失效");

  // 硬安全约束
  assert.match(modSrc, /shell: false/, "必须禁用 shell");
  assert.match(modSrc, /windowsHide: true/, "Windows 下应隐藏控制台窗口");
  assert.match(modSrc, /child\.kill\("SIGTERM"\)/, "取消时必须终止子进程");
  assert.match(modSrc, /SHA256_RE\.test\(expected\)/, "必须校验随包二进制哈希");
  assert.ok(!/7897/.test(modSrc), "不得硬编码本机代理端口");
  assert.ok(!/ARIA2_SYNC_PROXY|ARIA2_EVAL_PROXY/.test(modSrc), "不得引入项目级代理开关");

  console.log(`test-aria2-runtime: OK（aria2-next ${info.version}，sha256 ${info.sha256.slice(0, 12)}…）`);
}

main().catch((e) => {
  console.error("test-aria2-runtime: FAIL", e && e.stack ? e.stack : e);
  process.exit(1);
});
