/**
 * 桌面任务空闲阈值 UI 回归（2026-11-29，0.17.5）。
 *
 * 真实加载 SettingsForm + NumberField，只桩叶子组件（liquid-glass / InputNumber / api）。
 * React 静态渲染抓 min/max 与提示文案；直接调用捕获到的 InputNumber.onChange，
 * 验证 SettingsForm 的保存 clamp（0→1、480→480、481/999→480）与 manual 模式隐藏。
 * 全程离线：不启 Vite、不起浏览器、不发 IPC。
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("node:module");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const ROOT = path.resolve(__dirname, "..");
const captured = [];
const patches = [];

// —— TSX/TS require hook（与 selfcheck requireTsxSafe 同口径）——
function compileTs(mod, filename) {
  const src = fs.readFileSync(filename, "utf8");
  const out = ts.transpileModule(src, {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  mod._compile(out, filename);
}
require.extensions[".ts"] = compileTs;
require.extensions[".tsx"] = compileTs;

const InputNumber = (props) => {
  captured.push(props);
  return React.createElement("input", { type: "number", min: props.min, max: props.max, value: props.value, readOnly: true });
};
const passthrough = (tag) => (props) => React.createElement(tag, null, props.children);
const Modal = passthrough("div");
Modal.confirm = () => Promise.resolve(true);

const stubs = {
  // 2026-12-15 起业务组件从接入层取控件；桩住接入层，避免 Node 解析 "@/..." 别名。
  // 2026-12-17：收取节奏下拉改走官方 GlassSelect、时间输入改走 Astryx TimeInput，
  // 两者的接入层在这里同样桩掉（Node 加载器解析不了 @/ 别名 / 不需要真实玻璃渲染）。
  "./glassKit": {
    GlassButton: passthrough("button"),
    GlassSwitch: passthrough("button"),
    GlassSelect: passthrough("select"),
    // 2026-12-18 起短列表下拉改用官方 GlassDropdownMenu，fields.tsx 会 import 这些名字；
    // 漏桩时渲染报「Element type is invalid ... got undefined」。
    GlassDropdownMenu: passthrough("div"),
    GlassDropdownMenuTrigger: passthrough("button"),
    GlassDropdownMenuContent: passthrough("div"),
    GlassDropdownMenuItem: passthrough("div"),
  },
  "./astryxKit": { AstryxTimeInput: passthrough("input") },
  "./liquidGlassCompat": {
    Input: passthrough("input"), InputNumber, Modal,
    Select: passthrough("select"), SelectOption: passthrough("option"),
  },
  "./DesktopAppMissingDialog": { DesktopAppMissingDialog: () => null },
  "./CloseButton": { CloseGlyph: () => null },
  "../api/ipc": { api: { desktopAppStatus: async () => ({ available: true, delayed: false }) } },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return origLoad.apply(this, arguments);
};
let SettingsForm;
try {
  ({ SettingsForm } = require(path.join(ROOT, "src-renderer/src/components/SettingsForm.tsx")));
} finally {
  Module._load = origLoad;
}

const { DEFAULTS } = require(path.join(ROOT, "src/config.js"));
function cfgWithMode(mode) {
  const c = JSON.parse(JSON.stringify(DEFAULTS));
  c.desktopTask = { ...(c.desktopTask || {}), mode, idleMinutes: 5, missAutoRun: false };
  c.tasks = { ...(c.tasks || {}), desktopApp: true };
  return c;
}
function render(mode) {
  captured.length = 0;
  patches.length = 0;
  return renderToStaticMarkup(React.createElement(SettingsForm, {
    value: cfgWithMode(mode),
    onChange: (p) => patches.push(p),
  }));
}
function idleInput() {
  return captured.find((p) => p.suffix === "分钟" && p.max === 480) || null;
}

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push("  ✅ " + name); }
  catch (e) { failed++; lines.push("  ❌ " + name + " — " + String(e && e.message || e).slice(0, 240)); }
}

(async () => {
  await test("① auto/notify 渲染：min=1、max=480，提示含 1 分钟~8 小时", async () => {
    for (const mode of ["auto", "notify"]) {
      const html = render(mode);
      assert.ok(idleInput(), mode + " 模式应渲染空闲输入");
      assert.match(html, /min="1"/);
      assert.match(html, /max="480"/);
      assert.ok(html.includes("1 分钟~8 小时"), "提示文案应说明新范围");
    }
  });

  await test("② 保存 clamp：0→1、1→1、480→480、481/999→480、非法→5", async () => {
    render("auto");
    const input = idleInput();
    assert.ok(input);
    for (const [raw, want] of [[0, 1], [1, 1], [480, 480], [481, 480], [999, 480], ["abc", 5]]) {
      input.onChange(raw);
      assert.equal(patches[patches.length - 1].desktopTask.idleMinutes, want, "输入 " + raw + " 应保存为 " + want);
    }
  });

  await test("③ manual 模式隐藏空闲输入", async () => {
    render("manual");
    assert.equal(idleInput(), null, "manual 模式不应渲染空闲输入");
  });

  console.log(lines.join("\n"));
  console.log(`\ndesktop-idle-ui: ${lines.length - failed}/${lines.length} PASS`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
