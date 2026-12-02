"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");

const REPO = "AnInsomniacy/aria2-next";
const ROOT = path.join(__dirname, "..");
const DIR = path.join(ROOT, "third_party", "aria2-next");
const BIN_DIR = path.join(DIR, "win32-x64");
const BIN = path.join(BIN_DIR, "aria2-next.exe");
const META = path.join(DIR, "metadata.json");
const CHECKSUMS = path.join(DIR, "checksums.sha256");
const COPYING = path.join(DIR, "COPYING");
const SOURCE_URL = path.join(DIR, "SOURCE_URL.txt");
const NOTICE = path.join(DIR, "NOTICE.md");
const THIRD_PARTY_NOTICES = path.join(ROOT, "THIRD_PARTY_NOTICES.md");
const NOTICE_BEGIN = "<!-- ARIA2_NEXT_NOTICE_BEGIN -->";
const NOTICE_END = "<!-- ARIA2_NEXT_NOTICE_END -->";

function resolveToken() {
  const direct = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (direct) return String(direct).trim();
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function buildEnv(token) {
  const env = {};
  const seen = new Set();
  for (const k of Object.keys(process.env)) {
    const lower = k.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    env[k] = process.env[k];
  }
  if (token) env.GH_TOKEN = token;
  return env;
}

function ghApi(args, token, encoding = "utf8") {
  const env = buildEnv(token);
  return execFileSync("gh", ["api", ...args], {
    cwd: ROOT,
    encoding,
    env,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function fileSha256(file) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(file));
  return h.digest("hex");
}

function parseChecksum(text, assetName) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (m && m[2] === assetName) return m[1].toLowerCase();
  }
  throw new Error(`官方 checksums 里找不到 ${assetName}`);
}

function fetchLatestRelease(token) {
  const raw = ghApi([`repos/${REPO}/releases/latest`], token);
  const rel = JSON.parse(raw);
  const tag = String(rel.tag_name || "").trim();
  const version = tag.replace(/^v/, "");
  if (!tag || !version) throw new Error("最新 Release 缺少 tag_name");
  const assetName = `aria2-next-${version}-windows-x86_64.exe`;
  const checksumName = `aria2-next-${version}-checksums.sha256`;
  const asset = (rel.assets || []).find((a) => a.name === assetName);
  const checksumAsset = (rel.assets || []).find((a) => a.name === checksumName);
  if (!asset || !checksumAsset) throw new Error(`最新 Release 缺少 ${assetName} 或 ${checksumName}`);
  return {
    tag,
    version,
    assetName,
    assetId: asset.id,
    assetSize: asset.size,
    browserDownloadUrl: asset.browser_download_url,
    checksumAssetId: checksumAsset.id,
    tarballUrl: rel.tarball_url,
    zipballUrl: rel.zipball_url,
    sourceArchiveUrl: `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${tag}`,
    htmlUrl: rel.html_url,
    publishedAt: rel.published_at,
  };
}

function fetchChecksums(latest, token) {
  return ghApi(
    [`repos/${REPO}/releases/assets/${latest.checksumAssetId}`, "-H", "Accept: application/octet-stream"],
    token
  );
}

function fetchCopying(tag, token) {
  const b64 = ghApi(
    [`repos/${REPO}/contents/COPYING?ref=${encodeURIComponent(tag)}`, "--jq", ".content"],
    token
  ).trim();
  return Buffer.from(b64, "base64").toString("utf8");
}

function downloadViaAria2Cli(url, dest, sha256, token, currentBinary) {
  if (!fs.existsSync(currentBinary)) {
    throw new Error(`找不到当前 aria2-next 二进制，无法自举下载：${currentBinary}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.rmSync(dest, { force: true });
  } catch {}
  const headers = [];
  if (token) headers.push(`--header=Authorization: Bearer ${token}`);
  headers.push("--header=Accept: application/octet-stream");
  const args = [
    ...headers,
    `--dir=${path.dirname(dest)}`,
    `--out=${path.basename(dest)}`,
    "--allow-overwrite=true",
    "--auto-file-renaming=false",
    "--file-allocation=none",
    "--console-log-level=error",
    "--show-console-readout=false",
    "--summary-interval=0",
    "--download-result=hide",
    "--max-connection-per-server=4",
    "--split=4",
    "--min-split-size=1M",
    `--checksum=sha-256=${sha256}`,
    url,
  ];
  const r = spawnSync(currentBinary, args, {
    cwd: ROOT,
    env: buildEnv(token),
    stdio: "inherit",
    windowsHide: true,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`aria2 CLI 下载失败，退出码 ${r.status}`);
  const actual = fileSha256(dest);
  if (actual !== sha256) throw new Error(`下载后 SHA256 不符：${actual}，期望 ${sha256}`);
}

function readMetadata() {
  try {
    return JSON.parse(fs.readFileSync(META, "utf8"));
  } catch {
    return {};
  }
}

function noticeBlock(meta) {
  return `### aria2-next — ${meta.version}
- **许可**：GNU GPL v2；完整文本见随包分发的 \`third_party/aria2-next/COPYING\`。
- **仓库**：https://github.com/${REPO}
- **版本**：\`${meta.tag}\`（发布于 ${meta.publishedAt || "未知"}）
- **二进制**：\`${meta.assetName}\`，${meta.assetSize} B，SHA256 \`${meta.sha256}\`。
- **源码**：\`${meta.tarballUrl}\` / \`${meta.zipballUrl}\` / \`${meta.sourceArchiveUrl}\`；发布页 \`${meta.htmlUrl}\`。
- **说明**：本项目未修改上游二进制，以独立进程调用；本项目自身仍按 MIT 分发。随包提供上述源码获取方式，发版流程应同时附源码归档或依据 GPLv2 第 3 条提供书面要约。`;
}

function buildNotice(meta) {
  return `# aria2-next 第三方声明\n\n${noticeBlock(meta)}\n`;
}

function updateThirdPartyNotices(meta) {
  if (!fs.existsSync(THIRD_PARTY_NOTICES)) {
    throw new Error(`缺少 ${THIRD_PARTY_NOTICES}`);
  }
  const src = fs.readFileSync(THIRD_PARTY_NOTICES, "utf8");
  if (!src.includes(NOTICE_BEGIN) || !src.includes(NOTICE_END)) {
    throw new Error("THIRD_PARTY_NOTICES.md 缺少 ARIA2_NEXT_NOTICE 标记");
  }
  const re = new RegExp(`${NOTICE_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${NOTICE_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  const block = `${NOTICE_BEGIN}\n${noticeBlock(meta)}\n${NOTICE_END}`;
  fs.writeFileSync(THIRD_PARTY_NOTICES, src.replace(re, block), "utf8");
}

function isUpToDate(meta, latest, sha256) {
  if (meta.tag !== latest.tag || meta.assetName !== latest.assetName || meta.sha256 !== sha256) return false;
  if (!fs.existsSync(BIN) || fileSha256(BIN) !== sha256) return false;
  for (const f of [CHECKSUMS, COPYING, SOURCE_URL, NOTICE, META]) {
    if (!fs.existsSync(f)) return false;
  }
  if (!fs.existsSync(THIRD_PARTY_NOTICES)) return false;
  const notices = fs.readFileSync(THIRD_PARTY_NOTICES, "utf8");
  return notices.includes(`### aria2-next — ${latest.version}`) && notices.includes(sha256);
}

async function ensureLatest({ checkOnly = false, force = false } = {}) {
  const token = resolveToken();
  const latest = await fetchLatestRelease(token);
  const checksumText = await fetchChecksums(latest, token);
  const sha256 = parseChecksum(checksumText, latest.assetName);
  const meta = readMetadata();
  const upToDate = !force && isUpToDate(meta, latest, sha256);

  if (checkOnly) {
    console.log(JSON.stringify({ latest: latest.tag, current: meta.tag || null, sha256, upToDate }, null, 2));
    return { updated: false, upToDate, latest, sha256 };
  }
  if (upToDate) {
    console.log(`[aria2] 已是最新 ${latest.tag}，SHA256 ${sha256}`);
    return { updated: false, upToDate: true, latest, sha256 };
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmp = path.join(BIN_DIR, `.aria2-next-${latest.version}.download.exe`);
  const apiAssetUrl = `https://api.github.com/repos/${REPO}/releases/assets/${latest.assetId}`;
  const downloadUrl = token ? apiAssetUrl : latest.browserDownloadUrl;
  console.log(`[aria2] 发现新版 ${latest.tag}，当前 ${meta.tag || "无"}；开始下载 ${latest.assetName}`);
  downloadViaAria2Cli(downloadUrl, tmp, sha256, token, BIN);

  try {
    fs.rmSync(BIN, { force: true });
  } catch {}
  fs.renameSync(tmp, BIN);

  const copying = await fetchCopying(latest.tag, token);
  fs.writeFileSync(COPYING, copying, "utf8");
  fs.writeFileSync(CHECKSUMS, checksumText, "utf8");
  fs.writeFileSync(
    SOURCE_URL,
    `${latest.tarballUrl}\n${latest.zipballUrl}\n${latest.sourceArchiveUrl}\n${latest.htmlUrl}\n`,
    "utf8"
  );

  const nextMeta = {
    repo: REPO,
    tag: latest.tag,
    version: latest.version,
    assetName: latest.assetName,
    assetSize: latest.assetSize,
    sha256,
    publishedAt: latest.publishedAt,
    tarballUrl: latest.tarballUrl,
    zipballUrl: latest.zipballUrl,
    sourceArchiveUrl: latest.sourceArchiveUrl,
    htmlUrl: latest.htmlUrl,
    syncedAt: new Date().toISOString(),
  };
  fs.writeFileSync(META, JSON.stringify(nextMeta, null, 2) + "\n", "utf8");
  fs.writeFileSync(NOTICE, buildNotice(nextMeta), "utf8");
  updateThirdPartyNotices(nextMeta);
  console.log(`[aria2] 已同步 ${latest.tag}，SHA256 ${sha256}`);
  return { updated: true, upToDate: true, latest, sha256 };
}

module.exports = {
  parseChecksum,
  noticeBlock,
  buildNotice,
  isUpToDate,
  ensureLatest,
};

if (require.main === module) {
  const checkOnly = process.argv.includes("--check");
  const force = process.argv.includes("--force");
  ensureLatest({ checkOnly, force })
    .then((r) => {
      if (checkOnly && !r.upToDate) process.exitCode = 2;
    })
    .catch((e) => {
      console.error(`[aria2] 同步失败：${e.stack || e.message}`);
      process.exit(1);
    });
}
