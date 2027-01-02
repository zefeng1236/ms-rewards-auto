"use strict";

const fs = require("fs");
const path = require("path");

const MANIFEST_FILENAME = "install-manifest.txt";

function validateRelPath(rel) {
  const normalized = String(rel || "").replace(/\//g, "\\");
  if (!normalized) throw new Error("安装清单路径不能为空");
  if (normalized.startsWith("\\") || normalized.endsWith("\\")) {
    throw new Error(`安装清单相对路径非法：${normalized}`);
  }
  if (/[:*?]/.test(normalized)) {
    throw new Error(`安装清单相对路径含非法字符：${normalized}`);
  }
  const parts = normalized.split("\\");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`安装清单相对路径含越界段：${normalized}`);
    }
  }
  return normalized;
}

function cmpAsc(a, b) {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function collectManifestEntries(rootDir) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    throw new Error(`安装目录不存在或不是目录：${absRoot}`);
  }
  const files = [];
  const dirs = [];

  function walk(dir, relPrefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (!relPrefix && name.toLowerCase() === MANIFEST_FILENAME.toLowerCase()) continue;
      const fullPath = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}\\${name}` : name;
      if (entry.isDirectory()) {
        dirs.push(validateRelPath(rel));
        walk(fullPath, rel);
      } else {
        files.push(validateRelPath(rel));
      }
    }
  }

  walk(absRoot, "");
  files.sort(cmpAsc);
  // 子目录必须排在父目录之前，保证卸载时非递归 RMDir 能按层清理空目录
  dirs.sort((a, b) => {
    const da = a.split("\\").length;
    const db = b.split("\\").length;
    if (da !== db) return db - da;
    if (a.length !== b.length) return b.length - a.length;
    return cmpAsc(a, b);
  });

  return { files, dirs };
}

function formatManifest({ files, dirs }) {
  const lines = [];
  for (const f of files) lines.push(`F|${validateRelPath(f)}`);
  for (const d of dirs) lines.push(`D|${validateRelPath(d)}`);
  return lines.length ? `${lines.join("\r\n")}\r\n` : "";
}

function writeInstallManifest(rootDir) {
  const entries = collectManifestEntries(rootDir);
  const text = formatManifest(entries);
  const filePath = path.join(path.resolve(rootDir), MANIFEST_FILENAME);
  // UTF-16 LE 无 BOM，确保 Unicode NSIS FileReadUTF16LE 正确读取含中文等路径
  fs.writeFileSync(filePath, Buffer.from(text, "utf16le"));
  return {
    filePath,
    fileCount: entries.files.length,
    dirCount: entries.dirs.length,
  };
}

module.exports = {
  MANIFEST_FILENAME,
  validateRelPath,
  collectManifestEntries,
  formatManifest,
  writeInstallManifest,
};
