/**
 * GitHub 优选 IP（hosts 加速）
 *
 * 为什么需要它 —— 实测抓到的真实场景：
 *   1. **不能假设 hosts→127.0.0.1 就是「被阻断」**。很多加速器（典型代表：Watt
 *      Toolkit / Steam++ / DevSidecar）会在系统 hosts 里把 github.com 指向
 *      127.0.0.1 —— 那是它们本地代理服务的监听地址，访问 github.com 时实际由
 *      这台本地客户端代为出网，**正常工作**。所以"hosts 把 github 指向 127.0.0.1"
 *      不能作为连通性判据，更不能用 ping 测试（ping 命中本地代理的监听端口不等于
 *      "GitHub 可达"）。
 *   2. 但**也确有**只写了 hosts→127.0.0.1、且本地没有跑代理客户端的真阻断场景：
 *      系统 hosts 被手工加了一行指向环回地址但客户端没装 / 没启 —— 直连必然失败。
 *      hosts.gitcdn.top 提供的 hosts.json 是按国内线路优选过的真实 IP，绕过阻断。
 *   3. Release 下载会 302 跳到 release-assets.githubusercontent.com，这个域名
 *      **不在** hosts.json 里（实测），所以只需要给 github.com 指定 IP 就能打通
 *      整条链，第二跳走正常 DNS 即可。
 *
 * 何时用：本项目**只在用户主动选了 `ip-direct` 镜像档、或自动链一路失败后由
 * downloadAsset 触发 ip-direct 兜底时**才接管解析。**不会因为 hosts 看着像 127.0.0.1
 * 就自动接管**——那样会绕过 Watt Toolkit 等本地代理，明明能用的链路也会被掐断。
 *
 * 实现方式：**不写系统 hosts**（要管理员权限、会污染用户全局环境），
 * 而是在 https.request 的 lookup 回调里返回指定 IP —— SNI 与证书校验
 * 仍按域名走，所以 GitHub 的证书验证照常通过，不会因为换 IP 而失去安全性。
 *
 * 缓存：优选 IP 半天内复用（实测解析出来的 IP 短期不会变，避免每次下载都
 * 额外打一个接口）。hosts.json 本身 gzip 后只有 1.7KB，取一次成本极低。
 */

const https = require("https");

/** 优选 IP 数据源：hosts.gitcdn.top 作为保留引用（历史兼容）；主源优先 raw.hellogithub.com */
const HOSTS_JSON_URL = "https://hosts.gitcdn.top/hosts.json";

/**
 * 多源 hosts.json 列表（按可用性排序）。
 * 2026-12 实测 hosts.gitcdn.top 已返回 HTML 错误页而非 JSON，因此将
 * raw.hellogithub.com/hosts.json 放在首位，保留 gitcdn 作为第二回退源。
 */
const HOSTS_JSON_SOURCES = [
  "https://raw.hellogithub.com/hosts.json",
  HOSTS_JSON_URL,
];

/** 缓存有效期：6 小时 */
const TTL_MS = 6 * 60 * 60 * 1000;

/** 我们关心的域名（本项目下载链只用到这两个） */
const WANTED = ["github.com", "api.github.com"];

let cache = { at: 0, map: {} };

/** 校验是否为合法公网 IPv4（拒绝环回 / 私有 / 链路本地 / TUN fake-ip 段，防止污染） */
function isValidPublicIpv4(ip) {
  const s = String(ip == null ? "" : ip).trim();
  const parts = s.split(".");
  if (parts.length !== 4) return false;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

/**
 * 解析 hosts.json 原文（兼容数组 [[ip, domain], ...] 与扁平对象 { "0": [ip, domain], ... }）。
 * 跳过 HTML、格式非法或非公网 IPv4 条目。
 */
function parseHostsPayload(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text || text.startsWith("<")) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed || {});
  const map = {};
  for (const v of entries) {
    if (!Array.isArray(v) || v.length < 2) continue;
    const ip = String(v[0] || "").trim();
    const domain = String(v[1] || "").trim().toLowerCase();
    if (!domain || !isValidPublicIpv4(ip)) continue;
    map[domain] = ip;
  }
  return map;
}

function defaultFetchHostsText(url) {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      { timeout: 6000, headers: { Accept: "application/json", "User-Agent": "MS-Rewards-Auto" } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve("");
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        // 上限 512KB：正常 hosts.json 仅数 KB，异常大响应直接掐掉防挂住
        res.on("data", (d) => {
          raw += d;
          if (raw.length > 512 * 1024) {
            req.destroy();
            resolve("");
          }
        });
        res.on("end", () => resolve(raw));
        res.on("error", () => resolve(""));
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve("");
    });
    req.on("error", () => resolve(""));
  });
}

/**
 * 拉取并解析 hosts.json → { 域名: 优选 IP }（支持多源回退）。
 *
 * @param {{sources?: string[], fetcher?: (url: string) => Promise<string>}} [opts]
 * @returns {Promise<Record<string,string>>} 域名 → IP；取不到时返回 {} （空对象，
 *   调用方看到空就该退回普通直连，不该抛错卡住下载）
 */
async function fetchPreferredIps(opts) {
  const custom = opts && (opts.sources || opts.fetcher);
  if (!custom && Date.now() - cache.at < TTL_MS && Object.keys(cache.map).length) return cache.map;

  const list = opts && Array.isArray(opts.sources) && opts.sources.length
    ? opts.sources
    : HOSTS_JSON_SOURCES;
  const loadText = (opts && typeof opts.fetcher === "function") ? opts.fetcher : defaultFetchHostsText;

  for (const url of list) {
    try {
      const raw = await loadText(url);
      const map = parseHostsPayload(raw);
      if (map["github.com"] || map["api.github.com"]) {
        if (!custom) cache = { at: Date.now(), map };
        return map;
      }
    } catch {
      /* 单个源失败静默换下一个 */
    }
  }
  return {};
}

/** 清空内存缓存（测试用） */
function resetCache() {
  cache = { at: 0, map: {} };
}

/**
 * 取指定域名的优选 IP（没有则返回 null，调用方走普通直连）。
 *
 * ⚠️ 必须**按域名分别取**：实测 hosts.json 里 github.com = 20.205.243.166 而
 * api.github.com = 20.205.243.168（同一网段的不同机器）。拿 github.com 的 IP
 * 去打 api.github.com 会拿到 **403**（GitHub 按 SNI/前端匹配，串了就是错的机器），
 * 表现为"api 探测静默失败 → sha256 拿不到 → 完整性校验被跳过"。
 *
 * @param {string} [domain="github.com"]
 * @returns {Promise<string|null>}
 */
async function ipFor(domain) {
  const d = String(domain || "github.com").toLowerCase();
  const map = await fetchPreferredIps();
  return map[d] || null;
}

/** github.com 的优选 IP（下载路径用） */
async function githubIp() {
  return ipFor("github.com");
}

/** api.github.com 的优选 IP（探测 / sha256 校验用） */
async function apiGithubIp() {
  return ipFor("api.github.com");
}

/**
 * 供 https.request 使用的 lookup：把指定域名解析固定到它自己的优选 IP。
 *
 * 只接管白名单里的域名，其余照常走系统 DNS —— 302 跳到的
 * release-assets.githubusercontent.com 不在名单里（实测 hosts.json 没有它），
 * 交给系统解析才能打通第二跳。
 *
 * @param {Record<string,string>} ipMap 域名 → IP（可只含其中一个）
 * @returns {(hostname: string, options: object, cb: Function) => void}
 */
function pinnedLookup(ipMap) {
  const map = typeof ipMap === "string" ? { "github.com": ipMap, "api.github.com": ipMap } : ipMap || {};
  return (hostname, options, cb) => {
    const h = String(hostname).toLowerCase();
    const ip = map[h];
    if (!ip || !WANTED.includes(h)) {
      // 非白名单域名 / 没查到IP：用系统解析。dns.lookup 的 options 形态要原样转发。
      try {
        require("dns").lookup(hostname, options, cb);
      } catch {
        cb(new Error(`无法解析 ${hostname}`));
      }
      return;
    }
    if (options && options.all) cb(null, [{ address: ip, family: 4 }]);
    else cb(null, ip, 4);
  };
}

module.exports = {
  HOSTS_JSON_URL,
  HOSTS_JSON_SOURCES,
  TTL_MS,
  WANTED,
  isValidPublicIpv4,
  parseHostsPayload,
  fetchPreferredIps,
  resetCache,
  githubIp,
  apiGithubIp,
  ipFor,
  pinnedLookup,
};