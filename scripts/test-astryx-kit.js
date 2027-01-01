/**
 * Astryx 补位层回归（2026-12-17）。
 *
 * 用户定：「液态玻璃组件库原生没有的组件和元素就用 Astryx」。
 * 本测试离线验证：
 *   ① astryxKit 的再导出真的落到 Astryx 组件（打桩 + React 静态渲染）；
 *   ② 进度条 / 旋转指示的业务调用点全走 Astryx，自写 CSS 轮子无残留；
 *   ③ SETUP 的两个样式表、精确版本与项目令牌映射齐备。
 * 不启 Vite、不起浏览器、不发 IPC。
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
const SRC = path.join(ROOT, "src-renderer", "src");
const lines = [];
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); lines.push("PASS " + name); }
  catch (e) { failed++; lines.push("FAIL " + name + " — " + e.message); }
};

// TSX require hook（与 test-desktop-idle-ui.js 同口径）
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

const captured = [];
const ProgressBar = (props) => {
  captured.push({ kind: "progress", ...props });
  return React.createElement("div", { "data-probe": "progress", "data-value": props.value });
};
const Spinner = (props) => {
  captured.push({ kind: "spinner", ...props });
  return React.createElement("span", { "data-probe": "spinner", "aria-label": props["aria-label"] });
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@astryxdesign/core/ProgressBar") return { ProgressBar };
  if (request === "@astryxdesign/core/Spinner") return { Spinner };
  return origLoad.call(this, request, parent, isMain);
};
let kit;
try { kit = require(path.join(SRC, "components", "astryxKit.tsx")); }
finally { Module._load = origLoad; }

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (p.endsWith(path.join("components", "liquid-glass"))) continue;
      walk(p, out);
    } else if (/\.(tsx|ts|css)$/.test(e.name)) out.push(p);
  }
  return out;
};
const readAll = () => walk(SRC).map((f) => fs.readFileSync(f, "utf8")).join("\n");
const css = fs.readFileSync(path.join(SRC, "styles", "global.css"), "utf8");
const main = fs.readFileSync(path.join(SRC, "main.tsx"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

(async () => {
  await test("① 再导出落到真实 Astryx 组件（打桩渲染）", () => {
    assert.equal(typeof kit.AstryxProgressBar, "function");
    assert.equal(typeof kit.AstryxSpinner, "function");
    captured.length = 0;
    const html = renderToStaticMarkup(
      React.createElement(React.Fragment, null,
        React.createElement(kit.AstryxProgressBar, { label: "下载进度", value: 42, isLabelHidden: true }),
        React.createElement(kit.AstryxSpinner, { size: "sm", "aria-label": "正在工作" })
      )
    );
    assert.ok(html.includes('data-probe="progress"') && html.includes('data-value="42"'));
    assert.ok(html.includes('data-probe="spinner"') && html.includes('aria-label="正在工作"'));
    assert.equal(captured[0].kind, "progress");
    assert.equal(captured[0].label, "下载进度");
    assert.equal(captured[0].isLabelHidden, true, "Astryx 的布尔命名是 isLabelHidden，不能写成 labelHidden");
    assert.equal(captured[1].kind, "spinner");
    assert.equal(captured[1].size, "sm");
  });

  await test("② 业务调用点覆盖：进度条 ≥5 处、Spinner ≥4 处", () => {
    const src = readAll();
    const p = (src.match(/<AstryxProgressBar\b/g) || []).length;
    const s = (src.match(/<AstryxSpinner\b/g) || []).length;
    assert.ok(p >= 5, "进度条调用点只剩 " + p + " 处（应覆盖更新弹窗 / 侧栏两条 / 指纹面板 / 向导）");
    assert.ok(s >= 4, "Spinner 调用点只剩 " + s + " 处");
  });

  await test("③ 自写进度条 / 旋转轮子的 CSS 与类名全部清除", () => {
    const dead = ["upd-spinner", "updSpin", "upd-progress-track", "upd-progress-bar",
      "nav-install-track", "nav-install-fill", "fp-bar-fill", "acc-spinner",
      "bg-progress-spinner", "bg-bubble-spin", "lg-button__spinner"];
    const left = dead.filter((n) => css.includes(n) || readAll().includes(n));
    assert.deepEqual(left, [], "仍有残留：" + left.join(", "));
  });

  await test("④ SETUP 与精确版本", () => {
    assert.equal(pkg.dependencies["@astryxdesign/core"], "0.7.28");
    assert.equal(pkg.devDependencies["@astryxdesign/cli"], "0.7.28");
    assert.ok(/import "@astryxdesign\/core\/reset\.css";/.test(main));
    assert.ok(/import "@astryxdesign\/core\/astryx\.css";/.test(main));
    assert.ok(/InternationalizationProvider/.test(main), "zh-CN 语言包要套在 App 外层");
    assert.ok(!/tailwindcss\/preflight/.test(css), "不得再引入第二套同层 preflight");
  });

  await test("⑤ 所见即所得：个性化滑块走内存预览，不写盘", () => {
    const state = fs.readFileSync(path.join(SRC, "hooks", "useAppState.tsx"), "utf8");
    const view = fs.readFileSync(path.join(SRC, "views", "Personalize.tsx"), "utf8");
    assert.ok(/previewAppearance/.test(state) && /shownAppearance/.test(state) && /clearAppearancePreview/.test(state));
    assert.ok(!/previewAppearance\s*=\s*useCallback[\s\S]{0,200}api\.setAppearance/.test(state), "预览不得写 IPC");
    assert.ok((view.match(/previewAppearance\(/g) || []).length >= 5, "至少 3 个滑块 + 主题色两处要实时预览");
    assert.ok((view.match(/clearAppearancePreview\(\)/g) || []).length >= 3, "松手提交前要清掉预览");
  });

  await test("⑥ 缺件组件试点：Badge / 下拉分流 / Input / TimeInput 接线齐备", () => {
    const kit = fs.readFileSync(path.join(SRC, "components", "glassKit.tsx"), "utf8");
    const sidebar = fs.readFileSync(path.join(SRC, "components", "Sidebar.tsx"), "utf8");
    const form = fs.readFileSync(path.join(SRC, "components", "SettingsForm.tsx"), "utf8");
    const dash = fs.readFileSync(path.join(SRC, "views", "Dashboard.tsx"), "utf8");
    const fields = fs.readFileSync(path.join(SRC, "components", "fields.tsx"), "utf8");
    const astryx = fs.readFileSync(path.join(SRC, "components", "astryxKit.tsx"), "utf8");
    const sliceFn = (name) => {
      const start = kit.indexOf(`export function ${name}(`);
      const next = kit.indexOf("\nexport function ", start + 1);
      return start >= 0 ? kit.slice(start, next >= 0 ? next : undefined) : "";
    };
    const badgeFn = sliceFn("GlassBadge");
    const selectFn = sliceFn("GlassSelect");
    const inputFn = sliceFn("GlassInput");
    assert.ok(
      badgeFn.includes("<AstryxBadge") && badgeFn.includes("<KitGlassBadge") &&
      selectFn.includes("<AstryxSelector") && selectFn.includes("<KitGlassSelect") &&
      inputFn.includes("<AstryxOpaqueInput") && inputFn.includes("<KitGlassInput"),
      "Badge / Select / Input 必须同时保留玻璃模式与不透明 Astryx 分流"
    );
    assert.ok(/GlassDropdownMenu/.test(kit), "短列表下拉要透传官方 GlassDropdownMenu");
    assert.ok(/<GlassBadge\b/.test(sidebar), "NEW 徽标要换成官方 GlassBadge");
    assert.ok(/GLASS_SELECT_MIN_OPTIONS/.test(fields) && /export function GlassChoiceMenu/.test(fields) && /<GlassSelect\b/.test(fields),
      "SelectField 要按选项数分流：≥5 走 GlassSelect、≤4 走 GlassChoiceMenu（GlassDropdownMenu）");
    assert.ok(/<GlassInput\b/.test(dash) && /onValueChange=\{setKw\}/.test(dash), "搜索框走 GlassInput");
    assert.ok(/<AstryxTimeInput\b/.test(fields) && !/input\.lg-time|className="lg-time"/.test(fields));
    assert.ok(/export function AstryxTimeInput/.test(astryx) && /presentation="bottom-sheet"/.test(astryx),
      "TimeInput 必须用官方弹出时间轮（bottom-sheet），不能只剩输入格");
  });

  await test("⑦ 卡片分工：小卡用官方 GlassCard，布局盒仍是普通面板", () => {
    const kit = fs.readFileSync(path.join(SRC, "components", "glassKit.tsx"), "utf8");
    const acc = fs.readFileSync(path.join(SRC, "views", "AccountDetail.tsx"), "utf8");
    const side = fs.readFileSync(path.join(SRC, "components", "Sidebar.tsx"), "utf8");
    assert.ok(/export function GlassCard\b/.test(kit) && /KitGlassCard/.test(kit));
    assert.ok((acc.match(/<GlassCard\b/g) || []).length >= 2, "GoalCard / TaskCard 两张小卡");
    assert.ok(/<GlassSurface className="sidenav"/.test(side), "侧栏不能被改成 GlassCard");
    assert.ok(/--lg-material-ultrathin: rgb\(18 22 31 \/ 0\.82\)/.test(css), "内容面板要不透明度足够，压掉壁纸黑块");
    assert.ok(/\.compat-table-scroll\.is-overflowing[\s\S]{0,400}?var\(--panel\) 92%/.test(
      fs.readFileSync(path.join(SRC, "components", "liquidGlassCompat.css"), "utf8")
    ), "sticky 列 92% 不透明");
    assert.ok(/backdrop-filter: blur\(12px\)/.test(css), "普通面板要有磨砂");
  });

  await test("⑧ 进度条统一白色，Spinner 映射项目 --accent，深色主题不会有裸 ButtonFace 白按钮", () => {
    assert.ok(/\.astryx-progress-bar-fill\s*\{[^}]*#ffffff/.test(css), "用户定：所有进度条做成白色");
    assert.ok(/\.astryx-progress-bar-track\s*\{[^}]*rgba\(/.test(css));
    assert.ok(/\.astryx-spinner circle\[stroke-dasharray\]\s*\{[^}]*var\(--accent\)/.test(css));
    assert.ok(/@layer reset, astryx-base, astryx-theme/.test(
      fs.readFileSync(path.join(ROOT, "node_modules", "@astryxdesign", "core", "src", "reset.css"), "utf8")
    ));
  });

  await test("⑨ 不透明预设下 AstryxTimeInput 脱离 GlassLayer / data-glass-host", () => {
    const mockTimeInput = (props) =>
      React.createElement("div", {
        "data-probe": "time-input",
        "data-container": props.containerClassName || "",
      });
    const mockGlassLayer = () => React.createElement("canvas", { "data-probe": "glass-layer" });
    const mockLoad = Module._load;
    let kit2;
    let presetCtx;
    Module._load = function (request, parent, isMain) {
      if (request === "@astryxdesign/core/ProgressBar") return { ProgressBar };
      if (request === "@astryxdesign/core/Spinner") return { Spinner };
      if (request === "@astryxdesign/core/CheckboxInput") return { CheckboxInput: () => null };
      if (request === "@astryxdesign/core/TimeInput") return { TimeInput: mockTimeInput };
      if (request === "@astryxdesign/core/utils") return { createISOTimeString: (v) => v };
      if (request === "./liquid-glass") return { GlassLayer: mockGlassLayer };
      return mockLoad.call(this, request, parent, isMain);
    };
    try {
      delete require.cache[path.join(SRC, "components", "presetContext.tsx")];
      delete require.cache[path.join(SRC, "components", "astryxKit.tsx")];
      presetCtx = require(path.join(SRC, "components", "presetContext.tsx"));
      kit2 = require(path.join(SRC, "components", "astryxKit.tsx"));
    } finally {
      Module._load = mockLoad;
    }
    const opaqueHtml = renderToStaticMarkup(
      React.createElement(
        presetCtx.OpaquePresetContext.Provider,
        { value: true },
        React.createElement(kit2.AstryxTimeInput, { label: "开始时间", value: "09:30", onChange: () => {} })
      )
    );
    assert.ok(opaqueHtml.includes('data-probe="time-input"'), "不透明模式应渲染 Astryx TimeInput");
    assert.ok(!opaqueHtml.includes("data-glass-host"), "不透明模式不得挂载 data-glass-host");
    assert.ok(!opaqueHtml.includes('data-probe="glass-layer"'), "不透明模式不得挂载 GlassLayer");

    const glassHtml = renderToStaticMarkup(
      React.createElement(
        presetCtx.OpaquePresetContext.Provider,
        { value: false },
        React.createElement(kit2.AstryxTimeInput, { label: "开始时间", value: "09:30", onChange: () => {} })
      )
    );
    assert.ok(glassHtml.includes("data-glass-host"), "液态玻璃模式应保留 data-glass-host");
    assert.ok(glassHtml.includes('data-probe="glass-layer"'), "液态玻璃模式应保留 GlassLayer");
  });

  console.log(lines.join("\n"));
  console.log(`\nastryx-kit: ${lines.length - failed}/${lines.length} PASS`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
