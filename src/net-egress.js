/**
 * 任务出口策略：绕过系统代理执行任务 + TUN 模式适配（2026-12-15）。
 *
 * ## 参考来源与迁移边界
 * 方法参考 yetone/magpie 的 `internal/netproxy`（代理决策优先级、windows.go 的
 * Internet Options 解析、lan.go 的环回/内网直连）、`internal/netguard`（TUN fake-ip
 * 段识别）、`internal/netproxy/v4fallback.go`（TUN 吞 IPv6 → 强制 IPv4）与
 * `internal/gui/proxycheck.go`（双路 trace 判「是否真的绕过」）。
 * 它是 Go 网关，本项目是 Electron + Playwright，所以**不抄它的 HTTP Transport 实现**，
 * 只迁移判据与优先级，落到 Chromium 启动参数 / Node 请求选项 / 配置决策上。
 *
 * ## 诚实的边界（magpie proxycheck.go 注释已写明）
 * "a TUN or system VPN can send even the direct request through the same proxy"
 * —— TUN 在系统三层接管路由，`--no-proxy-server` 只能绕开**系统代理设置**，
 * 绕不开 TUN 虚拟网卡。所以本模块对 TUN 做的是：识别 fake-ip、IPv4 优先、
 * 给出可验证的出口诊断；**不宣称能从应用层突破 TUN**。
 *
 * ## 纪律
 * 判定全为纯函数；系统探测走注入式 run，失败一律 fail-open（保持既有行为），
 * 不因为探测不到就擅自强制直连或改用户全局网络设置。
 */
"use strict";

/** Clash / Mihomo / Clash Verge / Surge 增强模式的 TUN fake-ip 段（RFC 2544 基准测试段） */
const FAKE_IP_V4 = { base: "198.18.0.0", bits: 15 };
/** sing-box / Clash Verge Rev 的 fake-ip-range6 常见段 */
const FAKE_IP_V6_PREFIXES = ["2001:2:", "fdfe:dcba:9876:", "fd27:712:"];
/** TUN 虚拟网卡常见标识（适配器名 / 描述） */
const TUN_ADAPTER_RE = /mihomo|clash|wintun|wireguard|tap-windows|sing-?box|tun2socks|utun|virtual adapter|tunnel adapter/i;

const MODES = ["auto", "direct", "proxy"];

function normalizeHost(host) {
  let h = String(host == null ? "" : host).trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h.replace(/\.$/, "");
}

function ipv4ToInt(ip) {
  const p = String(ip).split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s)) return null;
    const v = Number(s);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inCidrV4(ip, cidr) {
  const n = ipv4ToInt(ip);
  const b = ipv4ToInt(cidr.base);
  if (n === null || b === null) return false;
  const mask = cidr.bits === 0 ? 0 : (0xffffffff << (32 - cidr.bits)) >>> 0;
  return (n & mask) === (b & mask);
}

/** 环回：magpie netproxy.ForRequest 的 loopback() 等价 */
function isLoopback(host) {
  const h = normalizeHost(host);
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" ||
    inCidrV4(h, { base: "127.0.0.0", bits: 8 });
}

/** 本机网络：私有 / 链路本地 / 环回 / CGNAT(100.64/10) / ULA(fc00::/7) / .local */
function isLanIp(ip) {
  const h = normalizeHost(ip);
  if (!h) return false;
  if (h.endsWith(".local")) return true;
  if (h.includes(":")) {
    return /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h) || h === "::1";
  }
  return inCidrV4(h, { base: "10.0.0.0", bits: 8 }) ||
    inCidrV4(h, { base: "172.16.0.0", bits: 12 }) ||
    inCidrV4(h, { base: "192.168.0.0", bits: 16 }) ||
    inCidrV4(h, { base: "169.254.0.0", bits: 16 }) ||
    inCidrV4(h, { base: "127.0.0.0", bits: 8 }) ||
    inCidrV4(h, { base: "100.64.0.0", bits: 10 });
}

/** TUN fake-ip 答案（不是真实公网出口，也不能当「已绕过」的证据） */
function isFakeIp(ip) {
  const h = normalizeHost(ip);
  if (!h) return false;
  if (h.includes(":")) return FAKE_IP_V6_PREFIXES.some((p) => h.startsWith(p.toLowerCase()));
  return inCidrV4(h, FAKE_IP_V4);
}

/**
 * 解析 Windows Internet Options 的 ProxyServer / ProxyOverride（magpie windows.go 等价）。
 * @returns {{url:string, socks:string, bypass:string[]}}
 */
function parseWindowsProxy(server, override) {
  const s = String(server || "").trim();
  const bypass = String(override || "").split(";").map((x) => x.trim()).filter(Boolean);
  if (!s) return { url: "", socks: "", bypass };
  if (!s.includes("=")) {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "http://" + s;
    return { url, socks: "", bypass };
  }
  const by = {};
  for (const part of s.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) by[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  const entry = (key) => {
    const v = by[key];
    if (!v) return "";
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : (key === "socks" ? "socks5://" : "http://") + v;
  };
  const socks = entry("socks");
  for (const u of [entry("https"), entry("http"), socks]) {
    if (u) return { url: u, socks, bypass };
  }
  return { url: "", socks: "", bypass };
}

/** bypass 列表匹配：* / <local> / *.domain / .domain / 精确 host / host:port */
function matchesBypass(host, list) {
  const h = normalizeHost(host);
  if (!h) return false;
  for (const raw of Array.isArray(list) ? list : String(list || "").split(/[;,]/)) {
    const r = String(raw || "").trim().toLowerCase().replace(/\.$/, "");
    if (!r) continue;
    if (r === "*") return true;
    if (r === "<local>" && (isLanIp(h) || (!h.includes(".") && !h.includes(":")))) return true;
    const bare = r.replace(/^\*\./, "").replace(/^\./, "");
    if (h === bare || h === bare.split(":")[0]) return true;
    if ((r.startsWith("*.") || r.startsWith(".")) && (h === bare || h.endsWith("." + bare))) return true;
    if (!r.includes("*") && h.endsWith("." + r)) return true;
  }
  return false;
}

function noProxyMatches(host, raw) {
  return matchesBypass(host, String(raw || "").split(","));
}

function proxyFromEnv(env, scheme) {
  const e = env || {};
  const pick = (...keys) => {
    for (const k of keys) {
      const v = String(e[k] == null ? "" : e[k]).trim();
      if (v) return v;
    }
    return "";
  };
  let raw = scheme === "https" || scheme === "wss"
    ? pick("HTTPS_PROXY", "https_proxy")
    : pick("HTTP_PROXY", "http_proxy");
  if (!raw) raw = pick("ALL_PROXY", "all_proxy");
  if (!raw) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw;
}

/**
 * 出口决策（纯函数）—— 优先级与 magpie netproxy.go 一致：
 *   配置("direct"/指定代理) > 环境变量 > 系统代理 > 直连；
 *   环回 / 内网 / bypass 列表命中的主机**在任何模式下都直连**。
 * @returns {{mode:"direct"|"proxy"|"auto", proxy:string, source:string, reason:string, bypassed:boolean}}
 */
function chooseEgress(input = {}) {
  const cfg = input.cfg || {};
  const env = input.env || {};
  const sys = input.system || {};
  const host = normalizeHost(input.host || "");
  const scheme = String(input.scheme || "https").toLowerCase();
  const mode = MODES.includes(cfg.proxyMode) ? cfg.proxyMode : "auto";

  if (host && (isLoopback(host) || isLanIp(host))) {
    return { mode: "direct", proxy: "", source: "lan", reason: "环回/内网主机永不走代理", bypassed: false };
  }
  if (mode === "direct") {
    return { mode: "direct", proxy: "", source: "setting-direct", reason: "设置指定绕过代理执行任务", bypassed: true };
  }
  if (mode === "proxy") {
    const raw = String(cfg.proxyUrl || "").trim();
    if (raw) {
      const proxy = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw;
      return { mode: "proxy", proxy, source: "setting-proxy", reason: "设置指定代理", bypassed: false };
    }
    // 显式 proxy 模式却没给地址 → 不许悄悄退回系统代理
    return { mode: "direct", proxy: "", source: "setting-proxy-empty", reason: "指定代理模式未填地址，回落直连", bypassed: true };
  }

  const envNoProxy = env.NO_PROXY != null ? env.NO_PROXY : env.no_proxy;
  const envProxy = noProxyMatches(host, envNoProxy) ? "" : proxyFromEnv(env, scheme);
  if (envProxy) {
    // auto 只诊断、不干预：Chromium 原本就不读 *_PROXY 环境变量，
    // 若在这里把探测结果写成 --proxy-server，等于悄悄改变了既有出口。
    return { mode: "auto", proxy: envProxy, source: "env", reason: "环境变量代理(仅诊断)", bypassed: false };
  }
  const sysProxy = sys && sys.url;
  if (sysProxy && !noProxyMatches(host, envNoProxy) &&
      !matchesBypass(host, (sys && sys.bypass) || [])) {
    return { mode: "auto", proxy: sysProxy, source: "system", reason: "系统代理(仅诊断,跟随系统默认)", bypassed: false };
  }
  return { mode: "auto", proxy: "", source: "none", reason: "未发现代理，跟随系统默认", bypassed: false };
}

/**
 * TUN 识别（纯函数）：适配器名/描述、fake-ip 段路由、DNS 结果落在 fake-ip 段。
 * @returns {{tun:boolean, fakeIp:boolean, preferIPv4:boolean, evidence:string[]}}
 */
function detectTun(input = {}) {
  const adapters = Array.isArray(input.adapters) ? input.adapters : [];
  const routes = Array.isArray(input.routes) ? input.routes : [];
  const dns = Array.isArray(input.dns) ? input.dns : [];
  const evidence = [];
  for (const a of adapters) {
    const name = String((a && (a.description || a.name)) || "");
    if (TUN_ADAPTER_RE.test(name)) evidence.push(`适配器:${name.slice(0, 60)}`);
  }
  for (const r of routes) {
    const dest = String((r && (r.destination || r.dest)) || "");
    if (inCidrV4(dest, FAKE_IP_V4) || isFakeIp(dest)) evidence.push(`路由:${dest}`);
  }
  let fakeIp = false;
  for (const d of dns) {
    if (isFakeIp(String(d))) { fakeIp = true; evidence.push(`DNS-fake-ip:${d}`); }
  }
  if (routes.some((r) => inCidrV4(String((r && (r.destination || r.dest)) || ""), FAKE_IP_V4))) fakeIp = true;
  const tun = evidence.length > 0;
  return { tun, fakeIp, preferIPv4: tun, evidence: evidence.slice(0, 8) };
}

/** Chromium 启动参数：direct 用 --no-proxy-server 覆盖系统代理；auto 不改任何行为 */
function chromiumArgs(decision) {
  const d = decision || {};
  if (d.mode === "direct") return ["--no-proxy-server"];
  if (d.mode === "proxy" && d.proxy) {
    return [`--proxy-server=${d.proxy}`, "--proxy-bypass-list=<local>;localhost;127.0.0.1"];
  }
  return [];
}

/** Node 侧请求选项：TUN 下强制 IPv4（magpie v4fallback 的等价简化） */
function nodeRequestOptions(decision, tun) {
  return { family: tun && tun.preferIPv4 ? 4 : 0 };
}

function describe(decision, tun) {
  const d = decision || {};
  const t = tun || {};
  return `出口策略=${d.mode}(${d.source}: ${d.reason})` +
    (d.proxy ? `｜检测到代理=${d.proxy}${d.mode === "auto" ? "(auto 不干预)" : ""}` : "") +
    `｜TUN=${t.tun ? "是" : "否"}${t.fakeIp ? "(fake-ip)" : ""}` +
    `｜IPv4优先=${t.preferIPv4 ? "是" : "否"}` +
    (t.tun ? "｜注意:TUN 三层接管时 direct 只绕开系统代理，不保证绕开虚拟网卡出口" : "");
}

/** 本轮任务出口决策的进程内缓存：按引用栈维护，最后一个浏览器会话释放后清空，避免残留污染后续请求 */
let runtime = null;
const runtimeStack = [];
function setRuntimeEgress(result) {
  if (!result) { runtime = null; runtimeStack.length = 0; return; }
  runtime = result;
}
function pushRuntimeEgress(result) {
  const entry = result || null;
  runtimeStack.push(entry);
  runtime = entry || runtimeStack.filter(Boolean).pop() || null;
  let released = false;
  return function releaseRuntimeEgress() {
    if (released) return;
    released = true;
    const idx = runtimeStack.indexOf(entry);
    if (idx >= 0) runtimeStack.splice(idx, 1);
    runtime = runtimeStack.length ? (runtimeStack[runtimeStack.length - 1] || null) : null;
  };
}
function runtimeRequestOptions() {
  return { node: nodeRequestOptions(runtime && runtime.decision, runtime && runtime.tun),
    tun: runtime && runtime.tun ? runtime.tun : { tun: false, preferIPv4: false } };
}

/** 系统代理探测（注入 run）；失败返回 null，调用方按「无系统代理」处理 */
async function readWindowsSystemProxy(run) {
  if (process.platform !== "win32" || typeof run !== "function") return null;
  const cmd = "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; " +
    "$p=Get-ItemProperty $k -ErrorAction SilentlyContinue; " +
    "if($p){\"$($p.ProxyEnable)|$($p.ProxyServer)|$($p.ProxyOverride)\"}";
  const out = await run(cmd).catch(() => "");
  const line = String(out || "").split(/\r?\n/).map((s) => s.trim()).find((s) => s.includes("|"));
  if (!line) return null;
  const [enable, server, override] = line.split("|");
  if (String(enable).trim() !== "1") return { url: "", socks: "", bypass: [] };
  return parseWindowsProxy(server, override);
}

/** TUN 探测（注入 run）：Get-NetAdapter + Get-NetRoute，失败返回 null */
async function readWindowsTunState(run) {
  if (process.platform !== "win32" || typeof run !== "function") return null;
  const cmd = "Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object { \"A|$($_.Name)|$($_.InterfaceDescription)|$($_.Status)\" }; " +
    "Get-NetRoute -ErrorAction SilentlyContinue | ForEach-Object { \"R|$($_.DestinationPrefix)|$($_.NextHop)\" }";
  const out = await run(cmd).catch(() => "");
  if (!String(out || "").trim()) return null;
  const adapters = [];
  const routes = [];
  for (const raw of String(out).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("A|")) {
      const [, name, description, status] = line.split("|");
      adapters.push({ name, description, status });
    } else if (line.startsWith("R|")) {
      const [, dest, nextHop] = line.split("|");
      routes.push({ destination: String(dest || "").split("/")[0], nextHop });
    }
  }
  return { adapters, routes };
}

/**
 * 组合入口：配置 → 系统探测 → 决策 + TUN 识别。探测失败一律 fail-open。
 * @returns {Promise<{decision:object, tun:object, diagnostic:string}>}
 */
async function resolveEgress(cfg = {}, opts = {}) {
  const { run, env = process.env, host = "", scheme = "https" } = opts;
  let system = opts.system !== undefined ? opts.system : null;
  let tunInput = opts.tunInput !== undefined ? opts.tunInput : null;
  if (system === null) system = (await readWindowsSystemProxy(run)) || { url: "", socks: "", bypass: [] };
  // tunAware 是模块级契约：关掉时任何调用方都不该触发 TUN 探测，也不给 IPv4 优先。
  if (tunInput === null) {
    tunInput = cfg.tunAware === false
      ? { adapters: [], routes: [] }
      : (await readWindowsTunState(run)) || { adapters: [], routes: [] };
  }
  const tun = detectTun(tunInput);
  const decision = chooseEgress({ cfg, env, system, host, scheme });
  return { decision, tun, diagnostic: describe(decision, tun) };
}

module.exports = {
  MODES,
  FAKE_IP_V4,
  TUN_ADAPTER_RE,
  normalizeHost,
  isLoopback,
  isLanIp,
  isFakeIp,
  parseWindowsProxy,
  matchesBypass,
  proxyFromEnv,
  chooseEgress,
  detectTun,
  chromiumArgs,
  nodeRequestOptions,
  describe,
  readWindowsSystemProxy,
  readWindowsTunState,
  resolveEgress,
  setRuntimeEgress,
  pushRuntimeEgress,
  runtimeRequestOptions,
};
