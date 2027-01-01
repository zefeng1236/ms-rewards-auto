/**
 * 浏览器媒体/图片拦截器（登录页与验证码页自动豁免）。
 *
 * 开启后只在非认证页面拦截 image / media 资源以节省流量并加快加载；
 * 登录、授权与微软账户验证页面始终放行，避免验证码图片或登录控件无法加载。
 * 默认关闭（zero route overhead）。
 */
"use strict";

const BLOCKED_RESOURCE_TYPES = new Set(["image", "media"]);
const AUTH_HOSTS = new Set([
  "account.live.com",
  "account.microsoft.com",
  "login.live.com",
  "login.microsoftonline.com",
  "signup.live.com",
]);

const blockerState = new WeakMap();

function isAuthenticationPage(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    const host = u.hostname.toLowerCase();
    return (
      AUTH_HOSTS.has(host) ||
      (host === "rewards.bing.com" && u.pathname.toLowerCase().startsWith("/auth"))
    );
  } catch {
    return false;
  }
}

/** 纯判定函数：是否拦截本次请求 */
function shouldBlockRequest({ pageUrl, resourceType, enabled, suspended }) {
  if (!enabled || suspended) return false;
  if (isAuthenticationPage(pageUrl)) return false;
  return BLOCKED_RESOURCE_TYPES.has(String(resourceType || "").toLowerCase());
}

/**
 * 为 Playwright BrowserContext 挂载媒体拦截路由。
 * 未开启（enabled=false）且尚未挂载时不注册任何 route，保证零性能开销。
 */
async function attachMediaBlocker(context, { enabled = false, suspended = false } = {}) {
  if (!context || typeof context.route !== "function") return { attached: false };
  const existing = blockerState.get(context);
  if (existing) {
    existing.enabled = !!enabled;
    existing.suspended = !!suspended;
    return { attached: true, reused: true };
  }
  if (!enabled) return { attached: false };

  const state = { enabled: true, suspended: !!suspended };
  blockerState.set(context, state);

  await context.route("**/*", async (route) => {
    const req = route.request();
    let pageUrl = "";
    try {
      const frame = typeof req.frame === "function" ? req.frame() : null;
      const page = frame && typeof frame.page === "function" ? frame.page() : null;
      pageUrl = (page && typeof page.url === "function" ? page.url() : "") || "";
    } catch {
      pageUrl = "";
    }
    if (!pageUrl && typeof req.url === "function") pageUrl = req.url();

    const block = shouldBlockRequest({
      pageUrl,
      resourceType: typeof req.resourceType === "function" ? req.resourceType() : "",
      enabled: state.enabled,
      suspended: state.suspended,
    });
    if (block) await route.abort("blockedbyclient").catch(() => {});
    else await route.continue().catch(() => {});
  });
  return { attached: true };
}

function suspendMediaBlocking(context) {
  const state = context ? blockerState.get(context) : null;
  if (state) state.suspended = true;
}

function resumeMediaBlocking(context) {
  const state = context ? blockerState.get(context) : null;
  if (state) state.suspended = false;
}

module.exports = {
  BLOCKED_RESOURCE_TYPES,
  AUTH_HOSTS,
  isAuthenticationPage,
  shouldBlockRequest,
  attachMediaBlocker,
  suspendMediaBlocking,
  resumeMediaBlocking,
};
