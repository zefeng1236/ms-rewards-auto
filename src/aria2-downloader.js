"use strict";
/**
 * aria2-next 运行时下载引擎（2026-12-02）
 *
 * 存在理由：`downloader.engine = "aria2"` 曾经只是一个**死配置** ——
 * electron-builder 的 extraResources 会把二进制复制进
 * `resources/tools/aria2-next/`，但没有任何下载代码解析它、更没有 spawn。
 * 这个模块是「让配置真正生效」的唯一入口。
 *
 * 职责边界（很重要，别越界）：
 *   - 本模块只负责**把字节搬到目标路径**，外加自身的 SHA256 完整性校验。
 *   - 它**不**做来源可信判定。应用更新包的 Ed25519 验签哈希、PE 头检查、
 *     路径白名单、安装前二次校验，全部仍在调用方（electron-main / app-update）。
 *     aria2 只把 trustedSha 当作「传输层 checksum」用，不能替代信任链。
 *
 * 为什么每次都校验二进制哈希：exe 是随包分发的外部 GPLv2 程序，
 * 钉死的 SHA256 写在 `metadata.json` 里。哈希不符就禁用 aria2 并走 Node.js
 * 故障回退，绝不静默继续执行一个来路不明的二进制。
 *
 * 弱网取向：文件小/失败多时 aria2 的逐连接重试、断点续传、低速恢复
 * 比单连接 fetch 稳；这里显式打开 --continue / --max-tries / --retry-wait，
 * 并保留 .aria2 控制文件供下次续传。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const DEFAULT_CONNECTIONS = 8;
const MAX_CONNECTIONS = 16;
const DEFAULT_CONNECT_TIMEOUT = 12;
const DEFAULT_TIMEOUT = 20;
const DEFAULT_LOWEST_SPEED = "32K";
const DEFAULT_MAX_TRIES = 3;
const DEFAULT_RETRY_WAIT = 1;
const SHA256_RE = /^[a-fA-F0-9]{64}$/;

/** aria2 常见退出码 → 人话（弱网下报错必须能看懂，别只甩一个数字） */
const EXIT_MESSAGES = {
  1: "未知错误",
  2: "连接超时",
  3: "资源不存在",
  4: "磁盘空间不足或写入失败",
  5: "下载速度低于下限，已中止",
  6: "网络断开",
  7: "已从命令行退出",
  9: "文件已存在且不允许覆盖",
  19: "元数据写入失败",
  22: "HTTP 状态异常（镜像返回错误页或拒绝 Range 请求）",
  24: "鉴权失败",
  28: "无法解析域名",
  32: "校验和不匹配，文件已丢弃",
};

/** 单次解析结果缓存：18MB 的哈希没必要每次下载都算一遍 */
let cachedInfo = null;

/** 定位随包分发的资源目录；开发态回落到仓库 third_party */
function resourceDir() {
  // 打包态：process.resourcesPath/tools/aria2-next/
  const packaged = process.resourcesPath
    ? path.join(process.resourcesPath, "tools", "aria2-next")
    : "";
  if (packaged && fs.existsSync(path.join(packaged, "aria2-next.exe"))) return packaged;
  // 开发态：仓库 third_party/aria2-next/（二进制在 win32-x64/ 子目录）
  return path.join(__dirname, "..", "third_party", "aria2-next");
}

function sha256FileSync(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const rs = fs.createReadStream(file);
    rs.on("data", (b) => h.update(b));
    rs.on("error", reject);
    rs.on("end", () => resolve(h.digest("hex")));
  });
}

function exePath(dir) {
  const packaged = path.join(dir, "aria2-next.exe");
  return fs.existsSync(packaged) ? packaged : path.join(dir, "win32-x64", "aria2-next.exe");
}

/**
 * 校验随包 aria2 二进制，返回可直接 spawn 的绝对路径。
 * 失败一律返回 { ok:false, error }，由调用方回退到 Node.js 下载器。
 */
async function getAria2Info({ force = false } = {}) {
  if (cachedInfo && !force) return cachedInfo;
  const dir = resourceDir();
  const exe = exePath(dir);
  const metaFile = path.join(dir, "metadata.json");
  const fail = (error) => {
    cachedInfo = { ok: false, exe: "", dir, version: "", sha256: "", error };
    return cachedInfo;
  };
  if (!fs.existsSync(exe)) return fail(`aria2-next 二进制不存在：${exe}`);
  if (!fs.existsSync(metaFile)) return fail(`aria2-next 元数据缺失：${metaFile}`);

  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  } catch (e) {
    return fail(`aria2-next 元数据无法解析：${e.message}`);
  }
  const expected = String(meta.sha256 || "").toLowerCase();
  if (!SHA256_RE.test(expected)) return fail("aria2-next 元数据缺少合法 sha256");

  let actual;
  try {
    actual = (await sha256FileSync(exe)).toLowerCase();
  } catch (e) {
    return fail(`aria2-next 二进制无法读取：${e.message}`);
  }
  if (actual !== expected) {
    return fail(
      `aria2-next 二进制哈希不符（实得 ${actual.slice(0, 12)}…，应为 ${expected.slice(0, 12)}…）`
    );
  }
  cachedInfo = {
    ok: true,
    exe,
    dir,
    version: String(meta.version || meta.tag || ""),
    sha256: actual,
    error: "",
  };
  return cachedInfo;
}

/** 测试/热更新二进制后清缓存 */
function resetAria2Info() {
  cachedInfo = null;
}

/**
 * Windows 环境变量大小写不敏感：同时存在 HTTP_PROXY 与 http_proxy 时，
 * 交给 CreateProcess 的环境块可能出现重复键。这里统一收敛成一份大写键。
 * 同时**只清理重复**，不注入任何项目级代理地址（代理由用户系统环境决定）。
 */
function cleanEnv(baseEnv) {
  const env = { ...(baseEnv || process.env) };
  for (const lower of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    const upper = lower.toUpperCase();
    const keys = Object.keys(env).filter((k) => k.toLowerCase() === lower);
    if (keys.length === 1) {
      if (keys[0] !== upper) { env[upper] = env[keys[0]]; delete env[keys[0]]; }
      continue;
    }
    if (keys.length === 0) continue;
    const preferred = keys.includes(upper) ? upper : keys[0];
    const value = env[preferred];
    for (const k of keys) delete env[k];
    env[upper] = value;
  }
  return env;
}

/** "12.3MiB" / "900KiB" / "1.2GiB" / "512" → 字节数 */
function parseSize(text) {
  const m = /^([0-9.]+)\s*([KMGT]?i?B)?$/i.exec(String(text || "").trim());
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = (m[2] || "B").toUpperCase();
  const powers = { B: 1, KIB: 1024, KB: 1000, MIB: 1024 ** 2, MB: 1000 ** 2, GIB: 1024 ** 3, GB: 1000 ** 3, TIB: 1024 ** 4, TB: 1000 ** 4 };
  return Math.round(n * (powers[unit] || 1));
}

/**
 * 解析 aria2 的下载摘要行，例：
 *   [#a1b2c3 12MiB/108MiB(11%) CN:8 DL:1.4MiB ETA:1m]
 */
function parseProgressLine(line) {
  const m = /\[#\S+\s+([0-9.]+\S*)\/([0-9.]+\S*)\((\d+)%\)\s+CN:(\d+)\s+DL:([0-9.]+\S*)/.exec(line);
  if (!m) return null;
  return {
    loaded: parseSize(m[1]),
    total: parseSize(m[2]),
    pct: Number(m[3]),
    connections: Number(m[4]),
    speed: parseSize(m[5]),
  };
}

function clampConnections(value) {
  const n = Math.round(Number(value) || DEFAULT_CONNECTIONS);
  return Math.max(1, Math.min(MAX_CONNECTIONS, n));
}

/**
 * 规范化并去重下载 URI 列表（保留先后顺序）。
 * 支持同时传 url（单个）与 urls（多个镜像源）。
 */
function normalizeUrls(url, urls) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const s = String(raw == null ? "" : raw).trim();
    if (!/^https?:\/\//i.test(s) || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (Array.isArray(urls)) {
    for (const u of urls) push(u);
  }
  push(url);
  return out;
}

/**
 * 组装 aria2-next 启动参数（纯函数，便于离线测试与守卫校验）。
 *
 * 多源模式下：
 *   - 使用位置参数传入多个镜像 URI，aria2-next 会在 5xx / 连接失败 / 低于
 *     --lowest-speed-limit 时自动切换到下一个源且不丢已下分片；
 *   - 单源 max-connection-per-server 适当收敛（如 8 连接 → 每源 6），兼顾多源并发
 *     与单活源带宽；
 *   - 打开 --no-conf=true 屏蔽宿主全局 aria2.conf 限速或异常配置；
 *   - 传 --expected-length=<total> 自动拒收错误长度或错误页响应。
 */
function buildAria2Args({
  dir,
  out,
  urls,
  connections = DEFAULT_CONNECTIONS,
  expectedSha256 = "",
  total = 0,
  lowestSpeedLimit = DEFAULT_LOWEST_SPEED,
  connectTimeout = DEFAULT_CONNECT_TIMEOUT,
  timeout = DEFAULT_TIMEOUT,
  maxTries,
  retryWait = DEFAULT_RETRY_WAIT,
  disableIpv6 = false,
} = {}) {
  const uriList = normalizeUrls(null, urls);
  const n = clampConnections(connections);
  const maxPerServer = uriList.length > 1
    ? (n <= 1 ? 1 : Math.max(2, Math.min(n, Math.ceil(n * 0.75))))
    : n;
  const effConnectTimeout = Math.max(1, Math.round(Number(connectTimeout) || DEFAULT_CONNECT_TIMEOUT));
  const effTimeout = Math.max(1, Math.round(Number(timeout) || DEFAULT_TIMEOUT));
  const effMaxTries = Math.max(
    1,
    Math.round(Number(maxTries) || (uriList.length > 1 ? 2 : DEFAULT_MAX_TRIES))
  );
  const effRetryWait = retryWait === undefined || retryWait === null
    ? DEFAULT_RETRY_WAIT
    : Math.max(0, Math.round(Number(retryWait)));

  const args = [
    "--no-conf=true",
    `--dir=${dir}`,
    `--out=${out}`,
    "--allow-overwrite=true",
    "--auto-file-renaming=false",
    "--continue=true",
    "--file-allocation=none",
    `--max-connection-per-server=${maxPerServer}`,
    `--split=${n}`,
    "--min-split-size=1M",
    `--connect-timeout=${effConnectTimeout}`,
    `--timeout=${effTimeout}`,
    `--max-tries=${effMaxTries}`,
    `--retry-wait=${effRetryWait}`,
    "--max-file-not-found=2",
  ];

  if (lowestSpeedLimit === 0 || String(lowestSpeedLimit).trim() === "0") {
    args.push("--lowest-speed-limit=0");
  } else {
    args.push(`--lowest-speed-limit=${String(lowestSpeedLimit || DEFAULT_LOWEST_SPEED).trim()}`);
  }

  args.push(
    "--check-integrity=true",
    "--console-log-level=warn",
    "--show-console-readout=false",
    "--summary-interval=1",
    "--download-result=hide",
    "--human-readable=true"
  );

  const expectedTotal = Number(total);
  if (expectedTotal > 0 && Number.isFinite(expectedTotal)) {
    args.push(`--expected-length=${Math.round(expectedTotal)}`);
  }

  // 所有目标都指向 v6.gh-proxy.org 时不得禁用 IPv6，否则会直接断掉唯一出口
  const allV6Only = uriList.length > 0 && uriList.every((u) => {
    try {
      return new URL(u).hostname.toLowerCase() === "v6.gh-proxy.org";
    } catch {
      return false;
    }
  });
  if (disableIpv6 && !allV6Only) {
    args.push("--disable-ipv6=true");
  }

  // 只把合法哈希交给 aria2 做传输校验；来源可信仍由调用方的验签负责
  const checksum = String(expectedSha256 || "").toLowerCase();
  if (SHA256_RE.test(checksum)) args.push(`--checksum=sha-256=${checksum}`);
  args.push(...uriList);
  return args;
}

/**
 * 用 aria2-next 下载单个文件（支持多镜像 URI 自动故障转移与并发拉取）。
 *
 * @param {object}   o
 * @param {string}   [o.url]              完整下载 URL（含镜像前缀）
 * @param {string[]} [o.urls]             多个等价镜像 URL（优先顺序传入）
 * @param {string}   o.destFile           最终落盘路径
 * @param {AbortSignal} [o.signal]        取消信号
 * @param {Function} [o.onProgress]       进度回调 { loaded,total,pct,speed,connections }
 * @param {number}   [o.connections]      每服务器连接数（默认 8，用户定）
 * @param {string}   [o.expectedSha256]   传输层 checksum；必须是 64 位 hex
 * @param {number}   [o.total]            已知总字节数（用于 --expected-length 与进度兜底）
 * @param {string|number} [o.lowestSpeedLimit] 低速重试阈值（默认 "32K"）
 * @param {number}   [o.connectTimeout]   连接超时秒数（默认 12）
 * @param {number}   [o.timeout]          无数据超时秒数（默认 20）
 * @param {number}   [o.maxTries]         连续失败次数上限
 * @param {number}   [o.retryWait]        重试等待秒数
 * @param {boolean}  [o.disableIpv6]      是否禁用 IPv6（缺省自动读取 net-egress TUN 判定）
 * @returns {Promise<{ok:boolean, canceled?:boolean, fallback?:boolean, error?:string, path?:string, bytes?:number, sha256?:string}>}
 */
async function downloadWithAria2({
  url,
  urls,
  destFile,
  signal,
  onProgress,
  connections = DEFAULT_CONNECTIONS,
  expectedSha256 = "",
  total = 0,
  lowestSpeedLimit = DEFAULT_LOWEST_SPEED,
  connectTimeout = DEFAULT_CONNECT_TIMEOUT,
  timeout = DEFAULT_TIMEOUT,
  maxTries,
  retryWait = DEFAULT_RETRY_WAIT,
  disableIpv6,
} = {}) {
  const info = await getAria2Info();
  if (!info.ok) return { ok: false, fallback: true, error: info.error };
  const uriList = normalizeUrls(url, urls);
  if (!uriList.length || !destFile) return { ok: false, error: "缺少下载地址或目标路径" };
  if (signal && signal.aborted) return { ok: false, canceled: true, error: "下载已取消" };

  const dir = path.dirname(destFile);
  const out = path.basename(destFile);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, fallback: true, error: `下载目录不可写：${e.message}` };
  }

  let preferV4 = false;
  if (disableIpv6 === undefined) {
    try {
      const rt = require("./net-egress").runtimeRequestOptions();
      preferV4 = !!(rt && rt.tun && rt.tun.preferIPv4);
    } catch {}
  }
  const n = clampConnections(connections);
  const args = buildAria2Args({
    dir,
    out,
    urls: uriList,
    connections: n,
    expectedSha256,
    total,
    lowestSpeedLimit,
    connectTimeout,
    timeout,
    maxTries,
    retryWait,
    disableIpv6: disableIpv6 !== undefined ? !!disableIpv6 : preferV4,
  });
  const checksum = String(expectedSha256 || "").toLowerCase();

  let child;
  try {
    child = spawn(info.exe, args, {
      cwd: dir,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanEnv(),
    });
  } catch (e) {
    return { ok: false, fallback: true, error: `aria2-next 启动失败：${e.message}` };
  }

  let canceled = false;
  let stderr = "";
  let stdoutTail = "";
  let lastProgress = { loaded: 0, total: Number(total) || 0, pct: 0, speed: 0, connections: n };
  let stdoutBuf = "";
  /** 最近一次收到真实摘要行的时间，用于心跳判定 */
  let lastProgressAt = Date.now();
  const onAbort = () => {
    canceled = true;
    try {
      child.kill("SIGTERM");
    } catch {}
  };
  if (signal) signal.addEventListener("abort", onAbort, { once: true });

  // 摘要行每秒一条，是进度的唯一真源（见下方 heartbeatTimer 的注释：文件体积不可信）
  const onStdout = (chunk) => {
    const text = chunk.toString("utf8");
    stdoutTail = (stdoutTail + text).slice(-3000);
    stdoutBuf += text;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || "";
    for (const line of lines) {
      const p = parseProgressLine(line);
      if (!p) continue;
      const reportedTotal = p.total || lastProgress.total;
      // 进程结束前不接受 loaded == total 的摘要行：aria2 在预分配/校验阶段
      // 也会输出满值行，而真正的完成由 close 之后的 onProgress(100) 补发。
      // 这样即使上游输出格式变化，进度条也不会提前跳到 100%。
      const safeLoaded = reportedTotal > 0 && p.loaded >= reportedTotal
        ? reportedTotal - 1
        : p.loaded;
      lastProgress = {
        loaded: safeLoaded || lastProgress.loaded,
        total: reportedTotal || lastProgress.total,
        pct: Math.min(99, Number(p.pct) || 0),
        speed: p.speed || 0,
        connections: p.connections || n,
      };
      lastProgressAt = Date.now();
      if (onProgress) {
        try {
          onProgress({ ...lastProgress });
        } catch {}
      }
    }
  };
  const onStderr = (chunk) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  };
  child.stdout.on("data", onStdout);
  child.stderr.on("data", onStderr);

  /**
   * 摘要行心跳：只重发最后一次**真实**进度，不再读文件大小。
   *
   * ⚠️ 绝不能拿 fs.statSync(destFile).size 当「已下载字节数」：aria2 多连接分片
   * 会先写高偏移、把文件扩到总长（中间留空洞），从一开始 size 就等于 total。
   * 2026-12-03 用户实测进度条在 4% / 100% 之间每秒来回跳，就是旧 statTimer
   * 用这个 size 覆盖 loaded 导致的。唯一可信的进度源是 parseProgressLine。
   * 这里只在摘要行超过 5 秒没来时重发一次旧值，让 UI 保持「活着」但不伪造数字。
   */
  const heartbeatTimer = setInterval(() => {
    if (canceled) return;
    if (Date.now() - lastProgressAt < 5000) return;
    if (onProgress) {
      try {
        onProgress({ ...lastProgress });
      } catch {}
    }
  }, 1000);

  const result = await new Promise((resolve) => {
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    child.on("error", (e) => {
      clearInterval(heartbeatTimer);
      if (signal) { try { signal.removeEventListener("abort", onAbort); } catch {} }
      done({ ok: false, fallback: true, error: `aria2-next 进程异常：${e.message}` });
    });
    child.on("close", (code) => {
      clearInterval(heartbeatTimer);
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
      if (canceled) {
        // 保留 .aria2 控制文件，下次点下载直接续传（与 Node.js 路径的 .part 语义一致）
        done({ ok: false, canceled: true, error: "下载已取消" });
        return;
      }
      if (code !== 0) {
        // aria2 的错误有时走 stdout（--console-log-level=warn），两路都收；
        // 过滤掉进度摘要/分隔线，只留真正的错误行，别把日志刷给用户。
        const detail = (stderr + "\n" + stdoutTail)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          // stdoutTail 是从尾部截断的，首段常是进度摘要行的残片（如 "iB ETA:25s]"），
          // 不以 [# 开头，光滤 ^\[# 会漏掉它，把半截进度塞进错误文案里。
          .filter((s) => !/^\[#|^FILE:|^\*\*\*|^=+$|ETA:|CN:\d|DL:/.test(s))
          .slice(-3)
          .join(" | ");
        const reason = EXIT_MESSAGES[code] ? `（${EXIT_MESSAGES[code]}）` : "";
        done({ ok: false, error: `aria2-next 退出码 ${code}${reason}${detail ? `：${detail}` : ""}` });
        return;
      }
      done({ ok: true });
    });
  });

  if (!result.ok) return result;

  let bytes = 0;
  try {
    bytes = fs.statSync(destFile).size;
  } catch (e) {
    return { ok: false, error: `aria2-next 下载后找不到文件：${e.message}` };
  }
  if (bytes <= 0) return { ok: false, error: "aria2-next 下载得到空文件" };

  let sha256 = "";
  try {
    sha256 = await sha256FileSync(destFile);
  } catch (e) {
    return { ok: false, error: `下载完整性校验无法完成：${e.message}` };
  }
  if (SHA256_RE.test(checksum) && sha256 !== checksum) {
    return { ok: false, error: `下载完整性校验失败：sha256 不匹配（实得 ${sha256.slice(0, 12)}…）` };
  }
  // 成功后 aria2 通常会自行删除控制文件；残留也清掉，避免下次误判为未完成
  try {
    fs.rmSync(destFile + ".aria2", { force: true });
  } catch {}

  if (onProgress) {
    try {
      onProgress({ loaded: bytes, total: bytes, pct: 100, speed: 0, connections: n });
    } catch {}
  }
  return { ok: true, path: destFile, bytes, sha256, engine: "aria2" };
}

module.exports = {
  getAria2Info,
  resetAria2Info,
  downloadWithAria2,
  normalizeUrls,
  buildAria2Args,
  cleanEnv,
  parseProgressLine,
  parseSize,
  resourceDir,
  DEFAULT_CONNECTIONS,
  DEFAULT_CONNECT_TIMEOUT,
  DEFAULT_TIMEOUT,
  DEFAULT_LOWEST_SPEED,
};
