/**
 * GitHub 优选 IP 回归（2026-11-29）。
 * 覆盖 auto 直连兜底/显式 direct 边界、pinnedLookup 白名单解析，
 * 以及 downloadOnce 的优选 IP 旁路（有 ip 必须走 httpGet，416 重试仍保留 ip）。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("node:module");
const dns = require("dns");
const ROOT = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fast-hosts-"));
const fastHosts = require(path.join(ROOT, "src/fast-hosts.js"));

const httpCalls = [];
const fakeHttpGet = async (url, opts) => {
  httpCalls.push({ url, opts });
  const n = httpCalls.length;
  const status = n === 1 && global.__force416 ? 416 : 200;
  const body = new ReadableStream({
    start(c) { if (status !== 416) { c.enqueue(new TextEncoder().encode(status === 200 ? "pinned" : "")); c.close(); } },
  });
  return { status, headers: { get: () => null }, body };
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "./http-get") return { get: fakeHttpGet };
  return origLoad.apply(this, arguments);
};
let fp;
try { fp = require(path.join(ROOT, "src/fingerprint-browser.js")); }
finally { Module._load = origLoad; }

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

(async () => {
  await test("①b 默认加速器回到 cdn.gh-proxy.org，停用的自建节点已从 keys/prefixes 清除", () => {
    assert.equal(fp.DEFAULT_MIRROR, "cdn.gh-proxy.org");
    assert.equal(fp.MIRROR_KEYS["cdn.gh-proxy.org"], "https://cdn.gh-proxy.org/");
    assert.equal(fp.MIRROR_PREFIXES[0], "https://gh-proxy.com/");
    assert.ok(!Object.keys(fp.MIRROR_KEYS).some((k) => k.includes("rewards.zefeng")), "MIRROR_KEYS 仍含停用节点");
    assert.ok(!fp.MIRROR_PREFIXES.some((p) => p.includes("rewards.zefeng")), "MIRROR_PREFIXES 仍含停用节点");
    assert.equal(fp.MIRROR_PREFIXES[fp.MIRROR_PREFIXES.length - 1], "", "直连兜底丢失");
  });

  await test("① auto/未知档含空前缀时用优选 IP；显式 direct 保持系统 DNS", () => {
    assert.equal(fp.shouldUsePreferredIp("ip-direct", [""]), true);
    assert.equal(fp.shouldUsePreferredIp("auto", ["https://gh-proxy.com/", "", fp.IP_DIRECT_FALLBACK]), true);
    assert.equal(fp.shouldUsePreferredIp("", ["https://gh-proxy.com/", "", fp.IP_DIRECT_FALLBACK]), true);
    assert.equal(fp.shouldUsePreferredIp("direct", [""]), false);
    assert.equal(fp.shouldUsePreferredIp("cdn.gh-proxy.org", ["https://cdn.gh-proxy.org/"]), false);
    assert.equal(fp.shouldUsePreferredIp("auto", ["https://gh-proxy.com/", ""]), false, "普通直连不能被优选 IP 替换");
  });

  await test("② pinnedLookup 按域名分别固定 IP，非白名单交系统 DNS", async () => {
    const lookup = fastHosts.pinnedLookup({ "github.com": "1.2.3.4", "api.github.com": "5.6.7.8" });
    const a = await new Promise((res) => lookup("github.com", {}, (e, ip, family) => res({ e, ip, family })));
    assert.equal(a.ip, "1.2.3.4"); assert.equal(a.family, 4);
    const b = await new Promise((res) => lookup("api.github.com", {}, (e, ip, family) => res({ e, ip, family })));
    assert.equal(b.ip, "5.6.7.8");
    const old = dns.lookup; let delegated = null;
    dns.lookup = (host, opts, cb) => { delegated = host; cb(null, "9.9.9.9", 4); };
    try {
      const c = await new Promise((res) => lookup("example.com", {}, (e, ip, family) => res({ e, ip, family })));
      assert.equal(delegated, "example.com"); assert.equal(c.ip, "9.9.9.9");
    } finally { dns.lookup = old; }
  });

  await test("③ downloadOnce 传 ip 时走 httpGet 固定解析，不传时走原生 fetch", async () => {
    httpCalls.length = 0;
    const dest1 = path.join(tmp, "pinned.bin");
    await fp.downloadOnce("https://github.com/a.zip", dest1, null, 6, false, undefined, { "github.com": "1.2.3.4" });
    assert.equal(httpCalls.length, 1);
    assert.deepEqual(httpCalls[0].opts.ip, { "github.com": "1.2.3.4" });
    assert.equal(fs.readFileSync(dest1, "utf8"), "pinned");

    const oldFetch = global.fetch; let fetchCalled = 0;
    global.fetch = async () => { fetchCalled++; return new Response("native"); };
    try {
      const dest2 = path.join(tmp, "native.bin");
      await fp.downloadOnce("https://github.com/b.zip", dest2, null, 6, false, undefined, null);
      assert.equal(fetchCalled, 1);
      assert.equal(fs.readFileSync(dest2, "utf8"), "native");
    } finally { global.fetch = oldFetch; }
  });

  await test("④ 416 重试清 Range 但保留优选 IP", async () => {
    httpCalls.length = 0; global.__force416 = true;
    try {
      const dest = path.join(tmp, "416.bin");
      fs.writeFileSync(dest, "old");
      await fp.downloadOnce("https://github.com/c.zip", dest, null, 6, true, undefined, { "github.com": "1.2.3.4" });
      assert.equal(httpCalls.length, 2);
      assert.equal(httpCalls[0].opts.headers.Range, "bytes=3-");
      assert.deepEqual(httpCalls[1].opts.headers, {});
      assert.deepEqual(httpCalls[1].opts.ip, { "github.com": "1.2.3.4" });
      assert.equal(fs.readFileSync(dest, "utf8"), "pinned");
    } finally { global.__force416 = false; }
  });

  console.log(lines.join("\n"));
  console.log(`\nfast-hosts: ${lines.length - failed}/${lines.length} PASS`);
})().catch((e) => { console.error(e); failed++; }).finally(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exitCode = failed ? 1 : 0;
});
