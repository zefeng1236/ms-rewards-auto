/**
 * 异常登录页现场诊断包（脱敏保存 HTML + 截图 + 元信息）。
 *
 * 仅在用户显式开启 diagnostics.errorCapture 时工作；
 * 保存前强制脱敏 URL 查询参数（防泄露 OAuth code）、密码框与敏感 token/邮箱，
 * 目录名只含 accountId 的 SHA256 短哈希（绝不落盘原始邮箱），并自动滚动清理旧包。
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DEFAULT_MAX_BUNDLES = 20;
const MAX_HTML_BYTES = 512 * 1024;
const SENSITIVE_INPUT_NAMES = new Set([
  "__requestverificationtoken",
  "ppft",
  "canary",
  "t",
  "code",
  "access_token",
  "refresh_token",
]);

function accountShortHash(accountId) {
  return crypto
    .createHash("sha256")
    .update(String(accountId || "default"))
    .digest("hex")
    .slice(0, 10);
}

/** 去除 query 与 hash，杜绝 OAuth code / token 写入磁盘 */
function sanitizeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

function maskEmail(match) {
  const idx = match.indexOf("@");
  if (idx <= 0) return "[EMAIL]";
  return `${match[0]}***${match.slice(idx)}`;
}

/** 对 HTML 进行脱敏并限制最大 512KB */
function redactDiagnosticHtml(html) {
  let out = String(html == null ? "" : html);
  // 脱敏 password 输入框与已知敏感隐藏域的 value 属性
  out = out.replace(/<input\b[^>]*>/gi, (tag) => {
    const isPassword = /\btype\s*=\s*["']?password["']?/i.test(tag);
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/i.exec(tag);
    const isSensitiveName = nameMatch && SENSITIVE_INPUT_NAMES.has(nameMatch[1].toLowerCase());
    if (!isPassword && !isSensitiveName) return tag;
    return tag.replace(/\bvalue\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]+)/gi, 'value="[REDACTED]"');
  });
  // 脱敏 Bearer 与常见 token 参数
  out = out.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  out = out.replace(
    /((?:access_token|refresh_token|id_token)\s*[:=]\s*["']?)([A-Za-z0-9\-._~+/=]{6,})/gi,
    "$1[REDACTED]"
  );
  // 脱敏邮箱地址
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, maskEmail);
  if (Buffer.byteLength(out, "utf8") > MAX_HTML_BYTES) {
    out = out.slice(0, MAX_HTML_BYTES) + "\n<!-- [TRUNCATED] -->";
  }
  return out;
}

/** 仅保留最近 maxKeep 个诊断子目录 */
function pruneOldBundles(baseDir, maxKeep = DEFAULT_MAX_BUNDLES) {
  const keep = Math.max(0, Math.floor(Number(maxKeep) || 0));
  if (!baseDir || !fs.existsSync(baseDir)) return [];
  const dirs = [];
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const full = path.join(baseDir, ent.name);
    let mtime = 0;
    try {
      mtime = fs.statSync(full).mtimeMs;
    } catch {}
    dirs.push({ full, name: ent.name, mtime });
  }
  dirs.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  const removed = [];
  for (const item of dirs.slice(keep)) {
    try {
      fs.rmSync(item.full, { recursive: true, force: true });
      removed.push(item.full);
    } catch {}
  }
  return removed;
}

function formatStamp(nowMs) {
  const d = new Date(nowMs);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/**
 * 采集未知登录页或超时页面的脱敏诊断包。
 * 默认关闭（enabled=false），绝不静默截屏或写盘。
 */
async function saveUnknownLoginDiagnostic(
  page,
  {
    accountId = "",
    stage = "login",
    baseDir,
    enabled = false,
    nowMs = Date.now(),
    maxKeep = DEFAULT_MAX_BUNDLES,
  } = {}
) {
  if (!enabled) return { saved: false, reason: "disabled" };
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
    return { saved: false, reason: "page-closed" };
  }

  const rootDir = baseDir || require("./storage-path").resolve("diagnostics");
  const safeStage = String(stage || "login").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "login";
  const dirName = `${formatStamp(nowMs)}-${safeStage}-${accountShortHash(accountId)}`;
  const dir = path.join(rootDir, dirName);

  const rawUrl = typeof page.url === "function" ? page.url() : "";
  const [htmlRes, shotRes] = await Promise.allSettled([
    typeof page.content === "function" ? page.content() : Promise.reject(new Error("no content()")),
    typeof page.screenshot === "function"
      ? page.screenshot({ fullPage: true, type: "png" })
      : Promise.reject(new Error("no screenshot()")),
  ]);

  const errors = [];
  if (htmlRes.status === "rejected") {
    errors.push(`HTML: ${String((htmlRes.reason && htmlRes.reason.message) || htmlRes.reason).slice(0, 120)}`);
  }
  if (shotRes.status === "rejected") {
    errors.push(`Screenshot: ${String((shotRes.reason && shotRes.reason.message) || shotRes.reason).slice(0, 120)}`);
  }

  fs.mkdirSync(dir, { recursive: true });
  const htmlCaptured = htmlRes.status === "fulfilled";
  const screenshotCaptured = shotRes.status === "fulfilled";
  const metadata = {
    url: sanitizeUrl(rawUrl),
    stage: safeStage,
    capturedAt: new Date(nowMs).toISOString(),
    htmlCaptured,
    screenshotCaptured,
    errors,
  };

  const writes = [fs.promises.writeFile(path.join(dir, "metadata.json"), JSON.stringify(metadata, null, 2), "utf8")];
  if (htmlCaptured) {
    writes.push(fs.promises.writeFile(path.join(dir, "page.html"), redactDiagnosticHtml(htmlRes.value), "utf8"));
  }
  if (screenshotCaptured && shotRes.value) {
    writes.push(fs.promises.writeFile(path.join(dir, "screenshot.png"), shotRes.value));
  }
  await Promise.all(writes);
  pruneOldBundles(rootDir, maxKeep);

  return { saved: true, dir, htmlCaptured, screenshotCaptured };
}

module.exports = {
  DEFAULT_MAX_BUNDLES,
  sanitizeUrl,
  redactDiagnosticHtml,
  pruneOldBundles,
  saveUnknownLoginDiagnostic,
};
