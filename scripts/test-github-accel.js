/**
 * GitHub 加速下载优化回归测试（离线，可进 CI）。
 *
 * 覆盖：
 *   ① aria2-next 参数构造（--no-conf、超时、32K 低速切换、--expected-length、多源连接切分、IPv6 保护）
 *   ② aria2-next 本地 HTTP 多源故障转移（503 坏源 / 2KB/s 慢源 / 错误长度 → 自动切健康源并校验 SHA256）
 *   ③ fast-hosts.js 多源回退（HTML 假源跳过 → 备用 JSON 数组）与公网 IPv4 校验（拦截 127.0.0.1 / fake-ip）
 *   ④ fingerprint-browser.js 吞吐加权评分（scoreMirror）与扩充官方节点（edgeone / hk）
 *   ⑤ app-update.js 并发竞速 fetchJsonWithMirror 与低速滑动窗口熔断（保留 .part 供续传）
 */
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const aria2 = require(path.join(ROOT, "src/aria2-downloader.js"));
const fastHosts = require(path.join(ROOT, "src/fast-hosts.js"));
const fp = require(path.join(ROOT, "src/fingerprint-browser.js"));
const appUpdate = require(path.join(ROOT, "src/app-update.js"));

const lines = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    lines.push("  ✅ " + name);
  } catch (e) {
    failed++;
    lines.push("  ❌ " + name + " — " + String((e && e.message) || e).slice(0, 260));
  }
}

function makeServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function serveRange(req, res, buf) {
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(m[1]);
    const end = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
    res.writeHead(206, {
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${buf.length}`,
      "Accept-Ranges": "bytes",
    });
    res.end(buf.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { "Content-Length": buf.length, "Accept-Ranges": "bytes" });
  res.end(buf);
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function withNoProxyEnv(fn) {
  const saved = {};
  for (const k of Object.keys(process.env)) {
    if (/proxy/i.test(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) process.env[k] = v;
    });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-github-accel-"));
  try {
    await test("① aria2-next 参数构造：多源连接切分 / --no-conf / 低速下限 / --expected-length / v6 保护", () => {
      assert.notEqual(aria2.DEFAULT_LOWEST_SPEED, "1K", "默认低速阈值不能停留在 1K");
      const multiArgs = aria2.buildAria2Args({
        dir: tmp,
        out: "x.bin",
        urls: [
          "https://cdn.gh-proxy.org/https://github.com/a/b.exe",
          "https://gh-proxy.com/https://github.com/a/b.exe",
          "https://cdn.gh-proxy.org/https://github.com/a/b.exe",
        ],
        connections: 8,
        total: 1234567,
        disableIpv6: true,
      });
      assert.ok(multiArgs.includes("--no-conf=true"));
      assert.ok(multiArgs.includes("--connect-timeout=12"));
      assert.ok(multiArgs.includes("--timeout=20"));
      assert.ok(multiArgs.includes("--lowest-speed-limit=32K"));
      assert.ok(multiArgs.includes("--max-file-not-found=2"));
      assert.ok(multiArgs.includes("--max-connection-per-server=6"));
      assert.ok(multiArgs.includes("--expected-length=1234567"));
      assert.ok(multiArgs.includes("--disable-ipv6=true"));
      const uris = multiArgs.filter((x) => /^https?:\/\//.test(x));
      assert.equal(uris.length, 2, "重复镜像 URL 必须去重");

      const v6OnlyArgs = aria2.buildAria2Args({
        dir: tmp,
        out: "v6.bin",
        urls: ["https://v6.gh-proxy.org/https://github.com/a/b.exe"],
        disableIpv6: true,
      });
      assert.ok(!v6OnlyArgs.includes("--disable-ipv6=true"), "仅选 v6.gh-proxy.org 时不得禁用 IPv6");
    });

    await test("② aria2-next 本地 HTTP 多源故障转移：503 坏源 / 2KB/s 慢源 / 错误长度", async () => {
      const info = await aria2.getAria2Info({ force: true });
      assert.ok(info.ok, `随包 aria2-next 不可用: ${info.error}`);

      const payload = Buffer.alloc(2 * 1024 * 1024, 0x5a);
      payload[0] = 0x4d;
      const digest = sha256(payload);

      let goodHits = 0;
      let badHits = 0;
      let wrongLenHits = 0;
      const sGood = await makeServer((req, res) => { goodHits++; serveRange(req, res, payload); });
      const sBad = await makeServer((req, res) => { badHits++; res.writeHead(503); res.end("down"); });
      const sWrongLen = await makeServer((req, res) => {
        wrongLenHits++;
        res.writeHead(200, { "Content-Length": 500 });
        res.end(Buffer.alloc(500, 0x20));
      });
      const sSlow = await makeServer((req, res) => {
        res.writeHead(200, { "Content-Length": payload.length, "Accept-Ranges": "bytes" });
        let off = 0;
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(iv); return; }
          res.write(payload.subarray(off, off + 1024));
          off += 1024;
          if (off >= payload.length) { clearInterval(iv); res.end(); }
        }, 500);
        req.on("close", () => clearInterval(iv));
      });

      try {
        await withNoProxyEnv(async () => {
          // A: 503 坏源 + 正常源
          const destA = path.join(tmp, "failover-503.bin");
          const rA = await aria2.downloadWithAria2({
            urls: [`http://127.0.0.1:${sBad.port}/f.bin`, `http://127.0.0.1:${sGood.port}/f.bin`],
            destFile: destA,
            connections: 4,
            total: payload.length,
            expectedSha256: digest,
            connectTimeout: 3,
            timeout: 5,
            maxTries: 2,
            retryWait: 1,
          });
          assert.equal(rA.ok, true, rA.error);
          assert.equal(rA.sha256, digest);
          assert.ok(badHits >= 1 && goodHits >= 1);

          // B: 2KB/s 慢源 + 正常源（32K 低速阈值应在数秒内切换完成）
          goodHits = 0;
          const destB = path.join(tmp, "failover-slow.bin");
          const t0 = Date.now();
          const rB = await aria2.downloadWithAria2({
            urls: [`http://127.0.0.1:${sSlow.port}/f.bin`, `http://127.0.0.1:${sGood.port}/f.bin`],
            destFile: destB,
            connections: 4,
            total: payload.length,
            expectedSha256: digest,
            lowestSpeedLimit: "32K",
            connectTimeout: 3,
            timeout: 5,
            maxTries: 2,
            retryWait: 1,
          });
          const elapsed = Date.now() - t0;
          assert.equal(rB.ok, true, rB.error);
          assert.equal(rB.sha256, digest);
          assert.ok(goodHits >= 1, "未切换到健康源");
          assert.ok(elapsed < 8000, `慢源切换耗时过长: ${elapsed}ms`);

          // C: 错误长度源 + 正常源（--expected-length 必须拒绝错误长度）
          goodHits = 0;
          const destC = path.join(tmp, "failover-len.bin");
          const rC = await aria2.downloadWithAria2({
            urls: [`http://127.0.0.1:${sWrongLen.port}/f.bin`, `http://127.0.0.1:${sGood.port}/f.bin`],
            destFile: destC,
            connections: 4,
            total: payload.length,
            expectedSha256: digest,
            connectTimeout: 3,
            timeout: 5,
            maxTries: 2,
            retryWait: 1,
          });
          assert.equal(rC.ok, true, rC.error);
          assert.equal(rC.sha256, digest);
          assert.ok(wrongLenHits >= 1 && goodHits >= 1);
        });
      } finally {
        sGood.server.close();
        sBad.server.close();
        sWrongLen.server.close();
        sSlow.server.close();
      }
    });

    await test("③ fast-hosts 多源回退（HTML 假源跳过）与公网 IPv4 校验", async () => {
      assert.equal(fastHosts.isValidPublicIpv4("20.6.7.17"), true);
      assert.equal(fastHosts.isValidPublicIpv4("127.0.0.1"), false);
      assert.equal(fastHosts.isValidPublicIpv4("198.18.0.12"), false);
      assert.equal(fastHosts.isValidPublicIpv4("192.168.1.1"), false);
      assert.equal(fastHosts.isValidPublicIpv4("not-an-ip"), false);

      assert.ok(fastHosts.HOSTS_JSON_SOURCES.includes("https://raw.hellogithub.com/hosts.json"));
      const calls = [];
      const map = await fastHosts.fetchPreferredIps({
        sources: ["https://bad.invalid/hosts.json", "https://good.invalid/hosts.json"],
        fetcher: async (u) => {
          calls.push(u);
          if (u.includes("bad.invalid")) return "<!DOCTYPE html><html>blocked</html>";
          return JSON.stringify([
            ["127.0.0.1", "github.com"],
            ["198.18.0.5", "api.github.com"],
            ["20.6.7.17", "github.com"],
            ["20.205.243.168", "api.github.com"],
          ]);
        },
      });
      assert.deepEqual(calls, ["https://bad.invalid/hosts.json", "https://good.invalid/hosts.json"]);
      assert.equal(map["github.com"], "20.6.7.17");
      assert.equal(map["api.github.com"], "20.205.243.168");
    });

    await test("④ fingerprint-browser 吞吐加权排序与官方节点扩充", () => {
      const slowLowRtt = fp.scoreMirror(40, 20 * 1024);
      const fastHighRtt = fp.scoreMirror(180, 2 * 1024 * 1024);
      const headOnly = fp.scoreMirror(60, 0);
      assert.ok(fastHighRtt < slowLowRtt, `高吞吐节点应排在低延迟限速节点前面（${fastHighRtt} vs ${slowLowRtt}）`);
      assert.ok(fastHighRtt < headOnly, "有吞吐实测的节点应排在仅 HEAD 探测节点前面");
      assert.equal(fp.scoreMirror(null, 0), Number.MAX_SAFE_INTEGER);

      for (const host of ["edgeone.gh-proxy.org", "hk.gh-proxy.org"]) {
        assert.equal(fp.MIRROR_KEYS[host], `https://${host}/`);
        assert.ok(fp.MIRROR_PREFIXES.includes(`https://${host}/`));
        assert.ok(fp.MIRROR_OPTIONS.some((o) => o.value === host));
      }
      assert.equal(fp.DEFAULT_MIRROR, "cdn.gh-proxy.org");
      assert.equal(fp.MIRROR_PREFIXES[0], "https://gh-proxy.com/");
    });

    await test("⑤ app-update 并发竞速 fetchJsonWithMirror 与低速滑动窗口熔断", async () => {
      const origFetch = global.fetch;
      let calls = 0;
      global.fetch = async (u, opts) => {
        calls++;
        if (String(u).startsWith("https://cdn.gh-proxy.org/")) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(new Error("aborted"));
            if (opts && opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (String(u).startsWith("https://gh-proxy.com/")) {
          await new Promise((r) => setTimeout(r, 30));
          return new Response(JSON.stringify([{ tag_name: "v0.99.0" }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("no", { status: 503 });
      };
      try {
        const t0 = Date.now();
        const j = await appUpdate.fetchJsonWithMirror("https://api.github.com/repos/a/b/releases");
        const ms = Date.now() - t0;
        assert.equal(j[0].tag_name, "v0.99.0");
        assert.ok(ms < 1000, `并发竞速应快速返回，实际 ${ms}ms`);
        assert.ok(calls >= 2);
      } finally {
        global.fetch = origFetch;
      }

      // 低速滑动窗口熔断（约 1KB/s，minBps=16KB/s，stallWindowMs=350ms）且保留 .part
      const trickleBuf = Buffer.alloc(64 * 1024, 0x41);
      trickleBuf[0] = 0x4d;
      trickleBuf[1] = 0x5a;
      const sTrickle = await makeServer((req, res) => {
        res.writeHead(200, { "Content-Length": trickleBuf.length });
        let off = 0;
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(iv); return; }
          res.write(trickleBuf.subarray(off, off + 256));
          off += 256;
          if (off >= trickleBuf.length) { clearInterval(iv); res.end(); }
        }, 120);
        req.on("close", () => clearInterval(iv));
      });
      try {
        const dest = path.join(tmp, "upd.exe");
        const part = dest + appUpdate.PART_SUFFIX;
        const t0 = Date.now();
        const r = await appUpdate.downloadAttempt({
          fullUrl: `http://127.0.0.1:${sTrickle.port}/setup.exe`,
          partFile: part,
          destFile: dest,
          stallMs: 5000,
          minBps: 16 * 1024,
          stallWindowMs: 350,
        });
        const elapsed = Date.now() - t0;
        assert.equal(r.ok, false);
        assert.match(r.error, /速度过低/);
        assert.ok(elapsed < 3000, `低速熔断耗时过长: ${elapsed}ms`);
        assert.ok(fs.existsSync(part) && fs.statSync(part).size > 0, "熔断后应保留 .part 供续传");
      } finally {
        sTrickle.server.close();
      }
    });

    console.log(lines.join("\n"));
    console.log(`\ngithub-accel: ${lines.length - failed}/${lines.length} PASS`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
