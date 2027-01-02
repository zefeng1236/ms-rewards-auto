"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const manifestMod = require(path.join(ROOT, "scripts", "install-manifest.js"));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name} — ${e && e.message ? e.message : e}`);
  }
}

function findMakensis() {
  if (process.platform !== "win32") return null;
  const cacheDir = path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache", "nsis");
  if (!fs.existsSync(cacheDir)) return null;
  for (const name of fs.readdirSync(cacheDir)) {
    const candidate = path.join(cacheDir, name, "makensis.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ① install-manifest.js 单元测试
test("① install-manifest.js：UTF-16 LE 无 BOM、F| 先于 D|、子目录先于父目录、排除自身、拦截越界", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msr-manifest-"));
  try {
    fs.mkdirSync(path.join(tmp, "resources", "nested"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "MS Rewards Auto.exe"), "exe");
    fs.writeFileSync(path.join(tmp, "说明文档.txt"), "doc");
    fs.writeFileSync(path.join(tmp, "resources", "app.asar"), "asar");
    fs.writeFileSync(path.join(tmp, "resources", "nested", "deep.bin"), "bin");
    fs.writeFileSync(path.join(tmp, manifestMod.MANIFEST_FILENAME), "old");

    const res = manifestMod.writeInstallManifest(tmp);
    assert.equal(res.fileCount, 4);
    assert.equal(res.dirCount, 2);

    const buf = fs.readFileSync(res.filePath);
    // 无 BOM（UTF-16 LE BOM 是 0xFF 0xFE）
    assert.notEqual(buf[0] === 0xff && buf[1] === 0xfe, true);

    const lines = buf.toString("utf16le").split("\r\n").filter(Boolean);
    assert.equal(lines.length, 6);
    assert.deepEqual(lines.slice(0, 4).every((l) => l.startsWith("F|")), true);
    assert.equal(lines.some((l) => l.includes(manifestMod.MANIFEST_FILENAME)), false);
    assert.equal(lines.some((l) => l === "F|说明文档.txt"), true);
    assert.equal(lines[4], "D|resources\\nested");
    assert.equal(lines[5], "D|resources");

    assert.throws(() => manifestMod.validateRelPath("../evil.txt"));
    assert.throws(() => manifestMod.validateRelPath("a\\..\\b"));
    assert.throws(() => manifestMod.validateRelPath("C:\\Windows\\system32"));
    assert.throws(() => manifestMod.validateRelPath("\\abs"));
    assert.throws(() => manifestMod.validateRelPath("bad*.txt"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ② 静态不变量
test("② package.json / afterPack.js / build/installer.nsh 静态安全不变量", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.build.nsis.perMachine, true, "perMachine 必须为 true（仅所有用户安装）");
  assert.equal(pkg.build.nsis.oneClick, false);
  assert.equal(pkg.build.nsis.allowToChangeInstallationDirectory, true);

  const afterPack = fs.readFileSync(path.join(ROOT, "scripts", "afterPack.js"), "utf8");
  assert.match(afterPack, /writeInstallManifest\(context\.appOutDir\)/);

  const nsh = fs.readFileSync(path.join(ROOT, "build", "installer.nsh"), "utf8");
  const nshCode = nsh.replace(/^\s*;.*$/gm, "");
  assert.match(nshCode, /!macro customRemoveFiles/);
  assert.match(nshCode, /!macro customPageAfterChangeDir/);
  assert.match(nshCode, /!macro customInit/);
  assert.match(nshCode, /Function EnsureSafeInstDir/);
  assert.match(nshCode, /Function un\.RemoveManifestFiles/);
  assert.match(nshCode, /Function un\.IsProtectedDir/);
  assert.match(nshCode, /Function un\.IsSafeRelPath/);
  assert.equal(/RMDir\s+\/r\s+"?\$INSTDIR/i.test(nshCode), false, "严禁对 $INSTDIR 执行 RMDir /r");
  assert.equal(/RMDir\s+\/r\s+"?\$INSTDIR\\\$/i.test(nshCode), false, "严禁对清单子目录执行 RMDir /r");
});

// ③ 真实 makensis 编译 + 沙盒执行验证
const makensis = findMakensis();
if (!makensis) {
  console.log("  ⚠️ 未检测到本地 makensis.exe（非 Windows 或无缓存），跳过真实 NSIS 编译沙盒实测");
} else {
  const nshAbs = path.join(ROOT, "build", "installer.nsh");
  const tplInclude = path.join(
    ROOT,
    "node_modules",
    "app-builder-lib",
    "templates",
    "nsis",
    "include"
  );

  test("③ 真实 makensis 沙盒：非空目录自动建空子目录 / 冲突递增 / 原地升级 / 空目录保持", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msr-nsis-inst-"));
    try {
      const outExe = path.join(tmp, "test-inst.exe");
      const logFile = path.join(tmp, "result.txt");

      const dirNonEmpty = path.join(tmp, "nonempty");
      fs.mkdirSync(dirNonEmpty, { recursive: true });
      fs.writeFileSync(path.join(dirNonEmpty, "other.txt"), "keep");

      const dirConflict = path.join(tmp, "conflict");
      fs.mkdirSync(path.join(dirConflict, "MS Rewards Auto"), { recursive: true });
      fs.writeFileSync(path.join(dirConflict, "other.txt"), "keep");
      fs.writeFileSync(path.join(dirConflict, "MS Rewards Auto", "unrelated.txt"), "keep");

      const dirUpgrade = path.join(tmp, "upgrade");
      fs.mkdirSync(dirUpgrade, { recursive: true });
      fs.writeFileSync(path.join(dirUpgrade, "MS Rewards Auto.exe"), "old-exe");

      const dirEmpty = path.join(tmp, "empty");
      fs.mkdirSync(dirEmpty, { recursive: true });

      const script = [
        'Unicode true',
        'RequestExecutionLevel user',
        '!define APP_FILENAME "MS Rewards Auto"',
        '!define APP_EXECUTABLE_FILENAME "MS Rewards Auto.exe"',
        '!define UNINSTALL_FILENAME "Uninstall MS Rewards Auto.exe"',
        `!addincludedir "${tplInclude}"`,
        '!include "FileFunc.nsh"',
        `!include "${nshAbs}"`,
        '!insertmacro customHeader',
        `OutFile "${outExe}"`,
        'SilentInstall silent',
        'Section "test"',
        `  FileOpen $R8 "${logFile}" w`,
        `  StrCpy $INSTDIR "${dirNonEmpty}"`,
        '  Call EnsureSafeInstDir',
        '  FileWrite $R8 "NONEMPTY=$INSTDIR$\\r$\\n"',
        `  StrCpy $INSTDIR "${dirConflict}"`,
        '  Call EnsureSafeInstDir',
        '  FileWrite $R8 "CONFLICT=$INSTDIR$\\r$\\n"',
        `  StrCpy $INSTDIR "${dirUpgrade}"`,
        '  Call EnsureSafeInstDir',
        '  FileWrite $R8 "UPGRADE=$INSTDIR$\\r$\\n"',
        `  StrCpy $INSTDIR "${dirEmpty}"`,
        '  Call EnsureSafeInstDir',
        '  FileWrite $R8 "EMPTY=$INSTDIR$\\r$\\n"',
        '  FileClose $R8',
        'SectionEnd',
      ].join("\n");

      const nsiPath = path.join(tmp, "test-inst.nsi");
      fs.writeFileSync(nsiPath, script, "utf8");
      execFileSync(makensis, ["/INPUTCHARSET", "UTF8", nsiPath], { stdio: "pipe" });
      for (let i = 0; i < 4; i++) {
        try {
          execFileSync(outExe, ["/S"], { stdio: "pipe" });
          break;
        } catch (err) {
          if (err && (err.code === "EACCES" || err.code === "EBUSY") && i < 3) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
            continue;
          }
          throw err;
        }
      }

      const map = Object.fromEntries(
        fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => {
          const idx = l.indexOf("=");
          return [l.slice(0, idx), l.slice(idx + 1)];
        })
      );

      assert.equal(map.NONEMPTY, path.join(dirNonEmpty, "MS Rewards Auto"));
      assert.equal(fs.existsSync(map.NONEMPTY), true);
      assert.equal(fs.existsSync(path.join(dirNonEmpty, "other.txt")), true);

      assert.equal(map.CONFLICT, path.join(dirConflict, "MS Rewards Auto (2)"));
      assert.equal(fs.existsSync(map.CONFLICT), true);
      assert.equal(fs.existsSync(path.join(dirConflict, "MS Rewards Auto", "unrelated.txt")), true);

      assert.equal(map.UPGRADE, dirUpgrade);
      assert.equal(map.EMPTY, dirEmpty);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("④ 真实 makensis 沙盒：清单卸载保留个人文件与非空目录、拦阻 ../ 越界、纯净目录可清空", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msr-nsis-uninst-"));
    try {
      const outExe = path.join(tmp, "test-uninst.exe");
      const escapeVictim = path.join(tmp, "escape.txt");
      fs.writeFileSync(escapeVictim, "MUST_SURVIVE");

      // 场景 A：混合目录（含清单外个人文件，甚至混在 resources 子目录里）
      const sharedDir = path.join(tmp, "shared");
      fs.mkdirSync(path.join(sharedDir, "resources", "empty-sub"), { recursive: true });
      fs.writeFileSync(path.join(sharedDir, "MS Rewards Auto.exe"), "exe");
      fs.writeFileSync(path.join(sharedDir, "说明文档.txt"), "doc");
      fs.writeFileSync(path.join(sharedDir, "resources", "app.asar"), "asar");
      fs.writeFileSync(path.join(sharedDir, "resources", "empty-sub", "a.bin"), "bin");
      fs.writeFileSync(path.join(sharedDir, "user-keep.txt"), "KEEP_ROOT");
      fs.writeFileSync(path.join(sharedDir, "resources", "user-note.txt"), "KEEP_SUB");
      fs.writeFileSync(path.join(sharedDir, "uninstallerIcon.ico"), "ico");
      fs.writeFileSync(path.join(sharedDir, "Uninstall MS Rewards Auto.exe"), "un");

      const sharedEntries = manifestMod.collectManifestEntries(sharedDir);
      // 仅登记程序文件与目录，不含 user-keep.txt / user-note.txt，并手工注入恶意 ..\escape.txt
      const sharedManifest =
        manifestMod.formatManifest({
          files: [
            "MS Rewards Auto.exe",
            "说明文档.txt",
            "resources\\app.asar",
            "resources\\empty-sub\\a.bin",
          ],
          dirs: ["resources\\empty-sub", "resources"],
        }) + "F|..\\escape.txt\r\n";
      assert.ok(sharedEntries.files.length > 0);
      fs.writeFileSync(
        path.join(sharedDir, manifestMod.MANIFEST_FILENAME),
        Buffer.from(sharedManifest, "utf16le")
      );

      // 场景 B：纯净目录（仅包含清单内文件）
      const cleanDir = path.join(tmp, "clean");
      fs.mkdirSync(path.join(cleanDir, "resources"), { recursive: true });
      fs.writeFileSync(path.join(cleanDir, "MS Rewards Auto.exe"), "exe");
      fs.writeFileSync(path.join(cleanDir, "resources", "app.asar"), "asar");
      manifestMod.writeInstallManifest(cleanDir);

      // 场景 C：缺少清单的目录（不得整目录删除，只移除已知核心文件）
      const noManifestDir = path.join(tmp, "nomanifest");
      fs.mkdirSync(path.join(noManifestDir, "resources"), { recursive: true });
      fs.writeFileSync(path.join(noManifestDir, "MS Rewards Auto.exe"), "exe");
      fs.writeFileSync(path.join(noManifestDir, "resources", "app.asar"), "asar");
      fs.writeFileSync(path.join(noManifestDir, "personal.docx"), "KEEP_NOMANIFEST");

      const uninstOut = path.join(tmp, "uninst.exe");
      const script = [
        'Unicode true',
        'RequestExecutionLevel user',
        '!define BUILD_UNINSTALLER',
        '!define APP_FILENAME "MS Rewards Auto"',
        '!define APP_EXECUTABLE_FILENAME "MS Rewards Auto.exe"',
        '!define UNINSTALL_FILENAME "Uninstall MS Rewards Auto.exe"',
        `!addincludedir "${tplInclude}"`,
        '!include "FileFunc.nsh"',
        `!include "${nshAbs}"`,
        'Var installMode',
        '!insertmacro customHeader',
        `OutFile "${outExe}"`,
        'SilentInstall silent',
        'SilentUnInstall silent',
        'Section "stub"',
        `  WriteUninstaller "${uninstOut}"`,
        'SectionEnd',
        'Section "un.test"',
        '  StrCpy $installMode "all"',
        `  StrCpy $INSTDIR "${sharedDir}"`,
        '  !insertmacro customRemoveFiles',
        `  StrCpy $INSTDIR "${cleanDir}"`,
        '  !insertmacro customRemoveFiles',
        `  StrCpy $INSTDIR "${noManifestDir}"`,
        '  !insertmacro customRemoveFiles',
        'SectionEnd',
      ].join("\n");

      const nsiPath = path.join(tmp, "test-uninst.nsi");
      fs.writeFileSync(nsiPath, script, "utf8");
      execFileSync(makensis, ["/INPUTCHARSET", "UTF8", nsiPath], { stdio: "pipe" });
      for (let i = 0; i < 4; i++) {
        try {
          execFileSync(outExe, ["/S"], { stdio: "pipe" });
          break;
        } catch (err) {
          if (err && (err.code === "EACCES" || err.code === "EBUSY") && i < 3) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
            continue;
          }
          throw err;
        }
      }
      // 使用 _?= 让 NSIS 卸载器同步执行（不 fork 退出）
      for (let i = 0; i < 4; i++) {
        try {
          execFileSync(uninstOut, ["/S", `_?=${tmp}`], { stdio: "pipe" });
          break;
        } catch (err) {
          if (err && (err.code === "EACCES" || err.code === "EBUSY") && i < 3) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
            continue;
          }
          throw err;
        }
      }

      // 场景 A 断言
      assert.equal(fs.existsSync(escapeVictim), true, "越界文件 ../escape.txt 绝不能被删");
      assert.equal(fs.existsSync(path.join(sharedDir, "MS Rewards Auto.exe")), false);
      assert.equal(fs.existsSync(path.join(sharedDir, "说明文档.txt")), false);
      assert.equal(fs.existsSync(path.join(sharedDir, "resources", "app.asar")), false);
      assert.equal(fs.existsSync(path.join(sharedDir, "resources", "empty-sub")), false);
      assert.equal(fs.existsSync(path.join(sharedDir, "install-manifest.txt")), false);
      assert.equal(fs.existsSync(path.join(sharedDir, "user-keep.txt")), true, "根目录用户文件必须保留");
      assert.equal(fs.existsSync(path.join(sharedDir, "resources", "user-note.txt")), true, "子目录用户文件必须保留");
      assert.equal(fs.existsSync(sharedDir), true, "非空目录本身必须保留");

      // 场景 B 断言
      assert.equal(fs.existsSync(cleanDir), false, "纯净目录卸载后应清空并移除自身");

      // 场景 C 断言
      assert.equal(fs.existsSync(path.join(noManifestDir, "MS Rewards Auto.exe")), false);
      assert.equal(fs.existsSync(path.join(noManifestDir, "resources", "app.asar")), false);
      assert.equal(fs.existsSync(path.join(noManifestDir, "personal.docx")), true, "无清单时个人文件必须保留");
      assert.equal(fs.existsSync(noManifestDir), true, "无清单时目录本身必须保留");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

console.log(`\nnsis-installer: ${passed}/${passed + failed} PASS`);
process.exit(failed === 0 ? 0 : 1);
