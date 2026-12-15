/**
 * 网络出口（绕过代理 + TUN 适配）离线回归（2026-12-15）。
 * 纯函数 + 注入探针 + 打桩驱动真实 browser.openContext 启动参数。
 * 用法: npm run test:net-egress
 */
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const Module = require("node:module");
const ROOT = path.resolve(__dirname, "..");
const ne = require(path.join(ROOT, "src", "net-egress.js"));

const SYS_ON = "1|127.0.0.1:7890|<local>";
const TUN_ADAPTERS = "A|Mihomo|Mihomo TUN|Up\nR|198.18.0.0/16|198.18.0.2\nR|0.0.0.0/0|198.18.0.2\n";

/* ---------------- ① 环回 / LAN / fake-ip ---------------- */
assert.equal(ne.isLoopback("localhost"), true);
assert.equal(ne.isLoopback("127.0.0.2"), true);
assert.equal(ne.isLoopback("[::1]"), true);
assert.equal(ne.isLoopback("bing.com"), false);
for (const ip of ["192.168.1.10", "10.0.0.1", "172.16.3.4", "169.254.1.1", "100.64.1.2", "nas.local", "fc00::1"]) {
  assert.equal(ne.isLanIp(ip), true, ip + " 应判为内网");
}
for (const ip of ["8.8.8.8", "172.32.0.1", "bing.com", ""]) {
  assert.equal(ne.isLanIp(ip), false, ip + " 不应判为内网");
}
for (const ip of ["198.18.0.1", "198.19.5.6", "2001:2::1", "fdfe:dcba:9876::1"]) {
  assert.equal(ne.isFakeIp(ip), true, ip + " 应是 fake-ip");
}
for (const ip of ["198.17.9.9", "198.20.0.1", "8.8.8.8", "192.168.1.1"]) {
  assert.equal(ne.isFakeIp(ip), false, ip + " 不应是 fake-ip");
}

/* ---------------- ② Windows 系统代理 / bypass ---------------- */
assert.deepEqual(ne.parseWindowsProxy("127.0.0.1:7890", "<local>;*.cn"), {
  url: "http://127.0.0.1:7890", socks: "", bypass: ["<local>", "*.cn"],
});
assert.deepEqual(ne.parseWindowsProxy("http=127.0.0.1:1;https=127.0.0.1:2;socks=127.0.0.1:3", ""), {
  url: "http://127.0.0.1:2", socks: "socks5://127.0.0.1:3", bypass: [],
});
assert.equal(ne.parseWindowsProxy("", "").url, "");
assert.equal(ne.parseWindowsProxy("socks=127.0.0.1:1080", "").url, "socks5://127.0.0.1:1080");
assert.equal(ne.matchesBypass("a.example.com", ["*.example.com"]), true);
assert.equal(ne.matchesBypass("example.com", ["*.example.com"]), true);
assert.equal(ne.matchesBypass("notexample.com", ["*.example.com"]), false);
assert.equal(ne.matchesBypass("anything", ["*"]), true);
assert.equal(ne.matchesBypass("printer", ["<local>"]), true);
assert.equal(ne.matchesBypass("bing.com", ["<local>"]), false);
assert.equal(ne.matchesBypass("host:8080", ["host:8080"]), true);
assert.equal(ne.proxyFromEnv({ HTTPS_PROXY: "127.0.0.1:7890" }, "https"), "http://127.0.0.1:7890");
assert.equal(ne.proxyFromEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" }, "https"), "socks5://127.0.0.1:1080");

/* ---------------- ③ 出口决策优先级 ---------------- */
const SYS = { url: "http://127.0.0.1:7890", bypass: ["<local>"] };
let d = ne.chooseEgress({ cfg: {}, env: {}, system: SYS, host: "bing.com" });
assert.equal(d.source, "system");
d = ne.chooseEgress({ cfg: { proxyMode: "auto" }, env: { HTTPS_PROXY: "http://p:1" }, system: SYS, host: "bing.com" });
assert.equal(d.source, "env", "环境变量优先于系统代理");
d = ne.chooseEgress({ cfg: { proxyMode: "direct" }, env: { HTTPS_PROXY: "http://p:1" }, system: SYS, host: "bing.com" });
assert.deepEqual([d.mode, d.proxy, d.source, d.bypassed], ["direct", "", "setting-direct", true]);
d = ne.chooseEgress({ cfg: { proxyMode: "proxy", proxyUrl: "socks5://127.0.0.1:1080" }, env: {}, system: SYS, host: "bing.com" });
assert.equal(d.proxy, "socks5://127.0.0.1:1080");
d = ne.chooseEgress({ cfg: { proxyMode: "proxy", proxyUrl: "" }, env: {}, system: SYS, host: "bing.com" });
assert.equal(d.mode, "direct", "指定代理模式没地址不许悄悄退回系统代理");
d = ne.chooseEgress({ cfg: { proxyMode: "direct" }, env: {}, system: SYS, host: "192.168.1.1" });
assert.equal(d.source, "lan", "环回/内网任何模式都直连");
d = ne.chooseEgress({ cfg: { proxyMode: "bogus" }, env: {}, system: {}, host: "bing.com" });
assert.equal(d.mode, "auto", "非法模式回落 auto");
d = ne.chooseEgress({ cfg: {}, env: { HTTPS_PROXY: "http://p:1", NO_PROXY: "bing.com" }, system: SYS, host: "bing.com" });
assert.equal(d.mode, "auto", "NO_PROXY 命中后不退回系统代理");
d = ne.chooseEgress({ cfg: {}, env: {}, system: { url: "http://p:1", bypass: ["*.bing.com"] }, host: "cn.bing.com" });
assert.equal(d.mode, "auto", "系统 ProxyOverride 命中则直连");

/* ---------------- ④ TUN 识别 / Chromium 参数 / Node 选项 ---------------- */
let t = ne.detectTun({ adapters: [{ description: "Mihomo TUN" }], routes: [{ destination: "198.18.0.0" }] });
assert.deepEqual([t.tun, t.fakeIp, t.preferIPv4], [true, true, true]);
assert.ok(t.evidence.some((e) => e.includes("Mihomo")));
t = ne.detectTun({ dns: ["198.18.0.7"] });
assert.equal(t.fakeIp, true);
t = ne.detectTun({ adapters: [{ name: "Ethernet" }], routes: [{ destination: "0.0.0.0" }] });
assert.deepEqual([t.tun, t.preferIPv4], [false, false], "普通物理网卡不算 TUN");
assert.deepEqual(ne.chromiumArgs({ mode: "direct" }), ["--no-proxy-server"]);
assert.deepEqual(ne.chromiumArgs(ne.chooseEgress({ cfg: {}, env: { HTTPS_PROXY: "http://p:1" }, system: SYS, host: "bing.com" })), [],
  "auto 即使检测到环境变量代理也绝不干预 Chromium");
assert.deepEqual(ne.chromiumArgs({ mode: "auto" }), [], "auto 绝不改启动参数");
assert.ok(ne.chromiumArgs({ mode: "proxy", proxy: "http://p:1" })[0].includes("--proxy-server=http://p:1"));
assert.equal(ne.nodeRequestOptions(null, { preferIPv4: true }).family, 4);
assert.equal(ne.nodeRequestOptions(null, { preferIPv4: false }).family, 0);
assert.ok(ne.describe({ mode: "direct", source: "setting-direct", reason: "x" }, { tun: true }).includes("TUN"));

/* ---------------- ⑤ 注入式系统探测 / 组合入口 ---------------- */
function fakeRun(output, calls = []) {
  return async (cmd) => { calls.push(cmd); return output(cmd); };
}
async function main() {
  const c1 = [];
  const sysOn = await ne.readWindowsSystemProxy(fakeRun((cmd) => cmd.includes("Get-ItemProperty") ? SYS_ON : "", c1));
  assert.deepEqual(sysOn, { url: "http://127.0.0.1:7890", socks: "", bypass: ["<local>"] });
  assert.equal(c1.length, 1);
  assert.deepEqual(await ne.readWindowsSystemProxy(fakeRun(() => "0||")),
    { url: "", socks: "", bypass: [] }, "ProxyEnable=0 视为无代理");
  assert.equal(await ne.readWindowsSystemProxy(fakeRun(() => { throw new Error("blocked"); })), null, "探测失败 fail-open");

  const tunState = await ne.readWindowsTunState(fakeRun(() => TUN_ADAPTERS));
  assert.equal(tunState.adapters.length, 1);
  assert.equal(tunState.routes.length, 2);
  assert.equal(await ne.readWindowsTunState(fakeRun(() => "")), null);

  const r = await ne.resolveEgress({ proxyMode: "direct", tunAware: true }, {
    run: fakeRun((cmd) => cmd.includes("Get-NetAdapter") ? TUN_ADAPTERS : SYS_ON),
    env: {}, host: "bing.com",
  });
  assert.equal(r.decision.source, "setting-direct");
  assert.equal(r.tun.tun, true);
  assert.ok(r.diagnostic.includes("TUN=是"));
  const rFail = await ne.resolveEgress({ proxyMode: "auto" }, {
    run: async () => { throw new Error("ps blocked"); }, env: {},
  });
  assert.equal(rFail.decision.mode, "auto", "探测失败必须保持既有行为");
  assert.equal(rFail.tun.tun, false);
  const rTunOff = await ne.resolveEgress({ proxyMode: "direct", tunAware: false }, {
    run: fakeRun((cmd) => cmd.includes("Get-NetAdapter") ? TUN_ADAPTERS : SYS_ON), env: {},
  });
  assert.equal(rTunOff.tun.tun, false, "tunAware=false 时模块自身也不许探测 TUN");
  assert.equal(ne.nodeRequestOptions(rTunOff.decision, rTunOff.tun).family, 0);

  /* ---------------- ⑥ 打桩驱动真实 browser.openContext ---------------- */
  const tmpRoot = path.join(os.tmpdir(), "msr-egress-test-" + process.pid);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const fakeContext = {
    addInitScript: async () => {}, setExtraHTTPHeaders: async () => {},
    addCookies: async () => {}, on: () => {}, pages: () => [],
  };
  function loadBrowser(captured, logs, runImpl) {
    const orig = Module._load;
    const stubs = {
      "playwright-core": { chromium: {
        executablePath: () => process.execPath, // 真实存在的文件，只为过 fs.existsSync
        launchPersistentContext: async (_dir, opts) => { captured.args = [...opts.args]; return fakeContext; },
      } },
      "./logger": new Proxy({}, { get: () => (m) => { logs.push(String(m)); } }),
      "./storage-path": { resolve: (p) => path.join(tmpRoot, p || "") },
      "./fingerprint-browser": {
        isReady: () => false, preinstalledDir: () => "", executablePath: () => "",
        normalizeEngine: (v) => v || "chromix", setEngine: () => {},
        buildArgs: () => [], notifyFpContext: () => {},
      },
      "./page-guide": { attachPageGuide: () => {} },
      "node:child_process": { execFile: () => {} },
    };
    Module._load = function (req, parent, isMain) {
      if (Object.prototype.hasOwnProperty.call(stubs, req)) return stubs[req];
      return orig.call(this, req, parent, isMain);
    };
    delete require.cache[require.resolve(path.join(ROOT, "src", "browser.js"))];
    try {
      const b = require(path.join(ROOT, "src", "browser.js"));
      return { b, ctx: { id: "acc-egress", name: "T", config: { get: () => ({ network: undefined, browser: { fingerprint: { enable: false } } }) } } };
    } finally { Module._load = orig; }
  }
  // 桩不能替换 Node 内置模块，所以用 egressRun 注入点注入探针
  const probe = async (cmd) => cmd.includes("Get-NetAdapter") ? TUN_ADAPTERS : SYS_ON;

  async function runOpen(netCfg, extraEnv) {
    const captured = { args: [] };
    const logs = [];
    const { b, ctx } = loadBrowser(captured, logs, probe);
    ctx.config.get = () => ({ network: netCfg, browser: { fingerprint: { enable: false } } });
    const prevArgs = process.env.MS_REWARDS_CHROMIUM_ARGS;
    if (extraEnv !== undefined) process.env.MS_REWARDS_CHROMIUM_ARGS = extraEnv;
    else delete process.env.MS_REWARDS_CHROMIUM_ARGS;
    try {
      await b.openContext(ctx, true, { egressRun: probe });
    } finally {
      if (prevArgs === undefined) delete process.env.MS_REWARDS_CHROMIUM_ARGS;
      else process.env.MS_REWARDS_CHROMIUM_ARGS = prevArgs;
    }
    return { args: captured.args, logs, runtime: ne.runtimeRequestOptions() };
  }

  let o = await runOpen({ proxyMode: "direct", proxyUrl: "", tunAware: true });
  assert.ok(o.args.includes("--no-proxy-server"), "direct 必须给 Chromium 加 --no-proxy-server");
  assert.ok(!o.args.some((a) => a.startsWith("--proxy-server=")));
  assert.ok(o.logs.some((l) => l.includes("TUN=是")), "TUN 诊断要落日志");
  assert.equal(o.runtime.node.family, 4, "TUN 下 Node 请求强制 IPv4");

  o = await runOpen({ proxyMode: "auto", proxyUrl: "", tunAware: true });
  assert.ok(!o.args.some((a) => a === "--no-proxy-server" || a.startsWith("--proxy-server=")),
    "auto 保持既有代理行为，一个参数都不加: " + JSON.stringify(o.args));

  o = await runOpen({ proxyMode: "proxy", proxyUrl: "http://127.0.0.1:7890", tunAware: true });
  assert.ok(o.args.includes("--proxy-server=http://127.0.0.1:7890"));

  o = await runOpen({ proxyMode: "direct", proxyUrl: "", tunAware: false });
  assert.ok(o.args.includes("--no-proxy-server"));
  assert.equal(o.runtime.tun.tun, false, "tunAware=false 跳过 TUN 探测");

  o = await runOpen({ proxyMode: "direct", proxyUrl: "", tunAware: true }, "--proxy-server=http://old:1");
  assert.ok(o.args.includes("--no-proxy-server"));
  assert.ok(!o.args.includes("--proxy-server=http://old:1"), "自设代理参数要被出口决策覆盖");
  assert.ok(o.logs.some((l) => l.includes("覆盖了自设")));

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  console.log("test:net-egress OK — 纯函数 44 例 / 注入探测 7 例 / openContext 打桩 6 例（direct 绕代理、auto 不变、指定代理、TUN IPv4、tunAware 关、自设参数覆盖）");
}

main().catch((e) => { console.error("test:net-egress FAILED:", e && e.stack ? e.stack : e); process.exit(1); });
