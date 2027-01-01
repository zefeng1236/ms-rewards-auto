/**
 * 会话卫生：过滤外站 Cookie / storageState origin 与清理过期 Cookie。
 *
 * 背景：随机点击搜索结果或跳转到第三方站点后，浏览器会话里会混入大量
 * 非微软域的 Cookie 与 localStorage origin。长期累积会让每次启动/恢复会话
 * 变慢，且 Playwright 在 setStorageState() 时会逐个访问外站 origin 导致
 * 地址栏闪烁。本模块只保留微软自有域名与未过期 Cookie（会话 Cookie 保留）。
 *
 * 纯函数实现，无 IO，便于离线回归测试。
 */
"use strict";

const OWN_DOMAINS = Object.freeze([
  "bing.com",
  "microsoft.com",
  "microsoftonline.com",
  "live.com",
  "msn.com",
  "windows.net",
  "office.com",
  "azureedge.net",
  "clarity.ms",
  "sharepoint.com",
  "skype.com",
  "xboxlive.com",
  "outlook.com",
  "msftconnecttest.com",
  "microsofttranslator.com",
]);

function normalizeHost(raw) {
  let h = String(raw == null ? "" : raw).trim().toLowerCase();
  if (h.startsWith(".")) h = h.slice(1);
  return h.replace(/\.$/, "");
}

function isOwnDomain(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  return OWN_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

function isMicrosoftOrigin(origin) {
  try {
    const host = new URL(String(origin || "")).hostname;
    return isOwnDomain(host);
  } catch {
    return false;
  }
}

function cookieHost(cookie) {
  if (!cookie || typeof cookie !== "object") return "";
  if (cookie.domain) return normalizeHost(cookie.domain);
  if (cookie.url) {
    try {
      return normalizeHost(new URL(String(cookie.url)).hostname);
    } catch {
      return "";
    }
  }
  return "";
}

/** 会话 Cookie（expires <= 0 / -1 / undefined）视为未过期，必须保留 */
function isExpiredCookie(cookie, nowMs = Date.now()) {
  if (!cookie || typeof cookie !== "object") return true;
  const exp = cookie.expires;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) return false;
  return exp * 1000 <= nowMs;
}

/**
 * 清理过期 Cookie 与外站 Cookie，并按 (name, host, path) 去重（保留最新一条）。
 *
 * @param {object[]} cookies
 * @param {{nowMs?: number, keepOwnOnly?: boolean}} [opts]
 * @returns {{cookies: object[], removedExpired: number, removedForeign: number}}
 */
function pruneCookies(cookies, { nowMs = Date.now(), keepOwnOnly = true } = {}) {
  const byKey = new Map();
  let removedExpired = 0;
  let removedForeign = 0;
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || !c.name || c.value === undefined) continue;
    const host = cookieHost(c);
    if (!host) continue;
    if (isExpiredCookie(c, nowMs)) {
      removedExpired++;
      continue;
    }
    if (keepOwnOnly !== false && !isOwnDomain(host)) {
      removedForeign++;
      continue;
    }
    const key = `${c.name}\0${host}\0${c.path || "/"}`;
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, c);
  }
  return { cookies: [...byKey.values()], removedExpired, removedForeign };
}

/**
 * 过滤 storageState（同时清洗 cookies 与 origins）。
 *
 * @param {{cookies?: object[], origins?: object[]}} storageState
 * @param {{nowMs?: number, keepOwnOnly?: boolean}} [opts]
 */
function filterStorageState(storageState, { nowMs = Date.now(), keepOwnOnly = true } = {}) {
  const base = storageState && typeof storageState === "object" ? storageState : {};
  const pruned = pruneCookies(base.cookies, { nowMs, keepOwnOnly });
  const rawOrigins = Array.isArray(base.origins) ? base.origins : [];
  const origins = [];
  let removedOrigins = 0;
  for (const o of rawOrigins) {
    if (isMicrosoftOrigin(o && o.origin)) origins.push(o);
    else removedOrigins++;
  }
  return {
    storageState: { ...base, cookies: pruned.cookies, origins },
    removedExpired: pruned.removedExpired,
    removedForeign: pruned.removedForeign,
    removedOrigins,
  };
}

module.exports = {
  OWN_DOMAINS,
  normalizeHost,
  isOwnDomain,
  isMicrosoftOrigin,
  cookieHost,
  isExpiredCookie,
  pruneCookies,
  filterStorageState,
};
