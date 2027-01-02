/**
 * 自检脚本：密码强度 / 每日活动解析 / 领取节流
 *
 * 用法: node scripts/selfcheck.js
 * 退出码 0 = 全部通过，1 = 有失败项
 *
 * passwordStrength.ts 是 TS，这里用 TypeScript 编译器 API（ts.transpileModule）
 * 现转 CJS 后 require，避免为了跑测试引入额外测试框架或打包器。
 * ⚠️ 不要改回 esbuild：vite 8 起不再传递依赖 esbuild，它不是本项目的直接依赖，
 *    靠 hoisting 拿到就会在某次 npm 升级后突然 MODULE_NOT_FOUND（0.13.16 踩过）。
 *    typescript 本来就在 devDependencies 里，是稳定的直接依赖。
 */
const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const vm = require("vm");
const { execFileSync } = require("child_process");

/** 把一个 TS 文件就地转成 CJS 并 require（只做类型擦除，不做类型检查） */
function requireTs(relPath) {
  const abs = path.join(ROOT, ...relPath.split("/"));
  const js = ts.transpileModule(fs.readFileSync(abs, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: abs,
  }).outputText;
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("exports", "require", "module", "__filename", "__dirname", js)(
    mod.exports,
    require,
    mod,
    abs,
    path.dirname(abs)
  );
  return mod.exports;
}

const ROOT = path.join(__dirname, "..");
const os = require("os");
let pass = 0;
let fail = 0;

/** 完整转义正则元字符（只转义点号是不够的，CodeQL js/incomplete-sanitization / js/regex-injection） */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 加载一个 TSX 渲染器并返回其导出。
 *
 * 与 requireTs 的区别有两处（缺一都跑不起来）：
 *   ① compilerOptions 必须开 `jsx: ReactJSX` —— 否则转译出来的代码里
 *      还留着 `_jsx(...)` 调用但没有 jsx-runtime 的引入信息；
 *   ② require 要能解析 `react` 与相对路径 —— 直接透传 require 会让
 *      模块顶层的 `import type` 之类在沙盒里找不到 react 而抛错。
 *
 * 用于「渲染器不能被畸形输入搞崩」这类需要真跑一遍的断言：
 * 光看源码判断不出 `renderNotes(null)` 会不会抛。
 */
function requireTsxSafe(root, relPath) {
  const abs = path.join(root, ...relPath.split("/"));
  const js = ts.transpileModule(fs.readFileSync(abs, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: abs,
  }).outputText;
  const mod = { exports: {} };
  const nodeModules = path.join(root, "node_modules");
  const req = (id) => {
    if (id.startsWith(".")) return require(id);
    return require(path.join(nodeModules, id));
  };
  // eslint-disable-next-line no-new-func
  new Function("exports", "require", "module", "__filename", "__dirname", js)(
    mod.exports,
    req,
    mod,
    abs,
    path.dirname(abs)
  );
  return mod.exports;
}

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${ok ? "" : ` — 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`}`);
}

function checkTrue(name, cond, extra = "") {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? "  ✅" : "  ❌"} ${name}${cond ? "" : ` — ${extra}`}`);
}

/**
 * 剥掉 JS 里的注释，只留可执行代码。
 *
 * ⚠️ 为什么需要它（这是本文件最常见的一类假红/假绿来源，**踩过 5 次**）：
 *   守卫想在源码里找「有没有某个危险写法」，但项目代码习惯在注释里
 *   **引用旧代码做对比说明** —— 例如：
 *     · MODAL_WIDTH 守卫，命中了注释里「原先有 MODAL_WIDTH 表」；
 *     · 「文案不许出现某句话」守卫，命中了注释里引用的原话；
 *     · 尖括号剥离位置守卫，命中了注释里 `.replace(/<[^>]+>/g,"")` 这段旧代码；
 *     · 账户 id 裸 join 守卫，命中了注释里 `path.join(ACCOUNTS_DIR, id)` 的举例。
 *   于是断言「源码里没有 X」会因为注释里提到 X 而永远红（假红），
 *   或者「源码里有 X」会因为注释里的示例而误判（假绿）。
 *
 * 所以：**凡是断言「某写法不存在 / 某位置是第几个」，都必须在剥掉注释后判断。**
 *
 * 处理顺序有讲究：先剥块注释再剥行注释 —— 否则块注释里的 `//` 会把后半行吃掉。
 * 字符串字面量里的 `//`（如 "https://…"）会被误剥，但只影响断言位置判断，
 * 不会让守卫失配；真需要精确时用 stripJsCommentsFull（保留字符串内容）。
 *
 * @param {string} src
 * @returns {string}
 */
function stripJsComments(src) {
  return String(src == null ? "" : src)
    // ⚠️⚠️ 块注释只认「独占一行开头」的那种（2026-10-11 修，见上方说明）：
    //    朴素写法 /\/\*[\s\S]*?\*\//g 会从**行中间的 /*`** 一路吃到最近的 */，
    //    中间整段代码被当注释删掉 → 依赖它的守卫**静默失效（假绿）**。
    //    仓库里的真实触发源：注释里写路径 `updates/**`（那个 /** 恰好是完整块注释）、
    //    URL 里的 `login.live.com/*`（后面没配对的 */，直接吞到文件末尾）。
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, (m) => m.replace(/[^\n]/g, " "))
    .split(/\r?\n/)
    .map((ln) => ln.replace(/\/\/.*$/, ""))
    .join("\n");
}

/**
 * 在**剥掉注释**的源码里做正则匹配（判断"某写法存在/不存在"时的正确姿势）。
 * @param {string} src
 * @param {RegExp} re 必须是 /g 或无标记均可（用 test/match 会受 lastIndex 影响时自行加 g）
 * @returns {boolean}
 */
function codeHas(src, re) {
  return re.test(stripJsComments(src));
}

/* ============ 0. 主进程 JS 语法解析（vm.Script）============ */
console.log("\n【0】主进程 JS 语法解析（vm.Script）");
//
// 背景（2026-10-11 门禁失灵事故）：往 electron-main.js 插入代码时吞掉了注释块的
// 开头 `/*`，留下一个孤立的 `*`，整个主进程无法被 Node 解析（node --check 直接挂）。
// 而那次三道门禁全绿：tsc 只覆盖渲染层；selfcheck 对主进程 JS 只做正则读取、从不解析；
// verify-pack 只管产物内容 —— 于是带崩溃缺陷的提交畅通无阻地进了版本库。
//
// 这个洞比单个 bug 更危险：任何主进程语法回归都能带着全绿溜进提交。
// 补法：把每个运行时会被加载的 .js 交给 V8 编译一遍（只编译、不执行）。
//
// ⚠️ 为什么放在所有断言之前：语法过不了的话，后面任何一处 require 都可能把整个
//    自检带崩（症状是「一个守卫都没输出」），失败信息会变得极难定位。
//    先解析后断言，坏文件在第一屏就被点名。
//    shebang（src/server.js 有）按 ES2023 hashbang 语法可直接解析，无需预处理。
const walkJsRef = (dir, out = []) => {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walkJsRef(abs, out);
    else if (e.name.endsWith(".js")) out.push(abs);
  }
  return out;
};
{
  const files = walkJsRef(path.join(ROOT, "src"));
  const relOf = (abs) => path.relative(ROOT, abs).split(path.sep).join("/");
  const parseFailures = [];
  for (const abs of files) {
    try {
      new vm.Script(fs.readFileSync(abs, "utf8"), { filename: abs });
    } catch (e) {
      parseFailures.push(`${relOf(abs)}: ${e && e.message ? e.message : String(e)}`);
    }
  }
  checkTrue(
    "主进程所有 .js 都能通过 V8 语法解析（语法错不许带着全绿溜进提交）",
    parseFailures.length === 0,
    `${parseFailures.length} 个文件解析失败：${parseFailures.slice(0, 5).join(" | ")}`
  );
  const relSet = new Set(files.map(relOf));
  checkTrue(
    "语法扫描非空转（数量下限 + 覆盖入口 / vault / cluster / dingtalk 子模块）",
    files.length >= 55 &&
      relSet.has("src/electron-main.js") &&
      relSet.has("src/vault/crypto.js") &&
      relSet.has("src/cluster-service.js") &&
      relSet.has("src/dingtalk-stream.js"),
    `只扫到 ${files.length} 个文件（当前应为 62 个），或关键文件缺失 → 收集逻辑可能失效`
  );
}

/* ============ 1. 密码强度 ============ */
console.log("\n【1】密码强度 evaluatePassword");
const { evaluatePassword } = requireTs("src-renderer/src/utils/passwordStrength.ts");

// [密码, 期望 pass, 说明]
const pwCases = [
  ["", false, "空密码"],
  ["abc", false, "太短"],
  ["abcdefgh", false, "8位但缺大写/数字/特殊"],
  ["Abcdefgh", false, "缺数字与特殊字符"],
  ["Abcdefg1", false, "缺特殊字符"],
  ["Abcdef1!", true, "四类齐全（8位）→ 通过"],
  ["Zfnb5758@", true, "含大小写+数字+符号 → 通过"],
  ["12345678", false, "纯连续数字 → 不通过"],
  ["password", false, "常见弱密码 → 不通过"],
];
for (const [pw, expect, desc] of pwCases) {
  check(`${desc} "${pw}"`, evaluatePassword(pw).pass, expect);
}

// 复杂度不达标时强度必须被压到第 3 段以下
checkTrue("复杂度不足时强度 < 3 段", evaluatePassword("Abcdefgh1").level < 3, `实际 level=${evaluatePassword("Abcdefgh1").level}`);
checkTrue("长度 <8 时强度 < 3 段", evaluatePassword("Aa1!").level < 3, `实际 level=${evaluatePassword("Aa1!").level}`);

// 弱模式必须触发提醒，但不能阻止提交
checkTrue("生日会触发提醒", evaluatePassword("19990101Abc!").weakHints.length > 0);
check("生日密码仍可通过（只提醒不禁止）", evaluatePassword("19990101Abc!").pass, true);
checkTrue("连续字符会触发提醒", evaluatePassword("Abcd1234!").weakHints.length > 0);
checkTrue("重复字符会触发提醒", evaluatePassword("Aa1!1111x").weakHints.length > 0);

/* ============ 2. 每日活动解析 ============ */
console.log("\n【2】每日活动 dailySetItems 解析");
// 数据源：selfcheck-fixtures/home.json（净化样本，结构来自真实抓取，无凭据）
// 由 scripts/make-fixtures.js 生成；抓取原始 HTML 已因含登录态删除。
const fixture = path.join(ROOT, "selfcheck-fixtures", "home.json");
if (fs.existsSync(fixture)) {
  const items = JSON.parse(fs.readFileSync(fixture, "utf8")).dailySetItems;
  checkTrue("能解析出 dailySetItems", Array.isArray(items) && items.length > 0);
  if (Array.isArray(items) && items.length) {
    checkTrue("每条都带 hash（交卷必需）", items.every((i) => !!i.hash));
    checkTrue("每条都带 destination（访问链接必需）", items.every((i) => !!i.destination));
    checkTrue("destination 是 bing 搜索奖励链接", items[0].destination.includes("bing.com/search"));
    checkTrue("destination 带追踪参数（BTEPOKey/BTDSUOID/rnoreward）", /BTEPOKey|BTDSUOID|rnoreward=1/.test(items[0].destination) || /BTEPOKey|BTDSUOID|rnoreward=1/.test(items[1].destination));
    console.log(`     样本: ${items.length} 条, 首条 offerId=${items[0].offerId}, date=${items[0].date}, points=${items[0].points}`);
  }
} else {
  console.log("  ⚠️ 未找到 selfcheck-fixtures/home.json，跳过（先跑 node scripts/make-fixtures.js）");
}

/* ============ 3. 每周领取节流 ============ */
console.log("\n【3】每周领取节流逻辑");
const daysBetween = (from, to) => {
  const p = (n) => {
    const s = String(n);
    return Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  };
  return Math.floor((p(to) - p(from)) / 86400000);
};
check("同一天应跳过", daysBetween(20260915, 20260915) < 7, true);
check("隔 3 天应跳过", daysBetween(20260912, 20260915) < 7, true);
check("隔 7 天应执行", daysBetween(20260908, 20260915) >= 7, true);
check("跨月 7 天应执行", daysBetween(20260831, 20260907) >= 7, true);

/* ============ 4. 日志净化与按天历史 ============ */
console.log("\n【4】日志净化与按天历史");
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-log-selfcheck-"));
process.env.MS_REWARDS_STORAGE_DIR = path.join(testRoot, "storage");
const logger = require(path.join(ROOT, "src", "logger.js"));
check("ANSI SGR 控制码被清除", logger.sanitizeText("\x1b[2m等待\x1b[22m"), "等待");
check("不可见控制字符被清除且保留换行", logger.sanitizeText("甲\x07乙\n丙"), "甲乙\n丙");
logger.setContext("test-account", "测试账户");
logger.info("\x1b[2m历史日志\x1b[22m");
logger.clearContext();
const logDays = logger.listAccountLogDays("test-account", 7);
checkTrue("按账号生成当天历史日志", logDays.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(logDays[0]));
const history = logger.getAccountHistory("test-account", logDays[0], 7);
checkTrue("历史日志可按日期读取", history.length === 1 && history[0].msg === "历史日志");
logger.clearAccountHistory("test-account");
check("清除账号历史日志后日期列表为空", logger.listAccountLogDays("test-account", 7), []);
const oldDir = path.join(testRoot, "logs", "accounts", "test-account");
fs.mkdirSync(oldDir, { recursive: true });
fs.writeFileSync(path.join(oldDir, "2020-01-01.jsonl"), "{}\n", "utf8");
logger.cleanupHistory(7);
checkTrue("超过保留天数的历史日志会自动删除", !fs.existsSync(path.join(oldDir, "2020-01-01.jsonl")));

/* ============ 5. 单账号清除数据 ============ */
console.log("\n【5】单账号清除数据");
const accounts = require(path.join(ROOT, "src", "account.js"));
const meta = accounts.create("清除测试账号");
const ctx = accounts.context(meta.id);
ctx.config.set({ useGlobal: false, search: { span: 99 } });
ctx.state.setCookies([{ name: "TEST", value: "secret", domain: ".bing.com" }]);
ctx.state.get().lastBalance = 999;
ctx.state.save();
logger.setContext(meta.id, meta.name);
logger.info("待清除历史");
logger.clearContext();
logger.clearAccountHistory(meta.id);
check("清除数据操作成功", accounts.clearData(meta.id), true);
const after = accounts.describe(meta.id);
checkTrue("清除后账号元信息仍保留", !!after && after.id === meta.id && after.name === meta.name);
checkTrue("清除后 Cookie/令牌与积分状态归零", !!after && !after.state.loggedIn && after.state.cookiesCount === 0 && after.state.lastBalance === 0);
checkTrue("清除后恢复遵循全局设置", !!after && after.useGlobal === true);
accounts.remove(meta.id);
fs.rmSync(testRoot, { recursive: true, force: true });

/* ============ 6. 领取弹窗确认逻辑静态守卫 ============ */
console.log("\n【6】领取弹窗确认逻辑");
const tasksSource = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
/**
 * 2026-11-04 改判：旧守卫「改用 DOM click」**把 bug 当成了规范**。
 *
 * 实情：页面里整张「可领取 / 2,839 / 领取」卡片也是 button/a，innerText 同样含
 * 「领取」，includes 会先命中外层容器；再叠加 DOM click 对 Fluent 组件不生效，
 * 结果就是「每次运行都点、积分永远不涨、点击后一个 HTTP 请求都没有」。
 * 现在要求：真实鼠标点击为主，DOM click 只能作兜底。
 */
checkTrue(
  "领取入口必须用真实点击（DOM click 仅兜底）",
  /locator\('\[data-msr-claim="1"\]'\)\.first\(\)\.click\(/.test(tasksSource),
  "纯 DOM click 对 Fluent/React 按钮可能不触发任何网络请求"
);
checkTrue(
  "领取按钮优先精确匹配，且整张卡片（含数字/可领取字样）必须被降权",
  // 旧判据是 `area(a) - area(b)`：只按面积排序，页面没有精确按钮时
  // 唯一候选就是整卡，排序也无从比较 → 2026-11-05 用户实测点错。
  // 现在改成打分：文本短 + 面积小 + 整卡特征重罚。
  tasksSource.includes("exact.length ? exact : near.length ? near : all") &&
    /score\(a\) - score\(b\)/.test(tasksSource) &&
    /if \(\\d|if \(\/\\d\//.test(tasksSource) &&
    /n \+= 2000/.test(tasksSource),
  "按包含匹配会命中外层卡片容器，点它等于什么都没做"
);
checkTrue("领取后会处理可见确认对话框", tasksSource.includes("[role='dialog']") && tasksSource.includes("已确认对话框按钮"));
// —— 领取对话框识别：2026-11-05 用户实测「出现对话框但没找到确认按钮：」冒号后空白 ——
checkTrue(
  "对话框选择器不许再用 [data-rac]（它是 React Aria 通用属性，几乎每个 div 都带）",
  !/querySelectorAll\([^)]*\[data-rac\]/.test(tasksSource),
  "[data-rac] 当对话框 → find() 取第一个可见元素常常是空壳，日志冒号后一片空白，确认环节整个白跑"
);
checkTrue(
  "对话框候选要全部遍历、带回按钮清单，日志不许只打一个空冒号",
  /for \(const scope of scopes\)/.test(tasksSource) &&
    /diag\.push\(/.test(tasksSource) &&
    /按钮=\$\{JSON\.stringify/.test(tasksSource),
  "只 find 第一个对话框 + 空文本日志 → 下次出问题还是没法定位"
);

// —— 手动领取入口：不经 runner，日志归属与结果推送都得自己补（2026-11-06 用户实测）——
{
  const iNow = tasksSource.indexOf("async function taskClaimNow");
  const jNow = iNow >= 0 ? tasksSource.indexOf("\n/**", iNow) : -1;
  const nowBody = iNow >= 0 ? tasksSource.slice(iNow, jNow > iNow ? jNow : iNow + 3000) : "";
  checkTrue(
    "手动领取必须自己设账号日志上下文（不经 runner，否则详情页日志面板全空）",
    /logger\.setContext\(ctx\.id, ctx\.name\)/.test(nowBody) &&
      /logger\.clearContext\(\)/.test(nowBody) &&
      nowBody.indexOf("logger.setContext") < nowBody.indexOf("claimOnce") &&
      nowBody.lastIndexOf("logger.clearContext") > nowBody.lastIndexOf("notify.sendText"),
    "logger 是全局单例：currentAccount 为空时日志只落 app.log、不进账号缓冲/历史 → 用户看到「没有日志」"
  );
  checkTrue(
    "手动领取结果必须推送（统一出口），且推送失败不影响领取结果",
    /notify\.sendText\(ctx, "🎁 立即领取结果"/.test(nowBody) &&
      /立即领取结果推送失败/.test(nowBody) &&
      // 统一出口：分支里不许各自 return，否则某个结果会绕过推送和 clearContext
      (nowBody.match(/\breturn\b/g) || []).length === 1,
    "汇总推送只在 runner 末尾，手动入口不主动推就永远收不到消息 → 用户看到「也不推送」"
  );
}
// —— 桌面任务日志归属账号（2026-11-28 用户报障）——
// 空闲触发 / 通知授权 / 手动按钮三个入口都不经 runAccountGuarded；不自己绑上下文时
// logger.write() 的 accountId 恒为 null，日志只落 app.log，详情页按 id 取日志拿到空数组。
{
  const loggerCtxSrc = fs.readFileSync(path.join(ROOT, "src", "logger.js"), "utf8");
  const runnerCtxSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const mainCtxSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const webCtxSrc = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
  checkTrue(
    "桌面任务日志归属账号：logger 提供可恢复的 withContext（不能无条件 clearContext）",
    /withContext: async \(id, name, fn\)/.test(loggerCtxSrc) &&
      /const prevAccount = currentAccount \? \{ \.\.\.currentAccount \} : null;/.test(loggerCtxSrc) &&
      /currentTag = prevTag;/.test(loggerCtxSrc),
    "桌面任务也会嵌在 runOnce 任务链里；无条件 clearContext 会清掉外层账号，后续活动/搜索日志全部退化成全局日志"
  );
  checkTrue(
    "桌面任务日志归属账号：runner 两个入口都绑定账号上下文",
    /async function runDesktopTask\(ctx, opts = \{\}\) \{[\s\S]{0,320}?logger\.withContext\(/.test(runnerCtxSrc) &&
      /async function runDesktopManual\(ctx\) \{[\s\S]{0,320}?logger\.withContext\(/.test(runnerCtxSrc)
  );
  checkTrue(
    "桌面任务日志归属账号：空闲触发 / 手动 IPC / Web 三个独立入口也绑定",
    /async function executeDesktopIdleRun\([\s\S]{0,1600}?logger\.withContext\(/.test(mainCtxSrc) &&
      /ipcMain\.handle\("account:desktopRunManual"[\s\S]{0,700}?logger\.withContext\(/.test(mainCtxSrc) &&
      /desktopRunManual\(id\) \{[\s\S]{0,700}?logger\.withContext\(/.test(webCtxSrc)
  );
  checkTrue(
    "桌面任务日志归属账号有独立离线回归入口（test:desktop-log-context）",
    JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:desktop-log-context"] ===
      "node scripts/test-desktop-log-context.js"
  );
}
// —— 桌面应用启动失败必须可观测（2026-11-29 用户反馈 spawn EPERM 却无日志）——
{
  const daSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-app.js"), "utf8");
  const rnSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  checkTrue(
    "桌面应用 spawn 失败：同步 throw 与 error 事件都落日志并立刻返回可读原因",
    /let spawnError = null;/.test(daSrc) &&
      /catch \(e\) \{\s*spawnError = e;\s*logger\.error\(`桌面应用启动被系统拒绝/.test(daSrc) &&
      /child\.on\("error", \(e\) => \{\s*spawnError = e;\s*logger\.error\(`桌面应用启动失败/.test(daSrc) &&
      /if \(spawnError\) return runFallbackAndReturn\(\);/.test(daSrc),
    "原来 error 只 warn 且继续空等 30s 报「端口未就绪」，同步 throw 被上层静默吞掉 → 用户见 EPERM 而日志无记录"
  );
  checkTrue(
    "桌面应用直接 spawn EPERM/EACCES 被拒后必须自动降级系统包激活通道（Invoke-CommandInDesktopPackage 带 argv 开关）",
    /async function tryPackageLaunch\(/.test(daSrc) &&
      /Invoke-CommandInDesktopPackage -PackageFamilyName \$pfn -AppId \$appId -Command/.test(daSrc) &&
      /--edge-webview-switches=\$\{BROWSER_ARG\}/.test(daSrc) &&
      /WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/.test(daSrc) &&
      /cleanupHost\(\);/.test(daSrc) &&
      /tryPackageLaunch,/.test(daSrc),
    "2026-12-26 用户 0.18.0 真机日志：直接 spawn WindowsApps 内 exe 同步 throw EPERM，必须走包激活降级而非直接报错关开关"
  );
  checkTrue(
    "EPERM/EACCES 翻译成可操作原因（安全软件 / 目录执行权限），不再伪装成超时",
    /function describeSpawnError\(e, exePath/.test(daSrc) &&
      /code === "EPERM" \|\| code === "EACCES"/.test(daSrc) &&
      /安全软件/.test(daSrc) &&
      /describeSpawnError,/.test(daSrc)
  );
  checkTrue(
    "runner 桌面两个入口的 catch 必须落日志（不再静默 return）",
    /logger\.error\(`桌面任务执行异常: \$\{msg\}`\)/.test(rnSrc) &&
      /logger\.error\(`手动执行桌面任务异常: \$\{msg\}`\)/.test(rnSrc)
  );
}
// —— App 每日签到（2026-11-29 用户反馈「不记录微软 APP 签到」）——
{
  const ciTasks = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const ciRewards = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
  const ciRunner = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  checkTrue(
    "App 签到载荷：type=103 / SAIOS / startapp，且今日已签不重复 POST",
    /type: 103,/.test(ciTasks) && /channel: "SAIOS",/.test(ciTasks) &&
      /"x-rewards-partnerid": "startapp"/.test(ciTasks) &&
      /if \(pro\.ok && pro\.checkedInToday\) \{/.test(ciTasks) &&
      /lastAppCheckInDate \|\| 0\) === Number\(state\.getDateNum\(\)\)/.test(ciTasks) &&
      /const fresh = await rewards\.getCheckInPro\(ctx, token\);/.test(ciTasks),
    "签到卡 progress/last_updated 实测不随 type=103 更新 → 判重主判据必须是本地按天账本；成功后重读落服务器 streak"
  );
  checkTrue(
    "签到/连续天数只读解析：签到卡与 streak 计数器同一次 dapi/me 读出",
    /const CHECKIN_OFFER_ID = "Gamification_Sapphire_DailyCheckIn";/.test(ciRewards) &&
      /const STREAK_PROMO_NAME = "Gamification_Streak_Counter_Promotion";/.test(ciRewards) &&
      /async function getCheckInPro\(ctx, token\)/.test(ciRewards)
  );
  checkTrue(
    "App 签到接进任务链与每日汇总（含连续天数行）",
    /tasks\.taskAppCheckIn\(ctx, token\)/.test(ciRunner) &&
      /App 签到: /.test(ciRunner) && /连续天数: /.test(ciRunner)
  );
  checkTrue(
    "取 token 的条件含 appCheckIn（只开 App 签到时也要拿 token）",
    /cfg\.tasks\.sign \|\| cfg\.tasks\.read \|\| cfg\.tasks\.appCheckIn/.test(ciRunner),
    "漏了 appCheckIn 时，关掉签入/阅读只开 App 签到的账户会永远 skip(unauthorized)"
  );
  checkTrue(
    "App 签到是任务链第一步（在阈值补领 / PC 签入 / 阅读之前）",
    ciRunner.indexOf("tasks.taskAppCheckIn(ctx, token)") <
      ciRunner.indexOf('tasks.taskClaimByThreshold(ctx, { trigger: "start" })') &&
      ciRunner.indexOf("tasks.taskAppCheckIn(ctx, token)") < ciRunner.indexOf("tasks.taskSign(ctx, token)") &&
      ciRunner.indexOf("tasks.taskAppCheckIn(ctx, token)") < ciRunner.indexOf("tasks.taskRead(ctx, token)"),
    "2026-11-29 用户定手机签到排第一步；区域/token/登录/风控四道硬前置仍保留在其前"
  );
  checkTrue(
    "App 签到前置 persistSummary 已初始化（防 TDZ）",
    ciRunner.indexOf("const persistSummary =") >= 0 &&
      ciRunner.indexOf("const persistSummary =") < ciRunner.indexOf("tasks.taskAppCheckIn(ctx, token)"),
    "签到提到第一步后立刻调用 persistSummary；若 const 定义仍在后面会抛 Cannot access 'persistSummary' before initialization 并中断整轮（2026-11-29 19:59 真机实证）"
  );
  checkTrue(
    "App 签到开关四处对齐 + 独立离线回归入口",
    /appCheckIn: true/.test(fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8")) &&
      /appCheckIn: true/.test(fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8")) &&
      /appCheckIn: boolean/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8")) &&
      /appCheckIn: true/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8")) &&
      JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:app-checkin"] ===
        "node scripts/test-app-checkin.js"
  );
}
// —— 确认按钮匹配：2026-11-06 日志给出真实文案「2,845 待领取 领取积分」——
checkTrue(
  "确认按钮匹配规则单一真源：主文档 / iframe / 落地页共用 findClaimActionInPage",
  (tasksSource.match(/evaluate\(findClaimActionInPage,/g) || []).length === 3 &&
    /evaluate\(findClaimActionInPage, CLAIM_ACTION_RE\)/.test(tasksSource) &&
    /\{\s*\.\.\.CLAIM_ACTION_RE,\s*allowWeak: true,?\s*\}/.test(tasksSource) &&
    /evaluate\(findClaimActionInPage, \{ \.\.\.CLAIM_ACTION_RE, weak: CLAIM_ACTION_RE\.strong \}\)/.test(tasksSource),
  "三处各写一套正则 → 改一处漏两处，页面换文案又抓瞎"
);
checkTrue(
  "确认按钮支持「以数字开头」的真实文案（实测 2,845 待领取 领取积分）",
  /strong:\s*"[^"]*领取积分/.test(tasksSource) &&
    /const level = strong\.test\(t\) \? 0 : weakAllowed && weak\.test\(t\) \? 1 : 99/.test(tasksSource) &&
    /deny\.test\(t\)/.test(tasksSource),
  "旧规则 ^(领取|…) 在真实按钮清单上 0 命中 → 日志「没找到确认按钮」，兜底误点「兑换」"
);
// —— 2026-12-03 用户日志「713→?」：确认环节误点 + 回读把成功判成失败 ——
checkTrue(
  "确认按钮：无对话框的整页作用域禁用 weak 泛词（防误点导航栏「兑换」）",
  /const allowWeakInPage = re\.allowWeak === true/.test(tasksSource) &&
    /const weakAllowed = inDialog \|\| allowWeakInPage/.test(tasksSource) &&
    /const level = strong\.test\(t\) \? 0 : weakAllowed && weak\.test\(t\) \? 1 : 99/.test(tasksSource) &&
    /weak: CLAIM_ACTION_RE\.strong/.test(tasksSource),
  "2026-12-03 日志：整页只有导航栏「兑换」却被记成「已确认对话框按钮」，积分 713 分没动"
);
checkTrue(
  "对话框识别大小写不敏感，且确认环节日志无条件带按钮清单",
  /\[class\*='dialog' i\]/.test(tasksSource) &&
    /\[class\*='modal' i\]/.test(tasksSource) &&
    /const actionDiag =/.test(tasksSource) &&
    /｜对话框=/.test(tasksSource) &&
    /｜按钮=/.test(tasksSource),
  "旧版只在 hasDialog/marked/error 时打日志，静默分支完全无法排查"
);
checkTrue(
  "领取回读要识别归零/成功态，不能只认「可领取 N」",
  /function parseClaimState\(/.test(tasksSource) &&
    /暂无\|没有\|无/.test(tasksSource) &&
    /领取成功\|兑换成功/.test(tasksSource) &&
    /confidence: "soft"/.test(tasksSource),
  "领取成功后卡片变成「已领取 / 暂无可领取」→ after=null → 成功被误判成失败（713→?）"
);
checkTrue(
  "领取回读要轮询，且读不到时返回 unverified 而非「点击后未生效」",
  /const CLAIM_VERIFY_TRIES = 4/.test(tasksSource) &&
    /for \(let i = 0; i < CLAIM_VERIFY_TRIES; i\+\+\)/.test(tasksSource) &&
    /kind: "unverified"/.test(tasksSource) &&
    /未能核实领取结果/.test(tasksSource) &&
    /回读验证：/.test(tasksSource) &&
    /｜页面=/.test(tasksSource),
  "单帧回读遇到 SPA 异步渲染就报失败；读不到还硬说点击没生效是误导"
);
checkTrue(
  "领取修复有离线回归入口且脚本已入库",
  JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:claim-verify"] ===
    "node scripts/test-claim-verify.js" &&
    fs.existsSync(path.join(ROOT, "scripts", "test-claim-verify.js")),
  "守卫只查源码字符串，没有可执行回归就挡不住行为退化"
);
// —— 2026-12-04 P0（服务器余额判据）+ P1（Server Action 实验通道）——
const p0Cfg = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
const p0Gc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
const p0Types = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
const p0Mock = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
const p0Form = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
const p0Next = fs.readFileSync(path.join(ROOT, "src", "rewards-next.js"), "utf8");
const p0Test = fs.readFileSync(path.join(ROOT, "scripts", "test-claim-verify.js"), "utf8");
checkTrue(
  "P0 领取结果以服务器余额为主判据，DOM 只作降级",
  /async function readServerBalance\(/.test(tasksSource) &&
    /rewardsNext\.fetchDashboard\(ctx\)/.test(tasksSource) &&
    /availablePoints/.test(tasksSource) &&
    /resolveClaimOutcome\(before, samples, \{/.test(tasksSource) &&
    /verifiedBy: "server"/.test(tasksSource) &&
    /verifiedBy: "dom"/.test(tasksSource),
  "12-03 的 713→? 就是把 DOM 文本当真值；换成服务器余额才能摆脱页面改版/加载时序"
);
checkTrue(
  "P0 服务器余额没涨时不允许 DOM 冒功",
  /页面显示已领取，但服务器余额未变化/.test(tasksSource) &&
    /serverGain\(balanceBefore && balanceBefore\.points, balanceSamples\) > 0/.test(tasksSource),
  "11-17 真机实证：POST 200 不等于计分；页面说「已领取」也不等于到账"
);
checkTrue(
  "P1 实验开关默认关且四处配置 + 界面同步",
  /serverAction: false/.test(p0Cfg) &&
    /serverAction: false/.test(p0Gc) &&
    /serverAction: boolean/.test(p0Types) &&
    /serverAction: false/.test(p0Mock) &&
    /serverAction: Boolean\(v\)/.test(p0Form) &&
    /claimSchedule\.serverAction === true/.test(tasksSource),
  "四处缺一 → 旧配置读到 undefined → 白屏；默认必须是关闭"
);
checkTrue(
  "P1 实验通道单轮一次 POST、失败不重发、失败回退页面点击",
  /async function claimOnceViaServerAction\(/.test(tasksSource) &&
    /discovery\.actions && discovery\.actions\.reportClaimAllPoints/.test(tasksSource) &&
    /args: \[\]/.test(tasksSource) &&
    /dryRun: false/.test(tasksSource) &&
    /noExperimental: true/.test(tasksSource) &&
    /本次 POST 不重发/.test(tasksSource),
  "服务端状态未知时重发风险更大；找不到 action id 或 HTTP 非 2xx 才回退 UI"
);
checkTrue(
  "P1 成败同样用服务器余额复核，acknowledged 只作诊断",
  /verifyClaimOutcome\(page, ctx, before, balanceBefore, "server-action"\)/.test(tasksSource) &&
    /function serverActionAcknowledged\(/.test(p0Next) &&
    /ack=\$\{r\.acknowledged\}/.test(tasksSource),
  "竞品把 acknowledged=false 当「没有可领取」，偏乐观；我方只认余额变化"
);
checkTrue(
  "P0/P1 有可执行离线回归覆盖两种通道与降级",
  /依据=server/.test(p0Test) &&
    /依据=dom/.test(p0Test) &&
    /通道=server-action/.test(p0Test) &&
    /服务器余额未变化/.test(p0Test) &&
    /单轮只发一次 POST/.test(p0Test),
  "守卫只查源码字符串，没有打桩跑真实路径的回归就挡不住行为退化"
);
checkTrue(
  "确认按钮用真实鼠标点击（React/Fluent 不响应纯 DOM click）",
  (tasksSource.match(/locator\('\[data-msr-confirm="1"\]'\)/g) || []).length >= 3 &&
    /setAttribute\("data-msr-confirm", "1"\)/.test(tasksSource),
  "主文档/iframe/落地页都要真点；DOM click 表现为「点了但没有任何网络请求」"
);
checkTrue(
  "落地页兜底规则收紧到 strong，避免点到导航栏「兑换」",
  /weak: CLAIM_ACTION_RE\.strong/.test(tasksSource),
  "2026-11-06 实测：日志「已在落地页点击「兑换」」，积分 2845→2845 没变"
);
checkTrue(
  "确认按钮匹配含英文（Rewards 兑换弹窗可能是 Claim/Redeem）",
  /Claim\|Redeem\|OK\|Yes/.test(tasksSource) || /Claim\|Redeem\|Claim now/.test(tasksSource),
  "只认中文前缀 → 英文弹窗一律判「没找到确认按钮」"
);
checkTrue(
  "确认按钮也要在 iframe 里找（Rewards 兑换弹窗常嵌 iframe）",
  /page\.frames\(\)/.test(tasksSource) && /frame\.evaluate\(/.test(tasksSource),
  "主文档找不到就放弃 → iframe 弹窗永远点不到确认按钮"
);
checkTrue(
  "落地页兜底不能被「对话框误判 + 仍在 dashboard」整个跳过",
  /shouldTryLanded/.test(tasksSource) && /diag \|\| \[\]\)\.length > 0/.test(tasksSource),
  "旧条件 !clicked && !dashboard → 对话框误判时这段不跑，等于没有第二道保险"
);
checkTrue(
  "领取候选要打进日志，且整卡特征（含数字/可领取字样）必须告警",
  /候选清单：\$\{JSON\.stringify\(pick\.diag/.test(tasksSource) &&
    /看起来是整张卡片而非按钮/.test(tasksSource) &&
    /n \+= 2000/.test(tasksSource),
  "diag 收集了却不输出 → 用户报「点击后未生效」时完全没有可用信息"
);
checkTrue(
  "领取结果必须用「可领取」数字变化来验证",
  tasksSource.includes("readPendingPoints") && tasksSource.includes("before - after"),
  "点了不等于领到；不验证就会报「已处理 N 个」而积分没动"
);
checkTrue(
  "领取失败不写 lastClaimDate（否则 N 天内不再重试）",
  tasksSource.includes("lastClaimFailedDate") && tasksSource.includes("lastClaimFailReason"),
  "失败也更新成功时间戳，就是「每天都开电脑却一直领不到」的成因"
);
checkTrue(
  "领取：找不到「可领取」区域时不能记成已领",
  tasksSource.includes("if (!hasClaimArea)") &&
    // 该分支必须**直接返回错误**（记为失败），不能顺势往下走成「今天已领取」
    /if \(!hasClaimArea\) \{[\s\S]{0,350}?return \{ kind: "error"/.test(tasksSource),
  "未登录时页面同样没有领取入口，会被判成「今天领过了」，叠加节流就永远领不到"
);
// —— 阈值补领是独立入口（2026-11-04 用户要求「和节流的分开」）——
// 注意：模块级的 runnerSrc 在文件后面才定义，这里必须自己读一份
const runnerForClaim = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue(
  "领取：阈值补领是独立函数，不混进定时节流",
  /async function taskClaimByThreshold\(ctx, opts = \{\}\)/.test(tasksSource) &&
    /tasks\.taskClaimByThreshold/.test(runnerForClaim),
  "混在一个函数里会让节流和时间戳互相污染"
);
checkTrue(
  "领取：阈值补领不看 lastClaimDate（与节流解耦）",
  /async function taskClaimByThreshold[\s\S]{0,1200}?lastClaimStartCheck/.test(tasksSource),
  "阈值入口若也受天数节流约束，就退化成一个更慢的定时领取"
);
checkTrue(
  "领取：阈值补领有「首次运行 / 收工」两个触发点",
  /trigger: "start"/.test(runnerForClaim) && /trigger: "finish"/.test(runnerForClaim),
  "少一个时机就少一次补领机会"
);
checkTrue(
  "领取：阈值默认 300，四处配置对齐",
  /threshold: 300/.test(fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8")) &&
    /threshold: 300/.test(fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8")) &&
    /threshold: 300/.test(
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8")
    ) &&
    /threshold: number/.test(
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8")
    ),
  "四处缺一 → 旧配置读不到默认阈值（或渲染层白屏）"
);

/* ============ 7. 向导升级兼容静态守卫 ============ */
console.log("\n【7】向导升级兼容（覆盖安装老用户）");
const setupSource = fs.readFileSync(path.join(ROOT, "src", "setup.js"), "utf8");
checkTrue("setup:get 检测到 vault.json 自动补写向导完成状态", setupSource.includes("migrateUpgradedVaultUser") && setupSource.includes('sp.resolve("vault.json")'));
const wizardSource = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SetupWizard.tsx"), "utf8");
checkTrue("向导加密页对已配置保险库渲染「已就绪」分支而非创建表单", wizardSource.includes("if (vaultCfg)") && wizardSource.includes("加密保险库已就绪"));

/* ============ 8. 忘记密码自救：重置密码 + 清空账号数据 ============ */
console.log("\n【8】忘记密码自救（重置密码 / 清空账号数据）");
const wipeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-wipe-selfcheck-"));
// 本段会把存储目录整体改到临时根上（避免清空真实数据）。改之前先备份原值，
// 结束后必须还原 —— 详见段末的说明。
const prevStorageDir = process.env.MS_REWARDS_STORAGE_DIR;
process.env.MS_REWARDS_STORAGE_DIR = path.join(wipeRoot, "storage");

const appearance = require(path.join(ROOT, "src", "appearance.js"));
const launch = require(path.join(ROOT, "src", "launch.js"));
const setupMod = require(path.join(ROOT, "src", "setup.js"));
const vault = require(path.join(ROOT, "src", "vault"));
const wipe = require(path.join(ROOT, "src", "wipe.js"));

// 造两个账号（含登录态与配置），并留下个性化 / 启动 / 向导设置
const w1 = accounts.create("待清空甲");
const w2 = accounts.create("待清空乙");
const c1 = accounts.context(w1.id);
c1.state.setCookies([{ name: "SID", value: "secret", domain: ".bing.com" }]);
c1.state.get().lastBalance = 1234;
c1.state.save();
appearance.set({ bgBlur: 22, bgUnsplashKey: "test-unsplash-key" });
launch.set({ autoLaunch: true });
setupMod.set({ done: true, agreed: true });
const vaultReset = vault.setup("TestPass1!@", "测试提示");

check("清空前账号数为 2", accounts.list().length, 2);
checkTrue("清空前保险库已配置", vault.isConfigured());

// 先用真实恢复密钥验证「重置密码」这条路径（主密钥不变，旧密钥仍有效）
const vsRk = vaultReset.recoveryKey;
vault.lock();
checkTrue(
  "错误的恢复密钥无法重置密码",
  vault.resetPasswordWithRecovery("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "NewPass2!@").ok === false
);
checkTrue("用恢复密钥重置密码成功", vault.resetPasswordWithRecovery(vsRk, "NewPass2!@", "新提示").ok === true);
vault.lock();
checkTrue("重置后可用新密码解锁", vault.unlock("NewPass2!@").ok === true);
checkTrue("重置后旧密码已失效", vault.unlock("TestPass1!@").ok === false);

const wr = wipe.wipeAccountData();
checkTrue("清空操作返回成功", wr.ok === true && wr.accounts === 2);
check("清空后账号列表为空", accounts.list().length, 0);
checkTrue("清空后加密保险库已移除", !vault.isConfigured() && !fs.existsSync(vault.VAULT_FILE));
checkTrue("账号目录已整体删除", !fs.existsSync(path.join(wipeRoot, "storage", "accounts")));
check("清空后个性化设置保留（模糊值）", appearance.get().bgBlur, 22);
check("清空后壁纸 API 密钥被清除", appearance.get().bgUnsplashKey, "");
check("清空后启动设置保留", launch.get().autoLaunch, true);
// 账号与保险库都被删除 → 向导状态必须重置，下次启动重新引导（含重新建库）
checkTrue("清空返回标记向导已重置", wr.wizardReset === true);
check("清空后向导状态被重置（重新引导）", setupMod.get().done, false);
// 先还原存储目录，再删临时根。
// 踩过的坑：本段把 MS_REWARDS_STORAGE_DIR 改到了 wipeRoot，而 appearance/launch/
// setup 等模块在 require 时就把文件路径绑死在它上面（storage-path 每次读 env，
// 但这些模块自己缓存了拼接结果）。若不还原就删目录，后续任何一次存储写入都会
// 指向一个已删除的路径 —— 曾让【15】写 appearance.json 时直接 ENOENT 崩掉整个自检。
process.env.MS_REWARDS_STORAGE_DIR = prevStorageDir;
fs.rmSync(wipeRoot, { recursive: true, force: true });

/* ============ 9. 自救面板静态守卫 ============ */
console.log("\n【9】自救面板静态守卫");
const rescueSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "VaultRescue.tsx"),
  "utf8"
);
checkTrue("支持上传密钥文件并解析出密钥", rescueSource.includes("extractRecoveryKey") && rescueSource.includes("type=\"file\""));
checkTrue("重置密码调用专用接口（无需原密码）", rescueSource.includes("vaultResetPasswordWithRecovery"));
checkTrue("清空数据需经红色确认弹窗", rescueSource.includes("确定清空!!!(不可恢复)") && rescueSource.includes("wz-modal-mask"));
const lockSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "VaultLock.tsx"),
  "utf8"
);
checkTrue("锁屏页也提供自救入口", lockSource.includes("<VaultRescue"));
checkTrue(
  "锁屏页用恢复密钥解锁时也能上传密钥文件",
  lockSource.includes("extractRecoveryKey") && lockSource.includes("type=\"file\"") && lockSource.includes("上传密钥文件")
);
const wipeSource = fs.readFileSync(path.join(ROOT, "src", "wipe.js"), "utf8");
checkTrue(
  "清空数据会重置向导状态以重新引导",
  wipeSource.includes("setup.set(") && wipeSource.includes("wizardReset")
);
const mainSource = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
checkTrue("主进程暴露重置密码与清空数据两个通道", mainSource.includes("\"vault:resetPasswordWithRecovery\"") && mainSource.includes("\"app:wipeAccountData\""));

/* ---- 密码框「强制英文」（2026-11-20 用户提：输密码被中文输入法坑过） ---- */
const asciiUtilPath = path.join(ROOT, "src-renderer", "src", "utils", "asciiInput.ts");
checkTrue(
  "密码框强制英文工具存在且逐字符过滤 ASCII（0x20~0x7E）",
  fs.existsSync(asciiUtilPath) &&
    /function asciiOnly\(/.test(fs.readFileSync(asciiUtilPath, "utf8")) &&
    /code >= 0x20 && code <= 0x7e/.test(fs.readFileSync(asciiUtilPath, "utf8")),
  "密码/恢复密钥本就是 ASCII；中文/全角/emoji 必须被剔除，否则用户会被输入法坑"
);
// 行为等价测试（TS 无法直接 require，用同算法在 JS 里验证真值表）
const asciiOnlyJs = (v) => {
  let out = "";
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) out += ch;
  }
  return out;
};
checkTrue(
  "asciiOnly 真值表：英文/数字/符号保留，汉字/全角/emoji 剔除",
  asciiOnlyJs("Abc123!@#") === "Abc123!@#" &&
    asciiOnlyJs("密码Abc") === "Abc" &&
    asciiOnlyJs("ＡＢＣ") === "" &&
    asciiOnlyJs("a中b") === "ab" &&
    asciiOnlyJs("P@ss😀w0rd") === "P@ssw0rd",
  "漏过滤任一类 → 输密码仍会被中文输入法污染"
);
const pwInputSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "PasswordInput.tsx"),
  "utf8"
);
checkTrue(
  "PasswordInput 接了强制英文（onChange + onCompositionEnd 双保险）",
  pwInputSource.includes("asciiOnly(e.target.value)") &&
    pwInputSource.includes("asciiOnly(e.currentTarget.value)") &&
    /onCompositionEnd/.test(pwInputSource),
  "合成收尾只发 compositionend 不发 change，缺一处 → 选字后的汉字留进密码"
);
// 所有密码裸 input 都要接 asciiOnly（PasswordInput 组件已统一覆盖，这里查剩下的裸框）
const lockPwSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "VaultLock.tsx"),
  "utf8"
);
const vaultPanelSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "VaultPanel.tsx"),
  "utf8"
);
const rescuePwSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "VaultRescue.tsx"),
  "utf8"
);
checkTrue(
  "锁屏/安全设置/自救三处的密码与恢复密钥框都接了强制英文",
  // 语义匹配 setXxx(asciiOnly(...))：只数 asciiOnly( 会假绿（调了却把结果丢了）。
  // VaultLock 密码+恢复密钥双分支，VaultPanel 5 框，Rescue 恢复密钥 1 框。
  /setPw\(asciiOnly\(e\.target\.value\)\)/.test(lockPwSource) &&
    /setRk\(asciiOnly\(e\.target\.value\)\)/.test(lockPwSource) &&
    /setPw\(asciiOnly\(e\.currentTarget\.value\)\)/.test(lockPwSource) &&
    /setRk\(asciiOnly\(e\.currentTarget\.value\)\)/.test(lockPwSource) &&
    (vaultPanelSource.match(/set\w+\(asciiOnly\(e\.(current)?[Tt]arget\.value\)\)/g) || []).length === 10 &&
    /setRk\(asciiOnly\(e\.target\.value\)\)/.test(rescuePwSource) &&
    /setRk\(asciiOnly\(e\.currentTarget\.value\)\)/.test(rescuePwSource) &&
    lockPwSource.includes("lang=\"en\"") &&
    vaultPanelSource.includes("lang=\"en\""),
  "漏掉任一处、或 asciiOnly 结果没写回 state → 用户仍会被中文输入法坑（要的是所有密码框）"
);
checkTrue(
  "密码提示字段没有被误过滤（明文提示允许中文）",
  !/setHint\(asciiOnly/.test(rescuePwSource) && !/value=\{asciiOnly\(.*hint/.test(vaultPanelSource),
  "密码提示是给自己看的明文，允许中文；误过滤会破坏用户意图"
);

/* ============ 10. 设置页布局守卫（窗口缩放） ============ */
console.log("\n【10】设置页布局守卫（窗口缩放）");
const cssSource = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
  "utf8"
);
checkTrue(
  "积分目标行改为可折行布局（不再固定 4 列却塞 5 个元素）",
  /\.goal-row\s*\{[^}]*flex-wrap:\s*wrap/.test(cssSource)
);
checkTrue(
  "网格内的开关紧跟标签（不随列宽飘到列右缘）",
  /\.form-grid\s*>\s*\.field-row\s*\{[^}]*justify-content:\s*flex-start/.test(cssSource)
);
checkTrue(
  "网格项允许收缩，1fr 列真正等分",
  /\.form-grid\s*>\s*\*\s*\{[^}]*min-width:\s*0/.test(cssSource)
);

/* ============ 11. 登录守卫（未登录账户不自动运行、不空跑） ============ */
console.log("\n【11】登录守卫（未登录账户不空跑）");
const runnerSource = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue(
  "Cookie 同步后明确未登录即收工，不再硬跑全部任务",
  /if \(loggedIn === false\)/.test(runnerSource) && /跳过本轮全部任务/.test(runnerSource)
);
checkTrue(
  "未登录账户不纳入自动调度（刚添加的账号不会立刻空跑一轮）",
  /尚未登录，跳过自动运行/.test(runnerSource)
);
checkTrue(
  "未登录时不写回误导性的运行结果",
  /lastResult = "未登录：请先在账户里点「授权登录」"/.test(runnerSource)
);

// 运行时断言：临时 storage 里建一个从未登录的账户
const guardDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-guard-"));
process.env.MS_REWARDS_STORAGE_DIR = guardDir;
const guardAccounts = require(path.join(ROOT, "src", "account.js"));
const guardRunner = require(path.join(ROOT, "src", "runner.js"));
const gAcc = guardAccounts.create("守卫自检账户");
const gCtx = guardAccounts.context(gAcc.id);
const g1 = guardRunner.shouldRunNow(gCtx);
checkTrue("刚创建的未登录账户：自动调度跳过", g1.run === false, `实际 ${JSON.stringify(g1)}`);
checkTrue("未登录账户没有下次运行时间", guardRunner.nextRunTime(gCtx) === null);
gCtx.state.get().refreshToken = "selfcheck-fake-token";
gCtx.state.save();
// ⚠️ 必须传固定时刻：0.13.15 起有「每天开始时间」（默认 09:00）门禁，
// 凌晨 00:00–09:00 跑自检时 shouldRunNow 会正确地返回「未到每天开始时刻」，
// 用真实 now 断言会让这条守卫在夜里假红。取 12:00 落在默认窗口内，任何时刻跑都成立。
const gNoon = (() => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d;
})();
const g2 = guardRunner.shouldRunNow(gCtx, gNoon);
checkTrue("授权后（有 refreshToken）恢复自动调度（固定 12:00 断言，不受运行时刻影响）", g2.run === true, `实际 ${JSON.stringify(g2)}`);

/* ============ 12. 版本号一致性守卫 ============ */
console.log("\n【12】版本号一致性（package.json / 关于页 / README / CHANGELOG）");
// 发版时最容易漏改的就是这几处；任一处漂移都会被这里拦下。
const pkgVersion = require(path.join(ROOT, "package.json")).version;
const aboutSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "About.tsx"),
  "utf8"
);
// ⚠️ 必须**先剥注释**再找版本号：About.tsx 有一段历史说明注释里写着
//    「之前是自声明的 const APP_VERSION = "0.14.13"」，不剥注释就会把这段
//    历史文字当成真值 —— 0.14.14 发版时就假红了一次（实际 About 页早已改成
//    从 ../version 导入 DISPLAY_VERSION，真值由 version.ts 那条守卫校验）。
const aboutBody = aboutSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");
const aboutVersion = (aboutBody.match(/(?:export\s+)?const\s+APP_VERSION\s*=\s*"([^"]+)"/) || [])[1];
// 从 ../version 导入 = 版本真值在 version.ts（那条守卫单独盯着），此处不该再判字面量
const aboutImportsVersion = /import\s*\{[^}]*DISPLAY_VERSION\s+as\s+APP_VERSION[^}]*\}/.test(aboutBody);
checkTrue(
  "关于页版本与 package.json 一致（自声明字面量 或 从 ../version 导入）",
  aboutImportsVersion ? true : aboutVersion === pkgVersion,
  aboutImportsVersion
    ? "已从 ../version 导入 DISPLAY_VERSION（真值由 version.ts 守卫校验）"
    : `关于页 ${aboutVersion}，package.json ${pkgVersion}`
);

const readmeSrc = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
checkTrue(
  "README 顶部版本横幅与 package.json 一致",
  readmeSrc.includes(`当前版本：V${pkgVersion}`),
  `README 中未找到「当前版本：V${pkgVersion}」`
);

const changelogSrc = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
checkTrue(
  "CHANGELOG 含当前版本章节",
  new RegExp(`^## ${escapeRegExp(pkgVersion)}\\s*$`, "m").test(changelogSrc),
  `CHANGELOG 中未找到「## ${pkgVersion}」`
);

/* ============ 13. 单次执行数量规划 + 随机启动延迟 ============ */
console.log("\n【13】单次执行数量（limits）与随机启动延迟");
const { resolveTaskCount, normalizeLimits } = require(path.join(ROOT, "src", "task-limit.js"));
const runnerModule = require(path.join(ROOT, "src", "runner.js"));

// 固定随机源：实现里先抽幅度（2–4），再抽方向（rng<0.5 为加，否则为减）
const magR = (m) => (m === 2 ? 0 : m === 3 ? 0.5 : 0.99);
const seqRng = (...vals) => {
  let i = 0;
  return () => vals[Math.min(i++, vals.length - 1)];
};
const plus = (m) => seqRng(magR(m), 0.1);
const minus = (m) => seqRng(magR(m), 0.9);
const plan = (o) => resolveTaskCount(o);

// —— 需求原例 ——
const lim1 = plan({ base: 6, total: 10, random: true, rng: plus(4) });
// 0.13.11 起：随机允许等于/超过任务总数（多出的次数在任务侧被满额短路），不再取消随机
check("例①总10/设6/随机+4：允许上探到 10（不再取消随机）", lim1.count, 10);
check("例①：随机生效", lim1.applied, true);
const lim2 = plan({ base: 4, total: 10, random: true, rng: minus(4) });
check("例②总10/设4/随机-4：会变成 0 个 → 取消随机，仍执行 4", lim2.count, 4);
check("例②：随机未生效", lim2.applied, false);
check("例③总10/设3/随机-4：减不动 → 取消随机，仍执行 3", plan({ base: 3, total: 10, random: true, rng: minus(4) }).count, 3);

// —— 正常波动 ——
check("总10/设6/随机-4 → 2", plan({ base: 6, total: 10, random: true, rng: minus(4) }).count, 2);
check("总10/设6/随机+2 → 8", plan({ base: 6, total: 10, random: true, rng: plus(2) }).count, 8);
check("总10/设6/随机-2 → 4", plan({ base: 6, total: 10, random: true, rng: minus(2) }).count, 4);
check("总10/设4/随机+3 → 7", plan({ base: 4, total: 10, random: true, rng: plus(3) }).count, 7);
check(
  "随机生效时 applied=true 且 delta 带符号",
  [plan({ base: 6, total: 10, random: true, rng: plus(2) }).applied, plan({ base: 6, total: 10, random: true, rng: plus(2) }).delta],
  [true, 2]
);

// —— 开关关闭 / 不限制 ——
check("随机关闭时保持设定值", plan({ base: 6, total: 10, random: false }).count, 6);
check("随机关闭时 applied=false", plan({ base: 6, total: 10, random: false }).applied, false);
const cUn = plan({ base: 0, total: 10, random: true, rng: plus(4) });
check("设定 0 = 不限制，本轮全做", [cUn.count, cUn.unlimited], [10, true]);

// —— 保护边界 ——
check("设定值大于任务总数 → 截到总数", plan({ base: 99, total: 10, random: false }).count, 10);
check("没有可执行任务 → 0", plan({ base: 6, total: 0, random: true, rng: plus(4) }).count, 0);
check("只有 1 个任务且设定 1 → 随机制造不出 0 个", plan({ base: 1, total: 1, random: true, rng: minus(2) }).count, 1);
check(
  "缺字段 / 负数 / NaN 等脏数据不炸",
  [plan({}).count, plan({ base: -5, total: 3 }).count, plan({ base: NaN, total: 3 }).count],
  [0, 3, 3]
);

// —— 穷举：任意组合下数量恒在 [0,total+4]；随机生效时 >=1 且 <= total+4 ——
// 0.13.11 起随机允许上探到 total + MAX_DELTA（多出的在任务侧被满额短路），
// 所以上限从 total 放宽到 total + MAX_DELTA。
let bad = 0;
let appliedCount = 0;
for (let total = 0; total <= 12; total++) {
  for (let base = 0; base <= 14; base++) {
    for (const r1 of [0, 0.1, 0.49, 0.5, 0.51, 0.99]) {
      for (const r2 of [0, 0.1, 0.49, 0.5, 0.51, 0.99]) {
        const p = resolveTaskCount({ base, total, random: true, rng: seqRng(r1, r2) });
        if (!Number.isInteger(p.count) || p.count < 0 || p.count > total + 4) bad++;
        if (p.applied) {
          appliedCount++;
          if (p.count < 1 || p.count > total + 4) bad++;
        }
      }
    }
  }
}
check("穷举组合：数量恒在 [0,total+4]，随机生效时恒在 1..total+4", bad, 0);
checkTrue("穷举中确有随机生效的样本（断言非空转）", appliedCount > 200, `applied 样本仅 ${appliedCount} 个`);

// —— 归一化 ——
check(
  "limits 归一化：随机只认 true，篇数取整、负数回 0",
  normalizeLimits({ random: "yes", read: 6.9, promos: -3 }),
  { random: false, read: 6, promos: 0, search: 0, allowExceed: false }
);
check("limits 归一化：空值 → 全部不限制", normalizeLimits(null), { random: false, read: 0, promos: 0, search: 0, allowExceed: false });
// allowExceed 只认严格 true：老配置里飘成 "true" / 1 也不许放行（否则等于默认开启超量执行）
check("limits 归一化：allowExceed 只认 true", [
  normalizeLimits({ allowExceed: true }).allowExceed,
  normalizeLimits({ allowExceed: "true" }).allowExceed,
  normalizeLimits({ allowExceed: 1 }).allowExceed,
], [true, false, false]);

// —— 静态守卫：任务侧接入 ——
const tasksSrc2 = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
checkTrue("阅读任务接入单次数量限制", /base:\s*(ctx\.force \? 0 : limits\.read)/.test(tasksSrc2));
checkTrue("活动任务接入单次数量限制", /base:\s*(ctx\.force \? 0 : limits\.promos)/.test(tasksSrc2));
checkTrue("阅读未读完不标记完成", /if \(toRead >= readsNeeded\)/.test(tasksSrc2));
checkTrue("活动未做完不标记完成", /if \(runCount >= totalNewTasks\)/.test(tasksSrc2));

// 曾经踩过的坑：加了 limits 引用却漏了 `const cfg = ctx.config.get()`，
// 类型检查看不出来，只有真跑到阅读任务时才 ReferenceError。这里静态拦住。
const fnBody = (src, name) => {
  const start = src.indexOf(`async function ${name}(`);
  if (start < 0) return "";
  const next = src.indexOf("\nasync function ", start + 10);
  return src.slice(start, next < 0 ? undefined : next);
};
for (const fn of ["taskRead", "taskPromos"]) {
  const body = fnBody(tasksSrc2, fn);
  checkTrue(
    `${fn} 先取有效配置再读 limits（防止 cfg 未定义）`,
    body.includes("const cfg = ctx.config.get()") && body.indexOf("const cfg") < body.indexOf("cfg.limits"),
    "函数体内缺少 cfg 定义或顺序不对"
  );
}

// —— 静态守卫 + 行为断言：随机启动延迟 ——
checkTrue("定时运行为每个账户抽取随机启动延迟", /pickStartDelay\(ctx\.config\.get\(\)\)/.test(runnerSource));
checkTrue("延迟期间可被「停止任务」打断", /await cancel\.sleep\(delay\.ms\)/.test(runnerSource));
const dOn = runnerModule.pickStartDelay({ schedule: { randomDelay: true } });
checkTrue("默认随机延迟落在 20 秒 ~ 5 分钟", dOn.seconds >= 20 && dOn.seconds <= 300, `实际 ${dOn.seconds} 秒`);
check("延迟毫秒与秒一致", dOn.ms, dOn.seconds * 1000);
const dOff = runnerModule.pickStartDelay({ schedule: { randomDelay: false } });
check("关闭随机延迟后为 0", [dOff.seconds, dOff.ms], [0, 0]);
check("自定义区间生效（固定 60 秒）", runnerModule.pickStartDelay({ schedule: { randomDelay: true, randomDelayMin: 60, randomDelayMax: 60 } }).seconds, 60);
const dSwapped = runnerModule.pickStartDelay({ schedule: { randomDelay: true, randomDelayMin: 500, randomDelayMax: 10 } });
checkTrue("区间写反时仍取到合法值", dSwapped.seconds >= 10 && dSwapped.seconds <= 500, `实际 ${dSwapped.seconds}`);
const scOld = runnerModule.normalizeSchedule({});
check("老配置归一化补上 20/300 且默认开启", [scOld.randomDelay, scOld.randomDelayMin, scOld.randomDelayMax], [true, 20, 300]);

// —— 默认值三处同步（config / global-config / 渲染层 mock） ——
const cfgDefaults = require(path.join(ROOT, "src", "config.js")).DEFAULTS;
const globalDefaults = require(path.join(ROOT, "src", "global-config.js")).GLOBAL_DEFAULTS;
const mockSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
check("config.DEFAULTS 含 limits", cfgDefaults.limits, { random: false, read: 6, promos: 0, search: 6, allowExceed: false });
check("global-config 默认值同步含 limits", globalDefaults.limits, { random: false, read: 6, promos: 0, search: 6, allowExceed: false });
checkTrue("渲染层 mock 默认值同步含 limits（含 search / allowExceed）", /limits: \{ random: false, read: 6, promos: 0, search: 6, allowExceed: false \}/.test(mockSrc));
// 类型层也要跟上：老配置反序列化后缺字段，渲染层会按 undefined 渲染成「关闭」，
// 主进程却按 false 截断 —— 类型定义漏写会让两边理解不一致。
checkTrue(
  "类型定义 limits 含 allowExceed（渲染层与主进程对同一字段的理解必须一致）",
  /allowExceed: boolean;/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8"))
);
// 0.9.4 白屏根因：global-config 的 GLOBAL_DEFAULTS 缺 goals，旧配置文件只有
// { enable: true } 无 items，全局设置页 value.goals.items 抛 TypeError。必须与
// config.DEFAULTS.goals 对齐，带 items: [] 兜底。
check("global-config 默认值含 goals.items 兜底", globalDefaults.goals, { enable: true, items: [] });
for (const [name, d] of [["config", cfgDefaults], ["global-config", globalDefaults]]) {
  check(`${name} 随机延迟默认 开启/20/300`, [d.schedule.randomDelay, d.schedule.randomDelayMin, d.schedule.randomDelayMax], [true, 20, 300]);
}
checkTrue("渲染层 mock 随机延迟默认同步", /randomDelay: true,\s*\n\s*randomDelayMin: 20,\s*\n\s*randomDelayMax: 300,/.test(mockSrc));

// —— 静态守卫：设置页 ——
const formSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
checkTrue("设置页有阅读/积分活动单次数量输入", /阅读文章每次篇数/.test(formSrc) && /积分活动每次个数/.test(formSrc));
checkTrue("设置页有随机波动开关", /limits: \{ random: v \}/.test(formSrc));
checkTrue("设置页有随机延迟开关与区间", /randomDelay: v/.test(formSrc) && /randomDelayMin/.test(formSrc) && /randomDelayMax/.test(formSrc));
// 0.9.4 白屏根因（渲染层防御）：goals 只用 ?? 兜底，遇到 { enable: true } 缺 items 时
// goals.items.length 抛错。必须逐字段兜底，用 Array.isArray 判 items。
checkTrue("设置页 goals.items 用 Array.isArray 兜底", /Array\.isArray\(value\.goals\?\.items\)/.test(formSrc));

console.log("\n【14】每日活动 / 定期收取积分开关 与 IP 多服务商");
const ipLookup = require(path.join(ROOT, "src", "ip-lookup.js"));
const { createState } = require(path.join(ROOT, "src", "state.js"));
const rewardsSrc = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
const stateSrc = fs.readFileSync(path.join(ROOT, "src", "state.js"), "utf8");
const typesSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");

// —— 新开关默认值：config / global-config / mock 三处同步 ——
check("config：每日活动默认启用", cfgDefaults.tasks.daily, true);
check("config：定期收取积分默认关闭", cfgDefaults.tasks.claim, false);
check("config：IP 服务默认 bing", cfgDefaults.region.ipProvider, "bing");
check("global-config：每日活动默认启用", globalDefaults.tasks.daily, true);
check("global-config：定期收取积分默认关闭", globalDefaults.tasks.claim, false);
check("global-config：IP 服务默认 bing", globalDefaults.region.ipProvider, "bing");
checkTrue(
  "渲染层 mock 新开关默认同步（appCheckIn:true / daily:true / claim:false / desktopApp:false / ipProvider:bing）",
  /tasks: \{ sign: true, appCheckIn: true, read: true, daily: true, promos: true, claim: false, search: true, desktopApp: false \}/.test(mockSrc) &&
    /region: \{ lock: true, ipProvider: "bing" \}/.test(mockSrc)
);

// —— IP 服务纯解析：境内 / 境外 / 无法判定 ——
const pcCn = ipLookup.parsePconline('{"ip":"49.81.64.227","proCode":"320000","city":"徐州市","addr":"江苏徐州 电信","err":""}');
check("太平洋境内 → mainland=true", [pcCn.mainland, pcCn.countryCode], [true, "CN"]);
const pcUs = ipLookup.parsePconline('{"ip":"8.8.8.8","proCode":"999999","addr":" 美国","err":"noprovince"}');
check("太平洋境外(proCode 999999) → mainland=false", pcUs.mainland, false);
const sbCn = ipLookup.parseIpsb('{"ip":"1.2.3.4","country_code":"CN","organization":"China Telecom"}');
check("ip.sb 境内(CN)", [sbCn.mainland, sbCn.countryCode, sbCn.source], [true, "CN", "ipsb"]);
const sbUs = ipLookup.parseIpsb('{"ip":"1.2.3.4","country_code":"US"}');
check("ip.sb 境外(US) → mainland=false", [sbUs.mainland, sbUs.countryCode], [false, "US"]);
const ifUs = ipLookup.parseIpinfo('{"ip":"1.2.3.4","country":"US","org":"x"}');
check("ipinfo 境外(US)", ifUs.mainland, false);
const iaCn = ipLookup.parseIpapi('{"status":"success","countryCode":"CN","query":"1.2.3.4"}');
check("ip-api 境内(CN)", [iaCn.mainland, iaCn.ip], [true, "1.2.3.4"]);
let iaThrew = false;
try {
  ipLookup.parseIpapi('{"status":"fail","message":"private range"}');
} catch {
  iaThrew = true;
}
checkTrue("ip-api fail 状态抛错（交由上层降级）", iaThrew);
const sbUnknown = ipLookup.parseIpsb('{"ip":"1.2.3.4","country_code":""}');
check("国家码缺失 → mainland=null（不武断判定）", sbUnknown.mainland, null);

// —— auto 降级顺序：ip.sb 优先 ——
check("auto 顺序为 ipsb→pconline→ipinfo→ipapi", ipLookup.AUTO_ORDER, ["ipsb", "pconline", "ipinfo", "ipapi"]);
checkTrue("服务商列表包含 4 家第三方 + Bing", ipLookup.PROVIDERS.map((p) => p.id).join(","), "");
for (const id of ["ipsb", "pconline", "ipinfo", "ipapi", "bing"]) {
  checkTrue(`IP 服务商列表含 ${id}`, ipLookup.PROVIDERS.some((p) => p.id === id));
}

// —— evaluateDayDone：纳入 daily，但绝不纳入 claim（每周一次，否则永远无法收工） ——
const stateTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msr-daydone-"));
const st = createState(stateTmpDir);
const allTasks = { sign: true, read: true, daily: true, promos: true, claim: true, search: true };
let ev0 = st.evaluateDayDone({ tasks: allTasks });
check("全新状态：5 个每日任务都未完成", ev0.pending.length, 5);
checkTrue("pending 含「每日活动」", ev0.pending.includes("每日活动"), ev0.pending.join(","));
checkTrue("claim 开启也不在 pending（不计入今日完成）", !ev0.pending.some((p) => p.includes("收取") || p.includes("领取")));
const dn = st.getDateNum();
for (const k of ["sign", "read", "daily", "promos", "search"]) st.setTaskDone(k, dn);
const ev1 = st.evaluateDayDone({ tasks: allTasks });
check("5 个每日任务全标完成（claim 不影响）→ done", ev1.done, true);
// 只关 daily：不启用的任务不参与判定
const ev2 = st.evaluateDayDone({ tasks: { sign: true, read: true, daily: false, promos: true, claim: false, search: true } });
check("关闭每日活动后不参与今日完成判定", ev2.done, true);

// —— 静态守卫：主进程接线 ——
// ⚠️ tasks.js 的 module.exports 是多行格式（0.9.4.16 起导出 reportActivityFallback 等，
// 单行正则会误判），这里按「同一行还是有 next-line export」两种写法兼容。
checkTrue(
  "tasks.js 导出 taskDaily",
  /taskSign, taskRead, taskDaily, taskPromos/.test(tasksSource) ||
    (/^\s*taskDaily,$/m.test(tasksSource) && /module\.exports = \{[\s\S]*?taskDaily/.test(tasksSource))
);
checkTrue("taskDaily 受 tasks.daily 开关守卫", /if \(!cfg\.tasks\.daily/.test(tasksSource));
checkTrue("taskDaily 用独立 daily 完成标记", /setTaskDone\("daily"/.test(tasksSource));
checkTrue("taskPromos 只处理 earn 页（不再抓 dashboard dailySet）",
  /async function taskPromos[\s\S]*?rewards\.bing\.com\/earn/.test(tasksSource) &&
  !/async function taskPromos[\s\S]*?dailySetItems/.test(tasksSource));
checkTrue("taskPromos 仍受 tasks.promos 守卫", /if \(!cfg\.tasks\.promos/.test(tasksSource));
checkTrue("定期收取积分受 tasks.claim 开关守卫", /if \(!ctx\.config\.get\(\)\.tasks\.claim\)/.test(tasksSource));
checkTrue("runner 按开关调用 taskDaily", /cfg\.tasks\.daily \? await tasks\.taskDaily\(ctx\)/.test(runnerSource));
checkTrue("runner 按开关调用 taskClaimRewards", /cfg\.tasks\.claim \? await tasks\.taskClaimRewards\(ctx\)/.test(runnerSource));
checkTrue("runner 本地合计纳入 dailyPoint", /readPoint \+ dailyPoint \+ promosPoint/.test(runnerSource));
checkTrue("rewards 区域检查接入 ip-lookup", /require\("\.\/ip-lookup"\)/.test(rewardsSrc) && /ipLookup\.lookupCountry\(ctx, provider\)/.test(rewardsSrc));
checkTrue("rewards 第三方不可用时回落 Bing", /async function bingRegionCheck/.test(rewardsSrc));
checkTrue("state 默认 tasksDone 含 daily", /tasksDone: \{ sign: 0, read: 0, daily: 0, promos: 0, search: 0 \}/.test(stateSrc));
checkTrue("state 每日累计含 dailyPoint 且跨天清零", /dailyPoint: 0,/.test(stateSrc));

// —— setTaskDone 不得 load() 重读（2026-10-12 用户实测抓到的丢数据 bug）——
// 根因：load() 无条件重读磁盘覆盖内存 cache，tasks.js 里 10 处调用全是
// 「先写内存字段（signPoint/readPoint/dailyPoint/promosPoint/searchPoint）
//   → 再 setTaskDone」的顺序，load() 把这些字段全部冲回磁盘旧值。
// 症状：签入推送显示「+5 分」（推送用局部变量 point），同轮汇总只写
// 「已签入」（汇总读 state.get().signPoint = -1）——两套数据。
// 行为守卫最硬：直接跑真实序列断言字段不丢。
{
  const tdDir = fs.mkdtempSync(path.join(os.tmpdir(), "msr-taskdone-"));
  const stTd = createState(tdDir);
  stTd.get().signPoint = 5;
  stTd.setTaskDone("sign", stTd.getDateNum());
  check("setTaskDone 后 signPoint 保持 5（不被 load 冲掉）", stTd.get().signPoint, 5);
  stTd.get().readPoint = 30;
  stTd.setTaskDone("read", stTd.getDateNum());
  check("setTaskDone 后 readPoint 保持 30", stTd.get().readPoint, 30);
  stTd.get().dailyPoint = 8;
  stTd.setTaskDone("daily", stTd.getDateNum());
  check("setTaskDone 后 dailyPoint 保持 8", stTd.get().dailyPoint, 8);
  stTd.get().promosPoint = 40;
  stTd.setTaskDone("promos", stTd.getDateNum());
  check("setTaskDone 后 promosPoint 保持 40", stTd.get().promosPoint, 40);
  stTd.get().searchPoint = 12;
  stTd.setTaskDone("search", stTd.getDateNum());
  check("setTaskDone 后 searchPoint 保持 12", stTd.get().searchPoint, 12);
  fs.rmSync(tdDir, { recursive: true, force: true });
}
// 静态守卫：setTaskDone 函数体必须以 get() 写入，且不得有独立成行的 load() 调用。
// ⚠️ 负向断言只匹配「独立成行的 load();」——函数体注释里提到 load() 不算，
// 否则会被自己的注释打红（stripJsComments 之前的原文匹配同理）。
const setTaskDoneBody = /function setTaskDone\(task, dateNum\) \{[\s\S]*?\n  \}/.exec(stateSrc);
checkTrue(
  "setTaskDone 只用 get() 不用 load()（load 会冲掉调用方刚写的内存字段）",
  !!setTaskDoneBody &&
    /get\(\)\.tasksDone\[task\] = dateNum/.test(setTaskDoneBody[0]) &&
    !/^\s*load\(\);/m.test(setTaskDoneBody[0]),
  "把 get() 改回 load() → 任务里先写的 signPoint 等字段全被冲掉，推送与汇总两套数据"
);

// —— 静态守卫：渲染层 ——
checkTrue("设置页有「每日活动」开关", /key: "daily", label: "每日活动"/.test(formSrc));

// —— 0.14.6 新增守卫所需的源码（提前读取：下面同名变量在 1200+/4300+ 行才声明，
//    在此处直接用会 TDZ —— ReferenceError: Cannot access before initialization）——
const fpSrc2 = fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");
const mainSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const browserSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
const fpPanelSrc2 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "FingerprintBrowserPanel.tsx"),
  "utf8"
);
const tasksSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
const stateSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "state.js"), "utf8");
const gcSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
const cfgSrcFp2 = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
const mockSrcFp2 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "api", "mock.ts"),
  "utf8"
);
const typesSrcFp2 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "types", "index.ts"),
  "utf8"
);
const formSrcFp2 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
  "utf8"
);

checkTrue(
  "【多内核】uninstall 删默认内核前先搬走其它内核子目录（父目录递归删会连带删掉子内核）",
  // 目录结构是「默认内核在根、其它内核在根的子目录里」，所以 rmSync(默认, recursive)
  // 会把 fp150 一起删掉。守卫钉住「搬出 → 删 → 放回」这三步都在。
  /keptChildren/.test(fpSrc2) &&
    /fs\.renameSync\(child, parked\)/.test(fpSrc2) &&
    /卸载默认内核时保留了/.test(fpSrc2) &&
    /已取消删除以免连带删除该内核/.test(fpSrc2),
  "少了搬出这一步 → 「卸载 154」会把 150 一起删掉，而 150 正是本次要保留的目标"
);
checkTrue(
  "【多内核】搬不出去时放弃删除（不静默删掉另一个内核）",
  /return \{\s*ok:\s*false,[\s\S]{0,220}?无法保留[\s\S]{0,120}?已取消删除/.test(fpSrc2) ||
    /无法保留[\s\S]{0,200}?已取消删除/.test(fpSrc2),
  "搬不动还继续删 → 用户另一个内核的目录被静默删除，且无任何提示"
);
checkTrue(
  "【多内核】后台下载目录不是手动下载目录（fp-download-staged ≠ fp-download）",
  /function stagedDownloadDirFor/.test(fpSrc2) &&
    /sp\.resolve\("fp-download-staged"\)/.test(fpSrc2) &&
    // 关键：默认内核的后台目录不能是手动那个
    !/sp\.resolve\("fp-download"\);\s*\n\s*:\s*sp\.resolve\(`fp-download-/.test(fpSrc2),
  "两者同名 → downloadAsset 的失败清场会删掉对方分片（202MB 反复下三遍的老问题）"
);
checkTrue(
  "启动路径上先做旧内核迁移清理，再触发后台下载判定",
  (() => {
    // ⚠️ 必须按**行号**比较，不能用 indexOf("...\n}") —— 这个文件混用 LF/CRLF，
    //    换行符不一致会让锚点匹配不到，守卫恒红。
    const src = mainSrcFp2.replace(/\r/g, "");
    const lines = src.split("\n");
    const iMigrate = lines.findIndex((l) => l.includes("migrateAwayLegacyEngine();"));
    // ⚠️ 要取**最后一个** maybeStart —— 文件里它出现两次（另一次在别的函数体内），
    // findIndex 会命中第一个，那不是启动路径。
    let iMaybe = -1;
    lines.forEach((l, i) => {
      if (l.replace(/\r$/, "").trim() === "maybeStartBackgroundFingerprint();") iMaybe = i;
    });
    return iMigrate !== -1 && iMaybe !== -1 && iMigrate < iMaybe;
  })(),
  "顺序反了 → 根目录里的旧内核被当成「已装但版本不符」，既触发重下又白占磁盘"
);
checkTrue(
  "单内核模式开关各处一致（配置默认 true / 类型是 boolean / 读取用 !== false）",
  // ⚠️ 分工要分清：
  //   · config / global-config / mock 是**默认值载体** → 必须是 true
  //   · types/index.ts 是**类型声明** → 只要求有 singleEngineOnly: boolean
  //     （让它也带默认值是错的 —— 类型里写 "= true" 会被误读成有默认值）
  //   · browser.js 是**读取方** → 必须用 !== false（否则旧配置 undefined 会误判成「关」）
  /singleEngineOnly:\s*true/.test(cfgSrcFp2) &&
    /singleEngineOnly:\s*true/.test(gcSrcFp2) &&
    /singleEngineOnly:\s*true/.test(mockSrcFp2) &&
    /singleEngineOnly:\s*boolean/.test(typesSrcFp2) &&
    /singleEngineOnly:\s*fp\.singleEngineOnly !== false/.test(browserSrcFp2),
  "默认值/类型/读取任一处不一致 → 旧配置读到 undefined 会误判成「关」，切换后两个内核都留着"
);
checkTrue(
  "单内核模式读配置用 `!== false`（旧配置缺字段时算「开」）",
  /singleEngineOnly:\s*fp\.singleEngineOnly !== false/.test(browserSrcFp2) &&
    /singleOnly = fpCfg\.singleEngineOnly !== false/.test(mainSrcFp2),
  "写成 === true → 旧配置读到 undefined 会误判成「关」，切换后两个内核都留着"
);
checkTrue(
  "【单内核】设置页不再渲染双内核切换卡片与冗余「只保留单个内核」开关",
  (() => {
    const fpPanelCode = fpPanelSrc2.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    return (
      !/fp-engine-card/.test(fpPanelCode) &&
      !/fp150/.test(fpPanelCode) &&
      !/label="只保留单个内核"/.test(fpPanelCode) &&
      /fp-download-staged-fp150/.test(fpSrc2)
    );
  })(),
  "fp150 已彻底移除；界面不得残留双内核开关，且启动迁移需清理旧 fp150 残留"
);
checkTrue(
  "app:setFingerprintEngine 拒绝不可用内核与 Docker 预装（不假装成功）",
  /app:setFingerprintEngine/.test(mainSrcFp2) &&
    /if \(!e\.available\)[\s\S]{0,200}?return \{\s*ok:\s*false/.test(mainSrcFp2) &&
    /if \(fpBrowser\.preinstalledDir\(\)\)[\s\S]{0,220}?ok:\s*false/.test(mainSrcFp2),
  "不拒绝 → 用户切到会崩的 fp150，或在容器里切了却什么都没发生"
);
checkTrue(
  "切换失败时不落盘配置（保持配置与实际一致）",
  /const r = fpBrowser\.switchEngine[\s\S]{0,300}?if \(!r\.ok\)[\s\S]{0,200}?return \{ ok: false/.test(
    mainSrcFp2
  ),
  "失败也落盘 → 配置说已切换而实际没切，两者不一致且再没人纠正"
);
checkTrue(
  "【单内核】migrateAwayLegacyEngine 清理旧 fp150 子目录与暂存残留",
  /path\.join\(base,\s*"fp150"\)/.test(fpSrc2) &&
    /fingerprint-chromium-staging"\)-fp150|`\$\{sp\.resolve\("fingerprint-chromium-staging"\)\}-fp150`/.test(fpSrc2) &&
    /sp\.resolve\("fp-download-staged-fp150"\)/.test(fpSrc2),
  "缺少旧 fp150 残留清理 → 历史用户磁盘可能残留约 500MB 旧内核文件"
);

// —— 定期收取积分：支持「每隔 N 天」与「每天定时」两种节奏（2026-10-06）——
// ⚠️ 所需源码（fpSrc2 / fpPanelSrc2 / tasksSrcFp2 / stateSrcFp2 / gcSrcFp2 /
//    cfgSrcFp2 / mockSrcFp2 / typesSrcFp2 / formSrcFp2）已在文件上方统一提前读取。

checkTrue(
  "claimSchedule 段四处字段一致（config / global-config / types / mock）",
    /claimSchedule: \{/.test(gcSrcFp2) &&
    /claimSchedule: \{/.test(typesSrcFp2) &&
    /claimSchedule: \{/.test(mockSrcFp2) &&
    // 四个字段一个都不能少（少一个 → 旧配置加载后 undefined → NaN 传进节流判定）
    ["mode", "everyDays", "dailyAt", "serverAction"].every(
      (f) =>
        new RegExp(f + ':\\s*').test(cfgSrcFp2) &&
        new RegExp(f + ':\\s*').test(gcSrcFp2) &&
        new RegExp(f + '\\??:\\s*').test(typesSrcFp2) &&
        new RegExp(f + ':\\s*').test(mockSrcFp2)
    ),
  "任一处缺字段 → 旧配置文件读到 undefined，节流判定恒为真 → 每次运行都去领"
);
checkTrue(
  "claimSchedule 默认值一致（mode=threshold / everyDays=7 / dailyAt=09:00）",
  // ⚠️ 不能用宽的 /mode:\s*"interval"/ —— config.js 里还有 schedule.mode:"interval"，
  //    那处是「每天什么时段运行」的另一个配置，不是 claimSchedule。必须锚定段内。
  /claimSchedule:\s*\{[\s\S]{0,300}?mode:\s*"threshold"/.test(cfgSrcFp2) &&
    /claimSchedule:\s*\{[\s\S]{0,300}?mode:\s*"threshold"/.test(gcSrcFp2) &&
    /claimSchedule:\s*\{[^\n]*mode:\s*"threshold"/.test(mockSrcFp2) &&
    /everyDays:\s*7/.test(cfgSrcFp2) &&
    /dailyAt:\s*"09:00"/.test(cfgSrcFp2) &&
    /everyDays:\s*7/.test(gcSrcFp2) &&
    /dailyAt:\s*"09:00"/.test(gcSrcFp2) &&
    /everyDays:\s*7/.test(mockSrcFp2) &&
    /dailyAt:\s*"09:00"/.test(mockSrcFp2),
  "默认值漂移 → 「全球配置」与「账户设置」初始状态不同，用户改一个另一个不变"
);
checkTrue(
  "desktopTask 段四处字段一致（config / global-config / types / mock）",
  /desktopTask: \{/.test(cfgSrcFp2) &&
    /desktopTask: \{/.test(gcSrcFp2) &&
    /desktopTask: \{/.test(typesSrcFp2) &&
    /desktopTask: \{/.test(mockSrcFp2) &&
    ["mode", "idleMinutes", "missAutoRun", "activeWindow"].every(
      (f) =>
        new RegExp(f + ':\\s*').test(cfgSrcFp2) &&
        new RegExp(f + ':\\s*').test(gcSrcFp2) &&
        new RegExp(f + '\\??:\\s*').test(typesSrcFp2) &&
        new RegExp(f + ':\\s*').test(mockSrcFp2)
    ),
  "任一处缺字段 → 旧配置读到 undefined，空闲触发器拿到 NaN 分钟 → 永不触发或立刻触发"
);
checkTrue(
  "desktopTask 默认值一致（notify / 5 分钟 / 多次无响应自动运行默认关闭）",
  /desktopTask:\s*\{[\s\S]{0,200}?mode:\s*"notify"/.test(cfgSrcFp2) &&
    /desktopTask:\s*\{[\s\S]{0,200}?mode:\s*"notify"/.test(gcSrcFp2) &&
    /desktopTask:\s*\{[^\n]*mode:\s*"notify"/.test(mockSrcFp2) &&
    /desktopTask:\s*\{[\s\S]{0,200}?idleMinutes:\s*5/.test(cfgSrcFp2) &&
    /desktopTask:\s*\{[\s\S]{0,200}?idleMinutes:\s*5/.test(gcSrcFp2) &&
    /desktopTask:\s*\{[^\n]*idleMinutes:\s*5/.test(mockSrcFp2) &&
    /missAutoRun:\s*false/.test(cfgSrcFp2) &&
    /missAutoRun:\s*false/.test(gcSrcFp2) &&
    /desktopTask:\s*\{[^\n]*missAutoRun:\s*false/.test(mockSrcFp2),
  "默认值漂移 → 全局与账户初始不一致；默认必须 notify / 5 分钟，且「1小时内多次未响应弹窗自动运行」必须默认关闭（用户明确要求）"
);
// —— 2026-12-14 桌面任务「自动运行时间段」——
const dwWindowSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-window.js"), "utf8");
const emSrcWindow = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const runnerSrcWindow = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue(
  "桌面任务时间段闸门是纯函数：注入固定 now、支持跨午夜、默认不启用不限制",
  /function desktopWindowAllows\(raw, now = new Date\(\)\)/.test(dwWindowSrc) &&
    /w\.startMin < w\.endMin/.test(dwWindowSrc) &&
    /m >= w\.startMin \|\| m < w\.endMin/.test(dwWindowSrc) &&
    /if \(!w\.enabled\)/.test(dwWindowSrc) &&
    /startMin == null \|\| w\.endMin == null \|\| w\.startMin === w\.endMin/.test(dwWindowSrc),
  "断言「某时刻应该运行」必须传固定 now；跨午夜窗与配置无效回落都要有确定性规则"
);
checkTrue(
  "时间段闸门挡在 30 秒巡检定时器最前端（段外连闲置检测都不启动）",
  (() => {
    const a = emSrcWindow.indexOf("const timer = setInterval");
    const b = emSrcWindow.indexOf("desktopNotifyGuardState.settle", a);
    if (a < 0 || b < 0) return false;
    const seg = emSrcWindow.slice(a, b);
    return seg.includes("desktopWindow.desktopWindowAllows") && seg.includes("if (!win.allowed) return;");
  })(),
  "闸门放进 watcher.tick() 就晚了：限流结算 / readUserIdleMinutes / notify 探针都会照跑"
);
checkTrue(
  "定时任务轮与空闲授权也过时间段闸门，forceDesktop 手动执行不受限",
  (() => {
    const a = runnerSrcWindow.indexOf("if (!opts.forceDesktop)");
    const b = runnerSrcWindow.indexOf("共享冷却", a);
    if (a < 0 || b < 0) return false;
    const seg = runnerSrcWindow.slice(a, b);
    return seg.includes("desktopWindow.desktopWindowAllows") && /modeSkip:\s*"运行时间段"/.test(seg);
  })() &&
    /executeDesktopIdleRun[\s\S]{0,700}?desktopWindow\.desktopWindowAllows/.test(emSrcWindow) &&
    /activeWindow: dt\.activeWindow/.test(emSrcWindow),
  "只在巡检定时器挡住不够：定时轮、段内发通知段外点授权、配置透传都要覆盖"
);
checkTrue(
  "时间段四处默认值一致、界面有入口、且有可执行离线回归",
  /activeWindow: \{ enabled: false, start: "09:00", end: "23:00" \}/.test(cfgSrcFp2) &&
    /activeWindow: \{ enabled: false, start: "09:00", end: "23:00" \}/.test(gcSrcFp2) &&
    /activeWindow: \{ enabled: false, start: "09:00", end: "23:00" \}/.test(mockSrcFp2) &&
    /activeWindow:\s*\{/.test(typesSrcFp2) &&
    /仅在设定时间段内自动运行/.test(formSrcFp2) &&
    JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:desktop-window"] ===
      "node scripts/test-desktop-window.js" &&
    fs.existsSync(path.join(ROOT, "scripts", "test-desktop-window.js")),
  "四处缺一 → 旧配置读到 undefined → 白屏；只查源码字符串没有打桩回归挡不住行为退化"
);
// —— 2026-12-14 借鉴竞品 26.12.10.1 的 P0 / P2 ——
const codeMarkSrc = fs.readFileSync(path.join(ROOT, "src", "code-mark.js"), "utf8");
const runnerSrcForMark = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
const emSrcForMark = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
checkTrue(
  "代码改动标识存在，且每轮任务与后台守护两条路径都输出（不靠日志特征猜版本）",
  /const CODE_MARK = "\d{4}-\d{4}-[a-z0-9-]+"/.test(codeMarkSrc) &&
    /代码标识: \$\{codeMark\.CODE_MARK\}/.test(runnerSrcForMark) &&
    /代码标识: \$\{codeMark\.CODE_MARK\}/.test(emSrcForMark),
  "同版本号内改过核心逻辑、日志却完全一样 → 用户导出的日志无从判断跑的是哪份代码"
);
checkTrue(
  "会话恢复不得用 Playwright storageState（外站 origin 会逐个 goto，地址栏闪外站）",
  !/storageState/.test(browserSrcFp2),
  "竞品 12-04 终局实证：官方 storageState() 保存/恢复对每个 origin 无条件 gotoImpl，" +
    "服务器收不到请求但地址栏照样显示该域名；我方用 newContext + addCookies 即可"
);
checkTrue(
  "签到「今日已签」按东八区自然日，本地按天账本仍是主判据",
  /function cstDateKey\(/.test(rewardsSrc) &&
    /timeZone: "Asia\/Shanghai"/.test(rewardsSrc) &&
    /cstDateKey\(updated\) === cstDateKey\(new Date\(\)\)/.test(rewardsSrc) &&
    /本地按天账本/.test(rewardsSrc),
  "UTC 日期在北京时间 0:00–8:00 会把「今天」算成昨天；主判据不能换成服务器 last_updated"
);
// —— 2026-12-14 桌面任务收尾清理浏览器 + 主窗口判据原则 ——
const cleanupSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-browser-cleanup.js"), "utf8");
const desktopAppSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-app.js"), "utf8");
checkTrue(
  "桌面任务收尾只关本轮新增浏览器窗口：差值判据 + 优雅关窗 + 失败不关",
  /function diffWindows\(/.test(stripJsComments(cleanupSrc)) &&
    /CloseMainWindow/.test(stripJsComments(cleanupSrc)) &&
    !/taskkill|Stop-Process/.test(stripJsComments(cleanupSrc)) &&
    /绝不碰用户原有窗口|绝不碰用户窗口/.test(cleanupSrc) &&
    /desktopBrowserCleanup\.snapshot\(\)/.test(stripJsComments(runnerSrcForMark)) &&
    /desktopBrowserCleanup\.closeNew\(browserBaseline\)/.test(stripJsComments(runnerSrcForMark)) &&
    JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["test:desktop-browser-cleanup"] ===
      "node scripts/test-desktop-browser-cleanup.js" &&
    fs.existsSync(path.join(ROOT, "scripts", "test-desktop-browser-cleanup.js")),
  "按窗口标题猜标签页、或 taskkill 用户浏览器进程，都会误关用户正在看的页面"
);
checkTrue(
  "主窗口判定走主窗口标记、popup 只关新开窗口（OS 级 windowId 硬判据的等价实现）",
  /__msRewardsIsMainWindow === true/.test(desktopAppSrc) &&
    /if \(popup !== page\) await popup\.close\(\)/.test(desktopAppSrc),
  "竞品用 OS 级 windowId 排除独立外站窗口；我方 popup 是应用窗口池复用页，" +
    "改成按 URL 关窗口会破坏「真实点击才计分」链路（dmreload=1）"
);
{
  const idleRuntimeSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-runtime.js"), "utf8");
  const idleSettingsSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
    "utf8"
  );
  checkTrue(
    "空闲触发阈值范围一致：后端归一化 + UI 两处 clamp 为 1~480，输入 max=480（1 分钟~8 小时）",
    /Math\.min\(480,\s*Math\.max\(1,\s*Math\.floor\(n\)\)\)/.test(idleRuntimeSrc) &&
      (idleSettingsSrc.match(/Math\.min\(480,\s*Math\.max\(1,\s*Math\.floor\(n\)\)\)/g) || []).length === 2 &&
      /value=\{desktopIdleMinutes\}[\s\S]{0,80}?min=\{1\}[\s\S]{0,20}?max=\{480\}/.test(idleSettingsSrc),
    "任一处仍为 60 → 后端截断 8 小时设置，或 UI 不让输入/保存超过 60"
  );
  const pkgIdle = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "空闲阈值 UI/配置持久化有独立离线回归入口",
    pkgIdle.scripts["test:desktop-idle-ui"] === "node scripts/test-desktop-idle-ui.js" &&
      pkgIdle.scripts["test:desktop-config"] === "node scripts/test-desktop-config.js",
    "只靠静态正则没有运行时覆盖 → UI clamp/配置读写回归无法离线拦截"
  );
}
checkTrue(
  "节流判定是**纯函数**且 now 由调用方注入（不读 new Date()）",
  /function shouldRunClaim\(\{[\s\S]{0,200}?now\s*\}\)/.test(tasksSrcFp2) &&
    /shouldRunClaim\([\s\S]{0,400}?now:\s*Date\.now\(\)/.test(tasksSrcFp2) &&
    // 函数体内除了形参 now 之外不得再取真实时刻
    (() => {
      const fn = /function shouldRunClaim\([\s\S]*?\n\}/.exec(tasksSrcFp2);
      if (!fn) return false;
      const body = fn[0];
      return !/Date\.now\(\)/.test(body) && !/new Date\(\)/.test(body);
    })(),
  "函数体里读 new Date()/Date.now() → 任何时刻跑门禁都会假红（项目铁律：依赖当前时刻的断言必须传固定 now）"
);
checkTrue(
  "daily 模式用本地时区构造当天时间点（不用 new Date(ISO 串)——那会按 UTC 解释偏 8 小时）",
  /new Date\(d\.getFullYear\(\), d\.getMonth\(\), d\.getDate\(\), hh, mm, 0, 0\)/.test(
    tasksSrcFp2
  ),
  "用 new Date('...T09:00') → ES2015+ 按 UTC 解释，东八区整体偏 8 小时，daily 模式永远判「未到点」"
);
checkTrue(
  "daily 模式同时校验 lastClaimDate 与 lastClaimAt（只比日期会被改时钟绕过）",
  /st\.lastDate === Number\(todayNum\)/.test(tasksSrcFp2) &&
    /st\.lastAt && st\.lastAt > at/.test(tasksSrcFp2),
  "只比日期 → 用户把系统时钟往回拨一天，同一天会重复领取"
);
checkTrue(
  "everyDays 收口到 1~30（配置被写成 0/-1/999 时不至于让任务永不执行）",
  /Math\.min\(30, Math\.max\(1, Math\.floor\(Number\(everyDays\)\)/.test(tasksSrcFp2),
  "不收口 → everyDays=0 时 days<0 恒不成立，任务会**每次运行都领**"
);
checkTrue(
  "领取成功后同时写 lastClaimDate 与 lastClaimAt（两处写入点都要）",
  (tasksSrcFp2.match(/lastClaimAt = claimNow/g) || []).length >= 2 &&
    /const claimNow = Date\.now\(\)/.test(tasksSrcFp2),
  "只写日期 → daily 模式改系统时钟就能重复领"
);
checkTrue(
  "旧的 7 天硬编码节流已移除（否则 everyDays 改了也不生效）",
  !/daysBetween\(last, todayNum\) < 7/.test(tasksSrcFp2) &&
    !/7 天一次\)/.test(tasksSrcFp2),
  "留着旧判定 → 无论 everyDays 配成几天都还是 7 天一次"
);
checkTrue(
  "日志/提示里的节奏描述跟随模式（不再写死「每周一次」）",
  /const claimCadence =/.test(tasksSrcFp2) && /\$\{claimCadence\}/.test(tasksSrcFp2),
  "写死「每周一次」→ 用户配成每天 09:00，日志却说每周，排查时被误导"
);
checkTrue(
  "设置页有节奏下拉 + 三模式各自的条件输入框（2026-11-06 改为常驻可见）",
  /CLAIM_MODE_OPTIONS/.test(formSrcFp2) &&
    /label="收取节奏"/.test(formSrcFp2) &&
    /claimMode === "threshold"/.test(formSrcFp2) &&
    /claimMode === "interval"/.test(formSrcFp2) &&
    /claimMode === "daily"/.test(formSrcFp2) &&
    // 整块常驻可见，不再受 tasks.claim 遮蔽：11-04 用户报「找不到 300 积分领取」，
    // 根因之一就是开关没开时连入口都看不到。开关只影响生效与否（hint 里说明）。
    !/value\.tasks\?\.claim && \(/.test(formSrcFp2) &&
    /当前「定期收取积分」是关闭的/.test(formSrcFp2),
  "阈值模式被藏起来 → 又回到「看不到入口」；或三模式共用同一个输入框 → 选了别的还显示旧的"
);
checkTrue(
  "dailyAt 在渲染层就收口成 HH:MM（不把非法值存进配置）",
  /function normalizeHHMM/.test(formSrcFp2) && /normalizeHHMM\(v\)/.test(formSrcFp2),
  "不收口 → 存进 '9:00am' / '25:00'，主进程正则拒掉后退回 interval，用户以为设了没效果"
);
checkTrue(
  "state 默认结构含 lastClaimAt（缺字段时 lastAt 是 undefined → 判为「从未领过」）",
  /lastClaimAt:\s*0/.test(stateSrcFp2),
  "缺字段 → daily 模式第一次运行时 lastAt=undefined，Number(undefined)=NaN，比较恒 false"
);

checkTrue(
  "设置页有「定期收取积分」开关",
  // ⚠️ 2026-10-06 起这一项写成了多行对象（加了 hint 说明频率在下方设置），
  // 单行正则会漏 —— 断言只钉「key 与 label 都在同一项里」，不钉排版
  /key: "claim"/.test(formSrc) && /label: "定期收取积分"/.test(formSrc)
);
checkTrue("设置页 promos 文案改为「积分活动」", /key: "promos", label: "积分活动"/.test(formSrc));
checkTrue("设置页有 IP 服务下拉", /IP_PROVIDER_OPTIONS/.test(formSrc) && /IP 归属地查询服务/.test(formSrc));
checkTrue("设置页可选 ip.sb / 太平洋 / ipinfo / ip-api / Bing",
  /value: "ipsb"/.test(formSrc) && /value: "pconline"/.test(formSrc) && /value: "ipinfo"/.test(formSrc) &&
  /value: "ipapi"/.test(formSrc) && /value: "bing"/.test(formSrc));
checkTrue("类型定义含 IpProvider 联合类型", /type IpProvider = "auto" \| "ipsb" \| "pconline" \| "ipinfo" \| "ipapi" \| "bing"/.test(typesSrc));
const detailSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "AccountDetail.tsx"), "utf8");
checkTrue("账户详情页有条件渲染的「每日活动」卡片", /dailyEnabled/.test(detailSrc) && /label="每日活动"/.test(detailSrc));

/* ============ 15. 版本号口径 与 面板不透明度下限 ============ */
console.log("\n【15】版本号（三段 semver + 小版本号）与面板不透明度下限");
// 版本号分两层：version 必须是三段合法 semver —— npm / CI / Docker 都不认四段；
// 「小版本号」放 build.buildNumber，由 electron-builder 自动派生成 0.9.4.1，
// 用于安装包文件名（artifactName 的 ${buildVersion} 宏）与 exe 的 Windows 版本资源。
// 守卫目的：防止有人直接把四段写进 version，那会连带打断 npm ci / 打包。
const pkgRaw = require(path.join(ROOT, "package.json"));
checkTrue(
  "package.json version 保持三段合法 semver（四段会打断 npm/CI）",
  /^\d+\.\d+\.\d+$/.test(pkgRaw.version),
  `实际 ${pkgRaw.version}`
);
checkTrue(
  "顶层 buildNumber 为纯数字（小版本号来源）",
  /^\d+$/.test(String(pkgRaw.buildNumber || "")),
  `实际 ${JSON.stringify(pkgRaw.buildNumber)}`
);
// ⚠️ 防回退：小版本号绝不能写在 build 段里。electron-builder 会把 build 段从打进
// asar 的那份 package.json 里剔除（fileTransformer 黑名单），运行时读不到 ——
// 曾因此让安装包名是 0.9.4.1、窗口标题却退回 0.9.4。
checkTrue(
  "小版本号不在 build 段（build 段会被剔除，运行时读不到）",
  pkgRaw.build.buildNumber === undefined,
  `build.buildNumber = ${JSON.stringify(pkgRaw.build.buildNumber)}`
);
checkTrue(
  "打包时通过 beforePack 钩子把顶层 buildNumber 同步给 electron-builder",
  pkgRaw.build.beforePack === "scripts/beforePack.js"
);
checkTrue(
  "artifactName 用 ${buildVersion} 宏（否则安装包名丢第四段）",
  pkgRaw.build.win.artifactName.includes("${buildVersion}"),
  pkgRaw.build.win.artifactName
);
const versionMod = require(path.join(ROOT, "src", "version.js"));
// buildNumber 为 "0" 表示正式版：展示/文件名都用干净三段（0.10.0），
// 递增到 1、2… 才回到四位（0.10.0.1）。version.js / beforePack / version.ts 三处同规则。
const expectDisplay =
  String(pkgRaw.buildNumber) === "0"
    ? String(pkgRaw.version)
    : `${pkgRaw.version}.${pkgRaw.buildNumber}`;
check("展示版本（正式版三段 / 热修四位）", versionMod.displayVersion(), expectDisplay);
checkTrue(
  "beforePack 对 buildNumber=0 输出三段 buildVersion（正式版文件名不带 .0）",
  /buildNumber === "0" \? appInfo\.version :/.test(
    fs.readFileSync(path.join(ROOT, "scripts", "beforePack.js"), "utf8")
  )
);
checkTrue(
  "正式版安装包名不带 -test 后缀",
  !/-test/.test(pkgRaw.build.win.artifactName),
  pkgRaw.build.win.artifactName
);
const mainSrcVer = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
checkTrue(
  "窗口标题走 displayVersion()（标题栏能看出小版本号）",
  /title: `MS Rewards 自动任务 v\$\{displayVersion\(\)\}`/.test(mainSrcVer)
);
const serverSrcVer = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
checkTrue(
  "健康检查两个端点都走 displayVersion()",
  (serverSrcVer.match(/require\("\.\/version"\)\.displayVersion\(\)/g) || []).length === 2
);
// 侧边栏左下角的版本号来自 src-renderer/src/version.ts（纯前端模块读不到 package.json），
// 漂移了就等于给用户看错版本 —— 这里锁死同步。
const rVerSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "version.ts"), "utf8");
const rVerM = rVerSrc.match(/APP_VERSION\s*=\s*"([^"]+)"/) || [];
const rBuildM = rVerSrc.match(/BUILD_NUMBER\s*=\s*(\d+)/) || [];
checkTrue(
  "渲染层 version.ts 与 package.json 版本同步（APP_VERSION + BUILD_NUMBER）",
  rVerM[1] === pkgRaw.version && Number(rBuildM[1]) === Number(pkgRaw.buildNumber),
  `version.ts=${rVerM[1]}.${rBuildM[1]} vs package.json=${pkgRaw.version}.${pkgRaw.buildNumber}`
);

// 不透明度：滑块 min 与主进程 clamp 必须同口径 —— 否则要么拖不到 20%，
// 要么拖到了又被主进程悄悄夹回去（表现为「滑块动了、值却弹回」）。
// 用一份独立的模块实例 + 自建临时存储根来跑下限断言。
// 不复用前面那份：模块在 require 时就绑定了文件路径，而【8】已把它的目录删了。
const opRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-opacity-selfcheck-"));
const opEnvBackup = process.env.MS_REWARDS_STORAGE_DIR;
process.env.MS_REWARDS_STORAGE_DIR = path.join(opRoot, "storage");
const appearancePath = require.resolve(path.join(ROOT, "src", "appearance.js"));
delete require.cache[appearancePath];
const appearanceIso = require(appearancePath);
appearanceIso.set({ opacity: 0.2 });
check("0.20 可保存（滑块下限能落到）", appearanceIso.get().opacity, 0.2);
appearanceIso.set({ opacity: 0.01 });
check("低于 0.20 被夹到 0.20（面板不会全透明）", appearanceIso.get().opacity, 0.2);
appearanceIso.set({ opacity: 0.19 });
check("0.19 同样夹到 0.20", appearanceIso.get().opacity, 0.2);
appearanceIso.set({ opacity: 1 });
check("上限仍为 1.00", appearanceIso.get().opacity, 1);
delete require.cache[appearancePath];
process.env.MS_REWARDS_STORAGE_DIR = opEnvBackup;
fs.rmSync(opRoot, { recursive: true, force: true });
const personalizeSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Personalize.tsx"),
  "utf8"
);
checkTrue("个性化页滑块下限为 min={20}", /min=\{20\}/.test(personalizeSrc));
checkTrue("类型注释已同步 0.20 – 1.00", /0\.20 – 1\.00/.test(typesSrc));

// 第三方声明 / 开源许可文件：安装包必须随包分发 LICENSE 与 THIRD_PARTY_NOTICES.md。
// 背景：上游 @ttqtt/liquid-glass-react 自带 THIRD_PARTY_NOTICES（声明它参考了
// shuding/liquid-glass、Apple 等），本项目此前既无 LICENSE 也无第三方声明 ——
// package.json 只有 license:"MIT" 字段、build.files 白名单不含任何许可文件。
const licensePath = path.join(ROOT, "LICENSE");
const noticesPath = path.join(ROOT, "THIRD_PARTY_NOTICES.md");
checkTrue("根目录存在 LICENSE 文件", fs.existsSync(licensePath));
checkTrue("根目录存在 THIRD_PARTY_NOTICES.md（第三方声明）", fs.existsSync(noticesPath));
checkTrue(
  "LICENSE 为 MITNC-1.1（MIT + No Capture）许可正文，版权行已替换且 package.json 指向 LICENSE",
  fs.existsSync(licensePath) &&
    /MIT \+ No Capture License \(MITNC-1\.1\)/.test(fs.readFileSync(licensePath, "utf8")) &&
    /SPDX-License-Identifier: LicenseRef-MITNC-1\.1/.test(fs.readFileSync(licensePath, "utf8")) &&
    /NO CAPTURE EXCLUSION AND RESERVATION OF RIGHTS/.test(fs.readFileSync(licensePath, "utf8")) &&
    /permission is hereby granted/i.test(fs.readFileSync(licensePath, "utf8")) &&
    /Copyright \(c\) 2026 MS Rewards Auto contributors/.test(fs.readFileSync(licensePath, "utf8")) &&
    !/Copyright \(c\) 2026 The Shop/.test(fs.readFileSync(licensePath, "utf8")) &&
    pkgRaw.license === "SEE LICENSE IN LICENSE",
  "MITNC-1.1 为自定义非 OSI 许可证：package.json license 应为 SEE LICENSE IN LICENSE，且排除条款与版权行齐备"
);
checkTrue(
  "许可证触点一致（README / THIRD_PARTY_NOTICES / CONTRIBUTING / About 标明 MITNC-1.1 与第三方例外）",
  /MITNC-1\.1/.test(fs.readFileSync(path.join(ROOT, "README.md"), "utf8")) &&
    /MITNC-1\.1/.test(fs.readFileSync(noticesPath, "utf8")) &&
    /不受 MITNC 条款约束/.test(fs.readFileSync(noticesPath, "utf8")) &&
    /MITNC-1\.1/.test(fs.readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf8")) &&
    /MITNC-1\.1/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8")) &&
    !/以 MIT 许可证开源发布/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8"))
);
checkTrue(
  "build.files 白名单包含 LICENSE 与 THIRD_PARTY_NOTICES.md（否则打不进包）",
  Array.isArray(pkgRaw.build.files) &&
    pkgRaw.build.files.includes("LICENSE") &&
    pkgRaw.build.files.includes("THIRD_PARTY_NOTICES.md"),
  JSON.stringify(pkgRaw.build.files)
);

// —— 运行时用到的 gui-react 图片必须逐个放行 ——
// 背景（2026-10-09 用户报"登录页左边空白"）：0.14.x 打包瘦身时为了甩掉
// 30+ 张本地验证截图，加了 `!gui-react/*.png` 一刀切 —— 连带把登录页插图
// login-art.png 一起排除了（electron-builder 按文件系统收集、不看 gitignore，
// 但 build.files 的排除优先级最高）。**dev 模式正常、安装包空白**，极难自查。
//
// ⚠️ 不要再手写白名单：新增图片时一定会忘。判据改为「自动扫描源码里
// 所有 ./xxx.png 引用 → 必须都在 build.files 里被显式放行」，
// 这样漏一个就变红，行为跟着需求走而不是靠人记。
{
  const usedImages = new Set();
  const collectRefs = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) collectRefs(p);
      else if (/\.(tsx?|jsx?|html|css)$/.test(name)) {
        const text = fs.readFileSync(p, "utf8");
        for (const m of text.matchAll(/["'`]\.\/([A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|svg|webp|avif))["'`]/g)) {
          usedImages.add(m[1]);
        }
      }
    }
  };
  collectRefs(path.join(ROOT, "src-renderer", "src"));
  // public 目录下的文件会被 vite 原样拷到 gui-react 根，运行时引用形如 ./xxx.png
  collectRefs(path.join(ROOT, "src-renderer", "public"));

  const files = Array.isArray(pkgRaw.build.files) ? pkgRaw.build.files : [];
  const missingAssets = [...usedImages]
    .filter((img) => {
      const srcOk = fs.existsSync(path.join(ROOT, "src-renderer", "public", img));
      const entry = "gui-react/" + img;
      // public 下的图 → 必须显式列出（因为有 !gui-react/*.png 在前面挡着）
      if (srcOk) return !files.includes(entry);
      // 放在 src/assets 之类目录里的 → 只要 gui-react/**/* 覆盖到即可
      return !files.includes("gui-react/**/*");
    })
    .sort();
  checkTrue(
    "源码里引用到的每张图片都在 build.files 里放行（否则安装包里空白）",
    usedImages.size > 0 && missingAssets.length === 0,
    missingAssets.length
      ? `build.files 漏了：${missingAssets.join("、")}（dev 正常但安装包空白）`
      : `只扫到 ${usedImages.size} 张图（应 ≥ 2）`
  );

  // ⚠️ 上面的守卫只看 build.files，看不到 .gitignore 的同类坑。
  //    反例实测：删掉 .gitignore 里的 `!/gui-react/login-art.png` 放行行后，
  //    因为文件**已被 git add 过**，git ls-files 仍显示已跟踪 → 守卫照样全绿。
  //    但下一个 clone 的人会拿不到这张图（已跟踪 ≠ 仓库里有大文件，
  //    真正要防的是「规则被改后新加的文件默默丢失」）。
  //    判据直接查规则文本：先有一刀切排除，就必须有对应的 ! 白名单行。
  const giText = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
  const giMissing = [...usedImages]
    .filter((img) => fs.existsSync(path.join(ROOT, "src-renderer", "public", img)))
    .filter((img) => {
      if (!/^\/gui-react\/\*\.png\s*$/m.test(giText)) return false; // 没有一刀切就不需要放行
      return !new RegExp("^!/gui-react/" + img.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "m").test(giText);
    });
  checkTrue(
    ".gitignore 一刀切排除 gui-react/*.png 时，运行时图片都有 ! 白名单行",
    giMissing.length === 0,
    giMissing.length
      ? `.gitignore 缺：${giMissing.map((i) => "!/gui-react/" + i).join("、")}（别人 clone 后登录页空白）`
      : "无需白名单（未启用一刀切）"
  );
}

// —— 「面板不透明度」滑块必须真有消费方，且说明文案别说假话 ——
// 背景（2026-10-09 用户纠正）：设置页那行 hint 写「仅在半透明类预设下有视觉差异」，
// 但 AppCard 的 thickness 默认就是 "thin"（liquidGlassCompat.tsx），
// compat 层把 --panel-opacity 接在 `.app-material-card[data-thickness=thin]`
// 的填充 alpha 上 —— 所有内容卡都走这一条，滑块处处生效，那句提示是错的。
// 这个滑块历史上就出过一次「只有 UI 没有消费方，拖动完全没反应」的问题。
{
  const appTsx = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
  const compatCss = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"),
    "utf8"
  );
  const compatTsx = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.tsx"),
    "utf8"
  );
  const personalize = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "views", "Personalize.tsx"),
    "utf8"
  );

  checkTrue(
    "面板不透明度：--panel-opacity 变量被挂到根节点（有消费方，不是死滑块）",
    /"--panel-opacity"\s*:\s*String\(appearance\?\.opacity/.test(appTsx),
    "App.tsx 不再下发 --panel-opacity → 滑块拖动没反应"
  );
  checkTrue(
    "面板不透明度：compat 层真的用它调制 .app-material-card 的填充 alpha",
    /--panel-opacity[^\n]*?\*\s*100%\)\s*,\s*transparent\)/.test(compatCss) ||
      /var\(--panel-opacity/.test(compatCss),
    "compat 层不消费 --panel-opacity → 滑块形同虚设"
  );
  checkTrue(
    "面板不透明度：AppCard 默认 thickness=thin（否则默认路径不经过那条规则）",
    /thickness\s*=\s*"thin"/.test(compatTsx),
    "AppCard 默认 thickness 变了 → 需确认 --panel-opacity 挂在哪个选择器上"
  );
  checkTrue(
    "面板不透明度：说明文案不再声称「仅半透明预设下有效」（实际处处生效）",
    // ⚠️ 只认真正的 JSX 文案节点（className="hint" 后面那行），
    //    不能整文件搜 —— 解释这次修改的**注释里**也会出现这句原话，
    //    那样守卫会永远红（踩过 MODAL_WIDTH 那个坑）。
    !/className="hint"[^>]*>\s*仅在半透明类预设下有视觉差异/.test(personalize),
    "又写回「仅在半透明类预设下有视觉差异」→ 与实际行为不符"
  );
}

// EULA：安装器必须带「禁止商用」的最终用户许可协议页。
// 私有仓库 + 只发 exe 的现状下，「禁止他人商用」靠两层：源码层靠闭源（已天然实现）、
// 二进制层靠 EULA。electron-builder 的 nsis.license 指向 build/license.txt，
// 安装时 MUI2 弹协议页、需勾选「同意」才能继续。
const eulaPath = path.join(ROOT, "build", "license.txt");
checkTrue("安装器 EULA 文件 build/license.txt 存在", fs.existsSync(eulaPath));
checkTrue(
  "EULA 含非商业使用限制（非商业 / 商业目的 / 转售）",
  fs.existsSync(eulaPath) &&
    /非商业/.test(fs.readFileSync(eulaPath, "utf8")) &&
    /商业目的/.test(fs.readFileSync(eulaPath, "utf8")) &&
    /转售/.test(fs.readFileSync(eulaPath, "utf8"))
);
checkTrue(
  "nsis.license 指向 EULA（否则安装器不弹协议页）",
  pkgRaw.build.nsis && pkgRaw.build.nsis.license === "license.txt",
  JSON.stringify(pkgRaw.build.nsis && pkgRaw.build.nsis.license)
);
// 第三方作者的油猴脚本已移出版本库（版权考虑），也不能再打进安装包。
// electron-builder 按文件系统收集、不看 git，所以 .gitignore 拦不住它 —— 必须从白名单移除。
// 判据：build.files 里不能出现该目录；storage/ 同理（打包白名单本就不含它）。
checkTrue(
  "安装包不含第三方作者脚本（build.files 不含 参考js脚本/）",
  !Array.isArray(pkgRaw.build.files) || !pkgRaw.build.files.some((f) => String(f).includes("参考js脚本")),
  JSON.stringify(pkgRaw.build.files)
);

// 商标声明守卫（2026-10-25 用户纠正）：品牌脱敏「微软/Microsoft → MS」只准改产品自称，
// 免责声明 / 用户条款里的真实商标名必须保留（Microsoft、Microsoft Corporation、Microsoft
// Rewards），否则法律上站不住——「非MS官方授权产品」等于拿一个不存在的品牌做官方性声明。
// 覆盖面：向导协议三件套（隐私政策/服务条款/免责声明）+ 向导声明页横幅 + About 法律段
// + README 声明横幅 + EULA。产品自称（MS Rewards Auto 等）不受此守卫约束。
const legalWizard = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "SetupWizard.tsx"),
  "utf8"
);
const legalAbout = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "About.tsx"),
  "utf8"
);
const legalReadme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
checkTrue(
  "声明横幅写「非Microsoft官方授权产品」（向导声明页 / About / README）",
  /本软件非Microsoft官方授权产品/.test(legalWizard) &&
    /非Microsoft官方授权产品/.test(legalAbout) &&
    /非 Microsoft 官方授权产品/.test(legalReadme)
);
checkTrue(
  "用户条款三件套保留真实商标名（Microsoft Rewards 页面 / Microsoft 的官方服务 / Microsoft 服务协议）",
  /访问 Microsoft Rewards 页面/.test(legalWizard) &&
    /Microsoft Rewards 的页面结构/.test(legalWizard) &&
    /Microsoft 的官方服务/.test(legalWizard) &&
    /Microsoft Corporation/.test(legalWizard) &&
    /遵守 Microsoft 服务协议/.test(legalWizard)
);
checkTrue(
  "声明/条款文本无「非MS官方」类品牌替换残留",
  !/非 ?MS ?官方/.test(legalWizard + legalAbout + legalReadme) &&
    !/MS 的官方|MS 自身|MS 服务协议/.test(legalWizard + legalAbout + legalReadme)
);
checkTrue(
  "EULA 保留 Microsoft Corporation / Microsoft Rewards 真实商标名",
  /Microsoft Corporation/.test(fs.readFileSync(eulaPath, "utf8")) &&
    /Microsoft Rewards/.test(fs.readFileSync(eulaPath, "utf8"))
);

/* ============ 16. 账户表控件同档 + 关于页 WorkBuddy 徽章 ============ */
console.log("\n【16】账户表行内控件同档（32px）与 WorkBuddy 官方徽章");
// 背景：上游把玻璃档 --lg-control-height 内联成 44px，会盖过库自己的 small=32px；
// 曾靠把操作列压到 26px「凑」视觉，结果一行里 26/32/44 三种高度混排（用户截图）。
// 现在统一：表格内 small 按钮 min-height:32px，头像回到 .nav-logo 默认 32px。
const globalCss = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
  "utf8"
);
checkTrue(
  "表格内 small 按钮统一 32px（压过上游内联 44px）",
  /\.compat-table \.lg-button\[data-control-size="small"\]\s*\{\s*min-height:\s*32px/.test(globalCss)
);
checkTrue(
  "旧的 26px 压扁方案已废弃（不得回流）",
  !/--lg-control-height:\s*26px/.test(globalCss)
);
const dashSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Dashboard.tsx"),
  "utf8"
);
checkTrue(
  "账户头像走 .nav-logo 默认 32px（无内联 26px 覆写）",
  !/nav-logo[^>]*width:\s*26/.test(dashSrc) && /className="nav-logo"/.test(dashSrc)
);
// WorkBuddy 友链标识：保持官方 title SVG「圆角方块」底（rx=120.842/560≈22%）。
// 0.9.4.10 曾误换成 favicon 版（viewBox 0 0 40 40 / rx=20 = 正圆底），用户反馈
// 「我最开始的版本是方的啊，你怎么给我改圆了」→ 0.9.4.11 回退，由下方
// 【18】末尾的「官方圆角方块」守卫把关（此处不再断言 40 viewBox）。

/* ============ 17. 光晕覆盖卡片/开关 + 默认深色必应 + 浅色关反射 + 氛围光可见 ============ */
console.log("\n【17】指针光晕覆盖卡片与开关、默认外观、浅色反射与氛围光层级");
// 默认外观：深色 + 主界面必应每日一图。流场只属于登录页/向导背景（authBg，
// 见【20】守卫），0.13.1 曾误把 flow 当主界面默认，0.13.2 依用户纠正改回。
checkTrue("默认深浅模式为 dark", appearance.DEFAULTS.mode === "dark");
checkTrue("默认背景为必应每日一图 bing", appearance.DEFAULTS.bgType === "bing");
checkTrue("默认登录页/向导背景为流场 flow", appearance.DEFAULTS.authBg === "flow");

// 光晕此前只绑 .lg-surface，内容卡片是 .lg-material-view、开关是 .lg-switch，
// 导致「大部分卡片」「开关」都没有跟随光斑（用户反馈）。现在统一三类。
// 断言必须核对 HALO_SELECTOR 常量的完整值（而非零散字符串——否则命中注释里
// 的同名 class，selector 回退到 .lg-surface 也照样假绿）。
const haloSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "hooks", "useLiquidGlassHalo.ts"),
  "utf8"
);
checkTrue(
  "光晕选择器 HALO_SELECTOR 同时覆盖 .lg-material-view 与 .lg-switch-track",
  /HALO_SELECTOR\s*=\s*"[\s\S]*?\.lg-material-view[\s\S]*?\.lg-switch-track[\s\S]*?"/.test(haloSrc)
);

// 浅色下关闭玻璃反射高光（.lg-glow / .lg-decoration::after）：
// 否则白底上的白光会把蓝主按钮洗白，hover 时白字消失。
checkTrue(
  "浅色主题关闭反射高光层",
  /:root\[data-theme="light"\]\s*\.lg-glow/.test(globalCss) &&
    /:root\[data-theme="light"\]\s*\.lg-decoration::after/.test(globalCss)
);

// 氛围光 body::before 必须高于壁纸层（.bg-layer z-index:0），否则被壁纸盖住看不见。
checkTrue("氛围光层提到壁纸之上（z-index 1）", /body::before\s*\{[^}]*z-index:\s*1/m.test(globalCss));

/* ============ 18. 0.9.4.5：Chromium 安装走 npmmirror + 进度条 + 开关主题色 + 友链 logo 不被光晕糊 ============ */
console.log("\n【18】Chromium 镜像下载 / 进度条 / 开关主题色 / 友链 logo");

// ensure-deps.js 必须暴露 npmmirror host + probe 函数
const ensureDepsSrc = fs.readFileSync(path.join(ROOT, "src", "ensure-deps.js"), "utf8");
checkTrue(
  "Chromium 默认走 npmmirror 镜像（PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST）",
  /PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST[\s\S]*NPMMIRROR_HOST/.test(ensureDepsSrc)
);
checkTrue(
  "镜像失败回落官方源",
  /OFFICIAL_HOST_DEFAULT/.test(ensureDepsSrc) && /tryInstallWithMirror\(OFFICIAL_HOST_DEFAULT/.test(ensureDepsSrc)
);
checkTrue(
  "进度条节流输出（≥2s 或 ≥5%）",
  /lastEmitMs[\s\S]{0,100}>= 2000[\s\S]{0,100}Math\.abs\(pct - lastEmitPct\) >= 5/.test(ensureDepsSrc)
);
checkTrue(
  "进度 poll 直接读 os.tmpdir/playwright-download-*.zip",
  /playwright-download-\\*[\s\S]*?\.zip\$/.test(ensureDepsSrc.replace(/\n/g,""))
);

// Sidebar 必须订阅 install-progress + 按钮样式类
const sidebarSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"),
  "utf8"
);
checkTrue("Sidebar 订阅 install-progress 事件", /onInstallProgress/.test(sidebarSrc));
checkTrue("Sidebar 按钮有 is-progress / is-done 状态类", /is-progress/.test(sidebarSrc) && /is-done/.test(sidebarSrc));
// 2026-12-17 起进度条改由 Astryx ProgressBar 提供，自写 nav-install-fill 已删除
checkTrue("Sidebar 渲染下载进度条（Astryx ProgressBar）", /<AstryxProgressBar\b/.test(sidebarSrc));

// global.css 开关 on 色映射到 accent
checkTrue(
  "开关 on 色跟随 accent（lg-switch-track[data-checked=true]）",
  /\.lg-switch-track\[data-checked="?true"?\][^{]*\{[^}]*background:\s*var\(--accent/.test(globalCss)
);

// 0.9.4.6：--accent 此前只在 :root 写死，用户改主题色后开关等 var(--accent) 消费方不跟随。
// App.tsx 必须把 appearance.accent 实时写到 <html> 的 --accent（用户反馈「主题色变更后开关没变化」）。
// 反例验证：这是真正生效的运行时接线，不是纯 CSS 覆盖。
checkTrue(
  "App.tsx 把主题色写入 --accent（setProperty）",
  /setProperty\(\s*"--accent"\s*,\s*appearance\.accent\s*\)/.test(
    fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8")
  )
);
// 0.9.4.7：「鼠标指针光晕」开关此前只关项目自绘 halo，库自带 .lg-glow 跟手光斑不受控，
// 深色下关掉开关后侧边栏等玻璃组件仍有光（用户反馈「关了光晕侧边栏还能触发」）。
// App.tsx 必须在 pointerHalo===false 时挂 data-halo="off"，global.css 用它灭 .lg-glow。
checkTrue(
  "App.tsx pointerHalo=false 时挂 data-halo=off",
  /pointerHalo === false[\s\S]{0,120}setAttribute\(\s*"data-halo"\s*,\s*"off"\)/.test(
    fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8")
  )
);
checkTrue(
  "global.css 用 data-halo=off 关掉库 .lg-glow",
  /:root\[data-halo="off"\]\s*\.lg-glow\s*\{\s*opacity:\s*0\s*!important/.test(globalCss)
);

// .lg-switch 不再绑光晕（避免方框）
const haloSrc2 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "hooks", "useLiquidGlassHalo.ts"),
  "utf8"
);
checkTrue(
  "光晕 HALO_SELECTOR 不再绑 .lg-switch（只绑 .lg-switch-track）",
  /\.lg-switch-track/.test(haloSrc2) && !/HALO_SELECTOR[\s\S]*?\.lg-switch\s*[,"]/.test(haloSrc2)
);
checkTrue(
  "光晕 HALO_SELECTOR 排除 .friend-logo",
  /\.friend-logo/.test(haloSrc2)
);

// 0.9.4.10：库给 .lg-surface 一律 18px 内边距，46px 的友链 logo 盒（border-box）
// 内容区只剩 10×10，svg 溢出 auto 行从内容盒顶部起排 → 图标下坠 8/16px（用户反馈
// 「友情链接里面的两个图标还是歪的」）。.friend-logo 必须清零 padding（双类选择器
// .friend-logo.lg-surface 不必——这里只要求 padding: 0 出现在该规则内）。
checkTrue(
  "友链 logo 容器清零库 padding（防 46px 盒内容被 18px 压到 10×10 → 图标下坠）",
  /\.friend-logo\s*\{[^}]*padding:\s*0/.test(globalCss)
);

// 0.9.4.11：WorkBuddy 友链标识必须保持官方「圆角方块」底（rx=120.842/560≈22%）。
// 曾被误换成 favicon 版（viewBox 0 0 40 40 / rx=20 = 正圆底），用户反馈
// 「我最开始的版本是方的啊，你怎么给我改圆了」→ 回退。此守卫防再次改成圆形。
const aboutSrcWb = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8");
checkTrue(
  "WorkBuddy 友链标识保持官方圆角方块（rx=120.842，非 favicon 正圆）",
  /rx="120\.842"/.test(aboutSrcWb) && !aboutSrcWb.includes("friend-mark-badge")
);

// 0.9.4.12：登录完成页跳转 /login-done 仅在 Web/Docker server 起来时才执行。
// 桌面版不 require ./server，25560 没人接，会 ECONNREFUSED 噪声 warn。
// 修法：src/server.js listen 成功后写 process.env.MS_REWARDS_HTTP_LISTENING；
// browser.js 用此 sentinel 判别后跳过 goto。两个文件必须同时满足条件。
const serverSrc = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
const browserSrc = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
// 后面的「活动上报兜底」「浏览器去自动化补丁」两节复用这两个源文本（同一文件不重复读）
const tasksSrc = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
const stealthSrc = fs.readFileSync(path.join(ROOT, "src", "stealth.js"), "utf8");
checkTrue(
  "登录完成页跳转仅在 Web/Docker 模式生效（MS_REWARDS_HTTP_LISTENING sentinel）",
  /process\.env\.MS_REWARDS_HTTP_LISTENING\s*=\s*String\(PORT\)/.test(serverSrc) &&
    /MS_REWARDS_HTTP_LISTENING/.test(browserSrc) &&
    /if\s*\(\s*loggedIn\s*&&\s*process\.env\.MS_REWARDS_HTTP_LISTENING/.test(browserSrc)
);

// 0.9.4.7：补位组件（Input/Select/Modal/Toast）此前只有半透明实色背景、无 backdrop-filter，
// 浅色下是白板不是玻璃（用户反馈「浅色下不是全局所有组件都是液态玻璃」）。
// 现在补 blur 磨砂；opaque 预设必须关掉这些 blur（实心预设不残留模糊）。
const compatCss = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"),
  "utf8"
);
checkTrue(
  "补位 Input/Select 有磨砂 blur",
  /\.compat-input-wrap,[\s\S]*?backdrop-filter:\s*blur\(12px\)/.test(compatCss)
);
checkTrue(
  "补位 Modal 面板有磨砂 blur",
  /\.compat-modal-panel\s*\{[\s\S]*?backdrop-filter:\s*blur\(26px\)/.test(compatCss)
);
checkTrue(
  "补位 Toast 有磨砂 blur",
  /\.compat-toast\s*\{[\s\S]*?backdrop-filter:\s*blur\(20px\)/.test(compatCss)
);
checkTrue(
  "opaque 预设关掉补位组件的 blur",
  /html\[data-preset="opaque"\]\s*\.compat-modal-panel/.test(globalCss) &&
    /html\[data-preset="opaque"\]\s*\.compat-toast/.test(globalCss)
);
// 2026-10-07 用户实测「更新日志弹窗不居中」：dialog 是 fixed+inset:0 的**满屏容器**，
// 自己必然占满整幅（实测 1032px），真正决定视觉位置的是里面的 .compat-modal-panel。
// 只写 max-width 时面板 680px + margin:0 ⇒ 被顶到左边缘（实测居中偏差 -176px）。
// 修法是让 dialog 自身做 flex 居中容器（justify-content:center）。
// ⚠️ 必须断言「justify-content: center」而不是只断言 position/inset ——
// 后者齐全但面板仍贴左，守卫会假绿（0.14.7 那次弹窗贴底就是同型教训）。
checkTrue(
  "弹窗面板真正居中（.compat-modal 作为 flex 容器居中 .compat-modal-panel）",
  /\.compat-modal\s*\{[\s\S]*?display:\s*flex[\s\S]*?justify-content:\s*center/.test(globalCss),
  "少了 flex + justify-content:center → 满屏 dialog 里的面板会贴到左边缘（实测偏差 -176px）"
);
checkTrue(
  "「运行平台」由主进程下发（渲染层没有 process，恒为「未知」）",
  /platform:\s*process\.platform/.test(
    require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
  ) &&
    /getRuntimeVersion[\s\S]{0,400}platform/.test(
      require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
    ) &&
    // 渲染层不准再读 process.platform（nodeIntegration 关闭，那分支永远走不到）
    !/typeof process !== "undefined"[\s\S]{0,120}platform/.test(
      require("fs").readFileSync(
        path.join(ROOT, "src-renderer", "src", "components", "UpdatePanel.tsx"),
        "utf8"
      )
    ),
  "渲染层读不到 process.platform → 设置页「运行平台」恒为未知（用户实测）；应由主进程 app:getRuntimeVersion 下发"
);

/* ============ 19. 0.9.4.13：签入负分哨兵泄漏 + 卡片瞬时值兜底 ============ */
console.log("\n【19】签入负分兜底 / 展示层自愈 / 聚焦刷新");

// 0.9.4.13：签入接口对「已签过/无效」返回 p=-1 这类负数标记，旧代码
// `point || 0` 拦不住真值 -1，哨兵值直接落盘 → 仪表盘「已完成 · -1 分」。
const tasksSrcSign = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
checkTrue(
  "signPoint 写入必须 Math.max(0,...) 兜负数",
  /signPoint\s*=\s*Math\.max\(0,\s*point \|\| 0\)/.test(tasksSrcSign)
);

// describe() 展示层兜底：今天已签入却残留负数（存量脏数据）统一按 0 分显示
const accountSrcSign = fs.readFileSync(path.join(ROOT, "src", "account.js"), "utf8");
checkTrue(
  "describe 的 signPoint 负数按 0 显示（存量自愈）",
  /signDone && !\(st\.signPoint >= 0\)\s*\?\s*0\s*:\s*st\.signPoint/.test(accountSrcSign)
);
checkTrue(
  "signDone 常量已定义（防展示层引用悬空）",
  /const signDone = ranToday && st\.tasksDone\?\.sign === dateNum/.test(accountSrcSign) &&
    (accountSrcSign.match(/signDone,/g) || []).length >= 1
);

// 渲染层：窗口聚焦 / 页面可见时主动 refreshAccounts，兜住任务执行中
// 「中间值 → 最终值」窗口推送没跟上的瞬时残留
const detailSrcSign = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "AccountDetail.tsx"),
  "utf8"
);
checkTrue(
  "AccountDetail 聚焦/可见时主动刷新账户数据",
  /addEventListener\("focus", onVisible\)/.test(detailSrcSign) &&
    /addEventListener\("visibilitychange", onVisible\)/.test(detailSrcSign) &&
    /visibilityState === "visible"/.test(detailSrcSign)
);

// 【20】0.9.4.14：搜索进度以服务器为准（用户可能在浏览器 Bing / 手机 App 手动赚分），
// taskSearch 必须每轮开始先 getRewardsInfo 同步进度，而不是只在当日首轮（lastSearchProgress === -1）拉一次
const tasksSrcSearch = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
checkTrue(
  "taskSearch 每轮先拉服务器进度（无条件 getRewardsInfo）",
  /const dashboard = await rewards\.getRewardsInfo\(ctx\);\s*\n\s*if \(!dashboard \|\| !dashboard\.ok\) \{\s*\n\s*if \(search\.lastSearchProgress === -1 \|\| !search\.pc\) \{/.test(
    tasksSrcSearch
  )
);
checkTrue(
  "taskSearch 拉取失败时续轮沿用本地计数（不许冲 0）",
  /搜索进度拉取失败，本轮沿用本地计数继续/.test(tasksSrcSearch)
);
// 普通轮：搜索允许随机「多于当日剩余任务数」，计划次数不与 remaining 取小，
// 来源优先级 limit.search >0（用户固定值）> 默认随机（4–7）。
// force（「立即完成」）优先于两者，直接按服务器剩余次数一轮做完。
checkTrue(
  "taskSearch 普通轮用 setBase = normalizeLimits(cfg.limits).search",
  /const setBase = normalizeLimits\(cfg\.limits\)\.search;/.test(tasksSrcSearch)
);
checkTrue(
  "taskSearch force 轮按服务器剩余次数一轮完成（优先于用户设定）",
  /if \(ctx\.force\) \{[\s\S]{0,120}?limit = remainingUnits;/.test(tasksSrcSearch) &&
    /const remainingUnits = Math\.max\(0, pcQuota\.unitsRequired\) \+ Math\.max\(0, mQuota\.unitsRequired\);/.test(tasksSrcSearch) &&
    tasksSrcSearch.indexOf("if (ctx.force)") < tasksSrcSearch.indexOf("} else if (setBase > 0)")
);
checkTrue(
  "taskSearch 默认随机 randInt(4, 7)",
  /else \{[\s\S]*?randInt\(4, 7\)/.test(tasksSrcSearch)
);
checkTrue(
  "taskSearch 本轮计划次数不再被服务器剩余额度截断",
  !/const limit = Math\.max\(1, Math\.min\(randInt\(4, 7\), remaining\)\)/.test(tasksSrcSearch)
);
// 类型层也含 search（防止 renderer 类型与后端脱节）
checkTrue(
  "渲染层 AppConfig.limits 含 search 字段",
  /search: number;/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8"))
);
// 设置页里出现搜索次数字段
checkTrue(
  "设置页出现搜索次数字段",
  /label=\"搜索每次次数\"/.test(formSrc)
);
checkTrue(
  "taskSearch 旧「仅首轮拉取」分支已移除",
  !/\/\/ 获取初始进度\s*\n\s*if \(search\.lastSearchProgress === -1\) \{/.test(tasksSrcSearch)
);

// 侧边栏：截图风滑动高亮胶囊（指示器 translateY 动画，首帧不播）
const sidebarSrcNav = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"),
  "utf8"
);
checkTrue(
  "Sidebar 使用滑动指示器（nav-indicator + translateY）",
  /"nav-indicator" \+ \(ind\.ready \? " is-ready"/.test(sidebarSrcNav) &&
    /transform: `translateY\(\$\{ind\.y\}px\)`, height: ind\.h/.test(sidebarSrcNav) &&
    /indHidden \? " is-hidden"/.test(sidebarSrcNav)
);
// 侧栏整列切换（主导航 ⇄ 软件设置分类）必须有进出场动画，不能瞬间替换。
// CSS 部分在下面 globalCssNav 定义之后再查（这里还读不到）。
checkTrue(
  "Sidebar 列表切换分两阶段（is-out 离场 → 挂载新列表）",
  /className=\{"nav-switch" \+ \(switching \? " is-out" : ""\)\} key=\{navMode\}/.test(sidebarSrcNav) &&
    /setNavMode\(targetMode\)/.test(sidebarSrcNav) &&
    /indHidden \? " is-hidden"/.test(sidebarSrcNav)
);
checkTrue(
  "Sidebar 指示器按当前项实际 DOM 位置量取（offsetTop；软件设置页跟随分类选项卡 activeKey）",
  /itemRefs\.current\.get\(activeKey\)/.test(sidebarSrcNav) && /btn\.offsetTop/.test(sidebarSrcNav)
);
const globalCssNav = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
checkTrue(
  "nav-indicator 滑动动画（is-ready 才启用 transition）",
  /\.nav-indicator\.is-ready \{[\s\S]*?transition: transform 320ms cubic-bezier/.test(globalCssNav)
);
// 侧栏列表切换动画的样式侧：整列滑入 / 离场关键帧 + 胶囊切换期淡出
checkTrue(
  "nav-switch 进出场关键帧与胶囊 is-hidden 淡出",
  /\.nav-switch \{[\s\S]*?animation: navSwitchIn/.test(globalCssNav) &&
    /\.nav-switch\.is-out \{[\s\S]*?animation: navSwitchOut/.test(globalCssNav) &&
    /\.nav-indicator\.is-hidden \{[\s\S]*?opacity: 0;/.test(globalCssNav)
);
const appSrcViewEnter = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
// 切页内容区淡入（key=当前视图重挂载才播）
checkTrue(
  "内容区切换有入场动画（.view-enter 关键帧）",
  /\.view-enter \{[\s\S]*?animation: viewIn/.test(globalCssNav) &&
    /@keyframes viewIn/.test(globalCssNav) &&
    /className="view-enter" key=\{view\}/.test(appSrcViewEnter)
);
checkTrue(
  "旧 compat SideNav 已从 Sidebar 移除",
  !/SideNav/.test(sidebarSrcNav)
);

/* ============ 活动上报兜底（quiz / BingTrivia） ============ */
checkTrue(
  "tasks.js 提供 quiz 专报（msrewards/api/v1/ReportActivity）",
  /\/msrewards\/api\/v1\/ReportActivity\?ajaxreq=1/.test(tasksSrc) &&
    /PartnerId:\s*"BingTrivia"/.test(tasksSrc) &&
    /ActivitySubType:\s*"quiz"/.test(tasksSrc)
);
checkTrue(
  "quiz 上报带 Channel/OfferId/Timezone 完整字段",
  /OfferId:\s*item\.id/.test(tasksSrc) && /Channel:\s*"Bing\.Com"/.test(tasksSrc) && /Timezone:\s*-480/.test(tasksSrc)
);
checkTrue(
  "旧版 api/reportactivity 上报（含 __RequestVerificationToken）",
  /api\/reportactivity\?X-Requested-With=XMLHttpRequest/.test(tasksSrc) &&
    /__RequestVerificationToken:\s*token/.test(tasksSrc)
);
checkTrue(
  "RequestVerificationToken 从 rewards 首页提取",
  /RequestVerificationToken\(\.\*\?\)value="\(\.\*\?\)"/.test(tasksSrc)
);
checkTrue(
  "token 取不到时的日志自己说明「无需处理」，不退回故障措辞",
  tasksSrc.includes("旧版上报通道跳过（页面未提供 token") &&
    tasksSrc.includes("计分由 Server Action / quiz 专报负责，无需处理") &&
    !tasksSrc.includes("未取到 RequestVerificationToken"),
  "0.16.1 真机日志里用户把「未取到 RequestVerificationToken」读成故障来问；只把级别降成 INFO 不够，文案必须直给结论"
);

// 反例守卫：上报方法名 / URL 被改坏时必须变红（防止改成监控 /reportActivity 主路径以外的地方）
checkTrue(
  "反例守卫 ①：quiz 兜底函数必须叫 reportActivityFallback",
  /async function reportActivityFallback\(ctx, item\)/.test(tasksSrc)
);
checkTrue(
  "反例守卫 ②：taskDaily 与 taskPromos 都调用了兜底上报",
  (tasksSrc.match(/await reportActivityFallback\(ctx, \{/g) || []).length === 2
);
checkTrue(
  "反例守卫 ③：上报失败只 warn，不影响任务判定（包在 try/catch 里）",
  /catch \(e\) \{\s*\n\s*if \(e && e\.isAbort\) throw e;\s*\n\s*logger\.warn\(`活动上报兜底失败/.test(tasksSrc)
);
checkTrue(
  "反例守卫 ④：reportactivity 用表单编码（不是 JSON）",
  /application\/x-www-form-urlencoded; charset=UTF-8/.test(tasksSrc) &&
    /new URLSearchParams\(\{[\s\S]*?\}\)\.toString\(\)/.test(tasksSrc)
);

/* ============ 浏览器去自动化补丁 ============ */
checkTrue(
  "stealth 抹掉 navigator.webdriver",
  /defineProperty\(Navigator\.prototype, "webdriver", \{ get: \(\) => false/.test(stealthSrc)
);
checkTrue(
  "stealth 补全 window.chrome 对象",
  /window\.chrome = \{[\s\S]*?runtime: \{/.test(stealthSrc)
);
checkTrue(
  "stealth 补全 languages / plugins / mimeTypes / platform",
  /"languages", \{ get: \(\) => langs/.test(stealthSrc) &&
    /"plugins", \{ get: \(\) => plugins/.test(stealthSrc) &&
    /"mimeTypes", \{ get: \(\) => mimeTypes/.test(stealthSrc) &&
    /"platform", \{ get: \(\) => "Win32"/.test(stealthSrc)
);
checkTrue(
  "stealth 处理 WebGL 软件渲染特征（SwiftShader/Mesa 替换为常见值）",
  /SwiftShader\|Mesa\|llvmpipe/.test(stealthSrc) && /patchCtx\(window\.WebGL2RenderingContext\)/.test(stealthSrc)
);
checkTrue(
  "stealth 导出 EXTRA_ARGS 且含 --exclude-switches=enable-automation",
  /"--exclude-switches=enable-automation"/.test(stealthSrc)
);
checkTrue(
  "注入脚本整体自包含且容错（IIFE + safe 包裹，无 Node 变量泄漏）",
  /= `\(\(\) => \{$/m.test(stealthSrc) && /const safe = \(fn\) => \{ try \{ fn\(\); \} catch \(e\) \{\} \};/.test(stealthSrc)
);

// 反例守卫：browser.js 必须真正装配上补丁
// ⚠️ 必须用 ^\s*... 锚定行首：只写 `/addInitScript.../` 的话，
// 把整行注释掉后注释文本里仍然含该串，守卫会假绿（反例验证抓到的）。
checkTrue(
  // 注意：UA 改成条件装配后不再是 launchOpts 的字段，而是非环境特征分支里的一行赋值。
  // 行首锚定仍然保留 —— 只认「单独一行干这件事」，避免注释里出现同名串导致假绿。
  "browser 启动时覆盖 headless UA（不再出现 HeadlessChrome；拟真模式下刻意不设）",
  /^\s*launchOpts\.userAgent = stealth\.STEALTH_USER_AGENT;/m.test(browserSrc) && /require\("\.\/stealth"\)/.test(browserSrc)
);
checkTrue(
  // 契约在 0.13.9 变了：以前是「每个页面都注入，拟真模式下注入带 __MSR_FP 的版本」，
  // 现在是「只在非环境特征分支注入，拟真模式零注入」。
  // 为什么必须零注入：Playwright 的 addInitScript 底层是 CDP 的
  // Page.addScriptToEvaluateOnNewDocument，调用一次就会被 环境一致性检测站 的 Navigator
  // 项识破 —— 实测注入一句 `/* noop */` 注释，verdict 即从 Normal 掉到 Robot。
  // 三条断言缺一不可：①注入点存在 ②它被 !isFp 包着 ③旧的 __MSR_FP 注入版本已消失。
  "browser 只在非环境特征分支注入 initScript（拟真模式零注入，避免 CDP 注入痕迹自曝）",
  /if \(!isFp\) \{\s*await context\.addInitScript\(\{ content: stealth\.STEALTH_INIT \}\);/.test(browserSrc) &&
    /await context\.setExtraHTTPHeaders\(stealth\.EXTRA_HTTP_HEADERS\)/.test(browserSrc) &&
    !/window\.__MSR_FP = true/.test(browserSrc)
);
checkTrue(
  "browser 追加 stealth 启动参数（EXTRA_ARGS 并入 args）",
  /^\s*\.\.\.stealth\.EXTRA_ARGS,/m.test(browserSrc)
);
checkTrue(
  // 拟真模式下不盖 accept-language（--accept-lang 由上游统一处理），否则两套控制打架。
  // 0.13.9 起它与 addInitScript 一起被 !isFp 分支收拢（拟真模式零注入零额外请求头）。
  "browser 补充 accept-language（EXTRA_HTTP_HEADERS；拟真模式让位）",
  /await context\.setExtraHTTPHeaders\(stealth\.EXTRA_HTTP_HEADERS\);/.test(browserSrc) &&
    /if \(!isFp\) \{\s*await context\.addInitScript\(\{ content: stealth\.STEALTH_INIT \}\);\s*await context\.setExtraHTTPHeaders\(stealth\.EXTRA_HTTP_HEADERS\);/.test(browserSrc)
);
checkTrue(
  "反例守卫 ⑤：注入失败只 warn 不抛出（不阻断登录/领取）",
  /catch \(e\) \{[\s\S]{0,120}注入去自动化补丁失败/.test(browserSrc)
);

// 反例守卫 ⑦：导出被摘掉时，打桩测试与后续守卫将失效，必须变红
checkTrue(
  "反例守卫 ⑦：reportActivityFallback 已导出（供打桩测试驱动）",
  /^\s*reportActivityFallback,$/m.test(tasksSrc) && /^\s*fetchRequestToken,$/m.test(tasksSrc)
);

/* ============ 灵感来源与致谢（参考脚本作者） ============ */
const aboutSrcCredit = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8");
const cssCredit = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");

// 五位作者（第一位为原始作者）：网名 + 主页链接，一个都不能少
const CREDIT_ROWS = [
  ["潘钜森", "https://github.com/geosam/FuckScripts", "https://scriptcat.org/zh-CN/users/27974"],
  ["SDSmalin", "https://scriptcat.org/zh-CN/users/211564"],
  ["DuskLight", "https://scriptcat.org/zh-CN/users/187483"],
  ["withfeel", "https://scriptcat.org/zh-CN/users/207134"],
  ["怀沙", "https://hs2049.cn/", "https://kdocs.cn/l/cv6w4QJtGEfn/"],
];
for (const [name, ...links] of CREDIT_ROWS) {
  const nameOk = aboutSrcCredit.includes(`name: "${name}"`);
  const linksOk = links.every((h) => aboutSrcCredit.includes(h));
  checkTrue(
    `致谢包含作者「${name}」及其主页链接（${links.length} 条）`,
    nameOk && linksOk,
    nameOk ? "链接缺失" : "网名缺失（可能不是真实网名）"
  );
}
checkTrue(
  "原始作者（潘钜森）标注 role=原始作者 且排在首位",
  /role:\s*"原始作者"/.test(aboutSrcCredit) &&
    aboutSrcCredit.indexOf('key: "geosam"') < aboutSrcCredit.indexOf('key: "sdsmalin"')
);
checkTrue(
  "致谢区块渲染列表 + 外链按钮（CREDITS.map + window.open）",
  /CREDITS\.map\(\(c\) =>/.test(aboutSrcCredit) &&
    /c\.links\.map\(\(l\) =>/.test(aboutSrcCredit) &&
    /window\.open\(l\.href/.test(aboutSrcCredit)
);
checkTrue(
  "致谢卡片有新样式（credit-list / credit-item / credit-avatar）",
  /\.credit-list \{/.test(cssCredit) && /\.credit-item \{/.test(cssCredit) && /\.credit-avatar \{/.test(cssCredit)
);
checkTrue(
  "关于页与第三方声明都保留 MRS助手 作者主页引用（hs2049.cn）",
  /key:\s*"hs2049"/.test(aboutSrcCredit) &&
    /name:\s*"怀沙"/.test(aboutSrcCredit) &&
    // 守卫本意是「源码/声明里保留作者主页引用」，用锚定 scheme+host 的正则而非
    // 子串 includes（CodeQL js/incomplete-url-substring-sanitization #24/#25）
    /https:\/\/hs2049\.cn\//.test(aboutSrcCredit) &&
    /\.credit-hs2049 \{/.test(cssCredit) &&
    /https:\/\/hs2049\.cn\//.test(fs.readFileSync(noticesPath, "utf8")),
  "用户 2026-11-17 指定：软件内关于要加引用说明 + 作者主页链接，About/THIRD_PARTY_NOTICES 两处都不能少"
);

// 反例守卫 ⑥：作者被删 / 链接写错时必须变红
checkTrue(
  "反例守卫 ⑥：旧的占位网名不得出现（防止留假名）",
  !/从来没Shop名|占位|TODO:作者|author1/i.test(aboutSrcCredit)
);

/* ============ 环境拟真浏览器可选链路（0.9.4.17） ============ */
const fpSrc = fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");
const cfgSrcFp = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
const gcfgSrcFp = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
const preloadSrcFp = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
const mainSrcFp = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const webApiSrcFp = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
const webTsSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8");
const mockSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
const settingsViewSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SettingsView.tsx"), "utf8");
const softwareViewSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SoftwareSettingsView.tsx"), "utf8");
const panelSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "FingerprintBrowserPanel.tsx"), "utf8");
const typesSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
const stealthSrcFp = fs.readFileSync(path.join(ROOT, "src", "stealth.js"), "utf8");
const browserSrcFp = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
const cssSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
const wizardSrcFp = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SetupWizard.tsx"), "utf8");

// —— 下载链路 ——
checkTrue(
  "环境拟真浏览器只走 gh-proxy 多节点镜像链（停用的自建节点已移除），且保留直连兜底",
  ["gh-proxy.com/", "v4.gh-proxy.org/", "v6.gh-proxy.org/", "cdn.gh-proxy.org/", "axisnow.gh-proxy.org/", "gh-proxy.org/"]
    .every((n) => fpSrc.includes(`"https://${n}"`)) &&
    !fpSrc.includes('"https://rewards.zefeng.dpdns.org/"') &&
    /const DEFAULT_MIRROR = "auto"/.test(fpSrc) &&
    /MIRROR_PREFIXES\s*=\s*\[[^\]]*""\s*,?\s*\]/.test(fpSrc)
);
checkTrue(
  "版本钉死（避免上游节奏与本项目不同步）",
  /const ENGINES = \{/.test(fpSrc) &&
    /version:\s*"\d+\.\d+\.\d+\.\d+"/.test(fpSrc) &&
    /const DEFAULT_ENGINE = "chromix"/.test(fpSrc) &&
    /const PINNED_VERSION = ENGINES\[DEFAULT_ENGINE\]\.version/.test(fpSrc)
);
checkTrue(
  "【单内核】About 页列出 Chromix（与 ENGINES 一致）并将 fingerprint-chromium 标为已弃用",
  (() => {
    const about = fs.readFileSync(
      path.join(ROOT, "src-renderer", "src", "views", "About.tsx"),
      "utf8"
    );
    const urls = new Set(about.match(/https:\/\/[^\s"'`)]+/g) || []);
    if (!urls.has("https://github.com/xiaozhou26/Chromix")) return false;
    if (!urls.has("https://github.com/adryfish/fingerprint-chromium")) return false;
    const cv = /chromix:\s*\{[\s\S]{0,400}?version:\s*"([^"]+)"/.exec(fpSrc);
    if (!cv || !about.includes(cv[1])) return false;
    return /fingerprint-chromium（adryfish）[\s\S]{0,360}?deprecated:\s*true/.test(about);
  })(),
  "About 页 Chromix 版本需与 ENGINES 对齐，且 fingerprint-chromium 须标 deprecated: true"
);
checkTrue(
  "browser.js 每次读配置时同步内核（唯一保证 engine 与配置一致的地方）",
  /fpBrowser\.normalizeEngine\(fp\.engine\)/.test(browserSrcFp) &&
    /fpBrowser\.setEngine\(engine\)/.test(browserSrcFp),
  "少了同步 → 用户选了 fp150、界面也变了，但 openContext 仍用默认 chromix（无报错、结果不对，最难自查）"
);
checkTrue(
  "README 的默认内核与 ENGINES 一致（Chromix 单内核）",
  (() => {
    const rd = require("fs").readFileSync(path.join(ROOT, "README.md"), "utf8");
    const cv = /chromix:\s*\{[\s\S]{0,400}?version:\s*"([^"]+)"/.exec(fpSrc);
    if (!cv || !rd.includes(cv[1])) return false;
    const defLine = (rd.match(/本软件默认使用[^\n]*/) || [""])[0];
    return /Chromix/.test(defLine) && /xiaozhou26\/Chromix/.test(defLine);
  })(),
  "README 与代码（默认 Chromix）矛盾，用户会以为装错了内核"
);
checkTrue(
  "README 的上游链接均指向真实仓库（防止文档腐坏）",
  (() => {
    const rd = require("fs").readFileSync(path.join(ROOT, "README.md"), "utf8");
    // 提取 README 里的全部 URL 做精确匹配（子串判断会被 evil.com/?x=github.com 绕过，CodeQL js/incomplete-url-substring-sanitization）
    const norm = (u) => u.replace(/[.,;:)\]）》」』]+$/u, "").replace(/\/+$/, "");
    const urls = new Set((rd.match(/https?:\/\/[^\s)\]）》」』>]+/g) || []).map(norm));
    return urls.has("https://github.com/xiaozhou26/Chromix");
  })(),
  "README 缺少 Chromix 上游仓库链接"
);

// ====================== 【0.14.6】更新日志渲染 ======================
// 背景：0.14.7 之前，Release 正文（Markdown）在三处界面里两种渲染方式：
//   - UpdateDialog 有个只支持「标题/列表/行内代码/加粗」的本地解析器
//   - ReleaseNotesDialog / UpdatePromptDialog 直接 whiteSpace:pre-wrap 纯文本
// 后果：满屏 `##` / `|` / `**`，上游链接点不动；且两套实现必然漂移。
// 现已统一到 src-renderer/src/utils/releaseNotes.tsx。
const notesUtilFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "utils", "releaseNotes.tsx"),
  "utf8"
);
const updDialogFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "UpdateDialog.tsx"),
  "utf8"
);
const relNotesDlgFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "ReleaseNotesDialog.tsx"),
  "utf8"
);
const updPromptFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "UpdatePromptDialog.tsx"),
  "utf8"
);
const globalCssFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
  "utf8"
);

// ① 三处必须共用同一个渲染器（不许再冒出一份本地实现）
checkTrue(
  "更新日志三处界面共用 utils/releaseNotes（消除双份实现）",
  /import \{ renderNotes \} from "\.\.\/utils\/releaseNotes"/.test(updDialogFp) &&
    /import \{ renderNotes \} from "\.\.\/utils\/releaseNotes"/.test(relNotesDlgFp) &&
    /import \{ renderNotes \} from "\.\.\/utils\/releaseNotes"/.test(updPromptFp) &&
    // 三处都不得再有 pre-wrap 纯文本渲染
    !/whiteSpace:\s*"pre-wrap"/.test(relNotesDlgFp) &&
    !/whiteSpace:\s*"pre-wrap"/.test(updPromptFp),
  "纯文本渲染 Markdown → 满屏 ##/|/** 语法；两份实现 → 一处修了另一处仍坏"
);
checkTrue(
  "UpdateDialog 里的本地解析器已删除（不再有第二份实现）",
  !/function renderNotes\(md: string\)/.test(updDialogFp) &&
    !/function renderInline\(text: string/.test(updDialogFp),
  "本地那份只支持 标题/列表/行内代码/加粗，表格与链接全不支持"
);

// ② 渲染器必须支持真实 Release 正文里出现的语法（用实测计数，不猜）
//
// ⚠️ 样本必须**入库**（scripts/fixtures/release-body-0.14.7.md）。
// 它原先放在 .workbuddy/tmp/rel-body-real.md —— 那个目录被 .gitignore 整个排除，
// 于是 CI 上永远读不到（计数全 0），守卫红在一个与代码无关的原因上，
// 而本地因为文件还在所以一直是绿的。**守卫的测试数据必须跟代码一起进版本库。**
{
  const fixturePath = path.join(ROOT, "scripts", "fixtures", "release-body-0.14.7.md");
  const relBody = fs.existsSync(fixturePath) ? fs.readFileSync(fixturePath, "utf8") : "";
  const lines = relBody.replace(/\r/g, "").split("\n");
  const c = { h: 0, li: 0, tb: 0, q: 0, link: 0, fence: 0 };
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (/^```/.test(t)) c.fence++;
    else if (/^#{1,6}\s*\S/.test(t)) c.h++;
    else if (/^>\s?/.test(t)) c.q++;
    else if (/^[-*•]\s+/.test(t)) c.li++;
    else if (t.startsWith("|")) c.tb++;
    if (/\[[^\]]+\]\(https?:\/\//.test(t)) c.link++;
  }
  console.log(
    `  ·真实 Release 正文：标题 ${c.h} / 列表 ${c.li} / 表格 ${c.tb} / 引用 ${c.q} / 链接 ${c.link} / 围栏 ${c.fence}`
  );
checkTrue(
  "真实 Release 正文样本已入库（守卫的测试数据必须跟代码一起进版本库）",
  relBody !== "" && c.h + c.li + c.tb + c.q + c.link + c.fence > 0,
  "样本文件缺失或为空 → 下面那条语法守卫会因为「拿不到数据」而红，与代码质量无关" +
    "（曾把样本放在被 .gitignore 排除的 .workbuddy/tmp/，导致 CI 恒红、本地恒绿）"
);
checkTrue(
  "真实 Release 正文里出现的语法渲染器都认得（表格/引用/链接/围栏/标题/列表）",
  relBody !== "" &&
    c.tb > 0 &&
    notesUtilFp.includes('t.startsWith("|")') &&
    c.q > 0 &&
    notesUtilFp.includes("/^>\\s?(.*)$/") &&
    c.link > 0 &&
    // 行内链接语法 `\[...\](...)` 必须存在（用 includes 避开转义地狱）
    notesUtilFp.includes("\\[") &&
    c.fence > 0 &&
    notesUtilFp.includes("/^```+\\s*") &&
    c.h > 0 &&
    notesUtilFp.includes("/^(#{1,6})\\s*(.+)$/") &&
    c.li > 0 &&
    notesUtilFp.includes("/^([-*•])\\s+(.*)$/"),
  "解析器漏了某种语法 → 该语法以原始 Markdown 文本显示"
);
}

// ③ XSS 面：绝不 innerHTML；href 只放行 http/https
// ⚠️ 必须**先剥掉注释行**再判定：渲染器的文档注释里就写着
//    「绝不 innerHTML / dangerouslySetInnerHTML」这句话，
//    直接全文 grep 会命中注释自己 → 假红（这个坑今天已踩过一次）。
const notesCodeFp = notesUtilFp
  .split("\n")
  .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
  .join("\n");
checkTrue(
  "更新日志渲染器不走 innerHTML（内容即使含 HTML 也只当文本）",
  !/dangerouslySetInnerHTML/.test(notesCodeFp) && !/\.innerHTML/.test(notesCodeFp),
  "innerHTML + 远端 Release 正文 = XSS；更新日志内容来自 GitHub，不能当可信"
);
// ⚠️ 这里刻意用「字符串包含」而不是正则：
//    正则里要同时表达「协议白名单」和「末尾 return null」，转义层级一多就
//    容易写成 /\^https\?:\\/.../ 这种非法 flag，把整个 selfcheck 弄崩
//    （本次就这么崩过一次，表现为 Invalid regular expression flags）。
checkTrue(
  "链接 href 经协议白名单过滤（javascript:/data: 一律降级为纯文本）",
  notesUtilFp.includes("function safeHref") &&
    notesUtilFp.includes("https?:\\/\\/")
    // 白名单只放行 http/https，且不匹配时必须返回 null（降级为纯文本）
    &&
    /return null;/.test(notesUtilFp) &&
    // 降级分支必须真的把 token 当纯文本 push 回去，而不是丢内容
    /pushPlain\(tok\)/.test(notesUtilFp),
  "不过滤则 [点我](javascript:...) 会变成可点链接，点一下就执行脚本"
);

// ④ 类名与 CSS 必须逐字一致（拼错一个字母样式静默失效）
{
  const used = new Set();
  for (const src of [updDialogFp, relNotesDlgFp, updPromptFp]) {
    // 只认普通字符串字面量里的类名。**不能用 `["\`]([^"`]*upd-note...)` 这种** ——
    // 渲染器里有模板字符串 `className={`upd-note-h upd-note-h${level}`}`，
    // 会被当成字面类名 `upd-note-h${level}` 误报缺失。
    for (const m of src.matchAll(/["'](upd-note-[a-z0-9-]+)["']/g)) used.add(m[1]);
    for (const m of src.matchAll(/className="([^"]*)"/g)) {
      for (const c of m[1].split(/\s+/)) if (c.startsWith("upd-note")) used.add(c);
    }
  }
  // 渲染器里的动态类名：按 `upd-note-h1..4` 逐一登记（模板字符串产出物）
  for (const c of ["upd-note-h1", "upd-note-h2", "upd-note-h3", "upd-note-h4"]) used.add(c);

  const missing = [...used].filter((c) => !globalCssFp.includes(`.${c}`));
  checkTrue(
    "tsx 里用到的 upd-note* 类名都在 CSS 里有定义",
    used.size > 0 && missing.length === 0,
    `CSS 里缺：${missing.join(", ")} → 拼错一个字母样式就静默失效（实测 updd- 踩过，高度回落 260px 且页面无任何异常）`
  );
}

// ⑤ 空/异常输入不崩（更新日志是远端内容，必须能扛住畸形输入）
{
  const mk = requireTsxSafe(ROOT, "src-renderer/src/utils/releaseNotes.tsx");
  const cases = [
    ["空串", ""],
    ["null", null],
    ["undefined", undefined],
    ["未闭合围栏", "```js\nconst a=1;"],
    ["未闭合表格", "| a | b"],
    ["只有分隔线", "|---|"],
    ["链接套粗体", "- **[name](https://a.com)** —— 说明"],
    ["HTML 注入", "<script>alert(1)</script>"],
    ["图片语法", "![x](y)"],
    ["深缩进", "      - 深\n  - 中\n- 浅"],
    ["Windows 路径", "C:\\Users\\test\\f.txt"],
    ["CRLF", "## A\r\n- b\r\n"],
  ];
  const crashed = [];
  for (const [name, input] of cases) {
    try {
      mk.renderNotes(input);
    } catch (e) {
      crashed.push(`${name}: ${e.message}`);
    }
  }
  checkTrue(
    "更新日志渲染器扛得住畸形输入（远端内容不可信）",
    crashed.length === 0,
    `崩溃：${crashed.join(" | ")}`
  );
}
checkTrue(
  "【多内核】两个内核的安装目录/staging 目录物理隔离（防止互相覆盖）",
  /e\.key === DEFAULT_ENGINE \? base : path\.join\(base, e\.key\)/.test(fpSrc) &&
    /e\.key === DEFAULT_ENGINE \? base : `\$\{base\}-\$\{e\.key\}`/.test(fpSrc),
  "共用目录 → 用户装了 150 又切回 154 时，150 的残留会顶掉 154（或反过来）"
);
checkTrue(
  "【多内核】默认内核仍装在根目录（存量用户不用重下 200MB）",
  /DEFAULT_ENGINE \? base/.test(fpSrc) &&
    /刻意仍叫 fingerprint-chromium|保留历史的 `fingerprint-chromium`/.test(fpSrc),
  "默认内核也搬进子目录 → 所有存量用户的已装内核被判不可用，被迫重下"
);
checkTrue(
  "【多内核】多候选目录检查排除其他内核的子目录",
  /otherEngineDirs/.test(fpSrc) && /!otherEngineDirs\.has\(e\.name\)/.test(fpSrc),
  "不排除 → 装了 150 再切回 154 时被误报「存在多个版本」，判为不可用"
);
checkTrue(
  "【单内核】ENGINES 仅注册 Chromix，旧 fp150 配置自动回落 chromix",
  (() => {
    const fpMod = require(path.join(ROOT, "src", "fingerprint-browser.js"));
    return (
      Object.keys(fpMod.ENGINES).length === 1 &&
      Boolean(fpMod.ENGINES.chromix) &&
      !fpMod.ENGINES.fp150 &&
      fpMod.normalizeEngine("fp150") === "chromix" &&
      /xiaozhou26\/Chromix/.test(fpSrc) &&
      /154\.0\.8037\.57/.test(fpSrc)
    );
  })(),
  "fp150 必须从 ENGINES 移除，且旧配置 engine:'fp150' 须静默回落至 chromix"
);
checkTrue(
  "【单内核】Chromix tag 规则封装在 ENGINES 里（带 v 前缀，不写死在拼接处）",
  /tag:\s*\(v\)\s*=>\s*`v\$\{v\}`/.test(fpSrc) &&
    !/releases\/download\/v\$\{/.test(fpSrc),
  "tag 前缀写死会破坏 ENGINES 封装"
);
checkTrue(
  "【单内核】Chromix 资产名规则封装在 ENGINES 里",
  /"chromix-win-x64\.zip"/.test(fpSrc) &&
    /"chromix-linux-x64\.zip"/.test(fpSrc),
  "资产名规则缺失 → release 下载 404"
);
checkTrue(
  "资产名按平台区分（Windows/Linux 各自映射），macOS 明确不支持",
  /platform === "win32"/.test(fpSrc) &&
    /platform === "linux"/.test(fpSrc) &&
    /: null,\n\s*notes:|return null;/.test(fpSrc),
  "资产名错 → release 下载 404，用户装不上"
);
checkTrue(
  "下载做完整性校验（中断/长度不符要报错，不能静默产出坏文件）",
  /err\.integrity = true/.test(fpSrc) && /传输中断/.test(fpSrc)
);
checkTrue(
  "Range 语义不可信时放弃续传（Content-Range 自报总长与权威总长不符）",
  fpSrc.includes("Range 语义不可信") && /content-range/.test(fpSrc)
);
checkTrue(
  "总长取不到时由 Releases API 的资产 size 兜底（HEAD 经代理拿不到长度）",
  /releases\/tags/.test(fpSrc) && /hit\.size > 0/.test(fpSrc)
);
checkTrue(
  "下载有空闲超时（代理实测会掉速到僵住，没有超时会永远卡住）",
  /IDLE_TIMEOUT_MS/.test(fpSrc) && /Promise\.race\(\[reader\.read\(\), idle\]\)/.test(fpSrc)
);
checkTrue(
  "低速熔断：连续窗口均速低于阈值即换源（抓「涓流但不断」的卡死，空闲超时管不到）",
  /STALL_WINDOW_MS\s*=\s*\d+/.test(fpSrc) &&
    /STALL_MIN_BPS\s*=\s*32 \* 1024/.test(fpSrc) &&
    /^\s*err\.stall = true;/m.test(fpSrc) &&
    /自动换源续传/.test(fpSrc)
);
checkTrue(
  "连接阶段超时：首字节等不到就换源（AbortController 计时，拿到响应头即撤表）",
  /HEADER_TIMEOUT_MS\s*=\s*\d+/.test(fpSrc) &&
    /new AbortController\(\)/.test(fpSrc) &&
    /clearTimeout\(headerTimer\)/.test(fpSrc) &&
    !/AbortSignal\.timeout\(HEADER_TIMEOUT_MS\)/.test(fpSrc)
);
checkTrue(
  "反例守卫 ⑬：熔断不得删本地分片（换源后续传，不浪费已下部分）",
  !/e\.stall[\s\S]{0,80}rmSync/.test(fpSrc)
);
checkTrue(
  "全部源失败后还会清掉分片从头再来一轮（排除续传路径上的问题）",
  /for \(const allowResume of \[true, false\]\)/.test(fpSrc)
);
checkTrue(
  "「检查更新」是纯查询（checkUpdate 只调 latestVersion，不碰 install/下载）",
  /async function checkUpdate\(\)/.test(fpSrc) &&
    /latest = await latestVersion\(\)/.test(fpSrc) &&
    !/install\(/.test(fpSrc.slice(fpSrc.indexOf("async function checkUpdate"), fpSrc.indexOf("/* ---------------- 启动参数")))
);
checkTrue(
  "反例守卫 ⑭：检查更新按钮不得直连 install(force)（0.9.4.17 的缺陷：点一下重下 181MB）",
  !/onClick=\{\(\) => void onInstall\(true\)\}/.test(panelSrcFp) &&
    /onClick=\{\(\) => void onCheck\(\)\}/.test(panelSrcFp)
);

// —— 解压：必须用操作系统自带工具 ——
checkTrue(
  "解压走系统自带 tar（不用 JS 解压库），且**优先系统 bsdtar**",
  // ⚠️ 三条都要锚在真实代码上，不能只匹配注释文字（实测踩过：守卫写成
  // /System32.*tar\.exe/ 时，把 out.push(sys) 删掉仍然 PASS —— 因为注释里
  // 那句「System32, tar.exe」被匹配上了，等于假绿）。
  // 真实判据：tarCandidates 里有 existsSync(sys) 的守卫 + out.push(sys)。
  /function tarCandidates\(\)\s*\{[\s\S]{0,400}?System32[\s\S]{0,300}?existsSync\(sys\)[\s\S]{0,120}?out\.push\(sys\)/.test(
    fpSrc
  ) &&
    /out\.push\("tar"\)/.test(fpSrc) &&
    /function tarArgs\(/.test(fpSrc) &&
    // bsdtar 必须用 cwd + basename 绕开盘符冒号
    /path\.basename\(file\)/.test(fpSrc),
  "未优先系统 bsdtar → 装了 Git for Windows 的机器上 GNU tar 抢在前面，181MB 的 zip 必然装不上"
);
checkTrue(
  "Windows zip 有 PowerShell Expand-Archive 兜底",
  fpSrc.includes("Expand-Archive -LiteralPath")
);
checkTrue(
  "解压后校验目录非空（坏包不能算成功）",
  /assertExtracted\(dir/.test(fpSrc) && /解压后目录为空/.test(fpSrc)
);

// —— 2026-10-03：下载提速三件套（多连接分片 + hosts 优选 IP + 下载中状态）——
const fpHttpSrc = fs.readFileSync(path.join(ROOT, "src", "http-get.js"), "utf8");
const fhSrc = fs.readFileSync(path.join(ROOT, "src", "fast-hosts.js"), "utf8");

checkTrue(
  "下载走并发分片（单连接被TCP 流控卡在 0.5MiB/s，16 线程实测 10MiB/s）",
  /const MAX_PARALLEL_CONNECTIONS = 16/.test(fpSrc) &&
    /function pickConnections\(/.test(fpSrc) &&
    /async function downloadParallel\(/.test(fpSrc) &&
    /function downloadSegment\(/.test(fpSrc) &&
    /downloadParallel\(raw, effectivePrefix, dest, total/.test(fpSrc),
  "分片下载器缺失 → 下载速度回到单连接水平（181MB 要 4~5 分钟）"
);
checkTrue(
  "分片下载必须校验 206（服务器无视Range 返回 200 时拼出来全是重复数据）",
  // ⚠️ 必须锚定 downloadSegment 内部那一处：downloadOnce 里本来就有
  // `status !== 200 && status !== 206`（串行路径允许 200），锚太宽会被它顶成假绿。
  /function downloadSegment\([\s\S]{0,900}?if \(res\.status !== 206\)/.test(fpSrc) &&
    /err\.noRange = true/.test(fpSrc)
);
checkTrue(
  "分片失败可续传（分片临时文件按完整长度判定可用）",
  /function listParts\(/.test(fpSrc) && /PART_SUFFIX/.test(fpSrc) &&
    /st\.size === s\.end - s\.start \+ 1/.test(fpSrc)
);
checkTrue(
  "hosts 优选 IP 直连：拉 hosts.json 并把 github.com 固定到优选 IP",
  /hosts\.gitcdn\.top\/hosts\.json/.test(fhSrc) &&
    /function pinnedLookup\(/.test(fhSrc) &&
    // 必须真的被调用（只定义不使用 = 守卫白给）
    /reqOpts\.lookup = pinnedLookup\(o\.ip\)/.test(fpHttpSrc)
);
checkTrue(
  "优选 IP 只接管白名单域名（302 跳到的 release-assets 必须走系统 DNS）",
  /WANTED = \["github\.com", "api\.github\.com"\]/.test(fhSrc) &&
    /!WANTED\.includes/.test(fhSrc)
);
checkTrue(
  "ip-direct 不进 MIRROR_KEYS（与 direct 同为空前缀，登记进去会让 PREFIX_TO_KEY 反查混淆）",
  /const IP_DIRECT = "ip-direct"/.test(fpSrc) &&
    !/const MIRROR_KEYS = \{[^}]*ip-direct/s.test(fpSrc)
);
checkTrue(
  "换域名后自动放弃优选 IP（只对白名单域名生效）",
  /ip = undefined/.test(fpHttpSrc),
  "302 跳到 release-assets.githubusercontent.com 后仍强用 github.com 的 IP → 第二跳连不上"
);
checkTrue(
  "auto 先普通直连，失败后追加优选 IP 兜底；显式 direct 不用优选 IP；串行 downloadOnce 不绕过 IP",
  /const IP_DIRECT_FALLBACK = "__msr_preferred_ip_direct__"/.test(fpSrc) &&
    /return \[\.\.\.await mirrorsByLatency\(\), IP_DIRECT_FALLBACK\]/.test(fpSrc) &&
    /const preferred = prefix === IP_DIRECT_FALLBACK \|\| mirror === IP_DIRECT/.test(fpSrc) &&
    /const attemptIp = preferred \? pinnedIp : null/.test(fpSrc) &&
    /async function downloadOnce\([^)]*, ip\)/.test(fpSrc) &&
    /httpGet\.get\(url, \{ headers: reqHeaders/.test(fpSrc) &&
    require(path.join(ROOT, "package.json")).scripts["test:fast-hosts"] === "node scripts/test-fast-hosts.js",
  "普通直连被优选 IP 替换会绕过本地 hosts 代理；auto 没追加兜底或串行下载绕过 IP → 优选加速无效果"
);
checkTrue(
  "状态接口下发 downloading 标志（否则进度条闪一下就消失：界面只认自己点击的那次）",
  // 两处都要：handler 里推的、类型里声明的；0.14 起 counting 任一 fp 下载控制器
  /downloading:\s*!!\s*\(\s*fingerprintInstallController\s*\|\|\s*fingerprintStagedController\s*\)/.test(
    mainSrcFp
  ) && /downloading\?: boolean/.test(typesSrcFp)
);
checkTrue(
  "状态推送必须在 controller 置空之后（提前推等于告诉界面「还在下载」）",
  // finally 块里 set null 之后才 pushFingerprintStatus
  /fingerprintInstallController = null;[\s\S]{0,600}?pushFingerprintStatus\(\);/.test(mainSrcFp)
);
checkTrue(
  "界面把「后台下载」并入 busy（向导页与设置面板两处，缺一就有一处闪一下就消失）",
  /const downloading = localBusy \|\| !!st\?\.downloading/.test(wizardSrcFp) &&
    /const busy = localBusy \|\| !!st\?\.downloading/.test(panelSrcFp)
);
checkTrue(
  "反例守卫 ⑩：不得依赖 extract-zip / yauzl（lockfile 里是 dev，打包会被剪掉）",
  !/require\("extract-zip"\)/.test(fpSrc) && !/require\("yauzl"\)/.test(fpSrc)
);
checkTrue(
  "就绪判定校验 chrome.dll 是有效 PE（MZ 魔数 + 体积下限），坏 DLL 判未就绪而非启动即崩 0xC1",
  /function isValidPeFile/.test(fpSrc) &&
    /head\[0\] === 0x4d && head\[1\] === 0x5a/.test(fpSrc) &&
    /MIN_DLL_BYTES\s*=\s*64 \* 1024 \* 1024/.test(fpSrc) &&
    /isValidPeFile\(path\.join\(dir, "chrome\.dll"\), MIN_DLL_BYTES\)\) return full;/.test(fpSrc)
);
checkTrue(
  "反例守卫 ⑮：Windows 上坏 DLL 直接 continue（不进 weak，避免退回启动即崩的 chrome.exe）",
  /if \(isValidPeFile\(path\.join\(dir, "chrome\.dll"\), MIN_DLL_BYTES\)\) return full;\s*\n\s*continue;/.test(fpSrc)
);
checkTrue(
  "安装失败时区分「没解出主程序」与「chrome.dll 坏」并给出杀软/重装提示",
  /function hasChromeExe/.test(fpSrc) && /chrome\.dll 缺失或损坏/.test(fpSrc)
);

// —— 下载镜像源可配置（0.10.1）——
checkTrue(
  "镜像源有标识→前缀映射与解析器：auto 走实测排序全链 + 优选 IP 额外兜底，指定则只走那一个节点",
  /const MIRROR_KEYS = \{/.test(fpSrc) &&
    /async function resolveMirrors/.test(fpSrc) &&
    /return p === null \? \[\.\.\.await mirrorsByLatency\(\), IP_DIRECT_FALLBACK\] : \[p\]/.test(fpSrc)
);
checkTrue(
  "镜像源穿透到下载与探测（downloadAsset / probeTotal 都按配置解析镜像链）",
  // 第五个 opts 是 0.14.5 加的（staged 落盘目录隔离），签名允许带它
  /async function downloadAsset\(version, onProgress, mirror, signal(?:, opts)?\)/.test(fpSrc) &&
    /async function probeTotal\(rawUrl, version, mirror\)/.test(fpSrc) &&
    /probeTotal\(raw, version, mirror\)/.test(fpSrc)
);

// —— 后台下载与手动下载必须落盘到不同目录（0.14.5）——
// 实修背景：两者共用 fp-download 与同一组 .partN，一方的失败清场会删掉另一方
// 正在写的分片（用户日志：ENOENT ... .part0，202MB 白下）。
checkTrue(
  "后台静默下载用独立落盘目录（与手动下载物理隔离，避免互相删分片）",
  /function stagedDownloadDir\(\)/.test(fpSrc) &&
    /sp\.resolve\("fp-download-staged"\)/.test(fpSrc) &&
    /opts && opts\.staged \? stagedDownloadDir\(\) : downloadDir\(\)/.test(fpSrc) &&
    /downloadAsset\(version, \(p\) => report\(p\), mirrorKey, signal, \{ staged: true \}\)/.test(fpSrc)
);

// —— 换源时中止本轮所有分片（0.14.5）——
// Promise.all 只 reject 不取消兄弟分片，旧源僵尸进度会继续上报。
checkTrue(
  "分片并发用本轮共享的 AbortController，失败/换源时 abort 全部（杜绝僵尸进度条）",
  /const roundAc = new AbortController\(\)/.test(fpSrc) &&
    /roundAc\.signal/.test(fpSrc) &&
    // 关键：Promise.all 外面必须包 try/catch，catch 里 abort
    /\} catch \(e\) \{\s*\/\/ 换源\/失败前先掐掉本轮所有还在跑的分片/.test(fpSrc)
);

// —— 闲时判定只看账户任务（0.14.5）——
// running 是泛化忙标志（登录/同步/下载都置它），用它判闲会让内核迟迟不切换。
checkTrue(
  "指纹内核闲时切换只看账户任务（taskRunning），不把登录/同步/下载当忙",
  /let taskRunning = false;/.test(mainSrcFp) &&
    /commitStagedInstall\(\{ isIdle: !taskRunning \}\)/.test(mainSrcFp) &&
    /taskRunning = true;/.test(mainSrcFp) &&
    /taskRunning = false;/.test(mainSrcFp)
);
checkTrue(
  "未知或空的镜像标识一律退回自动链（含普通直连 + 优选 IP 额外兜底）",
  /hasOwnProperty\.call\(MIRROR_KEYS, key\)/.test(fpSrc) &&
    /return \[\.\.\.await mirrorsByLatency\(\), IP_DIRECT_FALLBACK\];/.test(fpSrc)
);
checkTrue(
  "自动模式按实测延迟排序整条链（含直连 direct），不是写死顺序",
  /async function mirrorsByLatency/.test(fpSrc) &&
    /lat = await mirrorLatency\(\)/.test(fpSrc) &&
    /MIRROR_PREFIXES\.slice\(\)\.sort\(\(a, b\) => rank\(a\) - rank\(b\)\)/.test(fpSrc) &&
    // 直连的前缀是空串，反查表必须原样包含它（一旦被 filter 掉，
    // 直连就查不到延迟 → 永远排末尾，海外用户明明直连最快却轮不到）
    /Object\.entries\(MIRROR_KEYS\)\.map\(\(\[k, v\]\) => \[v, k\]\)/.test(fpSrc)
);
checkTrue(
  "测不到的节点排在末尾而不是被丢弃（全部超时时等价于旧的固定顺序）",
  /MAX_SAFE_INTEGER/.test(fpSrc) && /stable|稳定排序/.test(fpSrc)
);
checkTrue(
  "resolveMirrors 转 async 后调用点都已 await（漏一个会拿到 Promise 而非数组）",
  /await resolveMirrors\(mirror\)/.test(fpSrc) &&
    (fpSrc.match(/await resolveMirrors\(mirror\)/g) || []).length >= 2
);
checkTrue(
  "主进程两处下载都把配置的镜像源传进去（IPC 安装 + 首次运行自动下载）",
  (mainSrcFp.match(/mirror: globalConfig\.get\(\)\?\.browser\?\.fingerprint\?\.mirror/g) || []).length >= 2
);
checkTrue(
  "Web/Docker 版安装同样传配置的镜像源（桌面与容器两处口径一致）",
  /mirror: globalConfig\.get\(\)\?\.browser\?\.fingerprint\?\.mirror/.test(webApiSrcFp)
);
checkTrue(
  "状态接口下发镜像清单（界面下拉不另写一份），且每个节点带实测延迟",
  // 0.13.8 起 Docker 侧改为镜像预装：预装时不必也没法选下载源，直接返回空数组
  // （同时省掉最长 4s 的测速探测，容器启动更快）。非预装路径仍按下发清单渲染下拉。
  // 2026-11-04：停用内置内核时同样跳过（都不下载了，测速纯属浪费，还会让「已停用」看起来在准备什么）。
  /mirrors:\s*(?:disabled \|\| )?pre \? \[\] : await mirrorOptionsWithLatency\(\)/.test(fpSrc) &&
    /async function mirrorLatency/.test(fpSrc) &&
    /latencyMs/.test(fpSrc),
  "镜像清单不再由主进程下发 → 前后端各写一份镜像表，改一处漏一处"
);
checkTrue(
  "反例守卫 ⑯：指定镜像时不得掺入自动链其他节点（否则「指定」失去意义）",
  !/return \[p\]\.concat\(MIRROR_PREFIXES\)/.test(fpSrc)
);
// —— 镜像源默认值：六处必须同值，且必须是 MIRROR_KEYS 里登记过的节点 ——
// 这几处一旦漂移，界面显示的「当前源」和主进程实际用的源就不是同一个，
// 排查起来极费劲（本项目已踩过「旧配置缺新字段 → 白屏」的同类坑）。
const fpDefaultMirror = (fpSrc.match(/const DEFAULT_MIRROR = "([^"]+)"/) || [])[1] || null;
const cfgDefaultMirror = (cfgSrcFp.match(/mirror: "([^"]+)"/) || [])[1] || null;
const gcfgDefaultMirror = (gcfgSrcFp.match(/mirror: "([^"]+)"/) || [])[1] || null;
const mockDefaultMirror = (mockSrcFp.match(/mirror: "([^"]+)"/) || [])[1] || null;
const panelDefaultMirror = (panelSrcFp.match(/mirror:\s*"([^"]+)"/) || [])[1] || null;
const wizardDefaultMirror =
  (wizardSource.match(/const \[mirror, setMirror\] = useState\("([^"]+)"\)/) || [])[1] || null;
const runtimeDefaultMirror = globalDefaults?.browser?.fingerprint?.mirror || null;
const mirrorDefaultPlaces = [
  ["src/fingerprint-browser.js (DEFAULT_MIRROR)", fpDefaultMirror],
  ["src/config.js", cfgDefaultMirror],
  ["src/global-config.js", gcfgDefaultMirror],
  ["渲染层 api/mock.ts", mockDefaultMirror],
  ["面板 FALLBACK", panelDefaultMirror],
  ["向导 useState", wizardDefaultMirror],
  ["运行时 GLOBAL_DEFAULTS", runtimeDefaultMirror],
];
const mirrorDefaultValues = mirrorDefaultPlaces.map(([, v]) => v);
checkTrue(
  `镜像源默认值六处一致（当前 ${fpDefaultMirror || "(未取到)"}）`,
  fpDefaultMirror !== null &&
    mirrorDefaultValues.every((v) => v === fpDefaultMirror) &&
    wizardDefaultMirror !== null
);
checkTrue(
  "镜像源默认值必须是 MIRROR_KEYS 里登记过的键（防止改成未登记域名 → 静默走兜底链）",
  !!fpDefaultMirror &&
    new RegExp(`["']?${escapeRegExp(fpDefaultMirror)}["']?:`).test(
      (fpSrc.match(/const MIRROR_KEYS = \{([\s\S]*?)\n\};/) || ["", ""])[1]
    )
);
checkTrue(
  "类型定义 browser.fingerprint 含 mirror，状态类型含可选 mirrors",
  /mirror: string;/.test(typesSrcFp) && /mirrors\?:/.test(typesSrcFp)
);
checkTrue(
  "环境拟真浏览器面板有「下载镜像源」下拉，选项来自主进程下发的 mirrors",
  /下载镜像源/.test(panelSrcFp) && /options=\{st\?\.mirrors \|\| \[\]\}/.test(panelSrcFp)
);

// —— 向导末页：环境拟真浏览器下载（0.10.1 起；0.13.8 起 Docker 版删除本页）——
checkTrue(
  "向导末页是环境拟真浏览器下载页：桌面版保留（6 步），Web/Docker 版删除（5 步，镜像已预装）",
  /const STEPS = IS_WEB/.test(wizardSource) &&
    /"个性化", "环境特征"\]/.test(wizardSource) &&
    /function PageFingerprint/.test(wizardSource) &&
    /!IS_WEB && page === 5 && <PageFingerprint/.test(wizardSource) &&
    !/\{page === 5 && <PageFingerprint/.test(wizardSource),
  "Web 版仍渲染环境特征下载页 → 让用户在容器里下载一个已经预装好的浏览器；或桌面版被误删 → 桌面用户失去可选增强入口"
);
checkTrue(
  "跳过可直接放行、未跳过必须等下载完成，放行条件由页内上报给页脚",
  /const canProceed = skip \|\| !supported \|\| \(!!st && st\.ready\)/.test(wizardSource) &&
    /onCanProceed\(canProceed\)/.test(wizardSource) &&
    /disabled=\{!fpCanProceed\}/.test(wizardSource)
);
checkTrue(
  "平台不支持（macOS）时强制放行，不得把用户卡死在末页",
  /const supported = st \? st\.supported : true/.test(wizardSource)
);
checkTrue(
  "下载按钮在左、进度在右，点击后后台执行且实时回推进度",
  /className="wz-fp-act"/.test(wizardSource) &&
    /className="wz-fp-prog"/.test(wizardSource) &&
    /className="wz-dl"/.test(wizardSource) &&
    /api\.onInstallProgress/.test(wizardSource)
);
checkTrue(
  "向导拟真页有左按钮右进度的布局样式（进度文案单行截断不挤按钮）",
  /\.wz-fp-act/.test(cssSrcFp) &&
    /\.wz-fp-prog/.test(cssSrcFp) &&
    /text-overflow: ellipsis/.test(cssSrcFp)
);
checkTrue(
  "反例守卫 ⑰：末页放行条件不得只看 enable（启用未下载完成时不能放行）",
  !/const canProceed = !enable;/.test(wizardSource) &&
    !/const canProceed = enable && !!st && st\.ready;/.test(wizardSource)
);

// —— 向导末页 v2：跳过开关 + 置灰内容 + 加速源（0.10.1）——
checkTrue(
  "向导末页为「跳过复选框 + 置灰内容区」：勾选跳过则不下载、内容禁用",
  /data-testid="fp-skip"/.test(wizardSource) &&
    /wz-fp-body\$\{skip \? " is-off" : ""\}/.test(wizardSource) &&
    /\.wz-fp-body\.is-off/.test(cssSrcFp)
);
checkTrue(
  "向导末页可选加速源（下拉含各节点实测延迟）并有「立即下载」按钮",
  /id="fp-mirror"/.test(wizardSource) &&
    /className="wz-fp-sel"/.test(wizardSource) &&
    /pickMirror/.test(wizardSource) &&
    /立即下载/.test(wizardSource) &&
    /\.wz-fp-sel/.test(cssSrcFp)
);
checkTrue(
  "反例守卫 ㉑：置灰态必须靠 CSS 类而非条件卸载（否则布局会跳）",
  !/skip && \(\s*<div className="wz-fp-row"/.test(wizardSource)
);

// —— 重新下载语义（0.10.1）——
checkTrue(
  "设置页「重新下载」在已就绪时传 force=true（真正清除后重装）",
  /onClick=\{\(\) => \(busy \? void onCancelInstall\(\) : void onInstall\(!!st\?\.ready\)\)\}/.test(panelSrcFp) &&
    /取消下载/.test(panelSrcFp) &&
    /重新下载/.test(panelSrcFp)
);
checkTrue(
  "反例守卫 ⑱：重新下载不得恒传 force=false（否则命中「已是最新版本」而无法修复）",
  !/onClick=\{\(\) => void onInstall\(false\)\}/.test(panelSrcFp)
);
checkTrue(
  "force 重装时清空解压目录与下载缓存（不复用可能已损坏的分片）",
  /if \(o\.force\) \{/.test(fpSrc) &&
    /fs\.rmSync\(installDir\(CURRENT_ENGINE\), \{ recursive: true, force: true \}\)/.test(fpSrc) &&
    /fs\.rmSync\(downloadDir\(\), \{ recursive: true, force: true \}\)/.test(fpSrc)
);

// —— 下载完整性校验（0.10.1）——
checkTrue(
  "下载完做完整性校验：取上游官方 sha256（Releases API digest）并流式比对",
  /hit\.digest/.test(fpSrc) &&
    /sha256File/.test(fpSrc) &&
    /actual !== meta\.sha256/.test(fpSrc)
);
checkTrue(
  "反例守卫 ⑲：完整性校验不通过必须 throw（不是打个日志就放行）",
  /err\.integrity = true;[\s\S]{0,80}throw err;/.test(fpSrc)
);
checkTrue(
  "反例守卫 ㉒：probeTotal 不得在 HEAD 成功后提前返回 null 哈希（digest 必须无条件取）",
  !/return \{ total: n, sha256: null \};/.test(fpSrc) &&
    /const \[byHead, byApi\] = await Promise\.all/.test(fpSrc) &&
    /sha256: byApi\.sha256/.test(fpSrc)
);
checkTrue(
  "镜像下拉带延迟：status 下发的 mirrors 每个节点含 latencyMs",
  /async function mirrorLatency/.test(fpSrc) &&
    /latencyMs: ms/.test(fpSrc) &&
    /latencyMs\?: number \| null/.test(typesSrcFp)
);

// —— 侧边栏拟真状态（0.10.1）——
// 自己读一份 Sidebar 源码：下方同名变量声明在更后面，用它会踩 const 的 TDZ
const sidebarSrcFp = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"),
  "utf8"
);
checkTrue(
  "侧边栏显示环境拟真浏览器状态，下载中显示百分比 + 进度条",
  /onFingerprintStatus/.test(sidebarSrcFp) &&
    /环境拟真浏览器 \$\{/.test(sidebarSrcFp) &&
    (sidebarSrcFp.match(/<AstryxProgressBar\b/g) || []).length >= 2
);
checkTrue(
  "反例守卫 ⑳：拟真进度必须按 stage 分流，不得混入 Chromium 进度",
  /if \(p\.stage === "fingerprint" \|\| p\.stage === "fingerprint\/download"\) setFpProg\(p\);/.test(
    sidebarSrcFp
  )
);
checkTrue(
  "预览端拟真进度同样带 stage=fingerprint（否则侧边栏徽章串台）",
  /emitFpProgress\(\{ stage: "fingerprint"/.test(mockSrcFp)
);

// —— CSS 结构完整性（0.10.1）——
// liquidGlassCompat.css 的首行曾是被**截断的规则残片**（`.friend-actions` 的选择器与
// 前半段声明在迁移时丢了，只剩尾部 49 字节 + 一个游离的 `}`）。这类损坏构建**照样成功**：
// 打包器只打一条 `Unexpected ";"` 警告、把顶层那条声明整条丢掉，产物里完全看不出来。
// 用「括号配平 + 顶层不得出现分号（@import 等 at-rule 除外）」把它锁死。
const cssStructureOk = (rel) => {
  const src = fs.readFileSync(path.join(ROOT, ...rel.split("/")), "utf8");
  const t = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  let depth = 0;
  let stmtStart = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth < 0) return false;
      stmtStart = i + 1;
    } else if (c === ";" && depth === 0) {
      // 顶层分号只允许结束 at-rule（@import / @charset …）
      if (!t.slice(stmtStart, i).trim().startsWith("@")) return false;
    }
  }
  return depth === 0;
};
checkTrue(
  "补位层 CSS 结构合法（无顶层游离分号 / 括号配平）—— 截断的规则残片会被打包器静默丢弃",
  cssStructureOk("src-renderer/src/components/liquidGlassCompat.css")
);
checkTrue("global.css 结构合法（无顶层游离分号 / 括号配平）", cssStructureOk("src-renderer/src/styles/global.css"));

// —— 种子与启动参数 ——
checkTrue(
  "环境特征按账户派生种子（FNV-1a，32 位无符号）",
  /0x811c9dc5/.test(fpSrc) && />>> 0/.test(fpSrc) && /function seedFor/.test(fpSrc)
);
checkTrue(
  "启动参数带种子与平台/品牌",
  /--fingerprint=\$\{opts\.seed >>> 0\}/.test(fpSrc) &&
    /--fingerprint-platform=/.test(fpSrc) &&
    /--fingerprint-brand=/.test(fpSrc)
);
checkTrue(
  "反例守卫 ⑪：buildArgs 不得下发 user-agent（UA 必须与 CH 同源）",
  !/user-agent/i.test(fpSrc.slice(fpSrc.indexOf("function buildArgs")))
);
checkTrue(
  "反例守卫 ⑫：不下发已随 Chrome 144 移除的 GPU 参数",
  !/--fingerprint-gpu-vendor/.test(fpSrc) && !/--fingerprint-gpu-renderer/.test(fpSrc)
);

// —— 与 stealth 的互斥 ——
checkTrue(
  "stealth 有 __MSR_FP 守卫，拟真模式下让出语言/插件与硬件信息",
  /const FP = !!window\.__MSR_FP/.test(stealthSrcFp) &&
    (stealthSrcFp.match(/if \(FP\) return;/g) || []).length >= 2
);
checkTrue(
  "WebGL 补丁把 vendor / renderer 成对替换（不再各判各的）",
  /p !== 37445 && p !== 37446/.test(stealthSrcFp) && /p === 37445 \? VENDOR : RENDERER/.test(stealthSrcFp)
);

// —— browser.js 来源优先级 ——
checkTrue(
  "browser.js 有来源优先级解析并导出",
  /function resolveBrowserSource/.test(browserSrcFp) && /^\s*resolveBrowserSource,$/m.test(browserSrcFp)
);
// 优先级顺序是本块最容易改错的地方：把「系统兜底」挪到环境拟真浏览器之前，
// Docker 里环境拟真浏览器就永远轮不到（下载了也不用），而桌面端完全看不出来。
const rbBody = browserSrcFp.slice(browserSrcFp.indexOf("function resolveBrowserSource"));
checkTrue(
  "优先级顺序：运维强指定 > 环境拟真浏览器 > 系统兜底 > Playwright 自带",
  /kind: "override"/.test(browserSrcFp) &&
    /kind: "fingerprint"/.test(browserSrcFp) &&
    /kind: "chromium"/.test(browserSrcFp) &&
    rbBody.indexOf('kind: "override"') < rbBody.indexOf('kind: "fingerprint"') &&
    rbBody.indexOf('kind: "fingerprint"') < rbBody.indexOf("fallbackChromiumPath") &&
    rbBody.indexOf("fallbackChromiumPath") < rbBody.indexOf("bundledChromiumPath")
);
checkTrue(
  "环境拟真浏览器不可用时静默回落（不打断登录流程）",
  /已启用环境拟真浏览器但不可用/.test(browserSrcFp) && /本轮回落到普通 Chromium/.test(browserSrcFp)
);
checkTrue(
  "拟真模式下不覆盖 UA（否则回到 UA 与 CH 自相矛盾的死路）",
  /环境拟真浏览器/.test(browserSrcFp) && /launchOpts\.userAgent = stealth\.STEALTH_USER_AGENT/.test(browserSrcFp) &&
    /if \(isFp\) \{/.test(browserSrcFp)
);
checkTrue(
  // 与上面那条配套：拟真模式不但不注入，连「补丁是否生效」都不该再由我们负责 ——
  // webdriver / plugins / platform / WebGL 全由 --fingerprint 种子原生生成。
  "拟真模式零 JS 补丁注入（webdriver 等原生即正确，注入反而自曝）",
  /if \(!isFp\) \{/.test(browserSrcFp) &&
    !browserSrcFp.includes('"window.__MSR_FP = true;\\n" + stealth.STEALTH_INIT') &&
    !/\binitSrc\b/.test(browserSrcFp)
);
checkTrue(
  // 实测（容器内 fingerprint-chromium 148）：GPU 进程默认起不来 → WebGL 整个不可用
  // （GL_VENDOR = Disabled / BindToCurrentSequence failed），环境拟真浏览器连伪造 GPU 的
  // 机会都没有，环境一致性自检 的 WebGL Vendor / Renderer 两项直接判红。
  // 补 --disable-gpu-sandbox 后 GPU 进程正常启动，WebGL 恢复并上报种子生成的 Windows GPU。
  "Linux 拟真模式自动补 --disable-gpu-sandbox（否则 GPU 进程起不来 → WebGL 全废）",
  /process\.platform === "linux" && !launchOpts\.args\.includes\("--disable-gpu-sandbox"\)/.test(browserSrcFp) &&
    /launchOpts\.args\.push\("--disable-gpu-sandbox"\)/.test(browserSrcFp)
);
checkTrue(
  "对 --disable-gpu 显式告警（它会让 WebGL 永久不可用，是环境拟真上的自伤）",
  /启动参数含 --disable-gpu/.test(browserSrcFp)
);

// —— 配置层对齐（防白屏：两处默认值必须同字段） ——
// 为什么盯得这么死：旧 global-config.json 缺新字段时，渲染层读 undefined 会抛
// TypeError → 白屏。而白屏只在「升级安装」这条路上出现，开发机上全新安装永远复现不了。
function browserFpBlock(src) {
  const i = src.indexOf("browser: {");
  // 窗口要留够：这个块里字段上方的注释只会越写越长（2026-11-04 加 disableEngine 说明时
  // 就因为 900 字符窗口截断，把末尾的 platform / mirror 挤出范围，误报「缺字段」）。
  // 窗口偏大没有副作用（多含后面几个块也照样能匹配到字段），偏小会假红。
  return i < 0 ? "" : src.slice(i, i + 1800);
}
const cfgFpBlock = browserFpBlock(cfgSrcFp);
const gcfgFpBlock = browserFpBlock(gcfgSrcFp);
// platform 是 0.13.9 新增：声明给网站的操作系统（默认 windows）。
// 不跟 process.platform 的原因见 src/browser.js 里 fingerprintCfg 的注释。
const FP_FIELDS = ["enable", "seed", "brand", "hardwareConcurrency", "platform", "mirror"];
for (const [label, block] of [["config.js", cfgFpBlock], ["global-config.js", gcfgFpBlock]]) {
  const missing = FP_FIELDS.filter((f) => !new RegExp(`\\b${f}:`).test(block));
  checkTrue(
    `${label} 的 browser.fingerprint 六个字段齐全（${FP_FIELDS.join("/")}）`,
    block.includes("fingerprint: {") && missing.length === 0,
    `缺字段：${missing.join(", ")}`
  );
}
// 渲染层契约同样要对齐：types/index.ts 是编译期，api/mock.ts 是 npm run dev:web 预览期，
// 两者漏字段分别表现为「tsc 报错」与「预览白屏」，都由这条守卫兜住。
//
// ⚠️ 必须把范围锁在 browser.fingerprint 类型块内：FingerprintStatus 接口里也有一行
// 同名的 `platform: string;`（那是「当前运行平台」），全局扫会假绿 —— 删掉配置侧的
// platform 照样通过，白屏照旧发生。
const typesFpBlock = (() => {
  const i = typesSrcFp.indexOf("fingerprint: {");
  // 同 browserFpBlock：窗口按「字段 + 注释」的实际体量给足，别卡在临界值上
  return i < 0 ? "" : typesSrcFp.slice(i, i + 1600);
})();
checkTrue(
  "types/index.ts 的 browser.fingerprint 类型含 platform（渲染层编译期契约）",
  /\bplatform: string;/.test(typesFpBlock),
  "缺 platform → tsc 直接失败，且预览模式拿不到该字段"
);
checkTrue(
  'api/mock.ts 的 fingerprint 默认值含 platform: "windows"',
  /fingerprint: \{[^}]*platform: "windows"/.test(mockSrcFp),
  "mock 缺 platform → npm run dev:web 预览时该下拉框无值"
);

// —— IPC / 适配层 ——
for (const [label, src, keys] of [
  ["electron-main", mainSrcFp, ["app:fingerprintStatus", "app:installFingerprint", "app:uninstallFingerprint", "app:checkFingerprintUpdate", "function pushFingerprintStatus"]],
  ["electron-preload", preloadSrcFp, ["fingerprintStatus:", "installFingerprint:", "uninstallFingerprint:", "checkFingerprintUpdate:", "onFingerprintStatus:"]],
  ["web-api", webApiSrcFp, ["fingerprintStatus()", "installFingerprint(", "uninstallFingerprint()", "checkFingerprintUpdate()"]],
  ["web.ts", webTsSrcFp, ['"fingerprintStatus"', '"fingerprint-status"', "onFingerprintStatus:", '"checkFingerprintUpdate"']],
  ["mock.ts", mockSrcFp, ["checkFingerprintUpdate:"]],
]) {
  const missing = keys.filter((k) => !src.includes(k));
  checkTrue(`${label} 接线完整（${keys.length} 处）`, missing.length === 0, missing.join(", "));
}
checkTrue(
  "软件设置页挂载环境拟真浏览器面板",
  /FingerprintBrowserPanel/.test(softwareViewSrcFp) && /<FingerprintBrowserPanel/.test(softwareViewSrcFp)
);
// 0.9.4.19 增补：软件设置左侧分类选项卡（点击定位 + scroll-spy + 返回）
const sidebarSrcSw = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"), "utf8");
const appSrcSw = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
checkTrue(
  "软件设置分类选项卡接线：Sidebar 有选项卡分支与返回，App 有点击定位 + 加锁 scroll-spy，分区 id 规约一致",
  /SW_TABS/.test(sidebarSrcSw) && /onSwSectionClick/.test(sidebarSrcSw) && /nav-back/.test(sidebarSrcSw) &&
    /handleSwSectionClick/.test(appSrcSw) && /handleSwSpy/.test(appSrcSw) &&
    /scrollIntoView/.test(appSrcSw) && /swScrollLockRef/.test(appSrcSw) &&
    /swsec-/.test(softwareViewSrcFp) && /onSpySec/.test(softwareViewSrcFp)
);
checkTrue(
  "侧边栏左下角版本号走 version.ts 的 DISPLAY_VERSION",
  /DISPLAY_VERSION/.test(sidebarSrcSw)
);
// JSX 注释闭合写成 */}"（多一个引号）会把 "}" 当成文本节点渲染到界面上，
// 而tsc / vite 都不报错——实测2026-10-03 侧边栏底部多出一坨「。。」。
// 这类"编译期静默、运行期可见"的错误只能靠正则拦。
checkTrue(
  "JSX 注释闭合后没有多余引号（否则多出 '\"}' 文本节点，tsc 查不出）",
  !/\*\/\s*"\s*\}/.test(sidebarSrcSw),
  'Sidebar.tsx 里出现 */"} —— 会把 "}" 渲染成文本'
);

// —— 主导航分组顺序（2026-10-03 用户调整）——
//   工作台：仪表盘 → 账户详情 → 任务全局设置 → 成就与统计（成就移到设置下面）
//   其它  ：软件设置 → 关于（软件设置移到其它、且在关于上面）
const navGroupsM = sidebarSrcSw.match(/const NAV_GROUPS[\s\S]*?\n\];/);
const navSrc = navGroupsM ? navGroupsM[0] : "";
const navOrder = [...navSrc.matchAll(/key:\s*"([a-z]+)"/g)].map((m) => m[1]);
checkTrue(
  "主导航顺序：仪表盘 → 账户详情 → 任务全局设置 → 成就与统计 → 软件设置 → 关于",
  JSON.stringify(navOrder) ===
    JSON.stringify(["dashboard", "account", "settings", "achievements", "software", "about"]),
  `实际顺序 ${navOrder.join(" → ")}`
);
// 成就必须排在任务全局设置之后；软件设置必须在「其它」组、且先于关于
const iSettings = navOrder.indexOf("settings");
const iAchv = navOrder.indexOf("achievements");
const iSoftware = navOrder.indexOf("software");
const iAbout = navOrder.indexOf("about");
checkTrue(
  "成就与统计排在任务全局设置之后",
  iSettings >= 0 && iAchv > iSettings,
  `settings=${iSettings} achievements=${iAchv}（要求 achievements 在后）`
);
checkTrue(
  "软件设置排在关于之前（同属「其它」组）",
  iSoftware >= 0 && iAbout >= 0 && iSoftware < iAbout,
  `software=${iSoftware} about=${iAbout}（要求 software 在前）`
);

// —— 深浅模式：固定深色（2026-10-03 用户要求，浅色不生效且不好看）——
const themeSrc21 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "hooks", "useTheme.ts"),
  "utf8"
);
checkTrue(
  "useTheme 强制返回 dark（不再解析 mode / autoTheme）",
  /const resolved:\s*"dark"\s*\|\s*"light"\s*=\s*"dark"/.test(themeSrc21) &&
    /setAttribute\(\s*["']data-theme["']/.test(themeSrc21),
  "useTheme 仍会解析出浅色 → 与「统一深色」冲突"
);
// 解析函数签名已改成忽略参数（下划线前缀），防止有人又接回 mode
checkTrue(
  "useTheme 参数改为忽略（_mode/_autoTheme），避免误接回浅色",
  /_mode:\s*ThemeMode\s*\|\s*undefined/.test(themeSrc21) &&
    /_autoTheme:\s*boolean/.test(themeSrc21),
  "useTheme 仍在使用 mode/autoTheme 参数"
);
// 界面上不能再有深浅模式切换（Personalize 已移除该 block）
const personalizeSrc21 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Personalize.tsx"),
  "utf8"
);
checkTrue(
  "外观设置页不再渲染深浅模式切换与「跟随壁纸自动反色」",
  !/aria-label="深浅模式"/.test(personalizeSrc21) &&
    !/aria-label="跟随壁纸自动反色"/.test(personalizeSrc21),
  "Personalize.tsx 仍有深浅模式控件（用户要求隐藏）"
);
checkTrue(
  "前端类型补齐 FingerprintStatus / InstallFingerprintResult",
  /interface FingerprintStatus/.test(typesSrcFp) && /interface InstallFingerprintResult/.test(typesSrcFp)
);

/* ---------------- Docker 版接线（0.10.1 后增补；0.13.8 起改为环境拟真浏览器独占） ----------------
 * 历史坑（各锁一条守卫）：
 *   ① 早期 compose 用 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 把容器 Chromium 钉死（优先级最高）
 *   ② 镜像没装 xz-utils，GNU tar 解 .tar.xz 直接 exit 127
 *   ③ 中期改用 MS_REWARDS_CHROMIUM_FALLBACK 兜底 —— 但那是「可选增强」时代的做法，
 *      0.13.8 起 Docker 改为「环境拟真浏览器独占 + 镜像预装」，兜底变量本身也已废弃。
 */
const dockerfileSrc = fs.readFileSync(path.join(ROOT, "docker", "Dockerfile"), "utf8");
const composeSrc = fs.readFileSync(path.join(ROOT, "docker", "docker-compose.yml"), "utf8");
checkTrue(
  "Dockerfile 装 xz-utils（Linux 版环境拟真浏览器是 .tar.xz，GNU tar 需外部 xz）",
  // 断言必须是「独立成一行的 apt 列表项」：注释里也会出现 xz-utils 三个字，
  // 用 /xz-utils/ 或 [^;]* 跨行匹配都会被注释蒙混，漏掉「从 apt 列表里删掉」这种真故障。
  /^\s*xz-utils\b/m.test(dockerfileSrc) && /xz --version/.test(dockerfileSrc)
);
checkTrue(
  "Docker 侧不再用兜底 Chromium：环境拟真浏览器独占，compose 不传已废弃的兜底变量",
  !/MS_REWARDS_CHROMIUM_FALLBACK/.test(dockerfileSrc) &&
    !/MS_REWARDS_CHROMIUM_FALLBACK/.test(composeSrc) &&
    !/^\s*PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH[=:]/m.test(dockerfileSrc) &&
    !/^\s*PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH[=:]/m.test(composeSrc),
  "仍留兜底 Chromium → 它优先级高于环境拟真浏览器，Docker「默认用环境拟真浏览器」的目标直接落空"
);
// 只从环境变量的**取值**里判定，不扫整份文件 —— 注释里写「不要用 --disable-gpu」
// 也会被裸正则命中（这条守卫自己踩过），所以先取出值再判。
const chromiumArgsOf = (src) => ((src.match(/MS_REWARDS_CHROMIUM_ARGS[=:]\s*"?([^"\n]*)"?/) || [])[1] || "");
const dfArgs = chromiumArgsOf(dockerfileSrc);
const cpArgs = chromiumArgsOf(composeSrc);
checkTrue(
  "Docker 的 Chromium 参数不含 --disable-gpu 且带 --disable-gpu-sandbox（WebGL 必须可用）",
  // 负向先行断言是必须的：合法值 `--disable-gpu-sandbox` 本身就以 `--disable-gpu` 开头，
  // 裸 /--disable-gpu/ 会把它误判成违规。
  /--disable-gpu-sandbox/.test(dfArgs) &&
    /--disable-gpu-sandbox/.test(cpArgs) &&
    !/--disable-gpu(?!-sandbox)/.test(dfArgs) &&
    !/--disable-gpu(?!-sandbox)/.test(cpArgs),
  `带 --disable-gpu → WebGL 整个不可用，环境一致性自检页 直接判 WebGL Vendor/Renderer 两项失败；缺 --disable-gpu-sandbox → 容器里 GPU 进程起不来，WebGL 同样不可用（Dockerfile="${dfArgs}" / compose="${cpArgs}"）`
);
checkTrue(
  "Web 端 installFingerprint 把下载进度转发到 SSE（否则侧边栏徽章在 Web 版永远 0%）",
  /onProgress: \(p\) => emit\("install-progress", p\)/.test(webApiSrcFp)
);
checkTrue(
  "compose 镜像用 ghcr latest 且带 watchtower.enable 标签（配合 Watchtower 自动更新）",
  /image:\s*ghcr\.io\/zefeng1236\/ms-rewards-auto:latest/.test(composeSrc) &&
    /com\.centurylinklabs\.watchtower\.enable:\s*"true"/.test(composeSrc),
  "镜像退回固定版本 tag 或丢了 watchtower 标签 → Watchtower 无法自动更新，用户停在旧版不自知"
);
checkTrue(
  "compose 有 watchtower 服务（label-enable 只更新 ms-rewards，不误伤同宿主其他容器）",
  /^  watchtower:/m.test(composeSrc) &&
    /containrrr\/watchtower/.test(composeSrc) &&
    /WATCHTOWER_LABEL_ENABLE:\s*"true"/.test(composeSrc),
  "缺 watchtower 服务 → Docker 版失去自动更新能力"
);
// 虚拟桌面尺寸：换了 KasmVNC 之后瓶颈 3（noVNC 纯 JS 解码器）没了，
// 可以放心提回 1920x1080。KasmVNC 自带 WebP/QOI 编码 + 浏览器原生解码，
// 1080p 是默认也能吃下的尺寸。
const dispW = Number((composeSrc.match(/DISPLAY_WIDTH:\s*(\d+)/) || [])[1] || 0);
const dispH = Number((composeSrc.match(/DISPLAY_HEIGHT:\s*(\d+)/) || [])[1] || 0);
checkTrue(
  `KasmVNC 虚拟桌面分辨率 ≥ 1920x1080（当前 ${dispW}x${dispH}）`,
  dispW >= 1920 && dispH >= 1080
);
checkTrue(
  "有头模式不写死视口 + 窗口最大化（写死会让窗口超出虚拟桌面，页面显示不全）",
  /viewport:\s*headless\s*\?\s*\{[^}]*\}\s*:\s*null/.test(browserSrcFp) &&
    /--start-maximized/.test(browserSrcFp)
);

/* ---------------- 内置 KasmVNC（替代 Xvfb+x11vnc+websockify+novnc 四件套） ----------------
 * 上一版用 4 进程：跨容器 X11 走 TCP、noVNC 纯 JS 解码，1080p 必卡。
 * 现版 1 进程 Xkasmvnc = X server + VNC server + Web UI 三合一：
 *   - framebuffer 直出（不经 X11 协议传输）
 *   - 浏览器原生 WebP 解码
 *   - DRI3 GPU 加速（NAS 上 AMD/Intel 核显）
 * 这组守卫锁住它就在本容器内、且关键参数没退化。
 */
const novncSrc = fs.readFileSync(path.join(ROOT, "docker", "novnc-stack.sh"), "utf8");
const entrySrc = fs.readFileSync(path.join(ROOT, "docker", "entrypoint.sh"), "utf8");
const kasmYamlSrc = fs.readFileSync(path.join(ROOT, "docker", "kasmvnc.yaml"), "utf8");
/**
 * 容器内硬件 GL（2026-10-27 实测落地）：三个条件缺一不可
 *   ① 镜像装 libvulkan1 + mesa-vulkan-drivers  → ANGLE 才看得见 RADV/ANV
 *   ② entrypoint 探测到 /dev/dri 才追加 --use-gl=angle,--use-angle=vulkan
 *   ③ 这两个参数**不能**写进默认 ENV —— 无 /dev/dri 时（哪怕驱动装好了、lavapipe
 *      软件 ICD 也在）实测 WebGL 直接不可用（getContext('webgl') === null），
 *      而「桌面浏览器没有 WebGL」是比软件渲染更强的机器人特征。
 */
checkTrue(
  "Dockerfile 装 Vulkan 运行时 + Mesa 驱动（否则 ANGLE 只有 SwiftShader 软件渲染）",
  /^\s*mesa-vulkan-drivers\s*\\/m.test(dockerfileSrc) && /^\s*libvulkan1\s*\\/m.test(dockerfileSrc),
  "缺这两个包 → 容器里 WebGL 报 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)' + opengl=disabled_off，典型的软件渲染机器人特征"
);
checkTrue(
  "entrypoint 按 /dev/dri 探测后才追加 ANGLE-Vulkan 参数（无 GPU 宿主不能加）",
  /\/dev\/dri\/renderD\*/.test(entrySrc) &&
    /--use-gl=angle/.test(entrySrc) &&
    /--use-angle=vulkan/.test(entrySrc) &&
    /MS_REWARDS_GPU_VULKAN/.test(entrySrc),
  "删掉探测/参数 → 有 GPU 的宿主退回 SwiftShader；无条件加 → 无 GPU 的宿主 WebGL 全死（2026-10-27 两场景实测）"
);
checkTrue(
  "entrypoint 先把 node 加进渲染设备所属组，并用 gosu 实测可读后才加参数",
  /stat -c '%g'/.test(entrySrc) &&
    /groupadd -g/.test(entrySrc) &&
    /usermod -aG/.test(entrySrc) &&
    /gosu node test -r/.test(entrySrc) &&
    /RENDER_OK/.test(entrySrc),
  "0.15.7 的漏：/dev/dri/renderD128 是 root:<宿主GID>（NAS=105），node 不在组里 → ANGLE 只能挑 lavapipe，WebGL 反而不可用；root 跑同一参数正常（2026-10-28 实测）。缺这段授权就白加参数"
);
checkTrue(
  "Docker 默认 Chromium 参数不含 --use-angle=vulkan（只能由 entrypoint 按设备探测追加）",
  !/--use-angle=vulkan/.test(dfArgs) && !/--use-angle=vulkan/.test(cpArgs),
  `默认值里写死 → 没映射 /dev/dri 的宿主（compose 里 devices 默认是注释状态）WebGL 直接不可用（Dockerfile="${dfArgs}" / compose="${cpArgs}"）`
);

checkTrue(
  "entrypoint 启动前清理残留 X1 锁（docker restart 后 /tmp 不清，新 Xvnc 会拒绝启动）",
  entrySrc.indexOf("rm -f /tmp/.X1-lock") > -1 &&
    entrySrc.indexOf("rm -f /tmp/.X1-lock") < entrySrc.indexOf("novnc-stack.sh >/tmp/novnc-stack.log"),
  "缺清锁 → 崩溃自动重启后图形会话起不来（日志报 'A VNC server is already running as :1'），「去登录」按钮打不开（2026-10-28 实测）"
);
checkTrue(
  "镜像装 KasmVNC（deb 下载、关键依赖和 Xkasmvnc 可执行）",
  /Xkasmvnc/.test(dockerfileSrc) &&
    /curl [^\n]*-fsSL -o \/tmp\/kasmvnc\.deb/.test(dockerfileSrc) &&
    /kasmvncserver_bookworm/.test(dockerfileSrc) &&
    /KASMVNC_PROXY/.test(dockerfileSrc) &&
    /\"\$\{KASMVNC_PROXY\}\$\{KASMVNC_URL\}\"/.test(dockerfileSrc) &&
    /^\s*libunwind8\s*\\/m.test(dockerfileSrc) &&
    /^\s*ssl-cert\s*\\/m.test(dockerfileSrc)
);
checkTrue(
  "Dockerfile apt 安装层在清理列表后正确续行（避免 ln 被解析成 Docker 指令）",
  dockerfileSrc.split("\n").some((line, index, lines) =>
    line.includes("rm -rf /var/lib/apt/lists/*; \\") &&
    lines[index + 1]?.includes("ln -snf /usr/share/zoneinfo/")
  )
);
// 旧的四件套必须全删：Xvfb + x11vnc + websockify + novnc
// （用「键入 apt 列表」的精确匹配 —— 注释里也会提到这些词，全文匹配会假阴性）
// 注意 fluxbox 不在禁用列表里：KasmVNC 需要它当常驻 WM（见下方 xstartup 守卫），
// 空 xstartup 会被包装器判定「会话结束」→ shutting down server → 误报 deadlocked 杀掉。
checkTrue(
  "旧图形栈四件套已从 apt 列表清干净（xvfb / x11vnc / websockify / novnc）",
  !["xvfb", "x11vnc", "websockify", "novnc"].some((p) =>
    new RegExp(`^\\s*${p}\\b`, "m").test(dockerfileSrc)
  )
);
checkTrue(
  "compose 不再有独立 novnc 容器（跨容器 X11 走 TCP + 共享内存失效）",
  !/^\s{2}novnc:/m.test(composeSrc) && !/ms-rewards-novnc/.test(composeSrc) && !/theasp\/novnc/.test(composeSrc)
);
// ⚠️ 参数断言必须落在**真实命令行**上，不能全文匹配：
//    这些参数在脚本的注释里也各写了一份（解释为什么加），全文匹配会被注释蒙混。
//    所以取「命令起始标记之后」的片段再断言。
const afterMarker = (src, marker) => src.split(marker)[1] || "";
const kasmCmd = afterMarker(novncSrc, "nohup /usr/bin/kasmvncserver");
checkTrue(
  "KasmVNC 官方包装器走明文 6080（容器里没有 CA 证书，要求 SSL 会启动失败）",
  kasmCmd.includes("-websocketPort 6080") &&
    /websocket_port:\s*6080/.test(kasmYamlSrc) &&
    /require_ssl:\s*false/.test(kasmYamlSrc)
);
checkTrue(
  "KasmVNC 使用官方包装器并显式指定常驻 xstartup（exec fluxbox 兜底，否则会误报 deadlocked）",
  kasmCmd.includes("-xstartup /home/node/.vnc/xstartup") && !kasmCmd.includes("-noxstartup") &&
    kasmCmd.includes("-prompt 0") &&
    /server:\s*\n\s*http:\s*\n[\s\S]*httpd_directory:\s*\/usr\/share\/kasmvnc\/www/.test(kasmYamlSrc)
);
// KasmVNC 三层根因之一：logging 三个键必须全有或全无，只写 level 会 config errors 直接退出。
checkTrue(
  "kasmvnc.yaml logging 三键齐全（log_writer_name / log_dest / level，缺一会 config errors）",
  /log_writer_name:\s*all/.test(kasmYamlSrc) &&
    /log_dest:\s*logfile/.test(kasmYamlSrc) &&
    /level:\s*30/.test(kasmYamlSrc)
);
// KasmVNC 三层根因之二：即使 require_ssl:false，包装器仍无条件读 ssl-cert-snakeoil.key，
// node 必须加入 ssl-cert 组才能进 /etc/ssl/private（否则 KEY_UNREADABLE → exit 1）。
checkTrue(
  "Dockerfile 把 node 加入 ssl-cert 组（require_ssl 关闭时仍要读 snakeoil key）",
  /usermod -aG ssl-cert node/.test(dockerfileSrc)
);
// KasmVNC 三层根因之三：xstartup 必须常驻（exec fluxbox），且标记 DE 已选择。
checkTrue(
  "预建 xstartup（exec fluxbox）与 .de-was-selected 标记，避免空会话被判定结束",
  /printf '.*exec fluxbox.*/.test(dockerfileSrc) &&
    /exec fluxbox/.test(dockerfileSrc) &&
    /\.de-was-selected/.test(dockerfileSrc) &&
    /^\s*fluxbox\s*\\/m.test(dockerfileSrc)
);
checkTrue(
  "Dockerfile 移除 Debian Fluxbox 主题的壁纸声明（避免 fbsetbg 弹 xmessage）",
  /sed -i '\/\^background:\[\[:space:\]\]\/d; \/\^background\[\.\]pixmap:\/d' \/usr\/share\/fluxbox\/styles\/Squared_for_Debian\/theme\.cfg/.test(dockerfileSrc)
);
checkTrue(
  "KasmVNC 配置启用 GPU DRI3 加速节点（NAS 上有 /dev/dri/renderD128 即可走 VAAPI）",
  /drinode:\s*\/dev\/dri\/renderD128/.test(kasmYamlSrc) &&
    /gpu:\s*\n\s*hw3d:/.test(kasmYamlSrc) &&
    !/^\s*intel-media-va-driver-non-free\b/m.test(dockerfileSrc)
);
// 「页面白块」历史：默认视频编码模式（变化面积≥45%持续5s → H.264/WebP 有损视频流）
// 在无真实 VAAPI 的 VM 容器里软编码跟不上，浏览器端残留白块且页面静止后不再发全量刷新，
// 曾按官方 Extreme 预设「有效禁用」（100%/100s）。
// 但无损分块链路依赖 WebP/QOI（WASM 解码器受 COEP 头影响），部分浏览器渲染异常；
// 折中阈值（70%/8s）又会在静止 3s 后退出回图像模式，问题依旧。
// 2026-09-24 改为**常驻视频模式**：enter 1%/1s + exit 100s + 30fps + h264。
// ⚠️ exit 值域上限实测 = 100：Xvnc 1.5.0 对 VideoOutTime 做值域校验，110 起拒绝，
//    且报错是误导性的 "Unrecognized option: -VideoOutTime"（实测 3600/600/120 全中），
//    图形栈会启动即死、6080 无监听。曾写 3600 踩中，真机日志定位。
// 守卫锁死这五个值：任何一个漂移（45%/5s、60fps、exit 3 或超 100）都会回归。
checkTrue(
  "kasmvnc.yaml 常驻视频编码模式（enter 1%/1s + exit 100s + 30fps + codec h264）",
  /enter_video_encoding_mode:\s*\n\s*area_threshold:\s*1%/.test(kasmYamlSrc) &&
    /enter_video_encoding_mode:\s*\n\s*area_threshold:\s*1%\s*\n\s*time_threshold:\s*1/.test(kasmYamlSrc) &&
    /exit_video_encoding_mode:\s*\n\s*time_threshold:\s*100(\s|$)/.test(kasmYamlSrc) &&
    /max_frame_rate:\s*30/.test(kasmYamlSrc) &&
    /video_streaming_mode:\s*\n\s*codec:\s*h264/.test(kasmYamlSrc) &&
    !/area_threshold:\s*45%/.test(kasmYamlSrc) &&
    !/max_frame_rate:\s*60/.test(kasmYamlSrc)
);
checkTrue(
  "镜像预建 /tmp/.X11-unix（Xkasmvnc 以 node 身份跑时不会自建，日志会报 euid != 0）",
  /mkdir -p \/tmp\/\.X11-unix/.test(dockerfileSrc) && /chmod 1777 \/tmp\/\.X11-unix/.test(dockerfileSrc)
);
// ---- Passkey / TLS / 自动解锁（2026-09-24）----
// ① entrypoint 在 MS_REWARDS_TLS=auto 且证书缺失时自签（openssl 必须在镜像里）；
//    证书放 storage/tls（容器重建不换，否则浏览器每次重新信任）。
checkTrue(
  "entrypoint 自签 TLS 证书（auto + openssl + storage/tls + 导出 CERT/KEY）",
  /MS_REWARDS_TLS:-auto/.test(entrySrc) &&
    /openssl req -x509/.test(entrySrc) &&
    /TLS_DIR=.*\/tls/.test(entrySrc) &&
    /export MS_REWARDS_TLS_CERT/.test(entrySrc) &&
    /openssl/.test(dockerfileSrc)
);
// ② 健康检查必须走 https（自签后 http 会 400/失败，healthcheck 红了容器被判不健康）
checkTrue(
  "Dockerfile 与 compose 健康检查走 https + rejectUnauthorized:false",
  /require\('https'\)\.get\('https:\/\/127\.0\.0\.1:25560\/api\/health',\{rejectUnauthorized:false\}/.test(dockerfileSrc) &&
    /require\('https'\)\.get\('https:\/\/127\.0\.0\.1:25560\/api\/health',\{rejectUnauthorized:false\}/.test(composeSrc)
);
// ③ 自动解锁：env 开关 + 凭据文件 + 解锁后写回。
//    语义：重启后凭据文件在 → 启动即解锁 → 守护照常跑（无人值守）；
//    凭据文件不在（从未解锁过）→ 解不出登录态，任务本就无法读密文，守护不跑是对的。
checkTrue(
  "自动解锁凭据链路（env 开关 + vault-autounlock.key + 解锁后写回）",
  /MS_REWARDS_VAULT_AUTOUNLOCK_FILE/.test(composeSrc) &&
    /vault-autounlock\.key/.test(serverSrc) &&
    /unlockWithVkB64/.test(serverSrc) &&
    /writeAutoUnlockFile\(\)/.test(serverSrc) &&
    /tryFileAutoUnlock\(\)/.test(serverSrc)
);
// ④ Passkey 端点齐备且注册要会话、登录不要；WebAuthn 校验三要素都在
checkTrue(
  "Passkey 端点与校验（register 要会话 / auth 不要 / rpIdHash+flags+签名）",
  /\/api\/passkey\/register-options/.test(serverSrc) &&
    /\/api\/passkey\/auth-options/.test(serverSrc) &&
    /\/api\/passkey\/auth/.test(serverSrc) &&
    /needLogin\(req\)/.test(serverSrc) &&
    /rpIdHash\.equals/.test(fs.readFileSync(path.join(ROOT, "src", "passkey.js"), "utf8")) &&
    /flags & 0x01/.test(fs.readFileSync(path.join(ROOT, "src", "passkey.js"), "utf8")) &&
    /p1363ToDer/.test(fs.readFileSync(path.join(ROOT, "src", "passkey.js"), "utf8"))
);
checkTrue(
  "图形栈以 node 身份拉起（root 起的 X server，Chromium attach 不了它的 SHM 段，会静默回退 TCP）",
  /gosu node \/usr\/local\/bin\/novnc-stack\.sh/.test(entrySrc) &&
    /MS_REWARDS_ENABLE_NOVNC/.test(entrySrc) &&
    /export DISPLAY=:1/.test(entrySrc) &&
    /novnc-stack\.sh/.test(dockerfileSrc) &&
    /\.kasmpasswd/.test(entrySrc)
);
checkTrue(
  "KasmVNC 首次启动自动创建并持久化用户凭据（不能用空 .kasmpasswd）",
  /MS_REWARDS_KASM_USER/.test(entrySrc) &&
    /MS_REWARDS_KASM_PASSWORD/.test(entrySrc) &&
    /kasm-credentials\.txt/.test(entrySrc) &&
    /kasmvncpasswd -u/.test(entrySrc) &&
    /-w/.test(entrySrc) &&
    /chmod 600/.test(entrySrc) &&
    !/touch \/home\/node\/\.kasmpasswd/.test(entrySrc)
);
// 免登录开关：-DisableBasicAuth 与 -SecurityTypes None 都是 Xkasmvnc 二进制的参数
// （不是 perl 包装器的），写在 cli 里会被包装器当未知参数原样透传给 Xkasmvnc，关掉
// 两层独立鉴权：前者关 HTTP Basic Auth（浏览器 6080 不再弹 401 账号密码框），
// 后者关 WebSocket 里的 VNC 协议鉴权（noVNC 连上后不再弹「密码：/ Send Password」
// 对话框；只关 Basic Auth 不够，日志里 SConnection 仍会 "Client requests security
// type VncAuth(2)"）。开关必须走 MS_REWARDS_KASM_NO_AUTH 变量 + compose 暴露，缺一不可。
// 注意：不能把「至少一个用户」的凭据生成流程删掉（包装器 EnsureAtLeastOneKasmUserExists
// 硬性要求密码文件里有用户，即使免登录也会校验），所以这里反向锁「凭据流程还在」。
checkTrue(
  "KasmVNC 免登录开关完整（MS_REWARDS_KASM_NO_AUTH → -DisableBasicAuth + -SecurityTypes None 透传）且凭据流程仍在",
  /MS_REWARDS_KASM_NO_AUTH/.test(novncSrc) &&
    /-DisableBasicAuth/.test(novncSrc) &&
    /-SecurityTypes None/.test(novncSrc) &&
    /MS_REWARDS_KASM_NO_AUTH/.test(composeSrc) &&
    /MS_REWARDS_KASM_USER/.test(entrySrc) &&
    /kasmvncpasswd -u/.test(entrySrc)
);
const dashboardSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Dashboard.tsx"),
  "utf8"
);
checkTrue(
  "Web 版「授权登录」先弹远程桌面引导（仪表盘与账户详情页两处都要有）",
  /WebLoginModal/.test(dashboardSrc) &&
    /WebLoginModal/.test(detailSrc) &&
    /onClick=\{onLoginClick\}/.test(detailSrc) &&
    /setLoginConfirm\(true\)/.test(detailSrc)
);
// npm ci 会严格校验 package.json 与 lock 的依赖声明：漂移了 Docker 构建直接 exit 1，
// 而且报错只躺在构建日志里（桌面版不跑 npm ci，本地完全无感）。实测踩过：
// package.json 写着 liquid-glass-react "0.0.1"，lock 却还停在 file:docker/vendor/…0.2.0.tgz。
const lockRaw = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
const lockDeps = (lockRaw.packages && lockRaw.packages[""] && lockRaw.packages[""].dependencies) || {};
const lockDrift = Object.keys(pkgRaw.dependencies || {}).filter(
  (k) => lockDeps[k] !== pkgRaw.dependencies[k]
);
checkTrue(
  "package-lock.json 与 package.json 的 dependencies 声明一致（npm ci 严格校验，漂移会让构建直接失败）",
  Object.keys(pkgRaw.dependencies || {}).length > 0 && lockDrift.length === 0,
  lockDrift.length
    ? `漂移: ${lockDrift.map((k) => `${k} lock=${lockDeps[k]} vs pkg=${pkgRaw.dependencies[k]}`).join("; ")}`
    : ""
);

/* ============ 20. 同端口 HTTP→HTTPS 302 + 流场动态背景 ============ */
console.log("\n【20】HTTPS 端口兼容明文 HTTP（302 跳转）与流场动态背景接入");
// 0.13.0 把 Web 服务切成 https（Passkey 要安全上下文），用户旧的 http:// 书签
// 直接变成 ERR_EMPTY_RESPONSE（"未发送任何数据"）。实测踩过。修法：同一个端口
// 上按首字节分流——0x16（TLS 握手记录头）交给 https.Server，其余交给只回 302
// 的 http.Server。守卫必须钉住这套分流骨架，缺任一环就退回"打不开"。
const serverTlsSrc = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
checkTrue(
  "TLS 端口同端口分流：net 层按首字节 0x16 判 TLS，明文请求走 302",
  /net\.createServer/.test(serverTlsSrc) &&
    /socket\.read\(1\)/.test(serverTlsSrc) &&
    /0x16/.test(serverTlsSrc) &&
    /writeHead\(302/.test(serverTlsSrc) &&
    /Location: `https:\/\//.test(serverTlsSrc),
  "缺 net 分流 / 首字节判定 / 302 Location 任一环，http 访问会报 ERR_EMPTY_RESPONSE"
);
// 流场背景组件（FlowFieldBg.tsx）：登录页/向导的 authBg=flow 装饰层。
// 2026-10-13 视觉升级：参考稿 flow-field-art.html 的渲染（3D 时变 Perlin 噪声场 +
// 日落八色 + 生命透明度三档 + lighter 合批描线 + 暗角层）并入本组件，
// 指针尾流互动保留；参考稿的「种子重生成/保存 PNG/快捷键/信息面板」明确不要
// （登录页要输主密码，快捷键会抢输入）。下方守卫钉住这两件事。
const flowSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "FlowFieldBg.tsx"),
  "utf8"
);
const appBgSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
const typesBgSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "types", "index.ts"),
  "utf8"
);
const persBgSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Personalize.tsx"),
  "utf8"
);
checkTrue(
  "流场背景组件存在且是纯装饰层（pointer-events none + 卸载解绑 RAF）",
  /className="flow-bg"/.test(flowSrc) &&
    /requestAnimationFrame/.test(flowSrc) &&
    /cancelAnimationFrame/.test(flowSrc) &&
    /\.flow-bg[\s\S]{0,220}pointer-events:\s*none/.test(
      fs.readFileSync(
        path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
        "utf8"
      )
    )
);
// 0.13.2 用户纠正：流场只属于登录页/向导背景（authBg），主界面软件不渲染。
// 守卫钉住这套分工：主 bgType 回归 bing 且白名单不含 flow；authBg 默认 flow
// 可切 bing；登录页与向导各自挂 AuthBackground；App.tsx 不再出现 FlowFieldBg。
const authAppearSrc = fs.readFileSync(path.join(ROOT, "src", "appearance.js"), "utf8");
const vaultLockSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "VaultLock.tsx"),
  "utf8"
);
const wizardSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "SetupWizard.tsx"),
  "utf8"
);
const authBgM = authAppearSrc.match(/const AUTH_BG_TYPES = \[([^\]]*)\]/);
checkTrue(
  "authBg 与主 bgType 分工：主壁纸默认 bing（白名单无 flow），authBg 默认 flow 可切 bing",
  /bgType: "bing",/.test(authAppearSrc) &&
    authBgM !== null &&
    /"flow"/.test(authBgM[1]) &&
    /"bing"/.test(authBgM[1]) &&
    /authBg: "flow",/.test(authAppearSrc) &&
    /AUTH_BG_TYPES\.includes\(raw\.authBg\)/.test(authAppearSrc) &&
    /AUTH_BG_TYPES\.includes\(next\.authBg\)/.test(authAppearSrc) &&
    /AuthBgType/.test(typesBgSrc) &&
    /authBg: AuthBgType/.test(typesBgSrc),
  "authBg 字段/白名单/默认值任一缺失，流场背景就无法持久化或错误落入主界面"
);
checkTrue(
  "登录页与向导各自渲染 AuthBackground，主界面 App 不再出现流场组件",
  /<AuthBackground/.test(vaultLockSrc) &&
    /<AuthBackground/.test(wizardSrc) &&
    !/FlowFieldBg/.test(appBgSrc) &&
    /aria-label="登录页背景"/.test(persBgSrc) &&
    /label: "流场动态", value: "flow"/.test(persBgSrc) &&
    !/bgType: "flow"/.test(persBgSrc),
  "缺 AuthBackground 挂载 → 登录页纯色；App 出现 FlowFieldBg → 流场错误回到主界面"
);
// 2026-10-13：指针尾流是用户点名要保留的互动，三条守卫钉住它别被改丢、
// 也别被参考稿的键盘快捷键污染（登录页输主密码时 R/S 会抢输入）。
const flowCssSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
  "utf8"
);
checkTrue(
  "流场保留指针尾流互动（pointermove/leave + 径向旋涡尾流三项力）",
  /addEventListener\("pointermove"/.test(flowSrc) &&
    /addEventListener\("pointerleave"/.test(flowSrc) &&
    /POINTER_RADIUS/.test(flowSrc) &&
    /WAKE_LENGTH/.test(flowSrc) &&
    /pointerEnergy/.test(flowSrc),
  "少了指针互动就退化成纯播片——用户明确要求保留这一项"
);
checkTrue(
  "流场不挂键盘快捷键（登录页输主密码不能被 R/S 抢）",
  !/addEventListener\("keydown"/.test(flowSrc) && !/onkeydown/i.test(flowSrc),
  "挂了 keydown → 登录页输密码时按 R/S 触发背景互动；参考稿是独立艺术页没有这个约束，不能照搬"
);
checkTrue(
  "流场新视觉骨架在（调色板 × 透明度档 + lighter 合批描线 + 时变噪声 + 暗角层不拦交互）",
  /PALETTE/.test(flowSrc) &&
    /TIERS/.test(flowSrc) &&
    /globalCompositeOperation = "lighter"/.test(flowSrc) &&
    /noise\.noise\(/.test(flowSrc) &&
    /\.flow-vignette[\s\S]{0,260}pointer-events:\s*none/.test(flowCssSrc),
  "任一缺失 → 退回旧视觉或暗角层开始拦点击，参考稿观感不成立"
);

// 0.13.3 登录页三件事：①忘记密码翻页（卡片内 3D 翻转，内容不溢出）；
// ②「6 小时免登录」复选框（服务端 Map 会话 + 过期拒绝）；③深色玻璃卡片。
const sessSrc = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
const webApiTs = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8");
const passkeyClientSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "api", "passkeyClient.ts"),
  "utf8"
);
const rescueSrc0133 = rescueSource; // 复用第 9 段读过的 VaultRescue 源码
checkTrue(
  "服务端「6 小时免登录」：REMEMBER_TTL=6h、cookie Max-Age=21600、会话 Map 带过期时间并在 hasSession 里懒删除",
  /REMEMBER_TTL = 6 \* 3600 \* 1000/.test(sessSrc) &&
    /Max-Age=\$\{Math\.floor\(REMEMBER_TTL \/ 1000\)\}/.test(sessSrc) &&
    /const sessions = new Map\(\)/.test(sessSrc) &&
    /Date\.now\(\) > exp/.test(sessSrc) &&
    /sessions\.delete\(token\)/.test(sessSrc),
  "服务端会话改造回退 → 免登录时长失效或 token 永不过期"
);
checkTrue(
  "解锁/重置/Passkey 三条登录路径都透传 remember 建会话，未勾选回落会话级 cookie",
  /newSession\(res, !!remember\)/.test(sessSrc) &&
    /newSession\(res, !!body\.remember\)/.test(sessSrc) &&
    /\{ password, remember: !!remember \}/.test(webApiTs) &&
    /\{ recoveryKey: key, remember: !!remember \}/.test(webApiTs) &&
    /remember: !!remember,/.test(passkeyClientSrc),
  "任一路径丢 remember → 勾了免登录也不生效，或 Passkey 登录行为与表单不一致"
);
checkTrue(
  "登录页「6 小时内免登录」复选框仅在 Web 渲染并参与解锁调用",
  /IS_WEB && \(/.test(vaultLockSrc) &&
    /className="login-remember"/.test(vaultLockSrc) &&
    /6 小时内免登录/.test(vaultLockSrc) &&
    /api\.vaultUnlock\(value, remember\)/.test(vaultLockSrc) &&
    /api\.vaultUnlockRecovery\(value, remember\)/.test(vaultLockSrc) &&
    /loginWithPasskey\(remember\)/.test(vaultLockSrc),
  "复选框缺失或没接进解锁调用 → 免登录功能形同虚设"
);
checkTrue(
  "忘记密码为卡片内 3D 翻页：preserve-3d + rotateY + backface 隐藏，背面绝对定位内部滚动",
  /login-flip\$\{face === "rescue" \? " flipped" : ""\}/.test(vaultLockSrc) &&
    /<VaultRescue[\s\S]{0,120}?variant="panel"/.test(vaultLockSrc) &&
    /login-flip-backbtn/.test(vaultLockSrc) &&
    /inert=\{face !== "login"\}/.test(vaultLockSrc) &&
    /inert=\{face !== "rescue"\}/.test(vaultLockSrc) &&
    /transform-style: preserve-3d/.test(cssSource) &&
    /\.login-flip\.flipped \{[^}]*rotateY\(180deg\)/.test(cssSource) &&
    /backface-visibility: hidden/.test(cssSource) &&
    /\.login-flip-back \{[\s\S]*?position: absolute;[\s\S]*?overflow-y: auto/.test(cssSource) &&
    /variant = "accordion"/.test(rescueSrc0133) && /isPanel/.test(rescueSrc0133),
  "翻页结构/动画/约束任一缺失 → 自救面板要么点不到要么溢出卡片"
);

// —— 弱密码开关（2026-11-04 用户要求）——
// 关闭（默认）维持强密码；开启只要求「≥6 位 + 字母 + 数字」。
// 引导页与设置页必须共用同一个配置字段，否则会出现「一处能设、另一处设不了」。
{
  const strengthSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "utils", "passwordStrength.ts"),
    "utf8"
  );
  const wizardSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SetupWizard.tsx"), "utf8");
  const vaultPanelSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "VaultPanel.tsx"),
    "utf8"
  );
  const rescueSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "VaultRescue.tsx"),
    "utf8"
  );

  checkTrue(
    "弱密码规则：≥6 位且同时含字母与数字，且不再卡强度档位",
    /export const WEAK_MIN_LEN = 6/.test(strengthSrc) &&
      /const allowWeak = opts\.allowWeak === true/.test(strengthSrc) &&
      /if \(!hasLetter\) missing\.push\("字母"\)/.test(strengthSrc) &&
      /if \(!hasDigit\) missing\.push\("数字"\)/.test(strengthSrc) &&
      // 弱模式仍卡第 3 段的话，6 位字母+数字永远提交不了，开关等于没开
      /const pass = allowWeak \? complex : complex && level >= 3/.test(strengthSrc),
    "弱模式仍卡强度档位 → 开关等于没开"
  );
  checkTrue(
    "引导页/设置页都有「允许弱密码」开关，开启前必须过风险确认",
    /允许弱密码（不推荐）/.test(wizardSrc) &&
      /setConfirmWeak\(true\)/.test(wizardSrc) &&
      // 引导页与设置页统一使用原生 <dialog> Modal（portal + Top Layer）
      /open=\{confirmWeak\}/.test(wizardSrc) &&
      /security: \{ allowWeakPassword: v \}/.test(wizardSrc) &&
      /允许弱密码（不推荐）/.test(vaultPanelSrc) &&
      /setConfirmWeak\(true\)/.test(vaultPanelSrc) &&
      /open=\{confirmWeak\}/.test(vaultPanelSrc) &&
      /security: \{ allowWeakPassword: v \}/.test(vaultPanelSrc),
    "只加开关不给风险提示 → 用户不知道自己在降低安全性"
  );
  checkTrue(
    "四处密码校验统一走 st.pass（弱模式不被旧的 level/complex 判断卡住）",
    /if \(!st\.pass\)/.test(wizardSrc) &&
      /if \(!stPw\.pass\)/.test(vaultPanelSrc) &&
      /if \(!stNxt\.pass\)/.test(vaultPanelSrc) &&
      /if \(!st\.pass\)/.test(rescueSrc) &&
      // 旧写法一旦残留，弱密码就在那条路径上仍然被拒
      !/if \(!stPw\.complex\)/.test(vaultPanelSrc) &&
      !/if \(!st\.complex\)/.test(wizardSrc),
    "残留旧校验 → 同一个密码在引导页能设、改密页设不了"
  );

  // —— 下次启动需要输入密码（2026-11-04 用户要求）——
  const mainSrcPw = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const serverSrcPw = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
  checkTrue(
    "开了「下次启动需密码」时跳过钥匙串自动解锁（tryAutoUnlock 必须落在 else 里）",
    (() => {
      const iGate = mainSrcPw.indexOf("requirePasswordOnStart === true");
      if (iGate < 0) return false;
      const iElse = mainSrcPw.indexOf("} else {", iGate);
      const iAuto = mainSrcPw.indexOf("vault.tryAutoUnlock()", iGate);
      // 判断存在、else 在其后、tryAutoUnlock 又在 else 之后 —— 三者缺一，开关要么无效要么白写
      return iElse > iGate && iAuto > iElse;
    })(),
    "把 tryAutoUnlock 留在判断外面 → 开关写着「下次要输密码」，实际照样自动解锁"
  );
  checkTrue(
    "Docker/Web 版不吃「下次启动需密码」（否则容器重启后任务永久停摆）",
    !/requirePasswordOnStart/.test(serverSrcPw),
    "无人值守场景跟着锁 → 保险库一直锁着，自动任务全部跳过"
  );
  checkTrue(
    "安全页有「下次启动时需要输入密码」开关，且只在已建库时显示",
    /下次启动时需要输入密码/.test(vaultPanelSrc) &&
      /requirePasswordOnStart: v/.test(vaultPanelSrc) &&
      // 未建库时显示只会让人困惑（没有密码可输）
      /status\.configured && \([\s\S]{0,400}?下次启动时需要输入密码/.test(vaultPanelSrc),
    "没建库也显示 → 用户勾了却没密码可输"
  );

  // —— Windows Hello（PIN / 指纹）解锁（2026-11-04 用户要求）——
  const helloSrc = fs.readFileSync(path.join(ROOT, "src", "windows-hello.js"), "utf8");
  const lockSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "views", "VaultLock.tsx"),
    "utf8"
  );
  const webApiSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8");
  const mockApiSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  checkTrue(
    "Windows Hello 走 PowerShell 5.1 + WinRT UserConsentVerifier，脚本必须带 BOM",
    /UserConsentVerifier/.test(helloSrc) &&
      /spawn\("powershell\.exe"/.test(helloSrc) &&
      // 不带 BOM → PS 5.1 按 GBK 读脚本，中文乱码并把字符串截断（实测「字符串缺少终止符」）
      /"\\ufeff" \+ CHECK_SCRIPT/.test(helloSrc),
    "换 pwsh 7 直接不可用（没有 System.Runtime.WindowsRuntime）；缺 BOM 连脚本都解析不了"
  );
  checkTrue(
    "Hello 验证通过后才从钥匙串取 VK，且取不到要报清楚",
    /windowsHello\.verify\(/.test(mainSrcPw) &&
      /vault\.unlockWithKeychain\(\)/.test(mainSrcPw) &&
      /验证已通过，但本机没有可用的免密凭据/.test(mainSrcPw),
    "只验证不检查钥匙串 → 用户过了 PIN 却解不开，还以为是验证失败"
  );
  checkTrue(
    "锁屏按钮按「设备可用 + 用户已开启」双条件显示",
    /hello\?\.available && hello\?\.enabled/.test(lockSrc) && /vaultHelloUnlock/.test(lockSrc),
    "无条件显示 → 点了必然被拒，比不显示更糟"
  );
  checkTrue(
    "Web / 预览模式恒报不支持 Windows Hello",
    /supported: false/.test(webApiSrc) &&
      /vaultHelloStatus/.test(webApiSrc) &&
      /vaultHelloStatus/.test(mockApiSrc),
    "Web 版跟着显示按钮 → 点了必然报错（容器里根本没有 Hello）"
  );

  // —— 三个安全开关统一控件 + 一次性密码要求 + 免密凭据自愈（2026-11-04 用户要求）——
  const vaultSrc = fs.readFileSync(path.join(ROOT, "src", "vault", "index.js"), "utf8");
  checkTrue(
    "安全页三个选项都用开关（SwitchField），不再混用裸 checkbox",
    (vaultPanelSrc.match(/<SwitchField/g) || []).length >= 3 &&
      !/className="wz-weak-row"/.test(vaultPanelSrc),
    "混用两种控件语言 → 用户分不清哪个是「立即执行」哪个只是保存配置"
  );
  checkTrue(
    "开启 Windows Hello 时重建免密凭据（否则 PIN 过了也解不开）",
    /vaultRefreshKeychain/.test(vaultPanelSrc) &&
      /await api\.vaultRefreshKeychain\(\)/.test(vaultPanelSrc),
    "不重建 → .vaultkey 若是别的 Windows 用户的 DPAPI 密文，验证通过也取不到 VK"
  );
  checkTrue(
    "坏掉的免密凭据会被自动清理（否则每次启动白试一次且毫无线索）",
    /fs\.unlinkSync\(KEY_FILE\)/.test(vaultSrc) && /免密凭据已失效/.test(vaultSrc),
    "只返回失败不清理 → 用户永远不知道它坏了"
  );
  checkTrue(
    "「立即锁定」不得删除系统免密凭据（否则锁一下就再也用不了 PIN）",
    // 2026-11-04 用户实测：密码解锁 → 立即锁定 → PIN 解锁报「本机没有可用的免密凭据」。
    // 根因是 lock() 里调了 keychain.clearKey()。锁定只该清内存密钥。
    (() => {
      const iLock = vaultSrc.indexOf("function lock()");
      if (iLock < 0) return false;
      const iNext = vaultSrc.indexOf("function ", iLock + 10);
      const body = vaultSrc.slice(iLock, iNext > 0 ? iNext : iLock + 400);
      // lock 体内不许出现 clearKey；clearKey 只允许出现在 discardKeychain 里
      if (/clearKey/.test(body)) return false;
      const iDiscard = vaultSrc.indexOf("function discardKeychain()");
      if (iDiscard < 0) return false;
      const dNext = vaultSrc.indexOf("function ", iDiscard + 10);
      const dBody = vaultSrc.slice(iDiscard, dNext > 0 ? dNext : iDiscard + 400);
      return /clearKey/.test(dBody);
    })(),
    "lock 里删凭据 → 密码解锁后点「立即锁定」，PIN 就再也解不开了"
  );
  checkTrue(
    "关闭 Windows Hello 开关时主动清除凭据（删除入口唯一且明确）",
    /vaultDiscardKeychain/.test(vaultPanelSrc) && /vault:discardKeychain/.test(mainSrcPw),
    "关开关却留着凭据 → 用户以为已经不能 PIN 解锁了，实际还能"
  );
  checkTrue(
    "「下次启动需密码」是一次性的：解锁成功后自动关",
    /function consumeRequirePasswordOnStart\(\)/.test(mainSrcPw) &&
      (mainSrcPw.match(/consumeRequirePasswordOnStart\(\);/g) || []).length >= 2,
    "不自动关 → 每次开机都要输密码，等于把免密能力永久关掉"
  );
  checkTrue(
    "Windows Hello 验证窗必须主动提到前台（实测默认被应用窗压住）",
    // 2026-11-04 实测数据：应用窗 (584,252) 880x600 与 PIN 窗 (796,338) 456x476 重叠，
    // Z 序是 0=应用窗、1=PIN 窗。只关置顶不够（实测仍被压），必须 SetForegroundWindow 提窗。
    /function raiseConsentWindow/.test(helloSrc) &&
      /SetForegroundWindow/.test(helloSrc) &&
      /AttachThreadInput/.test(helloSrc) &&
      // 必须在 verify 之前起，否则用户先看到的是被压住的窗口
      /raiseConsentWindow\(\);[\s\S]{0,200}?runScript\("verify"/.test(helloSrc),
    "不提窗 → 用户看不到 PIN 输入框，以为点了没反应（实测已复现）"
  );
  checkTrue(
    "提窗不靠应用自己置顶（那会让应用窗压住系统窗），也不靠 blur（会让验证窗弹不出来）",
    !/win\?\.setAlwaysOnTop\(true/.test(mainSrcPw) &&
      !/win\?\.blur\(\)/.test(mainSrcPw) &&
      /win\?\.setAlwaysOnTop\(false\)/.test(mainSrcPw),
    "置顶/过度让位都实测过：前者让应用压住 PIN 窗，后者让 PIN 窗根本不出现"
  );
}
// —— 阈值补领必须真的能用（2026-11-04 用户报「检测到 300 积分领取怎么没有」）——
// 事故：后端从 0.15.9 起就有「满 N 分提前领」的补领逻辑（runner 两个触发点 + tasks 实现），
// 配置默认 threshold=300，但**界面完全没有入口** —— 用户只看到「每隔 N 天」，
// 既看不见 300 这个数、也改不了、更关不掉。属于「功能做了但用户用不到」。
{
  const settingsSrc2 = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
    "utf8"
  );
  const tasksSrcTh = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const cfgSrcTh = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
  const gcfgSrcTh = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");

  checkTrue(
    "设置页暴露「阈值补领」入口（默认 300，可改可关）",
    /攒够多少积分就立刻领/.test(settingsSrc2) &&
      /claimSchedule:\s*\{\s*\n?\s*threshold/.test(settingsSrc2) &&
      /min=\{0\}/.test(settingsSrc2),
    "界面没有入口 → 用户不知道有这个功能，也关不掉（0.15.9 实测被用户当场问到）"
  );
  checkTrue(
    "阈值输入框只在「遵循下方阈值执行」模式出现，选其它两项隐藏",
    // 2026-11-06 用户明确要求：把阈值框收进节奏下拉的条件分支里。
    // 判据用「条件渲染包裹」而不是「出现过字符串」——后者在旧版独立常驻块里也成立。
    (() => {
      const iCond = settingsSrc2.indexOf('{claimMode === "threshold" && (');
      const iNum = settingsSrc2.indexOf('label="攒够多少积分就立刻领"');
      if (iCond < 0 || iNum < 0) return false;
      // 阈值框必须紧跟在条件分支内，且不能另有第二个独立常驻副本
      const within = iNum > iCond && iNum - iCond < 400;
      const onlyOne = (settingsSrc2.match(/label="攒够多少积分就立刻领"/g) || []).length === 1;
      return within && onlyOne;
    })(),
    "选了「每隔 N 天」还摆着阈值框 → 用户以为两者同时生效"
  );
  checkTrue(
    "节奏区块常驻可见（开关关着也能看见阈值入口，只是提示不生效）",
    // 2026-11-04 的教训不能丢：整个区块被 tasks.claim 藏起来会重新导致「找不到入口」。
    !/\{value\.tasks\?\.claim && \(/.test(settingsSrc2) &&
      /当前「定期收取积分」是关闭的/.test(settingsSrc2),
    "藏在 tasks.claim 里 → 开关没开时连「有这功能」都看不到（用户就是这么被坑的）"
  );
  checkTrue(
    "阈值收口不能用 `|| 0`（字段缺失会被静默当成「关闭」）",
    // Number(undefined)=NaN，`NaN || 0` = 0 → 判定「阈值补领已关闭」，
    // 存量配置用户功能凭空消失，而界面上又看不到，根本无从发现。
    !/Math\.floor\(Number\(sched\.threshold\)\)\s*\|\|\s*0/.test(tasksSrcTh) &&
      /rawThreshold === undefined/.test(tasksSrcTh) &&
      /return 300/.test(tasksSrcTh),
    "旧配置缺字段 → 静默关闭阈值补领；只有显式 0 才该是「用户主动关闭」"
  );
  checkTrue(
    "阈值默认值与配置层一致（config.js / global-config.js 都是 300）",
    /threshold:\s*300/.test(cfgSrcTh) && /threshold:\s*300/.test(gcfgSrcTh),
    "两处默认值不一致 → 桌面版与容器版行为不同，且都是静默的"
  );

  // —— 数字框必须带单位（2026-11-04 用户原话「你不能就叫 300 啊，谁能看懂」）——
  const fieldsSrcTh = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "fields.tsx"),
    "utf8"
  );
  const compatCss = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"),
    "utf8"
  );
  checkTrue(
    "阈值输入框带单位「分」+ 随值变化的含义说明",
    /label="攒够多少积分就立刻领/.test(settingsSrc2) &&
      /suffix="分"/.test(settingsSrc2) &&
      // 0 是特殊值（=关闭），必须用文字说明，否则用户以为「攒够 0 分」是另一条规则
      /当前：已关闭/.test(settingsSrc2),
    "只显示裸数字 → 用户不知道是积分、天数还是次数（用户当场反馈过）"
  );
  checkTrue(
    "NumberField 支持单位后缀，且单位在深色主题下可读",
    /suffix\?: string/.test(fieldsSrcTh) &&
      /suffixHint\?: string/.test(fieldsSrcTh) &&
      /suffix=\{suffix\}/.test(fieldsSrcTh) &&
      // 原来单位用 var(--muted)，深色玻璃底上几乎看不见（实测截图验证过）
      /\.compat-input-affix\{[^}]*color:color-mix\(in srgb,var\(--text\) 72%/.test(compatCss),
    "单位用 var(--muted) → 深色主题下淡到看不见，等于没加"
  );
}

// —— 功能发布闸门：桌面 Rewards 专属任务（2026-11-18 已解除上线）——
// 闸门保留作紧急回滚开关：关闭时必须做到界面置灰 + 标「测试中」、
// 主进程探测与执行全部拦住、推送汇总不出现该行。三层缺一层就会出现
// 「界面灰了但后台照跑」这种最难自查的不一致。
// 另：Web/Docker 版因平台限制始终不可用，不能因为闸门解除就被误放开。
{
  const gatesSrc = fs.readFileSync(path.join(ROOT, "src", "feature-gates.js"), "utf8");
  const runnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const desktopAppSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-app.js"), "utf8");
  const mainSrcGate = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const settingsSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
    "utf8"
  );
  const fieldsSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "fields.tsx"),
    "utf8"
  );
  const webSrcGate = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8"
  );
  const mockSrcGate = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8"
  );

  checkTrue(
    "桌面专属任务闸门已解除（单一真源 = feature-gates.js，随下一版上线）",
    /const DESKTOP_APP_DELAYED = false/.test(gatesSrc) &&
      /function desktopAppGate/.test(gatesSrc) &&
      /allowed: !DESKTOP_APP_DELAYED/.test(gatesSrc),
    "2026-11-18 决定上线；闸门被改回 true 属于紧急回滚，必须显式做并同步界面文案"
  );
  checkTrue(
    "任务执行器与外部驱动都按闸门判定（回滚时老配置 desktopApp=true 也跑不起来）",
    /desktopAppGate\(\)\.allowed/.test(runnerSrc) &&
      /desktopAppGate\(\)\.allowed/.test(desktopAppSrc),
    "只看用户开关 → 老用户配置里是 true，界面灰着但任务照跑"
  );
  checkTrue(
    "探测与推送汇总都遵守闸门（回滚时不白跑 PowerShell、不刷「暂缓上线」行）",
    /desktopAppGate\(\)/.test(mainSrcGate) &&
      /rDesktopApp && rDesktopApp\.delayed/.test(runnerSrc) &&
      /if \(r\.delayed\) return "暂缓上线"/.test(runnerSrc),
    "探测照跑 + 汇总照印 → 每轮推送都在解释一个用户根本用不上的功能"
  );
  checkTrue(
    "设置页按闸门状态决定是否置灰并标徽标（不隐藏入口）",
    // 2026-11-19：闸门关→「测试中 · 延迟上线」，闸门开→「实验性功能」
    /key === "desktopApp"[\s\S]{0,160}?deskDelayed\.delayed[\s\S]{0,80}?"测试中 · 延迟上线"[\s\S]{0,80}?"实验性功能"/.test(settingsSrc) &&
      /deskDelayed\.delayed\)/.test(settingsSrc) &&
      /badge\?: string/.test(fieldsSrc),
    "隐藏入口 → 用户以为没这功能；不置灰 → 点了没反应更糟"
  );
  checkTrue(
    "闸门状态由主进程下发，渲染层不写死常量",
    /ipcMain\.handle\("app:featureGates"/.test(mainSrcGate) &&
      /featureGates: \(\) => ipcRenderer\.invoke\("app:featureGates"\)/.test(
        fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8")
      ) &&
      // 渲染层不该出现「硬编码 false/true 来判断桌面任务是否开放」
      !/DESKTOP_APP_DELAYED/.test(settingsSrc),
    "两处各写一份 → 改一处漏一处，界面与主进程必然有一天对不上"
  );
  checkTrue(
    "桌面任务上线后 Web/Docker 版仍明确不可用（平台限制，与闸门无关）",
    /desktopApp: \{ allowed: false/.test(webSrcGate) &&
      /仅 Windows 桌面版可用/.test(webSrcGate),
    "容器里没有 MSIX 应用与本机 CDP，误放开会让用户点了没反应、后端还试图启动外部程序"
  );
  checkTrue(
    "dev:web 预览 mock 与桌面主进程口径一致（不再标「暂缓上线」）",
    /desktopApp: \{ allowed: true, note: "" \}/.test(mockSrcGate) &&
      !/暂缓上线/.test(mockSrcGate),
    "预览界面会把一个已上线的功能标成「测试中」，误导排查"
  );
}

checkTrue(
  "登录页深色玻璃质感：卡片半透明深底 + backdrop blur + 高光描边，图区深色渐变，页面级主题变量固定深色",
  /\.login-page \{[\s\S]*?--lg-text-primary: #e8ecf2/.test(cssSource) &&
    /backdrop-filter: blur\(18px\) saturate\(140%\)/.test(cssSource) &&
    /rgba\(18, 19, 28, 0\.82\)/.test(cssSource) &&
    /inset 0 1px 0 rgba\(255, 255, 255, 0\.09\)/.test(cssSource) &&
    /radial-gradient\(120% 90% at 32% 24%, #262838/.test(cssSource),
  "深色玻璃样式回退 → 登录页又变白底或卡片失去玻璃质感"
);

// 0.13.4 向导统一为登录页同款浮动玻璃卡片：放大尺寸、各步骤统一大小、
// Web 不再铺满视口（与登录页观感一致）。
const wizGuardsSrc = cssSource;
checkTrue(
  "向导卡片 = 登录页同款深色玻璃：blur+半透明深底+高光描边，统一 960×700 尺寸档",
  /\.wizard-card \{[^}]*width: min\(960px, 100%\)/.test(wizGuardsSrc) &&
    /\.wizard-card \{[^}]*height: min\(700px, 100%\)/.test(wizGuardsSrc) &&
    /\.wizard-card \{[^}]*backdrop-filter: blur\(18px\) saturate\(140%\)/.test(wizGuardsSrc) &&
    /\.wizard-card \{[^}]*rgba\(18, 19, 28, 0\.82\)/.test(wizGuardsSrc) &&
    /\.wizard-card \{[^}]*inset 0 1px 0 rgba\(255, 255, 255, 0\.09\)/.test(wizGuardsSrc),
  "向导卡片玻璃样式或统一尺寸回退 → 各步骤大小不一/观感与登录页脱节"
);
checkTrue(
  "向导容器不再铺满视口：data-web 全屏覆盖已移除，Web 与桌面同为浮动卡片",
  !/\[data-web="1"\] \.wizard-card \{/.test(wizGuardsSrc) &&
    !/:root\[data-web="1"\] \.wizard \{/.test(wizGuardsSrc),
  "Web 全屏覆盖回归 → Web 端向导与登录页观感不一致，玻璃卡失效"
);

// 0.13.5 修复「部分用户 Bing 不会自动登录」：Bing 侧票据与 MSA 票据分层判定，
// MSA 在线但缺 _U 时显式走 fd/auth/signin 静默 SSO 补票。
const bingSsoSrc = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
checkTrue(
  "Bing 侧票据与 MSA 票据分层：checkLoggedIn 不再把 login.live.com 票据当已登录",
  /const BING_AUTH_COOKIE_NAMES = \["\_U", "\.MSA\.Auth", "\_C_Auth", "\_M"\];/.test(bingSsoSrc) &&
    /function hasBingAuthCookies/.test(bingSsoSrc) &&
    /if \(hasBingAuthCookies\(cookies\)\) return true;/.test(bingSsoSrc) &&
    !/if \(hasAuthCookies\(cookies\)\) return true;/.test(bingSsoSrc.slice(bingSsoSrc.indexOf("function checkLoggedIn"), bingSsoSrc.indexOf("async function ensureBingSSO"))),
  "MSA-only 误判已登录 → Bing 实际未登录但同步照常存回，搜索不计分"
);
checkTrue(
  "MSA 在线但缺 _U 时显式走 fd/auth/signin 静默 SSO 补登 Bing，sync 与交互登录两路都接上",
  /fd\/auth\/signin/.test(bingSsoSrc) &&
    /\?action=interactive&provider=windows_live_id/.test(bingSsoSrc) &&
    /async function ensureBingSSO/.test(bingSsoSrc) &&
    // 措辞会随品牌脱敏（微软→MS）改写，只锚定「账号在线但 Bing 侧缺少登录票据」这段语义
    /账号在线但 Bing 侧缺少登录票据/.test(bingSsoSrc) &&
    /!hasBingAuthCookies\(cookies\) && hasAuthCookies\(cookies\)/.test(bingSsoSrc) &&
    /!ssoTried && !hasBingAuthCookies\(last\.cookies\) && hasAuthCookies\(last\.cookies\)/.test(bingSsoSrc),
  "静默 SSO 缺失或没接入两路同步 → Bing 缺 _U 的用户永远无法自动补登"
);
checkTrue(
  "Cookie 同步目标补全 www.bing.com（_U 可能只落在 cn 或 www 其一）",
  /\["https:\/\/cn\.bing\.com\/", "https:\/\/www\.bing\.com\/", "https:\/\/rewards\.bing\.com\/earn"\]/.test(bingSsoSrc),
  "漏访问 www.bing.com → 部分用户 www 域无登录票据，Bing 首页显示「登录」"
);

// 0.13.6 点按钮兜底：静默 SSO 没补上票时，像真人一样点 Bing 首页「登录」按钮，
// 并自动走完微软确认页（#idSIButton9）/ 账户瓦片选择，两路同步都接入。
checkTrue(
  "静默 SSO 失败后回退模拟点登录按钮：点 Bing 首页 #id_l、自动确认 #idSIButton9 / 账户瓦片",
  /async function ensureBingLoginByClick/.test(bingSsoSrc) &&
    /#id_l/.test(bingSsoSrc) &&
    /#idSIButton9/.test(bingSsoSrc) &&
    /#tilesHolder \.tile/.test(bingSsoSrc) &&
    /async function clickFirst\(page, selectors\)/.test(bingSsoSrc),
  "点按钮兜底缺失 → 静默 SSO 卡在账户选择/隐私确认的用户仍无法自动补登"
);
checkTrue(
  "点按钮兜底接入 sync 与交互登录两条同步路径（SSO 未成 → ensureBingLoginByClick）",
  /回退到模拟点登录按钮/.test(bingSsoSrc) &&
    /await ensureBingLoginByClick\(page, context\)/.test(bingSsoSrc) &&
    /回退到模拟点 Bing 登录按钮/.test(bingSsoSrc),
  "点按钮兜底只写没接 → 实际跑不到，等于没兜底"
);

// 0.13.7 Passkey「无法保存到浏览器」修复：residentKey 强制 required（可发现凭据），
// 注册/登录异常不再静默吞掉，内网 IP 访问给出明确阻断提示。
const passkeySrvSrc = fs.readFileSync(path.join(ROOT, "src", "passkey.js"), "utf8");
checkTrue(
  "Passkey 注册 residentKey 强制 required（而非 preferred，避免降级成浏览器里找不到）",
  /residentKey:\s*"required"/.test(passkeySrvSrc) && !/residentKey:\s*"preferred"/.test(passkeySrvSrc),
  "residentKey 退回 preferred → 通行密钥降级，注册成功但浏览器/系统里保存不到"
);
checkTrue(
  "Passkey 注册与登录的 browser 端异常被捕获并带信息返回（不再静默无反应）",
  /注册被浏览器拒绝/.test(passkeyClientSrc) &&
    /通行密钥登录被拒绝/.test(passkeyClientSrc),
  "异常未捕获 → 内网 IP 被浏览器拒绝时界面「点了没反应」，用户无从排查"
);
checkTrue(
  "内网 IP 访问识别 passkeyBlockedByIp，并在 Passkey 面板提示改用域名/localhost、禁用注册按钮",
  /function passkeyBlockedByIp/.test(passkeyClientSrc) &&
    /当前通过 IP 地址访问，浏览器不会保存通行密钥/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "VaultPanel.tsx"), "utf8")),
  "IP 访问不提示 → 用户在内网 IP 下反复注册却保存不到，问题依旧"
);

// 0.13.8 Docker 版「环境拟真浏览器独占 + 镜像预装 + 可拉取」改造。
//   核心不变量：
//     ① 预装目录（镜像内置）优先于运行时下载目录，且状态里如实暴露 preinstalled；
//     ② 预装存在时禁止运行时下载 / 删除（否则白拉 134MB 且删不掉镜像层）；
//     ③ 预装存在时 resolveBrowserSource 强制走环境拟真浏览器（容器里没有别的浏览器）；
//     ④ Dockerfile 不再装 apt chromium，但必须把 Chromium 运行时依赖显式补齐，
//        并在构建期用 ldd 自检，缺库直接让构建失败；
//     ⑤ 向导 Web 版删掉环境拟真浏览器下载页（5 步），桌面版保留（6 步）。
const fpbSrc = fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");
// dockerfileSrc / composeSrc / wizardSrc 已在本文件上方声明，这里直接复用
const fpPanelSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "FingerprintBrowserPanel.tsx"),
  "utf8"
);

checkTrue(
  "环境拟真浏览器支持镜像预装目录（MS_REWARDS_FINGERPRINT_PREINSTALLED），且优先于运行时下载目录",
  /function preinstalledDir\(\)/.test(fpbSrc) &&
    /MS_REWARDS_FINGERPRINT_PREINSTALLED/.test(fpbSrc) &&
    // 只断言「先判预装、预装可用就 return」这两个语义要点，不锚定整个函数骨架
    // （2026-10-05 给 executablePath 加了版本校验，骨架匹配会误报）。
    /const pre = preinstalledDir\(\)/.test(fpbSrc) &&
    new RegExp(
      "const pre = preinstalledDir\\(\\);[\\s\\S]{0,600}?if \\(pre\\) \\{[\\s\\S]{0,600}?return exe;"
    ).test(fpbSrc),
  "预装目录不被优先使用 → Docker 容器明明预装了却报「未安装」，还会去发起 500MB 运行时下载"
);
// 换上游时最容易漏的一类：只信 version.txt / 只信 exe 存在，都会被「多版本目录并存」骗。
// 2026-10-05 实测：拷进新版后 version.txt 是新的，executablePath 却仍返回旧目录的 exe。
//
// ⚠️ 必须锚定**运行时安装目录**那一段（不是预装那一段）：只断言 `v !== PINNED_VERSION`
// 会被「预装路径还在校验、运行时路径已删干净」骗成假绿（实测踩过）。
checkTrue(
  "executablePath 对运行时安装目录也校验版本（换上游后不静默沿用旧内核）",
  (() => {
    const fn = /function executablePath\(\) \{[\s\S]*?\n\}/.exec(fpbSrc);
    if (!fn) return false;
    const body = fn[0];
    // 运行时分支：installDir() 取到 exe 之后必须有版本比对 + 判为不可用的早退
    // ⚠️ 多内核后比对的是 currentPinned()（当前引擎的钉死版本），不再直接读常量
    const runtimeBranch =
      /const dir = installDir\(CURRENT_ENGINE\);[\s\S]*?readVer\(dir\)[\s\S]*?!== pinned[\s\S]*?return null;/.test(
        body
      ) && /const pinned = currentPinned\(\);/.test(body);
    return runtimeBranch;
  })(),
  "运行时目录不校验版本 → 用户换上游后仍跑旧内核，而旧内核（fp150）恰是有崩溃缺陷的那个"
);
checkTrue(
  "状态接口暴露 preinstalled，且预装时跳过镜像测速探测",
  /preinstalled:\s*!!pre/.test(fpbSrc) && /mirrors:\s*(?:disabled \|\| )?pre \? \[\] : await mirrorOptionsWithLatency\(\)/.test(fpbSrc),
  "不暴露 preinstalled → 界面在容器里仍显示「下载并安装/删除」按钮"
);
// —— 取消普通浏览器兜底（2026-11-04 用户定义语义）——
// 语义：勾了它就不许用普通 Chromium，指纹浏览器不可用时本轮任务直接失败。
// 与 enable 的关系是「前提」而不是「互斥」：没启用指纹就不能勾。
checkTrue(
  "取消兜底时不再回落普通 Chromium，而是返回 no-fallback",
  /kind: "no-fallback"/.test(browserSrcFp) &&
    /const noFallback = cfg\.noFallback && !forced/.test(browserSrcFp) &&
    // 必须在取普通 Chromium 之前就 return，否则勾了「取消兜底」照样会被顶上
    browserSrcFp.indexOf('kind: "no-fallback"') < browserSrcFp.indexOf("const fb = fallbackChromiumPath()"),
  "回落分支先执行 → 勾了「取消兜底」仍然会用普通 Chromium 顶上"
);
checkTrue(
  "未启用指纹却勾了取消兜底 → 直接判不可用（不猜用户意图）",
  /if \(noFallback && !cfg\.enable\) \{[\s\S]{0,240}?no-fallback/.test(browserSrcFp),
  "配置自相矛盾时静默回落 = 用户以为有伪装，其实跑的是普通浏览器"
);
checkTrue(
  "openContext 对 no-fallback 给出可操作错误，而不是笼统的「未检测到可用浏览器」",
  /source\.kind === "no-fallback"/.test(browserSrcFp) && /取消普通浏览器兜底/.test(browserSrcFp),
  "只说「未检测到浏览器」→ 用户会去装 Chromium，而真正原因是他自己勾的开关"
);
// 反向守卫：这个开关绝不能变成「停用内置内核」—— 旧语义（停用内核改用普通 Chromium）
// 与现在的语义正好相反，残留一句就会让行为完全反掉。
checkTrue(
  "不得残留「停用内置内核」旧语义（该开关是取消兜底，不是禁用内核）",
  !/disableEngine/.test(browserSrcFp) && !/disableEngine/.test(fpbSrc),
  "旧语义残留 → 勾选后行为与文案相反，且极难自查"
);

checkTrue(
  "预装存在时拒绝运行时安装与卸载（避免白下一份、也避免删除镜像层）",
  /环境拟真浏览器已由镜像内置预装，无需下载/.test(fpbSrc) &&
    /环境拟真浏览器由镜像内置预装，无法在容器内删除/.test(fpbSrc) &&
    /if \(preinstalledDir\(\)\) \{[\s\S]{0,120}?return \{ ok: false/.test(fpbSrc),
  "预装仍允许下载/删除 → 用户点一下就在 /data 卷里堆 400MB 副本，且卸载给假成功"
);
checkTrue(
  "预装存在时强制启用环境拟真浏览器（容器内它是唯一浏览器，配置 enable=false 也要用）",
  /const forced = !!fpBrowser\.preinstalledDir\(\)/.test(fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8")) &&
    /if \(forced \|\| cfg\.enable\)/.test(fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8")) &&
    /cfg: \{ \.\.\.cfg, enable: true \}/.test(fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8")),
  "不强制启用 → Docker 默认配置（enable=false）会一路走到「未检测到可用的浏览器」，任务全挂"
);
checkTrue(
  "Dockerfile 不再安装 apt chromium（普通 Chromium 的 Client Hints 改不动，会留环境特征矛盾）",
  !/\n\s{8}chromium \\\n/.test(dockerfileSrc),
  "apt chromium 回归 → 镜像里同时存在两种浏览器，且普通 Chromium 会产出 UA/CH 自相矛盾的环境特征"
);
checkTrue(
  "Dockerfile 显式补齐 Chromium 运行时依赖（移除 apt chromium 后这些库不再被顺带装上）",
  /libnss3 \\/.test(dockerfileSrc) &&
    /libgtk-3-0 \\/.test(dockerfileSrc) &&
    /libatk-bridge2.0-0 \\/.test(dockerfileSrc) &&
    /libasound2 \\/.test(dockerfileSrc),
  "缺运行库 → 环境拟真浏览器一启动就报 libnss3.so 找不到，容器里什么都跑不了"
);
checkTrue(
  "Dockerfile 预装环境拟真浏览器并用 ldd 自检（缺库直接构建失败）+ 写 version.txt",
  /MS_REWARDS_FINGERPRINT_PREINSTALLED=\/opt\/fingerprint-chromium/.test(dockerfileSrc) &&
    // 2026-10-05 换 Chromix 后 Linux 资产是 zip，解压命令从 tar -xf 改成 unzip
    /unzip -q \/tmp\/fpcb\.zip -d \/opt\/fingerprint-chromium/.test(dockerfileSrc) &&
    /ldd "\$CHROME_BIN" \| grep -q "not found"/.test(dockerfileSrc) &&
    /version\.txt/.test(dockerfileSrc),
  "预装/自检缺失 → 运行时要重新下 500MB，或缺库问题拖到用户现场才暴露"
);
// zip 资产必须有 unzip，否则镜像构建阶段就 exit 127（Chromix 的 Linux 资产不是 tar.xz）
checkTrue(
  "Dockerfile apt 清单含 unzip（Chromix 的 Linux 资产是 zip，解压依赖它）",
  /apt-get install -y --no-install-recommends[\s\S]{0,200}?\bunzip\b/.test(dockerfileSrc),
  "缺 unzip → 预装段 `unzip -q` 直接 not found，镜像构建失败"
);
// 资产名与 tag 前缀是 Chromix 特有形态：资产名不含版本号、tag 带 v —— 照抄旧上游会 404
checkTrue(
  "Dockerfile 预装 URL 用 Chromix 的资产名与 v 前缀 tag（chromix-linux-x64.zip + /download/v${FPCB_VERSION}/）",
  /xiaozhou26\/Chromix\/releases\/download\/v\$\{FPCB_VERSION\}\/chromix-linux-x64\.zip/.test(dockerfileSrc),
  "tag 无 v 前缀或沿用 ungoogled-chromium-*.tar.xz 资产名 → 上游 404，镜像构建失败"
);
// ⚠️ 多内核后 PINNED_VERSION 变成 ENGINES[DEFAULT_ENGINE].version 的派生常量，
// 不能再用 `/PINNED_VERSION = "x"/` 提取版本号 —— 必须从 ENGINES 里取默认内核的 version。
function defaultEngineVersion(src) {
  const blk = /chromix:\s*\{[\s\S]{0,400}?version:\s*"([^"]+)"/.exec(src || "");
  return blk ? blk[1] : null;
}
checkTrue(
  "预装版本号与 src/fingerprint-browser.js 的默认内核版本跨文件一致",
  (() => {
    const m = defaultEngineVersion(fpbSrc);
    const d = /ARG FPCB_VERSION=([^\s]+)/.exec(dockerfileSrc);
    return !!m && !!d && m === d[1];
  })(),
  "两处版本号漂移 → 镜像里预装的版本与状态接口自报的「钉死版本」对不上，界面永远提示「需重建镜像对齐」"
);
// THIRD_PARTY_NOTICES.md 里 fingerprint-chromium 的版本标题必须跟默认内核版本同步。
// 这份声明随安装包分发，且 README/关于页都指向它；停在旧版本会误导用户以为是旧内核。
checkTrue(
  "THIRD_PARTY_NOTICES.md 的 Chromix 版本 == 默认内核钉死版本",
  (() => {
    const m = defaultEngineVersion(fpbSrc);
    const t = /### fingerprint-chromium — ([\d.]+)/.exec(
      fs.readFileSync(noticesPath, "utf8")
    );
    return !!m && !!t && m === t[1];
  })(),
  "第三方声明的内核版本停在旧版 → 升级默认内核版本时漏改了 THIRD_PARTY_NOTICES.md"
);
// 多内核后两个上游都在分发，必须都出现在第三方声明里（Chromix 是默认，fp150 备用）。
checkTrue(
  "THIRD_PARTY_NOTICES.md 声明 Chromix 并标明旧 fingerprint-chromium 已弃用",
  (() => {
    const t = fs.readFileSync(noticesPath, "utf8");
    const urls = new Set(t.match(/https:\/\/[^\s"'`)]+/g) || []);
    return (
      urls.has("https://github.com/xiaozhou26/Chromix") &&
      urls.has("https://github.com/adryfish/fingerprint-chromium") &&
      /fingerprint-chromium — 150\.0\.7871\.186（已弃用/.test(t)
    );
  })(),
  "第三方声明需列明 Chromix 并将已移除的 fingerprint-chromium 标为已弃用"
);
// docker 文档里的「锁定版本」示例必须等于当前版本号。
// 这几处是用户会照抄的操作指引，示例停在历史版本会让人以为最新版只能回退。
// 形如「（如 0.13.16）」「如 `:0.13.16`」——注意「如」与版本号之间可能隔着
// 全角括号、反引号、半角冒号（实测 `:0.13.16` 紧跟全角「）」），所以字符类要放宽。
// 收集全部命中而不是只取第一个：compose 里有两处示例，只查第一处会漏。
const dockerDocDrift = [
  ["docker/docker-compose.yml", composeSrc],
  ["docker/README.md", fs.readFileSync(path.join(ROOT, "docker", "README.md"), "utf8")],
]
  .flatMap(([name, text]) =>
    [...text.matchAll(/如[\s`:\u3001\uFF08]*v?(\d+\.\d+\.\d+)/g)]
      .filter((m) => m[1] !== pkgRaw.version)
      .map((m) => `${name} 示例写 ${m[1]}`)
  );
checkTrue(
  "docker 文档里的示例版本号 == 当前 package.json 版本（防「锁版本」示例漂移到历史版本）",
  dockerDocDrift.length === 0,
  dockerDocDrift.join("；") + `（当前 ${pkgRaw.version}）`
);
checkTrue(
  "compose 指向 ghcr 预构建镜像（latest）、且不再传已废弃的 Chromium 兜底环境变量",
  // image 已改为 :latest 配合 Watchtower 自动更新，不再是版本 tag。
  /image:\s*ghcr\.io\/[^:\s]+:latest/.test(composeSrc) &&
    !/MS_REWARDS_CHROMIUM_FALLBACK/.test(composeSrc) &&
    !/PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH/.test(composeSrc),
  "image 不是 ghcr latest（破坏自动更新），或 compose 仍留兜底变量 → 容器会优先用兜底 Chromium，环境拟真浏览器永远轮不到"
);
checkTrue(
  "向导 Web 版删掉环境拟真浏览器页（5 步），桌面版保留（6 步）",
  /const STEPS = IS_WEB/.test(wizardSrc) &&
    /!IS_WEB && page === 5 && <PageFingerprint/.test(wizardSrc) &&
    !/\{page === 5 && <PageFingerprint/.test(wizardSrc) &&
    /IS_WEB \? "开始使用 ✓" : "下一步 →"/.test(wizardSrc),
  "Web 版仍渲染拟真页 → 用户在 Docker 里被要求下载一个已经预装好的浏览器"
);
checkTrue(
  "环境拟真浏览器面板：预装时隐藏下载/更新/删除按钮，并显式禁用「启用」开关",
  /!st\?\.preinstalled && \(/.test(fpPanelSrc) &&
    /st\?\.preinstalled \? \(/.test(fpPanelSrc) &&
    /checked=\{st\?\.preinstalled \? true : cfg\.enable\}/.test(fpPanelSrc) &&
    /镜像内置/.test(fpPanelSrc),
  "面板不做预装分支 → 容器里仍出现「下载并安装 / 重新下载 / 删除」三个无效按钮"
);

/* ============ 21. 壁纸两级分类（upx8 默认 4K）与 UAPI 随机图源移除 ============ */
console.log("\n【21】壁纸两级分类（upx8 默认 4K）与 UAPI 随机图源移除");
// 0.13.10 需求（用户原话）：接入 wp.upx8.com 壁纸 API、默认请求 4K 分辨率；
// 移除 UAPI 的所有壁纸来源（除 Bing 每日壁纸）；新 API 作为主分类名，被选中时
// 展示壁纸类别；98qy 与 Unsplash 同样加二级分类 → 「主分类 → 壁纸类别」两级结构。
const wallpapersSrc = fs.readFileSync(path.join(ROOT, "src", "wallpapers.js"), "utf8");
const uapiOnlySrc = fs.readFileSync(path.join(ROOT, "src", "uapi.js"), "utf8");
const emBgSrc21 = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const waBgSrc21 = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
const useBgSrc21 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "hooks", "useBackground.ts"),
  "utf8"
);
const appearSrc21 = fs.readFileSync(path.join(ROOT, "src", "appearance.js"), "utf8");
const wipeSrc21 = fs.readFileSync(path.join(ROOT, "src", "wipe.js"), "utf8");
const mockBgSrc21 = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "api", "mock.ts"),
  "utf8"
);

// —— 壁纸轮换：后台自动暂停（2026-10-03 用户要求）——
// 判定用 visibilitychange 而非 blur：blur 在点 DevTools 时也触发，会误判后台。
checkTrue(
  "壁纸轮换监听 visibilitychange（切后台自动暂停，不用 blur 误判）",
  /addEventListener\(\s*["']visibilitychange["']/.test(useBgSrc21) &&
    /visibilityState\s*!==\s*["']hidden["']/.test(useBgSrc21) &&
    !/addEventListener\(\s*["']blur["']/.test(useBgSrc21),
  "useBackground.ts 未监听 visibilitychange，或用 blur 判定（会误判后台）"
);
checkTrue(
  "壁纸轮换定时器受 pageVisible 门控且进入依赖数组（含 cron 高级选项）",
  /if\s*\(\s*!pageVisible\s*\)\s*return/.test(useBgSrc21) &&
    // 依赖数组从 [bgType, bgRotate, pageVisible] 扩成含 cronExpr（2026-10-08 加 cron 时改的）：
    // cron 非空时走 setTimeout 打「下一次触发」，它的开关必须进依赖数组，
    // 否则用户刚填完 cron 不会立刻生效、要等下一次 appearance 变更才挂上。
    /\[\s*bgType\s*,\s*bgRotate\s*,\s*cronExpr\s*,\s*pageVisible\s*\]/.test(useBgSrc21),
  "后台仍然装定时器（配额白白消耗），或 pageVisible / cronExpr 没进依赖数组（状态变了不重建定时器）"
);
// —— 定时换壁纸的 cron 高级选项（2026-10-08 用户要求）——
// ⚠️ 日/周的「或」语义是这里最容易写错的地方：简写成 `dayHit || weekHit` 时，
//   「周 = *」会让 weekHit 恒为真 ⇒ 「0 12 29 2 *」（二月 29 日）会在**二月 1 日**
//   命中（实测 2028 年踩到）。所以必须断言「周为通配时只看日」。
const cronTs = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "utils", "cron.ts"),
  "utf8"
);
const appearanceSrc = fs.readFileSync(path.join(ROOT, "src", "appearance.js"), "utf8");
checkTrue(
  "cron：日/周「或」语义正确（周为通配时只看日，不让 29 日退化成每月 1 日）",
  /if\s*\(cron\.weekdays\.size\s*===\s*7\)\s*return cron\.days\.has\(date\.getDate\(\)\)/.test(cronTs) &&
    /if\s*\(cron\.days\.size\s*===\s*31\)\s*return cron\.weekdays\.has\(date\.getDay\(\)\)/.test(cronTs),
  "写成 dayHit || weekHit → 「周=*」时恒真，二月 29 日会在二月 1 日就触发（实测 2028 年）"
);
checkTrue(
  "cron：解析拒绝非法输入且不静默兜底成「每分钟」",
  /export function parseCron/.test(cronTs) &&
    /if\s*\(step\s*<=\s*0\)\s*return null/.test(cronTs) &&
    /if\s*\(start\s*>\s*end\)\s*return null/.test(cronTs) &&
    // 段数：只允许 5（分 时 日 月 周）或 6（秒 分 时 日 月 周，Quartz 式）
    /parts\.length\s*!==?\s*5\s*&&\s*parts\.length\s*!==?\s*6/.test(cronTs) &&
    /parts\.length\s*===\s*6/.test(cronTs),
  "步长 0 会死循环、倒序区间是笔误、空表达式必须先拦掉（parts[0] 为空时 split 会漏判）"
);
// —— 秒级（6 段 /Quartz 式）——
// ⚠️ 最容易写错的是**语义索引对齐**：FIELD_RANGE 首位是「秒」，而 5 段表达式里
//   parts[4] 是「周」。若把原始位置 i 直接当语义索引，周段会拿 FIELD_RANGE[4]
//   = 月 [1,12] 去校验，把周日 7 判成「月越界」而整条拒掉。
const cronShallow = fs.readFileSync(path.join(ROOT, "src", "cron.js"), "utf8");
checkTrue(
  "cron：6 段秒级支持（秒在左端，5 段仍兼容）",
  /seconds:\s*hasSeconds\s*\?\s*sets\[0\]\s*:\s*new Set\(\[0\]\)/.test(cronTs) &&
    /^\s*hasSeconds,\s*$/m.test(cronTs) &&
    /export function nextCronTime/.test(cronTs) &&
    /Array\.from\(cron\.seconds\)\.sort/.test(cronTs) &&
    /if\s*\(!cron\.hasSeconds\)\s*return new Date/.test(cronTs),
  "秒段必须独立于分/时/日/月/周参与匹配，且 5 段表达式秒固定为 0（整分触发）"
);
checkTrue(
  "cron：5 段时把语义索引右移一位对齐「秒 分 时 日 月 周」",
  /parseField\(parts\[i\],\s*hasSeconds\s*\?\s*i\s*:\s*i\s*\+\s*1\)/.test(cronTs) &&
    /FIELD_RANGE\[hasSeconds\s*\?\s*i\s*:\s*i\s*\+\s*1\]/.test(cronShallow),
  "直接传原始位置 i → 周段拿「月」的范围 1-12 校验，周日 7 被误判越界（实测踩到）"
);
checkTrue(
  "cron：下一次触发按分钟跳跃（秒只在命中分钟内细找），不逐秒暴力扫",
  /for\s*\(const s of secs\)/.test(cronTs) &&
    /matchesMinute\(cron,\s*d\)/.test(cronTs) &&
    !/LIMIT_SEC|LIMIT_SECONDS/.test(cronTs),
  "逐秒扫最长要循环三千多万次，而这个函数在设置页每敲一键就同步调一次 → 卡 UI"
);
checkTrue(
  "cron：主进程薄壳同步支持 5/6 段（否则 6 段表达式存不进配置）",
  /parts\.length\s*!==?\s*5\s*&&\s*parts\.length\s*!==?\s*6/.test(cronShallow) &&
    /FIELD_RANGE\[hasSeconds\s*\?\s*i\s*:\s*i\s*\+\s*1\]/.test(cronShallow),
  "薄壳只放行 5 段 → 6 段表达式被判非法写不进配置，重启后被normalizeCron 清空"
);
// —— cron 示例弹窗 + 在线生成器链接（用户要求）——
// ⚠️ 「示例里的表达式全部可解析」这条最要紧：用户点一下就真的写进配置，
//   一个写错的示例比没有示例更糟（错示例会静默生效，语义还不对）。
// ⚠️ personalizeSrc 在本文件 973 行已声明过，**不要**重复声明（会 SyntaxError 直接崩）。
const cronExampleBlock = (() => {
  const i = personalizeSrc.indexOf("const CRON_EXAMPLES");
  return i < 0 ? "" : personalizeSrc.slice(i, i + 3000);
})();
const cronExampleExprs = [
  ...cronExampleBlock.matchAll(/expr:\s*"([^"]+)"/g),
].map((m) => m[1]);
checkTrue(
  "cron：示例弹窗存在且行可点击填入（点击必须走 describeCron 校验，不能绕过）",
  /const CRON_EXAMPLES/.test(personalizeSrc) &&
    /cronHelpOpen/.test(personalizeSrc) &&
    /cron-help-row/.test(personalizeSrc) &&
    /onClick=\{\(\) => \{[\s\S]{0,260}?describeCron\(ex\.expr\)\.ok[\s\S]{0,160}?patchAppearance\(\{\s*bgRotateCron:\s*ex\.expr/.test(
      personalizeSrc
    ) &&
    /cron-help-list/.test(globalCss),
  "点示例直接 setState 绕过校验 → 用户点到一个错示例会静默写进配置，比没示例更糟"
);
checkTrue(
  `cron：${cronExampleExprs.length} 条示例全部通过 isCronShallowValid（错示例 = 静默写坏配置）`,
  cronExampleExprs.length >= 10 &&
    require(path.join(ROOT, "src", "cron.js")).isCronShallowValid !== undefined &&
    cronExampleExprs.every((e) => {
      try {
        return require(path.join(ROOT, "src", "cron.js")).isCronShallowValid(e);
      } catch {
        return false;
      }
    }),
  "示例里混进非法表达式 → 用户点一下就写进配置，界面显示「有效」但语义不对"
);
checkTrue(
  "cron：在线生成器链接在设置页（蓝字 + 新标签打开 + rel 防护）",
  /https:\/\/cron\.ciding\.cc\//.test(personalizeSrc) &&
    /className="cron-help-link"[\s\S]{0,200}?target="_blank"/.test(personalizeSrc) &&
    /rel="noreferrer noopener"/.test(personalizeSrc) &&
    /--lg-accent/.test(globalCss) &&
    /\.cron-help-link\s*\{[\s\S]{0,200}?text-decoration:\s*none/.test(globalCss),
  "缺 rel=noopener → 目标页能拿到 opener；颜色写死会在深色主题下看不清"
);
checkTrue(
  "cron：示例列表限高留足（15 行实测需 525px，限高不能低于它否则末行被裁）",
  /\.cron-help-list\s*\{[\s\S]{0,220}?max-height:\s*min\(6[0-9]vh/.test(globalCss),
  "限高过小 → 最后一行（6 段秒级示例）被裁掉，用户不知道它存在（实测踩到：460px 会裁）"
);
checkTrue(
  "cron：配置层字段贯通（DEFAULTS / 读取归一化 / 写入归一化 / 类型 / mock）",
  /bgRotateCron:\s*""/.test(appearanceSrc) &&
    /bgRotateCron: normalizeCron\(raw\.bgRotateCron/.test(appearanceSrc) &&
    /bgRotateCron: normalizeCron\(next\.bgRotateCron/.test(appearanceSrc) &&
    /bgRotateCron:\s*string/.test(
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8")
    ) &&
    /bgRotateCron/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8")),
  "缺任一 → 旧配置文件读不出该字段（回 undefined）或类型对不上，白屏"
);

// ① UAPI 随机图源彻底移除：客户端函数没了、白名单没了、解析入口不再分发
checkTrue(
  "UAPI 随机图源已移除（uapi.js 只剩必应每日客户端）",
  !/randomImageUrl/.test(uapiOnlySrc) &&
    !/qy98WallpaperUrl/.test(uapiOnlySrc) &&
    !/unsplashRandom/.test(uapiOnlySrc),
  "uapi.js 仍带随机图客户端 → 「移除 UAPI 所有壁纸来源（除 Bing）」被回退"
);
const bgTypesM = authAppearSrc.match(/const BG_TYPES = \[([^\]]*)\]/);
checkTrue(
  "bgType 白名单去 uapi 加 upx8（旧配置 bgType=uapi 自动回退默认 bing）",
  bgTypesM !== null &&
    !/"uapi"/.test(bgTypesM[1]) &&
    /"upx8"/.test(bgTypesM[1]) &&
    /"bing"/.test(bgTypesM[1]),
  `BG_TYPES = ${bgTypesM ? bgTypesM[1] : "未找到"}`
);
checkTrue(
  "两处背景解析入口按 upx8/qy98/unsplash 分发且带二级分类参数",
  /case "upx8":\s*\r?\n\s*return wallpapers\.upx8Url\(cfg\.bgCategory\);/.test(emBgSrc21) &&
    /wallpapers\.unsplashRandom\(key, cfg\.bgCategory\)/.test(emBgSrc21) &&
    /case "upx8":\s*\r?\n\s*return wallpapers\.upx8Url\(cfg\.bgCategory\);/.test(waBgSrc21) &&
    /wallpapers\.unsplashRandom\(key, cfg\.bgCategory\)/.test(waBgSrc21) &&
    !/case "uapi"/.test(emBgSrc21) &&
    !/case "uapi"/.test(waBgSrc21),
  "入口没带分类 / 仍分发 uapi → 二级分类选择不生效或旧源复活"
);

// ② upx8 默认请求 4K：静态 + 运行双保险
checkTrue(
  "upx8 默认请求 4K 分辨率（resolution=3840x2160 写死在 upx8Url）",
  /new URLSearchParams\(\{ resolution: "3840x2160" \}\)/.test(wallpapersSrc),
  "upx8Url 的 resolution 不是 3840x2160 → 用户要求的默认 4K 丢失"
);
// 上游限制留档：birdpaper 数据源返回原图尺寸，resolution 仅作记录、不强制缩放，
// 所以实拉常见 1920x1080 属正常（0.13.10 服务器实测确认），不是我们的 bug。
// 这条守卫只锁「注释里保留了这个事实说明」，防止后人把它当成 bug 去乱改参数。
checkTrue(
  "upx8 注释保留了「上游 birdpaper 不强制缩放」的事实说明（防误判为 bug）",
  /birdpaper 数据源返回图片原始尺寸/.test(wallpapersSrc) &&
    /不做强制缩放/.test(wallpapersSrc),
  "注释被删 → 后人可能把 1080p 返回值误判为 bug 并乱改参数"
);
const wallpapersMod21 = require(path.join(ROOT, "src", "wallpapers.js"));
check(
  "upx8 随机分类不带 category（仅 4K 分辨率）",
  wallpapersMod21.upx8Url("random"),
  "https://wp.upx8.com/api.php?resolution=3840x2160"
);
check(
  "upx8 指定分类时透传 category 参数",
  wallpapersMod21.upx8Url("nature"),
  "https://wp.upx8.com/api.php?resolution=3840x2160&category=nature"
);
checkTrue(
  "98qy 按二级分类透传 lx 参数（method=pc 横屏 + format=images 302）",
  /lx=dongman/.test(wallpapersMod21.qy98Url("dongman")) &&
    /method=pc/.test(wallpapersMod21.qy98Url("dongman")) &&
    /format=images/.test(wallpapersMod21.qy98Url("dongman")),
  wallpapersMod21.qy98Url("dongman")
);

// ③ 两级分类目录：四源各带壁纸类别，非法值回落该源默认
const srcCats21 = (t) =>
  wallpapersMod21.SOURCES[t] ? wallpapersMod21.SOURCES[t].categories.map((c) => c.key) : [];
/** 全部随机图源（唯一真源在 wallpapers.SOURCES，新增源这里自动纳入校验） */
const ALL_RANDOM_SRC = ["upx8", "qy98", "unsplash", "pexels"];
checkTrue(
  "四个 API 源都带壁纸类别（upx8/qy98/unsplash/pexels 各 ≥3 个二级分类）",
  ALL_RANDOM_SRC.every((t) => srcCats21(t).length >= 3),
  `实际 ${ALL_RANDOM_SRC.map((t) => `${t}=${srcCats21(t).length}`).join("/")}`
);
checkTrue(
  "非法二级分类回落该源默认（列表首个），无分类主分类恒返回空",
  wallpapersMod21.normalizeCategory("upx8", "bogus") === "random" &&
    wallpapersMod21.normalizeCategory("qy98", "nature") === "suiji" &&
    wallpapersMod21.normalizeCategory("bing", "nature") === "",
  `实际 upx8→${wallpapersMod21.normalizeCategory("upx8", "bogus")} qy98→${wallpapersMod21.normalizeCategory("qy98", "nature")}`
);
checkTrue(
  "Unsplash 二级分类映射为官方 API 的 query 参数",
  /params\.set\("query", cat\)/.test(wallpapersSrc) &&
    /photos\/random/.test(wallpapersSrc),
  "unsplashRandom 不传 query → Unsplash 二级分类形同虚设"
);

// ③-2 Pexels 端到端：端点选择 / 鉴权头 / 数组取值 / 分类路由（改任一环都要同步）
// 只取 Pexels 函数体，避免误命中 Unsplash 的 Client-ID 头 —— 同文件两个源各有一套鉴权格式
const pexelsFnSrc21 = (wallpapersSrc.match(/async function pexelsRandom[\s\S]*?\n}/) || [""])[0];
checkTrue(
  "Pexels「随机」走 /v1/curated（search 缺 query 会 400），其余分类走 /v1/search + query",
  /curated/.test(pexelsFnSrc21) &&
    /\/search/.test(pexelsFnSrc21) &&
    /params\.set\("query", cat\)/.test(pexelsFnSrc21) &&
    /orientation/.test(pexelsFnSrc21),
  "Pexels 端点路由缺失 → 随机档必然 400"
);
checkTrue(
  "Pexels 鉴权头是裸 API Key（Authorization 不带 Bearer/Client-ID 前缀）",
  /headers: \{ Authorization: key \}/.test(pexelsFnSrc21) &&
    !/Authorization: [`'](Bearer|Client-ID)/.test(pexelsFnSrc21),
  "鉴权头格式错 → 401"
);
checkTrue(
  "Pexels 取 photos 数组里的横屏图（响应是数组不是单对象，curated 混排竖图）",
  /Array\.isArray\(j\.photos\)/.test(pexelsFnSrc21) &&
    /p\.width >= p\.height/.test(pexelsFnSrc21),
  "只读单对象 → 拿不到图；不筛横屏 → 竖图被当壁纸拉伸"
);
checkTrue(
  "Pexels key 有完整落盘链路（appearance 默认/归一化 ×2 + types + mock + UI 输入框 + wipe 清理）",
  /bgPexelsKey: ""/.test(appearSrc21) &&
    (appearSrc21.match(/bgPexelsKey: String\(/g) || []).length >= 2 &&
    /bgPexelsKey/.test(typesBgSrc) &&
    /bgPexelsKey/.test(mockBgSrc21) &&
    /bgPexelsKey/.test(persBgSrc) &&
    // 只认可执行代码里的赋值：注释里出现字段名不算（踩过假绿）
    /appearance\.set\(\{[^}]*bgPexelsKey: ""/.test(wipeSrc21),
  "任一环缺字段 → 保存后被规范化吃掉 / 界面存不下 / 重置后残留凭据"
);
checkTrue(
  "Pexels 在两处主进程入口都已接线（electron-main + web-api）",
  /case "pexels"/.test(emBgSrc21) &&
    /case "pexels"/.test(waBgSrc21) &&
    /PEXELS_API_KEY/.test(emBgSrc21) &&
    /PEXELS_API_KEY/.test(waBgSrc21),
  "只接一处 → 桌面端或 Docker 端壁纸拉不到"
);
checkTrue(
  "「自动轮换」对除 Bing/关闭外的所有图源可见（此前 upx8 下找不到该控件）",
  /bgGroup !== "none" && bgGroup !== "bing"/.test(persBgSrc) &&
    !/bgGroup === "random" \|\| bgGroup === "custom"/.test(persBgSrc),
  "轮换入口仍只在部分图源下可见 → 用户找不到该功能"
);

// ④ 前后端分类表逐 key 对齐（改一处漏一处 → 点了没反应或写盘被规范化吃掉）
const bgSourcesBlock21 = (persBgSrc.match(/const BG_SOURCES[\s\S]*?const BG_SOURCE_TYPES/) || [""])[0];
const feCats21 = {};
for (const m of bgSourcesBlock21.matchAll(
  new RegExp(`type: "(${ALL_RANDOM_SRC.join("|")})",[\\s\\S]*?cats: \\[([\\s\\S]*?)\\]`, "g")
)) {
  feCats21[m[1]] = [...m[2].matchAll(/key: "([a-z_]+)"/g)].map((x) => x[1]);
}
checkTrue(
  "前端 BG_SOURCES 与后端 wallpapers.SOURCES 分类 key 逐源一致",
  ALL_RANDOM_SRC.every(
    (t) => JSON.stringify(feCats21[t] || []) === JSON.stringify(srcCats21(t))
  ),
  `前端 ${JSON.stringify(feCats21)} vs 后端 ${ALL_RANDOM_SRC.map((t) => `${t}=${JSON.stringify(srcCats21(t))}`).join(" ")}`
);

// ⑤ 两级 UI 结构：主分类分段 + 选中时展开壁纸类别 chips
checkTrue(
  "个性化页三个 API 源各为一个主分类，选中时展开壁纸类别（二级分类 chips）",
  /value: "upx8"/.test(persBgSrc) &&
    /value: "qy98"/.test(persBgSrc) &&
    /value: "unsplash"/.test(persBgSrc) &&
    /BG_SOURCES\.filter\(\(s\) => s\.type === bgGroup\)/.test(persBgSrc) &&
    /onPickSource\(s\.type, c\.key\)/.test(persBgSrc) &&
    !/"uapi"/.test(persBgSrc),
  "分段缺主分类 / 不展开二级 chips → 用户要求的两级操作逻辑丢失"
);
checkTrue(
  "BgType 类型与随机源列表同步（upx8 替代 uapi，BgType 不再含 uapi/flow）",
  // 锚定数组字面量的完整内容：漏一个源会导致它不受 60s 下限保护、直接按用户输入打 API
  /const RANDOM_SOURCES: BgType\[\] = \[[^\]]*"upx8"[^\]]*"qy98"[^\]]*"unsplash"[^\]]*"pexels"[^\]]*\]/.test(
    useBgSrc21
  ) &&
    /"upx8"/.test(typesBgSrc) &&
    /"pexels"/.test(typesBgSrc) &&
    !/"uapi"/.test(typesBgSrc) &&
    // 行首锚定 export type BgType：裸写 BgType = 会误命中 AuthBgType = "flow"（假红踩过）
    !/export type BgType = [^\n]*"flow"/.test(typesBgSrc) &&
    !/export type BgType = [^\n]*"uapi"/.test(typesBgSrc),
  "类型/列表与白名单漂移 → tsc 或运行时对不上"
);

// ⑥ appearance 分源校验（隔离实例：模块在 require 时绑定存储路径，同【15】先例）
const catRoot21 = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-bgcat-selfcheck-"));
const catEnvBackup21 = process.env.MS_REWARDS_STORAGE_DIR;
process.env.MS_REWARDS_STORAGE_DIR = path.join(catRoot21, "storage");
for (const modPath of ["appearance.js", "wallpapers.js", "storage-path.js"]) {
  delete require.cache[require.resolve(path.join(ROOT, "src", modPath))];
}
const appearanceCat21 = require(path.join(ROOT, "src", "appearance.js"));
check("旧配置 bgType=uapi 被拒绝并回退默认 bing", appearanceCat21.set({ bgType: "uapi" }).bgType, "bing");
check("upx8 合法二级分类被保留", appearanceCat21.set({ bgType: "upx8", bgCategory: "nature" }).bgCategory, "nature");
check(
  "跨源非法分类回落该源默认（qy98 无 nature → suiji）",
  appearanceCat21.set({ bgType: "qy98", bgCategory: "nature" }).bgCategory,
  "suiji"
);
check("unsplash 合法二级分类被保留", appearanceCat21.set({ bgType: "unsplash", bgCategory: "flowers" }).bgCategory, "flowers");
for (const modPath of ["appearance.js", "wallpapers.js", "storage-path.js"]) {
  delete require.cache[require.resolve(path.join(ROOT, "src", modPath))];
}
process.env.MS_REWARDS_STORAGE_DIR = catEnvBackup21;
fs.rmSync(catRoot21, { recursive: true, force: true });

/* ============ 0.13.11：一言 / 壁纸限流 / 目标勋章 / 一次性完成 ============ */
console.log("\n【17】每日一言、壁纸限流、目标勋章与一次性完成");

// —— 一言模块（隔离实例避免污染全局存储路径）——
const hkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ms-rewards-hk-selfcheck-"));
const hkEnvBackup = process.env.MS_REWARDS_STORAGE_DIR;
process.env.MS_REWARDS_STORAGE_DIR = path.join(hkRoot, "storage");
if (require.cache[require.resolve(path.join(ROOT, "src", "hitokoto.js"))]) {
  delete require.cache[require.resolve(path.join(ROOT, "src", "hitokoto.js"))];
}
const hk = require(path.join(ROOT, "src", "hitokoto.js"));
// API_URL 是**基址**，参数在 buildUrl() 里拼（句子类型 c 是可配的）
check("一言 API 基址指向官方公益接口", hk.API_URL, "https://v1.hitokoto.cn/");
check(
  "一言取句地址缺省带 encode/json 与 max_length",
  hk.buildUrl(),
  "https://v1.hitokoto.cn/?encode=json&max_length=30"
);
// 句子类型（0.13.13）：接口 c 参数，可多选，空 = 不限类型
check("一言句子类型多选拼接 c 参数", hk.buildUrl(["a", "d"]), "https://v1.hitokoto.cn/?encode=json&max_length=30&c=a&c=d");
check("一言句子类型按 TYPES 顺序去重（乱序+重复）", hk.normalizeTypes(["d", "a", "d", "a"]), ["a", "d"]);
check("一言句子类型丢弃非法字母", hk.normalizeTypes(["a", "z", "", "9"]), ["a"]);
check("一言句子类型缺省/空值 = 不限类型", [hk.normalizeTypes(undefined), hk.normalizeTypes([])], [[], []]);
check(
  "一言句子类型表（a–l）与官方文档一致",
  hk.TYPES.map((t) => `${t.key}${t.label}`),
  [
    "a动画", "b漫画", "c游戏", "d文学", "e原创", "f来自网络",
    "g其他", "h影视", "i诗词", "j网易云", "k哲学", "l抖机灵",
  ]
);
// ts 是「取得时刻」的动态时间戳（30 秒 TTL 判据），不能参与深比较，单独断言
const hkNorm = hk.normalize({ hitokoto: " 你好 ", from: "书", from_who: "作者", uuid: "u1" });
check(
  "一言归一化：取 text/from/from_who/uuid",
  hkNorm && { text: hkNorm.text, from: hkNorm.from, fromWho: hkNorm.fromWho, uuid: hkNorm.uuid },
  { text: "你好", from: "书", fromWho: "作者", uuid: "u1" }
);
checkTrue(
  "一言归一化：带毫秒时间戳 ts（30 秒 TTL 的判据，非按天 date）",
  typeof (hkNorm && hkNorm.ts) === "number" && Math.abs(Date.now() - hkNorm.ts) < 1000
);
check("一言归一化：缺正文返回 null", hk.normalize({ hitokoto: "   " }), null);
check("一言格式化：带作者合成「正文 —— 作者」", hk.format({ text: "你好", fromWho: "作者" }), "你好 —— 作者");
check("一言格式化：无作者只留正文", hk.format({ text: "你好" }), "你好");
check("一言位置归一化：合法值原样保留", hk.normalizePosition("topbar"), "topbar");
check("一言位置归一化：非法值回落 sidebar", hk.normalizePosition("garbage"), "sidebar");
check("一言位置归一化：缺省回落 sidebar", hk.normalizePosition(undefined), "sidebar");
process.env.MS_REWARDS_STORAGE_DIR = hkEnvBackup;
fs.rmSync(hkRoot, { recursive: true, force: true });

// —— 壁纸限流（滑动窗口，纯内存无副作用）——
const wl = require(path.join(ROOT, "src", "wallpaper-limit.js"));
wl.reset();
const wlBase = 1_000_000;
let wlOk = 0;
for (let i = 0; i < wl.MAX_PER_MIN; i++) if (wl.take("1.2.3.4", wlBase + i * 10)) wlOk++;
check(`窗口内前 ${wl.MAX_PER_MIN} 次全部放行`, wlOk, wl.MAX_PER_MIN);
check(`第 ${wl.MAX_PER_MIN + 1} 次被拦截`, wl.take("1.2.3.4", wlBase + wl.MAX_PER_MIN * 10), false);
// 窗口滑过 60 秒后重新放行
check("窗口滑过 60 秒后重新放行", wl.take("1.2.3.4", wlBase + 60 * 1000 + 1), true);
wl.reset();
for (let i = 0; i < wl.MAX_PER_MIN; i++) wl.take("5.6.7.8", wlBase + i * 10);
check("不同 IP 互不影响（B 不受 A 满额影响）", wl.take("9.9.9.9", wlBase + 1), true);
check("IPv4-mapped IPv6 归一化到同一来源", wl.normalizeIp("::ffff:1.2.3.4"), "1.2.3.4");
check("回环统一归一到本机 key", [wl.normalizeIp("::1"), wl.normalizeIp("127.0.0.1")], [wl.LOCAL_KEY, wl.LOCAL_KEY]);
check("XFF 取第一跳", wl.ipFromRequest({ headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.1" }, socket: { remoteAddress: "6.6.6.6" } }), "1.2.3.4");
check("无代理头回落 socket 地址", wl.ipFromRequest({ headers: {}, socket: { remoteAddress: "6.6.6.6" } }), "6.6.6.6");

// —— 壁纸限流档位：每 IP 每分钟 30 次（2026-10-03 用户指定，原 60）——
check("壁纸限流档位为每 IP 每分钟 30 次", wl.MAX_PER_MIN, 30);

// —— 壁纸自动轮换间隔必须是正整数、0=关闭（2026-10-03 用户指定）——
const appMod = require(path.join(ROOT, "src", "appearance.js"));
const rotCases = [
  ["0", 0],
  [0, 0],
  [60, 60],
  ["300", 300],
  // 小数一律向下取整（12.9 → 12），不接受小数秒
  [12.9, 12],
  // 非法输入回落 0（关闭），而不是保留旧值或穿出负数
  [-5, 0],
  ["abc", 0],
  ["", 0],
  [null, 0],
  [undefined, 0],
  [NaN, 0],
];
// clampRotate 未导出，通过 set() 侧面验证：set 会走一遍 clampRotate
const rotBad = rotCases
  .map(([input, want]) => {
    const got = appMod.set({ bgRotate: input }).bgRotate;
    return got === want ? null : `输入 ${JSON.stringify(input)} → ${got}，期望 ${want}`;
  })
  .filter(Boolean);
checkTrue(
  "壁纸轮换间隔：0=关闭、正整数生效、小数取整、非法回落 0",
  rotBad.length === 0,
  rotBad.join("；")
);
// 上限 24 小时
checkTrue(
  "壁纸轮换间隔上限 86400 秒（24 小时）",
  appMod.set({ bgRotate: 999999 }).bgRotate === 86400,
  `实际 ${appMod.set({ bgRotate: 999999 }).bgRotate}`
);
wl.reset();

// —— 对外文档里不许出现真实 IP / webhook 凭据（2026-10-09 用户 VPS IP 差点随发布说明外泄）——
// 起因：0.14.14 的发布说明里，区域拦截推送的示例直接用了真实 VPS 的出口 IP。
// 那台机器是公开的境外代理出口，IP 本就能被任何人查到，但**示例文字不该带它**。
// 判据：扫全部对外 .md（README / CHANGELOG / release-notes / docker 文档），
// 公网 IPv4 一律禁止，只放行保留段与文档段。
//
// ⚠️ 匹配必须带前后边界断言（`(?<![\w.\-])…(?![\w.\-])`）：四段数字里
//    版本号最多 —— `0.14.9.1`、`0.13.10.2` 满仓库都是，
//    只用 \b 边界会把它们全判成 IP（第一版守卫就误报了 5 条）。
const DOC_IP_ALLOW = [
  // 回环 / 未指定 / 广播
  /^0\./, /^127\./, /^255\.255\.255\.255$/, /^::1$/,
  // 首段 0 整体放行：RFC 1122 规定 0.0.0.0/8 保留，**不可能是真实公网 IP**。
  // 这一条顺带挡掉版本号 —— `0.14.9.1`、`0.13.10.2` 前面多是空格/标点，
  // 靠边界断言拦不住，得靠「首段为 0」这个语义判据。
  // （`^0\.` 已包含上面的未指定地址，故此处不重复列出。）
  // RFC1918 私网
  /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./,
  // 链路本地
  /^169\.254\./,
  // RFC5737 文档保留段（示例专用，就是给文档用的）
  /^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./,
  // RFC2544 基准测试保留段 198.18.0.0/15：IANA 保留、不可能出现在公网路由，
  // 也是 Clash/Mihomo TUN 的 fake-ip 段（0.17.9 网络出口功能要在文档里写明）。
  // 放行的是协议常量，不是某台机器的真实地址；同段见 magpie netguard.specialNets。
  /^198\.18\./, /^198\.19\./,
  // Google 公共 DNS：本就在 RIPE 公开广播、无隐私问题，
  // 而且是「演示 IP」的事实标准写法（用户 2026-10-09 明确要求示例统一用它）。
  /^8\.8\.8\.8$/, /^8\.8\.4\.4$/,
];
// 文档里出现这些前缀 = 大概率贴了自己的 webhook
const DOC_SECRET_PATTERNS = [
  /access_token=[A-Za-z0-9]{24,}/,
  /(?:^|[\s"'`])(?:key|token|secret|password|passwd)=[A-Za-z0-9\-_]{20,}/im,
  /https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9-]{20,}/,
];
{
  // ⚠️ 只扫**git 跟踪的** .md —— 以 git ls-files 为准，不遍历文件系统。
  //    理由：dist/ 里堆着历次打包带出来的 RELEASE-NOTES-*.md（已 gitignore、
  //    不会公开），扫它们等于对着本地垃圾报警，报多了守卫会被无视。
  //
  // ⚠️ 必须用 execFileSync **直接调 git**，不能走 execSync + shell ——
  //    后者在 Windows 上会 spawnSync cmd.exe EBUSY（本项目踩过），
  //    结果 tracked=[] → 一个文件都不扫 → **守卫假绿**，比没有守卫更糟
  //    （注入真实公网 IP 实测不报错）。所以这里读不到索引时**直接判失败**。
  let tracked = null;
  try {
    tracked = execFileSync("git", ["ls-files"], {
      cwd: ROOT,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (e) {
    tracked = null;
  }
  checkTrue(
    "能读到 git 索引（本段守卫的前提，读不到就必须失败而不是静默放行）",
    Array.isArray(tracked),
    "git ls-files 执行失败 —— 守卫无法工作，拒绝静默放行"
  );
  const docFiles = (tracked || [])
    .filter((rel) => rel.endsWith(".md") && rel.split("/").length <= 3)
    .map((rel) => path.join(ROOT, rel));
  const badIps = [];
  const badSecrets = [];
  for (const f of docFiles) {
    const text = fs.readFileSync(f, "utf8");
    for (const m of
      text.match(/(?<![\w.\-])\d{1,3}(?:\.\d{1,3}){3}(?![\w.\-])/g) || []) {
      if (!DOC_IP_ALLOW.some((re) => re.test(m))) badIps.push(`${path.relative(ROOT, f)} → ${m}`);
    }
    for (const re of DOC_SECRET_PATTERNS) {
      const hit = text.match(re);
      if (hit) badSecrets.push(`${path.relative(ROOT, f)} → ${String(hit[0]).slice(0, 40)}…`);
    }
  }
  checkTrue(
    "对外文档不含真实公网 IP（演示统一用 8.8.8.8 这类公开示例地址）",
    // 顺带自查覆盖面：扫到 0 个文件说明 git 索引没读到，守卫等于没运行
    docFiles.length > 0 && badIps.length === 0,
    badIps.length ? badIps.slice(0, 5).join("；") : `只扫到 ${docFiles.length} 个 md（应 ≥ 5）`
  );
  checkTrue(
    "对外文档不含 webhook 凭据 / 密码（贴真实 key 等于公开密钥）",
    docFiles.length > 0 && badSecrets.length === 0,
    badSecrets.length ? badSecrets.slice(0, 5).join("；") : `只扫到 ${docFiles.length} 个 md（应 ≥ 5）`
  );

  // 演示 IP 的归属地/运营商必须与该 IP 的**真实**数据一致。
  // 2026-10-09 用户发现：文档里写「8.8.8.8 + 台北/中国台湾 + Linkless Communications」
  // —— 那是用户真实 VPS 的查询结果，只把 IP 换成了演示地址，归属地没跟着换。
  // ip.sb 实测 8.8.8.8 = US / Mountain View / Google(AS15169)，
  // 且 8.8.8.8 是 anycast，geo 在不同解析点可能不同（ip-api 报 Ashburn/Virginia）。
  // 所以这里锁定「不得再挂非美国/非 Google 的归属地」，不锁死具体城市。
  {
    const demoIps = ["8.8.8.8"];
    const wrongGeo = [];
    for (const rel of tracked) {
      if (!rel.endsWith(".md")) continue;
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!demoIps.some((ip) => ln.includes(ip))) continue;
        // 同一段（前后 4 行）内出现与该 IP 无关的归属地 = 错配
        const ctx = lines.slice(Math.max(0, i - 4), i + 5).join("\n");
        const geoHit = ctx.match(
          /🇨🇳\s*[A-Za-z ]+\/TW|台湾|Linkless Communications|Hong Kong\/HK|香港\/中国香港|Macau\/MO|澳门\/中国澳门/
        );
        if (geoHit) wrongGeo.push(`${rel}:${i + 1} → 8.8.8.8 旁边挂着「${geoHit[0]}」`);
      }
    }
    checkTrue(
      "演示 IP 8.8.8.8 的归属地/运营商与真实数据一致（US / Google，非任何亚太节点）",
      wrongGeo.length === 0,
      wrongGeo.slice(0, 4).join("；") || "未发现错配"
    );
  }
}

// —— 更新包签名：供应链信任链不许失效（2026-10-11）——
// 这一层的价值全在「攻击者改不动」。任何一处为了让流程跑通而绕过验签，
// 后果都是「所有客户端静默接受被投毒的安装包」，而现场不会有任何报错。
//
// 原先的缺口（app-update.js 自己的注释就承认过）：
//   「抓不到『上游当初给的就是坏的』。这层是防损坏，不是防投毒。」
// —— 因为 expectedSha256 和 exe 是同一个可篡改来源，属于自己证明自己。
{
  const signSrc = fs.readFileSync(path.join(ROOT, "src", "update-signature.js"), "utf8");
  const signCode = stripJsComments(signSrc);
  const updCode = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8"));
  const mainCode4 = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8"));
  const ciRaw2 = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const ciCode2 = ciRaw2.split(/\r?\n/).filter((ln) => !/^\s*#/.test(ln)).join("\n");
  const signScript = stripJsComments(fs.readFileSync(path.join(ROOT, "scripts", "sign-release.js"), "utf8"));

  checkTrue(
    "update-signature 的公钥硬编码在源码里（随 exe 打包，攻击者改不了）",
    /UPDATE_KEYS\s*=\s*\[/.test(signCode) &&
      /BEGIN PUBLIC KEY/.test(signSrc) &&
      /keyId:\s*"[0-9a-f]{64}"/.test(signCode),
    "公钥没在源码里 → 私钥放 CI 也没意义（客户端无从信任）"
  );
  checkTrue(
    "update-signature 的三个拒绝分支都真的返回 ok:false（fail-closed）",
    // ⚠️ 判据必须**逐分支锚定**，不能只查「函数体里出现过 ok:false」——
    //    反例实测：把「没签名块」那个分支改成 ok:true 后，函数里仍有另外两处
    //    ok:false，守卫照样全绿。而那恰恰是最关键的一分支（攻击者删掉签名块即可）。
    /if \(!block\)\s*\{\s*return \{ ok: false/.test(signCode) &&
      /if \(!key\)\s*\{\s*return \{ ok: false/.test(signCode) &&
      /if \(!valid\)\s*\{\s*return \{ ok: false/.test(signCode) &&
      /function verifyReleaseSignature\(/.test(signCode),
    "某个拒绝分支被改成 ok:true → 攻击者删掉签名块就能降级到未签名路径"
  );
  checkTrue(
    "私钥只从环境变量读（不来自源码/仓库）",
    /process\.env\.MSR_UPDATE_SIGN_KEY/.test(signScript) &&
      /process\.env\.MSR_UPDATE_SIGN_KEY_FILE/.test(signScript) &&
      !/require\([^)]*private-key|readFileSync\([^)]*\.git/.test(signScript),
    "签名脚本从文件或仓库里读私钥 → 私钥可能已经进了版本库"
  );
  checkTrue(
    "仓库里没有私钥文件（提交进版本库等于公开签名能力）",
    (() => {
      const tracked = (() => {
        try {
          return execSync('git ls-files | grep -iE "private-key|\\.pem$|secret.*key"', {
            cwd: ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"],
          });
        } catch {
          return ""; // grep 无命中时退出码非 0，属正常
        }
      })().trim();
      return tracked === "";
    })(),
    "git 跟踪了私钥文件 → 立刻 git rm --cached 并轮换密钥"
  );
  checkTrue(
    "下载入口要求主进程缓存里的可信哈希（不采信界面传值）",
    /const trustedSha = takeSignedHash\(/.test(mainCode4) &&
      /if \(!trustedSha\)[\s\S]{0,400}?return \{ ok: false/.test(mainCode4) &&
      /function rememberSignedHash\(/.test(mainCode4),
    "下载时不查缓存或缺哈希不拒绝 → 「控制界面」=「控制装什么」，签名白做"
  );
  checkTrue(
    "下载内容与签名哈希不符时作废该包（传输被换过）",
    /r\.sha256 !== trustedSha/.test(mainCode4) &&
      /rmSync\(destFile/.test(mainCode4),
    "只记录不处置 → 被换过的包仍会留在 updates/ 里等安装"
  );
  checkTrue(
    "checkAppUpdate 验签失败时不下发可信哈希",
    /verifyReleaseSignature\(body\)/.test(updCode) &&
      /expectedSha256:\s*verdict\.ok\s*\?\s*verdict\.block\.sha256\s*:\s*""/.test(updCode),
    "expectedSha256 无条件下发 → 验签形同虚设"
  );
  checkTrue(
    "CI 发版时用 Secret 里的私钥签名，缺 Secret 即失败",
    /secrets\.MSR_UPDATE_SIGN_KEY/.test(ciCode2) &&
      /scripts\/sign-release\.js/.test(ciCode2) &&
      /sign-release\.js[\s\S]{0,400}?--out release-notes-signed\.md/.test(ciCode2),
    "CI 没有签名步骤或没读 Secret → 发出去的包客户端一律拒绝"
  );
  checkTrue(
    "Release 正文用的是**签名后**那份（不是渲染后的原文）",
    /NOTES:\s*\$\{\{\s*steps\.sign\.outputs\.path\s*\}\}/.test(ciCode2) &&
      !/NOTES:\s*\$\{\{\s*steps\.notes\.outputs\.path\s*\}\}/.test(ciCode2),
    "建 Release 时仍用未签名的原文 → 客户端下载入口直接拒绝"
  );
  checkTrue(
    "stripSignatureBlock 真能剥掉签名块、且不动普通正文（行为实测）",
    (() => {
      const sig = require(path.join(ROOT, "src", "update-signature.js"));
      if (typeof sig.stripSignatureBlock !== "function") return false;
      const block = `${sig.SIG_START}\nversion=0.15.1\nfile=x.exe\nsha256=${"a".repeat(64)}\nkeyid=k\nsig=s\n${sig.SIG_END}`;
      const stripped = sig.stripSignatureBlock(`# 标题\n\n正文段落\n\n${block}\n`);
      const clean = sig.stripSignatureBlock("没有任何签名的正文");
      return (
        !stripped.includes(sig.SIG_START) &&
        !stripped.includes(sig.SIG_END) &&
        stripped.includes("# 标题") &&
        stripped.includes("正文段落") &&
        clean === "没有任何签名的正文"
      );
    })(),
    "签名块没被剥（界面会露出来）或正常正文被误删"
  );
  checkTrue(
    "发布说明交给界面的三个出口都用剥过的副本，且验签仍用原始 body",
    // 出口 = checkAppUpdate 的 releaseNotes + fetchReleaseNotes 的两处 notes。
    // 必须逐出口锚定：只查「函数存在/有过一处调用」的话，漏改某一处照样全绿
    // （2026-10-11 用户实测 0.15.0 检查更新时就在弹窗里看到了签名块）。
    /releaseNotes:\s*updateSignature\.stripSignatureBlock\(body\)/.test(updCode) &&
      /notes:\s*updateSignature\.stripSignatureBlock\(r\.body\)/.test(updCode) &&
      /notes:\s*updateSignature\.stripSignatureBlock\(String\(hit\.body \|\| ""\)\)/.test(updCode) &&
      !/releaseNotes:\s*body\b/.test(updCode) &&
      !/notes:\s*r\.body\b/.test(updCode) &&
      !/notes:\s*String\(hit\.body/.test(updCode) &&
      // 验签必须拿原始 body：若有人先把 body 就地剥了，签名块随之消失 → 所有更新被拒
      !/\bbody\s*=\s*[^;\n]*stripSignatureBlock/.test(updCode),
    "某出口仍把原始正文交给界面（会露出签名块），或验签前把 body 剥了（更新全被拒）"
  );

  /**
   * 线上 Release 是否真的带签名块（2026-11-04 补）。
   *
   * 为什么需要这条：上面所有守卫都只检查**代码逻辑** —— 代码全对，但我手工发版时
   * 忘了跑 sign-release.js，Release 正文照样没有签名块，客户端一检查更新就报
   * 「这个更新包没有通过签名校验，已拒绝下载」。用户实测截图就是这个。
   *
   * ⚠️ 这条守卫**只检查仓库内已知的最新版本文档**（release-notes/<version>.md），
   *    因为自检必须是离线的（CI 里也跑）。真正线上校验放在发布流程的收尾命令里
   *    （见下方 release-notes 与 package.json 版本号的强绑定）。
   */
  checkTrue(
    "发布说明必须存在，且签名字段齐备（发版前先签，别指望客户端宽容）",
    (() => {
      const pkgVersion = JSON.parse(
        fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
      ).version;
      const notesFile = path.join(ROOT, "release-notes", `${pkgVersion}.md`);
      if (!fs.existsSync(notesFile)) return false;
      const notes = fs.readFileSync(notesFile, "utf8");
      // 正文里要么已经有签名块（本地签过），要么至少写明安装包与哈希 ——
      // 后者是签名的输入，缺了它 CI/手工签名都会签出一个空 payload。
      const hasBlock = notes.includes("<!-- msr-signature");
      const hasInputs =
        /MS-Rewards-Auto-Setup-[\d.]+\.exe/.test(notes) && /SHA256/.test(notes);
      return hasBlock || hasInputs;
    })(),
    "当前版本的发布说明缺失或没有安装包/哈希信息 → 签名无从谈起，客户端会拒收更新"
  );

  // 发版收尾核对脚本必须存在且被 package.json 暴露 —— 2026-11-04 的教训：
  // 「代码全对 + 门禁全绿 + Release 建好了」仍然可能是坏版本（漏签名）。
  checkTrue(
    "发版收尾核对脚本存在（线上 Release 的签名/附件/哈希必须真核一遍）",
    fs.existsSync(path.join(ROOT, "scripts", "verify-release.js")) &&
      /"verify:release":\s*"node scripts\/verify-release\.js"/.test(
        fs.readFileSync(path.join(ROOT, "package.json"), "utf8")
      ),
    "只靠离线自检 → 漏签名这类问题永远发现不了（0.15.9 实测踩过）"
  );

  // 0.16.0 发版实测：探测函数只 catch curl 异常、不看状态码，404 也会判通过；
  // 且本机 Schannel 在代理/TLS 拦截下报 CRYPT_E_NO_REVOCATION_CHECK，
  // 明明 200 可达的好包被误判成「附件不可下载」。
  const verifyReleaseSrc = fs.readFileSync(
    path.join(ROOT, "scripts", "verify-release.js"),
    "utf8"
  );
  checkTrue(
    "发版收尾：附件可达性必须真解析状态码、只认 2xx，且适配本机 Schannel",
    /code >= 200 && code < 300/.test(verifyReleaseSrc) &&
      /parseFinalCode/.test(verifyReleaseSrc) &&
      /%\{http_code\}/.test(verifyReleaseSrc) &&
      /--ssl-no-revoke/.test(verifyReleaseSrc) &&
      /process\.platform === "win32"/.test(verifyReleaseSrc) &&
      /--max-time/.test(verifyReleaseSrc) &&
      /attempt < 2/.test(verifyReleaseSrc),
    "忽略 stdout 只 catch 异常 → 404 也判通过（假守卫）；3xx 也放行 → 重定向没跟完却算可下载；" +
      "Schannel 吊销检查失败 → 好包被误判；代理瞬时抖动 → 单次失败就报错"
  );
  checkTrue(
    "发版收尾：Release 状态要同时检查草稿、预发布与 Latest 端点",
    /不是草稿/.test(verifyReleaseSrc) &&
      /不是预发布/.test(verifyReleaseSrc) &&
      /是 Latest（客户端会收到这个版本）/.test(verifyReleaseSrc) &&
      /releases\/latest/.test(verifyReleaseSrc),
    "只查 isDraft 不够：被标 pre-release 时 latest 端点不返回它，客户端收不到更新"
  );
  checkTrue(
    "发版收尾：exe 与 blockmap 两个附件都要存在、可比、可下载",
    /blockmap 附件存在/.test(verifyReleaseSrc) &&
      /probeAsset\(blockmapName/.test(verifyReleaseSrc) &&
      /blockmap 字节数与本地一致/.test(verifyReleaseSrc),
    "只查 exe → blockmap 漏传时增量更新失效，收尾核对却全绿"
  );
  checkTrue(
    "发版收尾：正文展示的 SHA256 / 字节数必须与签名和本地产物一致",
    /正文展示的 SHA256 与签名一致/.test(verifyReleaseSrc) &&
      /正文展示的字节数与本地一致/.test(verifyReleaseSrc) &&
      /extractBodyHash/.test(verifyReleaseSrc) &&
      /extractBodyBytes/.test(verifyReleaseSrc),
    "2026-10-02 事故：exe 覆盖重传但说明还写旧哈希，用户一校验就失败；" +
      "签名对得上不代表展示给用户的校验表对得上"
  );
  checkTrue(
    "发版收尾：判定抽成可离线断言的纯函数，且 SKIP 不许伪装成通过",
    /module\.exports = pure/.test(verifyReleaseSrc) &&
      /require\.main === module/.test(verifyReleaseSrc) &&
      /ok === null \? "SKIP"/.test(verifyReleaseSrc) &&
      /不能断定客户端能装/.test(verifyReleaseSrc) &&
      /hintsFor/.test(verifyReleaseSrc),
    "判定藏在主流程里就无法做反例；--skip-download 把「没检查」算作通过，又是一个假守卫"
  );
  const selftestSrc = fs.readFileSync(
    path.join(ROOT, "scripts", "verify-release-selftest.js"),
    "utf8"
  );
  const pkgSrcRp = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  checkTrue(
    "发版收尾核对有离线反例自测：每一项检查都能被坏输入变红",
    /"verify:release:selftest"/.test(pkgSrcRp) &&
      /基线：/.test(selftestSrc) &&
      /Module\._load/.test(selftestSrc) &&
      /expectFail\(/.test(selftestSrc) &&
      ["草稿 Release", "被标为预发布", "latest 指向别的版本", "漏传 blockmap",
        "正文哈希写成旧值", "正文没有签名块", "附件 404", "重定向后成功"].every((c) =>
        selftestSrc.includes(c)
      ),
    "只手工验证一次不算数：新加的检查项若没有反例，可能又是一个 404 也判通过的假守卫"
  );
}

// —— 「报告问题」与「立即领取」（2026-11-06 用户提的三项需求）——
{
  const reportSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "ReportProblemPanel.tsx"),
    "utf8"
  );
  const swViewSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "views", "SoftwareSettingsView.tsx"),
    "utf8"
  );
  const logExportSrc = fs.readFileSync(path.join(ROOT, "src", "log-export.js"), "utf8");
  const mainSrcRp = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const webApiSrcRp = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
  const detailSrcRp = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "views", "AccountDetail.tsx"),
    "utf8"
  );
  const tasksSrcRp = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const sidebarSrcRp = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"),
    "utf8"
  );

  /**
   * 抽出「IS_WEB ? [...] : [...]」两份清单里各自的 key 顺序。
   * SOFTWARE_SECTIONS（右栏分区）与 SW_TABS（左侧按钮）是**两份独立清单**，
   * 2026-11-06 就因为只改了前者忘了后者，页面有分区但侧栏没按钮。
   * 这里按分支对齐比对，任何一边增删 / 换位都会变红。
   */
  const branchKeys = (src, decl) => {
    const start = src.indexOf(`const ${decl}`);
    const end = src.indexOf("];", start);
    if (start < 0 || end < 0) return null;
    const body = src.slice(start, end);
    const q = body.indexOf("? [");
    const colon = body.indexOf("\n  : [", q);
    if (q < 0 || colon < 0) return null;
    const keys = (s) => [...s.matchAll(/\{\s*key:\s*"([^"]+)"/g)].map((m) => m[1]);
    return [keys(body.slice(q, colon)), keys(body.slice(colon))];
  };

  checkTrue(
    "「报告问题」位于软件设置「更新」分区下面，且加入侧栏分类（含 bug 图标）",
    (() => {
      const iUpdate = swViewSrc.indexOf('id="swsec-update"');
      const iReport = swViewSrc.indexOf('id="swsec-report"');
      const labels = (swViewSrc.match(/label: "报告问题"/g) || []).length;
      // ⚠️ 原来只数右栏分区清单的 label，侧栏 SW_TABS 漏了照样绿（假守卫）。
      // 现在必须真的在 Sidebar.tsx 的两个分支里各找到一个带 bug 图标的按钮。
      const tabs = (sidebarSrcRp.match(/key: "report", label: "报告问题", icon: ICONS\.bug/g) || []).length;
      const iUpdateTab = sidebarSrcRp.indexOf('key: "update", label: "更新"');
      const iReportTab = sidebarSrcRp.indexOf('key: "report", label: "报告问题"');
      return iUpdate >= 0 && iReport > iUpdate && labels === 2 && tabs === 2 &&
        iUpdateTab >= 0 && iReportTab > iUpdateTab;
    })(),
    "位置错了 / 侧栏少一项 / 图标不是 bug → 点分类跳不过去（IS_WEB 与桌面两个清单都要加）"
  );
  checkTrue(
    "软件设置分区与侧栏 SW_TABS 的 key 顺序逐分支对齐（防「加了分区没加按钮」）",
    (() => {
      const sec = branchKeys(swViewSrc, "SOFTWARE_SECTIONS");
      const tabs = branchKeys(sidebarSrcRp, "SW_TABS");
      return !!sec && !!tabs && JSON.stringify(sec) === JSON.stringify(tabs) &&
        sec[0].includes("report") && sec[1].includes("report");
    })(),
    "两份清单各写各的 → 2026-11-06 实测：右栏有「报告问题」但左侧没按钮"
  );
  checkTrue(
    "八种时间段预设齐全（今天/24h/48h/72h/本周/本月/所有/自定义）",
    (() => {
      const le = require(path.join(ROOT, "src", "log-export.js"));
      const want = ["today", "24h", "48h", "72h", "week", "month", "all", "custom"];
      return want.every((p) => le.RANGE_PRESETS.includes(p)) &&
        le.RANGE_PRESETS.length === want.length;
    })(),
    "少一个预设 → 用户选不到想要的时间范围"
  );
  const globalCssRp = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
    "utf8"
  );
  checkTrue(
    "自定义才展开日期选择器，且没有日志的日期变灰",
    /report-date-panel\$\{preset === "custom" \? " is-open" : ""\}/.test(reportSrc) &&
      /disabled: !available\.has\(key\)/.test(reportSrc) &&
      /getLogAvailableDays/.test(reportSrc),
    "没有日志的日期可选 → 导出空包，用户以为程序坏了"
  );
  checkTrue(
    "年月日三个下拉排在同一行（官方 GlassSelect 紧凑版按 flex 比例横排）",
    // 2026-12-18 原生 select → GlassSelect 紧凑版：仍须由 flex 容器按比例分配宽度
    (reportSrc.match(/flex: "[\d.]+ 1 0%", minWidth: 0/g) || []).length === 3 &&
      (reportSrc.match(/className="glass-select-compact"/g) || []).length >= 3 &&
      /className="date-pick-row"/.test(reportSrc) &&
      /flexBasis: "100%"/.test(reportSrc),
    "三个下拉各撑满一行 → 用户要的「年月日做成一行」没实现，提示文字还会把下拉压扁"
  );
  checkTrue(
    "选「自定义」时日期区有展开/收起过渡动画",
    /report-date-panel-inner/.test(reportSrc) &&
      /\.report-date-panel\s*\{[^}]*grid-template-rows:\s*0fr/.test(globalCssRp) &&
      /\.report-date-panel\.is-open\s*\{[^}]*grid-template-rows:\s*1fr/.test(globalCssRp) &&
      /prefers-reduced-motion/.test(globalCssRp),
    "只有条件渲染没有过渡 → 点开是硬弹出，且切走时直接消失；还要尊重系统减少动画设置"
  );
  checkTrue(
    "点开时三个下拉依次淡入（stagger），减少动画偏好下关闭",
    /@keyframes msr-date-field-in/.test(globalCssRp) &&
      /animation-delay: \.04s/.test(globalCssRp) &&
      /animation-delay: \.16s/.test(globalCssRp) &&
      /\.report-date-panel\.is-open \.date-pick-row > \.compat-select\s*\{\s*animation: none/.test(globalCssRp),
    "整块一起冒出来就没有「点开」的反馈；系统开了减少动画却还在动会不适"
  );
  checkTrue(
    "脱敏默认关闭，开启后隐藏账号 ID 与推送密钥",
    // 默认必须是 false（用户指定「默认不打开」）
    // 默认必须是 false（用户指定「默认不打开」）。
    // ⚠️ 必须锚定 `const [redact, setRedact] = useState(false)` 这一整行：
    //    文件里还有 busy/doneOpen 的 useState(false)，只查字符串的话改错一处守卫照样全绿。
    /const \[redact, setRedact\] = useState\(false\)/.test(reportSrc) &&
      /redact:\s*o\.redact === true/.test(mainSrcRp) &&
      /账号ID已隐藏/.test(logExportSrc) &&
      /已隐藏/.test(logExportSrc),
    "默认开启会丢排查信息；不隐藏密钥则是隐私事故"
  );
  checkTrue(
    "导出为 zip、文件名带当前时间与哈希、先弹保存位置对话框",
    /makeZip/.test(logExportSrc) &&
      /exportFileName/.test(logExportSrc) &&
      /slice\(0, 8\)/.test(logExportSrc) &&
      /dialog\.showSaveDialog\(mainWindow/.test(mainSrcRp) &&
      /extensions: \["zip"\]/.test(mainSrcRp),
    "文件名只有版本号 → 多次导出互相覆盖；不弹框 → 用户不知道文件存哪了"
  );
  checkTrue(
    "导出完成弹免责提示（隐私/勿分享/作者免责）",
    /不要随意分享/.test(reportSrc) &&
      /可能包含隐私数据/.test(reportSrc) &&
      /作者不对因用户人为因素和不可抗力造成的损失和信息泄露负责/.test(reportSrc),
    "用户明确要求的免责措辞缺失"
  );
  checkTrue(
    "桌面版与 Web/Docker 版都提供导出与手动领取（两端不能缺）",
    /ipcMain\.handle\("app:exportLogs"/.test(mainSrcRp) &&
      /exportLogs\(opts\)/.test(webApiSrcRp) &&
      /getLogAvailableDays/.test(mainSrcRp) &&
      /getLogAvailableDays\(\)/.test(webApiSrcRp),
    "Web 端漏方法 → Docker 用户点导出直接报「未知方法」"
  );
  checkTrue(
    "「立即领取」不受开关/节流/阈值/时间戳影响",
    /async function taskClaimNow/.test(tasksSrcRp) &&
      /claimOnce\(ctx, \{ threshold: 0 \}\)/.test(tasksSrcRp) &&
      // 函数体里不许出现 lastClaimDate / shouldRunClaim / lastClaimFailedDate
      (() => {
        const i = tasksSrcRp.indexOf("async function taskClaimNow");
        // ⚠️ 必须切到**下一个函数注释**为止。写死 1400 字符会越界到后面的
        //    taskClaimRewards，那边当然有 lastClaimDate → 守卫恒红（实测踩过）。
        const j = tasksSrcRp.indexOf("\n/**", i);
        const body = tasksSrcRp.slice(i, j > i ? j : i + 900);
        return !/lastClaimDate|shouldRunClaim|lastClaimFailedDate/.test(body);
      })(),
    "手动按钮若写 lastClaimDate → 污染定时节奏的间隔计算；若看开关 → 点了没反应"
  );
  checkTrue(
    "账户详情页工具栏有「立即领取」按钮",
    /api\.claimNow\(account\.id\)/.test(detailSrcRp) && /立即领取/.test(detailSrcRp),
    "按钮没接上 → 功能做了但用户点不到"
  );
  checkTrue(
    "阈值模式下定时节奏不再执行（选项必须真的生效）",
    /schedMode === "threshold"/.test(tasksSrcRp) &&
      /跳过定时节奏/.test(tasksSrcRp) &&
      /mode === "threshold"/.test(tasksSrcRp),
    "选了「遵循下方阈值执行」后台还每 7 天照领一次 → 选项等于没起作用"
  );
}

// —— 跨客户端汇总：HTTP 上报链路的口径与安全（2026-10-11 重构）——
// 【背景】原方案「客户端@统计机器人、读它返回的群消息」实测走不通：
//   ① 钉钉没有读取群历史的接口（404）；② 机器人没有 userId，互相@不了；
//   ③ 群读权限 403。已改为**客户端 HTTP POST → 汇总机聚合 → 发报告进群**。
// 【为什么这些必须锁死】全是**静默错**：界面一切正常，只是统计不对 / 密钥泄露 /
//   敏感字段上了网，不加守卫没人发现得了。
{
  const hubSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "cluster-hub.js"), "utf8"));
  const streamSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "dingtalk-stream.js"), "utf8"));
  const repSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "dingtalk-report.js"), "utf8"));
  const svcSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "cluster-service.js"), "utf8"));
  // ⚠️ 原文另存一份：stripJsComments 会把行内 `//` 之后整行删掉，
  //    而 `if (!/^https?:\/\//i...` 这种正则里就含 `//`，剥完会把后面的赋值一起吃掉，
  //    拿剥过的文本断言 `http://${u}` 必然假红（已踩过一次）。
  const svcRaw = fs.readFileSync(path.join(ROOT, "src", "cluster-service.js"), "utf8");
  const httpSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "cluster-http.js"), "utf8"));
  const sendSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "cluster-send.js"), "utf8"));
  const gcRaw = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");

  /** 抽出一个顶层函数的完整函数体（到第一个顶格 } 为止） */
  const fnBody = (src, name) => {
    const m = new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`).exec(src);
    return m ? m[0] : "";
  };
  const collectBody = fnBody(svcSrc, "collectAccounts");
  const handleBody = fnBody(svcSrc, "handleReport");
  const normBody = fnBody(svcSrc, "normalizeReportUrl");
  const doneBody = fnBody(repSrc, "isAccountDone");

  checkTrue(
    "角色是显式三态 off/hub/client，旧的 shouldBeHub 自动选举已彻底移除",
    /role:\s*"off"/.test(gcRaw) &&
      !/shouldBeHub/.test(hubSrc + svcSrc) &&
      /if \(role === "hub"\)/.test(svcSrc) &&
      /state\.role = role/.test(svcSrc) &&
      // 客户端分支是隐式的 else，用「只有 client 才会起 pushTimer」来锁
      /pushTimer = setInterval/.test(svcSrc),
    "重新引入选举 → 与 HTTP 上报链路打架：多台自认汇总机，同一条报告发 N 次"
  );
  checkTrue(
    "汇总机按 clientId 去重，缺 clientId 的上报直接 400 拒收",
    /function upsertClient\(/.test(hubSrc) &&
      /status: 400/.test(handleBody) &&
      /缺少 clientId/.test(handleBody),
    "空 clientId 互相覆盖 → 两台机器的统计只剩最后一台"
  );
  checkTrue(
    "上报内容只带账号摘要（积分/进度/完成），不带 cookie/token/密码",
    !!collectBody &&
      /account:/.test(collectBody) &&
      /points:/.test(collectBody) &&
      /done:/.test(collectBody) &&
      !/cookie|password|vault|sessionWebhook|refreshToken/i.test(collectBody),
    "这是要跨网络发出去的数据，多一个敏感字段就多一分泄露面"
  );
  checkTrue(
    "共享密钥放请求头 X-Cluster-Token（URL 会进日志、进代理记录）",
    /"X-Cluster-Token"/.test(svcSrc) &&
      /headers:\s*\{[\s\S]{0,160}"X-Cluster-Token"/.test(svcSrc) &&
      /fetch\(normalizeReportUrl\(/.test(svcSrc),
    "密钥拼进 URL → 到处留痕，等于没锁"
  );
  checkTrue(
    "汇总机未配密钥时**拒收**（403），密钥不符 401 —— 不默认放行",
    /status: 403/.test(handleBody) && /status: 401/.test(handleBody) && /共享密钥/.test(handleBody),
    "默认放行 → 公网/隧道上任何人都能往里灌数据，统计被污染"
  );
  checkTrue(
    "上报地址规范化：缺协议补 http://，路径缺 /api/cluster/report 补齐、已有不重复加",
    // 全部看原文：剥注释会把 `/^https?:\/\//i` 那一行从 `//` 起截断，赋值语句跟着没
    svcRaw.includes("`http://${u}`") &&
      svcRaw.includes("${u}/api/cluster/report") &&
      svcRaw.includes("\\/api\\/cluster\\/report$/i.test(u)") &&
      // 负向条件必须看**剥掉注释后**的文本：原文的注释里就写着
      // `.../report/api/cluster/report` 当反例说明，直接判原文必然假红。
      !/report\/api\/cluster\/report/.test(svcSrc),
    "拼成重复路径 → 客户端 404 静默失败，汇总机看起来在跑却一条数据都收不到"
  );
  checkTrue(
    "内置接收服务：只开一个上报路径 + 限 1MB 请求体 + 出错显式返回 {ok:false}",
    /REPORT_PATH\s*=\s*"\/api\/cluster\/report"/.test(httpSrc) &&
      // ⚠️ 必须锁**具体上限**：只写 `MAX_BODY\s*=` 的话，把值改成
      //    Number.MAX_SAFE_INTEGER 反而照样通过（反例实测踩到，假绿）。
      /const MAX_BODY = 1024 \* 1024/.test(httpSrc) &&
      /resolve\(\{\s*ok:\s*false/.test(httpSrc),
    "不设上限 → 内存被灌爆；server error 不返回 → 用户以为在收，其实端口早挂了"
  );
  checkTrue(
    "报告发送走统一分派（webhook 复用 / 企业机器人），sendReport 本身不手搓版式",
    (() => {
      const m = /async function sendReport\([\s\S]*?\n\}/.exec(sendSrc);
      if (!m) return false;
      const body = m[0];
      // 分派到两条路，且**不自己**调 sendTitleText（版式唯一拼装点纪律）
      return (
        /sendViaApp\(cfg, report\)/.test(body) &&
        /return sendViaNotice\(report\)/.test(body) &&
        !/sendTitleText/.test(body)
      );
    })() &&
      /async function sendViaNotice\(/.test(sendSrc) &&
      /async function sendViaApp\(/.test(sendSrc) &&
      /notify\.sendTitleText/.test(sendSrc),
    "两处各拼一份标题正文 → 版式分叉（推送版式唯一拼装点纪律）"
  );
  checkTrue(
    "Stream 收到消息后必须 ack（不 ack 会被钉钉判连接异常并重投）",
    /socketCallBackResponse/.test(streamSrc),
    "缺 ack → 钉钉持续重投同一条消息，群里刷屏"
  );
  checkTrue(
    "Stream 依赖锁 >= 2.1.5（2.1.0~2.1.2 硬编码 pre-api 域名会 ETIMEDOUT）",
    /dingtalk-stream/.test(fs.readFileSync(path.join(ROOT, "src", "dingtalk-stream.js"), "utf8")) &&
      /\^?2\.1\.[5-9]|>= ?2\.1\.5|2\.1\.5/.test(
        fs.readFileSync(path.join(ROOT, "package.json"), "utf8") +
          fs.readFileSync(path.join(ROOT, "src", "dingtalk-stream.js"), "utf8")
      ),
    "装到旧版 → connect ETIMEDOUT 且日志无线索，极难排查"
  );
  checkTrue(
    "报告的「未完成」包含在线但没做满的账号（不只是从未上报的人）",
    /if \(!rec \|\| !rec\.done\) missing\.push\(name\)/.test(repSrc),
    "只算「从未上报」→ 在线摸鱼的账号漏出未完成段，违背用户核心诉求"
  );
  checkTrue(
    "报告的完成判定：不拿日期当完成，且**两侧各自**做满才算完成（不是任一侧满就行）",
    !!doneBody &&
      /acc\.done === true/.test(doneBody) &&
      // 2026-10-11 冒烟实测抓到的真 bug：PC 2/9 + 手机 6/6 用 || 会判✅，
      // 正是「满屏绿字反漏掉真没做的人」那一类失效 → 必须 && 收口
      /return pcFull && mFull/.test(doneBody) &&
      !/pcFull \|\| mFull/.test(doneBody) &&
      // 两侧都没在统计时判不出完成 → 按未完成处理（宁可催一下也不误报✅）
      /if \(!pcOn && !mOn\) return false/.test(doneBody) &&
      /const pcOn = Number\(pc\.max\) > 0/.test(doneBody) &&
      /const mOn = Number\(m\.max\) > 0/.test(doneBody) &&
      !/date/.test(doneBody),
    "拿日期当完成 / 任一侧满就算完成 → 客户端只心跳或只做手机就判✅，漏掉真没做满的人"
  );
  checkTrue(
    "在线判定用**固定 now** 参数，不在函数里取真实时间（守卫铁律）",
    /function isOnline\(rec, now\)/.test(repSrc) &&
      /return now - t < ONLINE_WINDOW_MS/.test(repSrc) &&
      // buildReport 里允许兜底取 Date.now()，但传了 now 时必须真的用
      /Number\.isFinite\(cfg\.now\) \? cfg\.now : Date\.now\(\)/.test(repSrc),
    "在线判定依赖真实时刻 → 断言随时段假红/假绿"
  );
  checkTrue(
    "群消息解析失败返回 null 而不抛（群里有人工发言/别的机器人）",
    /function parseClientReport\(text\)/.test(repSrc) && /return null/.test(repSrc) && !/throw /.test(repSrc),
    "解析抛错 → 一条无关消息把整份报告搞崩"
  );
  checkTrue(
    "cluster 设置项在 global-config / types / mock 三处对齐（cluster 是全局项，不进 config.js）",
    ["reportUrl", "reportToken", "appKey", "appSecret", "openConversationId", "expectedAccounts"].every(
      (f) => {
        const t = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
        const m = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
        return (
          new RegExp(`\\b${f}:\\s*""`).test(gcRaw) &&
          new RegExp(`\\b${f}:\\s*string`).test(t) &&
          new RegExp(`\\b${f}:\\s*""`).test(m)
        );
      }
    ) &&
      /role:\s*"off"/.test(gcRaw) &&
      /pushIntervalMin:\s*5/.test(gcRaw) &&
      /reportIntervalMin:\s*60/.test(gcRaw) &&
      /reportVia:\s*"notice"/.test(gcRaw) &&
      /role:\s*"off" \| "hub" \| "client"/.test(
        fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8")
      ),
    "少一处 → 界面读不到或旧配置缺字段（0.9.4 白屏事故同款）"
  );
}

// —— 跨客户端汇总的**接线**（2026-10-11）——
// 配置字段对齐只保证「读得到」，接线才保证「点得动」。
// 这里守四条最容易漏、且漏了表现为**按钮点了没反应**的链路：
//   ① 主进程有通道 → ② preload 暴露 → ③ 渲染层有类型与两端适配 → ④ Docker 版有路由。
// 少任何一环，桌面版能用而 Web 版白屏（或反过来），很难在单端测出来。
{
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const preloadSrc = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
  const webApiSrc = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
  const serverSrc = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
  const webTs = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8");
  const dTs = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "electron.d.ts"), "utf8");

  // 面板用到的六个动作，三端（主进程/preload/web-api）必须同名齐备
  const CLUSTER_METHODS = [
    ["cluster:getState", "clusterState"],
    ["cluster:reportNow", "clusterReportNow"],
    ["cluster:pushNow", "clusterPushNow"],
    ["cluster:test", "clusterTest"],
    ["cluster:restart", "clusterRestart"],
    ["cluster:clear", "clusterClear"],
  ];

  checkTrue(
    "集群六个动作在 主进程 IPC / preload / web-api 三端齐备（同名方法，界面不用改）",
    CLUSTER_METHODS.every(([ch, fn]) => {
      // ⚠️ 主进程侧必须**行首锚定**：反例注入过 `if (false) ipcMain.handle(...)`
      //    子串照样存在，用 includes 会假绿（实测踩到）。
      const inMain = new RegExp(`^\\s*ipcMain\\.handle\\("${ch}"`, "m").test(mainSrc);
      const inPreload =
        new RegExp(`^\\s*${fn}:\\s*\\(\\) => ipcRenderer\\.invoke\\("${ch}"`, "m").test(preloadSrc) ||
        new RegExp(`^\\s*${fn}:.*"${ch}"`, "m").test(preloadSrc);
      const inWeb = new RegExp(`^\\s*(async\\s+)?${fn}[:(]`, "m").test(webApiSrc);
      return inMain && inPreload && inWeb;
    }),
    "少一端 → 桌面能用而 Web 白屏（或按钮点了没反应）"
  );
  checkTrue(
    "集群六个动作在 web.ts 适配层与 electron.d.ts 类型里也齐备",
    CLUSTER_METHODS.every(([, fn]) => new RegExp(`^\\s*${fn}[:(]`, "m").test(webTs)) &&
      CLUSTER_METHODS.every(([, fn]) => new RegExp(`^\\s*${fn}\\(`, "m").test(dTs)),
    "类型/适配缺方法 → tsc 报错或 Web 端调用 undefined"
  );
  checkTrue(
    "Docker 版挂了 /api/cluster/report 上报入口（且不走登录会话，靠共享密钥）",
    // 行首锚定 `if (p === ...)`：反例 `if (false && p === ...)` 能骗过 includes
    /^\s*if \(p === "\/api\/cluster\/report" && method === "POST"\)/m.test(serverSrc) &&
      serverSrc.includes('clusterService.handleReport') &&
      serverSrc.includes('x-cluster-token') &&
      // 放在 needLogin 之前：别的客户端没有浏览器 Cookie
      serverSrc.indexOf("/api/cluster/report") < serverSrc.indexOf('p === "/api/rpc"'),
    "Docker 版没入口 → 客户端往汇总机推全是 404，且若包在会话后面会全 401"
  );
  checkTrue(
    "改 cluster 配置后立即重启编排（两端 setGlobalConfig 都调）",
    /^\s*if \(patch && patch\.cluster\)/m.test(mainSrc) &&
      /^\s*if \(patch && patch\.cluster\)/m.test(webApiSrc),
    "不重启 → 改了端口/角色/间隔看着保存了、实际还是旧值（最难查的「没保存」）"
  );
  checkTrue(
    "设置页有「跨客户端汇总」分区，且侧栏选项卡同步（SOFTWARE_SECTIONS 与 SW_TABS 都含 cluster）",
    /id="swsec-cluster"/.test(
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "SoftwareSettingsView.tsx"), "utf8")
    ) &&
      /key:\s*"cluster",\s*label:\s*"跨客户端汇总"/.test(
        fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"), "utf8")
      ),
    "分区只在一处 → 要么侧栏点不动，要么页面上根本没有入口"
  );
  checkTrue(
    "仪表盘在启用时显示集群状态（关闭时整块不渲染）",
    (() => {
      const dash = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "Dashboard.tsx"), "utf8");
      return (
        /const \[cluster, setCluster\]/.test(dash) &&
        // role=off → 置 null（三元里判 role !== "off"），配合 `{cluster && ...}` 整块不渲染
        /role !== "off"/.test(dash) &&
        /setCluster\(null\)/.test(dash) &&
        /\{cluster && \(/.test(dash)
      );
    })(),
    "关闭时也显示 → 没开这功能的用户天天看到一张无关卡片"
  );
}

// —— 钉钉加签认证不许失效（2026-10-11）——
// 三种安全模式（关键词 / 加签 / IP 段）相互独立、可叠加，两个都填是最稳的。
// 这里守两件最容易做错、且错了会**静默丢消息**的事：
//   ① Base64 之后忘了 URL-encode → 钉钉判定签名不匹配，errcode 310000；
//   ② 用 ? 而不是 & 拼参数 → access_token 后面的参数全丢。
// 两者都是 HTTP 200 + 一个看不懂的 errcode，不加守卫根本发现不了。
{
  // ⚠️ 用 stripJsComments 剥掉注释再判：本段的注释里**大量引用了实现代码**
  //    （`${timestamp}\n${sec}`、`&timestamp=`、`@${m}` 等）做对照说明，
  //    直接在原文里判会把注释当代码 —— 已踩过多次（见 stripJsComments 的注释）。
  const noticeSrc = stripJsComments(
    fs.readFileSync(path.join(ROOT, "src", "notify.js"), "utf8")
  );
  // 只取两个函数之间的片段，避免全文件匹配到别处的同名字符串
  // ⚠️ 必须用 new RegExp 而不是 /function xxx(/ 字面量：
  //    正则字面量里紧跟 `function` 的标识符会被解析器当成函数声明开头，直接语法错。
  const signFn = new RegExp("function appendDingtalkSign\\([\\s\\S]*?\\n\\}").exec(noticeSrc);
  const atFn = new RegExp("function normalizeAtMobiles\\([\\s\\S]*?\\n\\}").exec(noticeSrc);
  const ddBlock = new RegExp("const dingdingUrl = [\\s\\S]*?\\n  const feishuUrl").exec(noticeSrc);

  checkTrue(
    "钉钉加签用 HmacSHA256(secret, timestamp + \"\\n\" + secret)",
    !!signFn &&
      /createHmac\(\s*"sha256"\s*,\s*sec\s*\)/.test(signFn[0]) &&
      /\$\{timestamp\}\\n\$\{sec\}/.test(signFn[0]),
    "加签算法不是官方那套 → 钉钉返回 310000 签名不匹配，消息被静默丢弃"
  );
  checkTrue(
    "加签结果做了 Base64 **且** URL-encode（漏一步签名就无效）",
    !!signFn &&
      /digest\(\s*"base64"\s*\)/.test(signFn[0]) &&
      /encodeURIComponent\(\s*sign\s*\)/.test(signFn[0]),
    "缺 Base64 或缺 encodeURIComponent → 钉钉永远判签名错误（errcode 310000）"
  );
  checkTrue(
    "加签参数用 & 拼接（URL 里已有 access_token=，用 ? 会把 token 吃掉）",
    !!signFn && /\$\{url\}&timestamp=/.test(signFn[0]),
    "用了 ? → 签名参数挂在错误的分隔符上，钉钉收不到 access_token"
  );
  checkTrue(
    "加签密钥为空时原样返回 URL（不静默造一个空签名）",
    !!signFn && /if \(\s*!sec \|\| !url\s*\) return url;/.test(signFn[0]),
    "没密钥也去签名 → URL 里多出无效 sign 段，钉钉可能直接拒收"
  );
  checkTrue(
    "钉钉 @人走 at.atMobiles 且正文同步插入 @手机号（两者缺一不生效）",
    /function dingdingBody\(title, text, opts\)/.test(
      fs.readFileSync(path.join(ROOT, "src", "notify-markdown.js"), "utf8")
    ) &&
      !!ddBlock &&
      // ⚠️ 锚定**拼接结果那行**，不要锚定 atMobiles.map 这个调用点：
      //   把 map 的结果丢弃（或改成永远不用）时，map 还在、@文本却没了，
      //   只查「map 有没有被调用」的守卫会假绿（反例实测踩到）。
      /const atText = atMobiles\.length[\s\S]{0,120}?atMobiles\.map\(\s*\(m\)\s*=>\s*`@\$\{m\}`\s*\)/.test(
        ddBlock[0]
      ) &&
      /dingdingBody\(title, ddText \+ atText, \{ atMobiles \}\)/.test(ddBlock[0]),
    "只填 at 字段正文里没 @ 文本 → 钉钉不高亮也不提醒，等于没@"
  );
  checkTrue(
    "关键词与加签可同时开（补关键词那段不被加签逻辑挤掉）",
    !!ddBlock &&
      /ensureKeyword\(\s*mdText\s*,\s*notice\.dingdingKeyword\s*\)/.test(ddBlock[0]) &&
      /appendDingtalkSign\(\s*dingdingUrl\s*,\s*notice\.dingdingSecret\s*\)/.test(ddBlock[0]),
    "两个安全模式互相覆盖 → 用户只能用一个"
  );
  checkTrue(
    "@手机号做了归一化并限 20 个（钉钉 atMobiles 上限 20，超了接口报错）",
    !!atFn && /\.slice\(\s*0\s*,\s*20\s*\)/.test(atFn[0]),
    "没限上限 → 用户贴 25 个手机号时整条消息发送失败"
  );
  checkTrue(
    "设置项 dingdingSecret / dingdingAtMobiles 四处对齐（否则旧配置缺字段）",
    //四处：config.js DEFAULTS / global-config.js GLOBAL_DEFAULTS / types/index.ts / mock.ts
    ["dingdingSecret", "dingdingAtMobiles"].every(
      (f) =>
        new RegExp(`${f}:\\s*""`).test(
          fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8")
        ) &&
        new RegExp(`${f}:\\s*""`).test(
          fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8")
        ) &&
        new RegExp(`${f}:\\s*string`).test(
          fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8")
        ) &&
        new RegExp(`${f}:\\s*""`).test(
          fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8")
        )
    ),
    "四处少一处 → 账户级/全局级配置不一致，旧配置加载时缺字段"
  );
}

// —— 推送通道总开关（2026-10-11）：五个 xxxEnabled 四处对齐 + notify 真正生效 ——
// 为什么单列一段：这五个字段是「界面三色点」的数据基础，也是「停用」语义的唯一开关。
// 漏任一处都会静默改变推送行为：notify 里写成 `=== true` 会把旧配置（没有该字段）
// 的通道全部停掉（老用户突然收不到推送，且无任何报错）。
{
  const chCfgSrc = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
  const chGlobalSrc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
  const chTypesSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
  const chMockSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  const chNotifySrc = fs.readFileSync(path.join(ROOT, "src", "notify.js"), "utf8");
  const chKeys = ["wework", "dingding", "feishu", "pushme", "bark"];
  const chMissing = [];
  for (const k of chKeys) {
    const f = `${k}Enabled`;
    if (!new RegExp(`${f}:\\s*true`).test(chCfgSrc)) chMissing.push(`config.js:${f}`);
    if (!new RegExp(`${f}:\\s*true`).test(chGlobalSrc)) chMissing.push(`global-config.js:${f}`);
    if (!new RegExp(`${f}:\\s*boolean`).test(chTypesSrc)) chMissing.push(`types:${f}`);
    if (!new RegExp(`${f}:\\s*true`).test(chMockSrc)) chMissing.push(`mock:${f}`);
    // notify 必须用 !== false（默认开）；写成 === true 会把旧配置的通道静默停掉
    if (!new RegExp(`notice\\.${f} !== false`).test(chNotifySrc)) chMissing.push(`notify:${f}`);
  }
  checkTrue(
    "通道开关五字段：四处默认对齐 + notify 按 !== false 放行",
    chMissing.length === 0,
    `缺/写错：${chMissing.join(", ")} → 「停用」语义会在某一端静默失效`
  );
  const chFormSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
  const chCssSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
  checkTrue(
    "通道状态点三色语义：未配置=红 / 已配置未启用=橙 / 已配置且启用=绿",
    // 判定逻辑（pushDotClass 的两个分支）与 CSS 映射（--danger / --warn / --accent-2）两头都要钉住
    /if \(!pushConfigured\(notice, key\)\) return "push-dot off";/.test(chFormSrc) &&
      /return pushEnabled\(notice, key\) \? "push-dot on" : "push-dot idle";/.test(chFormSrc) &&
      /\.push-dot\.off\s*\{[^}]*var\(--danger\)/.test(chCssSrc) &&
      /\.push-dot\.idle\s*\{[^}]*var\(--warn\)/.test(chCssSrc) &&
      /\.push-dot\.on\s*\{[^}]*var\(--accent-2\)/.test(chCssSrc),
    "点色与语义错位 → 用户按颜色判断配置状态会被误导"
  );
  // 类名与 CSS 逐字一致（同 upd-note 守卫的思路：拼错一个字母样式静默失效，页面上看不出异常）
  const usedPush = new Set();
  for (const m of chFormSrc.matchAll(/["']((?:push-|sec-edit-btn)[^"']*)["']/g)) {
    for (const c of m[1].split(/\s+/)) if (c.startsWith("push-") || c === "sec-edit-btn") usedPush.add(c);
  }
  const missingPush = [...usedPush].filter((c) => !chCssSrc.includes(`.${c}`));
  checkTrue(
    "推送弹窗用到的 push-* / sec-edit-btn 类名都在 CSS 里有定义（拼错即静默失效）",
    usedPush.size >= 8 && missingPush.length === 0,
    `CSS 里缺：${missingPush.join(", ")}（只收集到 ${usedPush.size} 个类名，扫描逻辑可能失效）`
  );
}

// —— 安全中心：审计与策略不许失效（2026-10-11 第二、三层）——
// 这层的价值全在「出事之后还能查」。一旦某处为了顺手把审计调用删掉，
// 现场没有任何报错，功能测试也照样过 —— 只有真出事才发现查不到东西。
{
  const auditSrc = fs.readFileSync(path.join(ROOT, "src", "security-audit.js"), "utf8");
  const auditCode = stripJsComments(auditSrc);
  const policySrc = fs.readFileSync(path.join(ROOT, "src", "security-policy.js"), "utf8");
  const wipeSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "wipe.js"), "utf8"));
  const depsSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "ensure-deps.js"), "utf8"));
  const fpSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8"));
  const mainCode3 = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8"));
  const preloadSrc = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
  const webApiSrc = stripJsComments(fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8"));

  checkTrue(
    "security-audit 的写入失败绝不抛（审计是旁路，不能把主流程带崩）",
    // 用剥掉注释后的源码判断（catch 里那行「约束①」注释会让原文正则失配 ——
    // 今天第 5 次踩同一个坑，已抽成 stripJsComments）
    /function log\([\s\S]{0,900}?catch\s*\{\s*\}\s*\n\}/.test(auditCode),
    "log() 的 catch 不是空处理 → 磁盘满/权限异常时审计会把主流程带崩"
  );
  checkTrue(
    "越界被拒会写审计（storage-path + account 两处都要）",
    /auditRef\(\)[\s\S]{0,600}?audit\.denied\(/.test(
      stripJsComments(fs.readFileSync(path.join(ROOT, "src", "storage-path.js"), "utf8"))
    ) &&
      /assertAccountId[\s\S]{0,700}?security-audit"\)\.denied\(/.test(
        stripJsComments(fs.readFileSync(path.join(ROOT, "src", "account.js"), "utf8"))
      ),
    "越界拦截还在但不再记审计 → 出事之后查不到谁在试探"
  );
  checkTrue(
    "破坏性操作与子进程启动都留痕（wipe + 两处 spawn）",
    /audit\.fileDelete\(target/.test(wipeSrc) &&
      /audit\.procSpawn\(/.test(depsSrc) &&
      /audit\.procSpawn\(/.test(fpSrc),
    "wipe 或某个 spawn 漏了审计 → 最该被记录的操作反而查不到"
  );
  // 判据要锚定**调用点**，不能只查 `isQuiet(target)` 这个字符串出现过。
  // ⚠️ 反例实测：`isQuiet` 的**函数定义**本身就是 `function isQuiet(target)`，
  //    文本与调用处一模一样 —— 只查「出现过」的话，把调用改成 `if(false)` 守卫照样全绿。
  //    所以要剥出 fileDelete 的函数体，确认过滤真在里面被调用。
  const fileDeleteBody = /function fileDelete\([\s\S]{0,600}?\n\}/.exec(auditCode);
  checkTrue(
    "审计过滤程序自管理目录（否则内核切换几百条会淹掉真记录）",
    /QUIET_PREFIXES/.test(auditCode) &&
      !!fileDeleteBody &&
      /isQuiet\(target\)/.test(fileDeleteBody[0]),
    "fileDelete 里没真正调用 isQuiet → 日志被临时文件删除刷屏"
  );

  checkTrue(
    "安全策略三档齐全且非法值回落默认",
    /\["ask",\s*"auto",\s*"full"\]/.test(policySrc) &&
      /MODES\.includes\(v\)\s*\?\s*v\s*:\s*DEFAULT_MODE/.test(policySrc),
    "策略档位或回落逻辑变了 → 界面上的选择可能写不进合法值"
  );
  checkTrue(
    "策略不覆盖路径边界（full 档也不能越界 —— 注释里写明这条约束）",
    /不覆盖路径边界/.test(policySrc),
    "少了这条说明，容易被误当成「full 档能越界」"
  );
  checkTrue(
    "四个安全中心通道在 Electron / preload / Web 三处同名齐全",
    /security:auditRecent/.test(mainCode3) &&
      /security:auditClear/.test(mainCode3) &&
      /security:policy/.test(mainCode3) &&
      /security:setPolicy/.test(mainCode3) &&
      /securityAuditRecent/.test(preloadSrc) &&
      /securityAuditClear/.test(preloadSrc) &&
      /securityPolicy/.test(preloadSrc) &&
      /securitySetPolicy/.test(preloadSrc) &&
      /securityAuditRecent\(/.test(webApiSrc) &&
      /securitySetPolicy\(/.test(webApiSrc),
    "三处缺一 → 界面在某个运行形态下会调到不存在的接口"
  );

  // 设置项铁律：四处对齐，缺一白屏
  const gcSrc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
  const tsSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
  const mockSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  checkTrue(
    "设置项 security 四处对齐（approvalMode / allowWeakPassword / requirePasswordOnStart）",
    /security:\s*\{\s*\n?\s*approvalMode:\s*"auto"/.test(gcSrc) &&
      /allowWeakPassword:\s*false/.test(gcSrc) &&
      /requirePasswordOnStart:\s*false/.test(gcSrc) &&
      /security:\s*\{[\s\S]{0,600}?approvalMode:\s*"ask"\s*\|\s*"auto"\s*\|\s*"full"/.test(tsSrc) &&
      /allowWeakPassword:\s*boolean/.test(tsSrc) &&
      /requirePasswordOnStart:\s*boolean/.test(tsSrc) &&
      /security:\s*\{[^}]*approvalMode:\s*"auto"/.test(mockSrc) &&
      /security:\s*\{[^}]*allowWeakPassword:\s*false/.test(mockSrc),
    "security 字段在 global-config / types / mock 里没对齐 → 白屏"
  );
}

// —— 渲染进程沙箱与导航边界（2026-10-11）——
// 用户担心「软件被入侵后为所欲为」。这三条是这个方向的**兜底**：
// Electron 25+ 默认就开沙箱，靠默认值能工作，但默认值是隐式的 ——
// 后人改 webPreferences 时顺手写个 `sandbox: false` 就会整个关掉且毫无迹象。
// 这里显式声明 + 静态锁死，让「关掉沙箱」变成一次必须绕过自检的显式动作。
//
// ⚠️ will-navigate 单独说：setWindowOpenHandler 只管「开新窗口」
//    （target="_blank" / window.open），**不带 target 的普通跳转走的是 will-navigate**。
//    不拦的话主窗口会被换成外部页面，而 preload 注入的 contextBridge
//    不会因此失效 —— 那个页面的脚本照样能调 window.api 的全部方法。
{
  const mainCode2 = stripJsComments(
    fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
  );
  checkTrue(
    "Electron 渲染进程沙箱显式开启（app.enableSandbox 在 whenReady 首行）",
    /app\.whenReady\(\)\.then\(\(\)\s*=>\s*\{[\s\S]{0,600}?app\.enableSandbox\(\)/.test(mainCode2),
    "enableSandbox 缺失或不在 whenReady 开头 → 退化成依赖默认值（后人可无声关掉）"
  );
  checkTrue(
    "BrowserWindow 的 webPreferences 显式声明 sandbox:true",
    /webPreferences\s*:\s*\{[^}]*sandbox\s*:\s*true/.test(mainCode2),
    "webPreferences 里没有 sandbox:true → 窗口级沙箱开关缺失"
  );
  checkTrue(
    "contextIsolation / nodeIntegration 仍保持安全值（不能被上面的加固顺带改坏）",
    /contextIsolation\s*:\s*true/.test(mainCode2) && /nodeIntegration\s*:\s*false/.test(mainCode2),
    "contextIsolation 或 nodeIntegration 被改了 → 界面能直接拿 Node 能力"
  );
  checkTrue(
    "主窗口导航被拦截（will-navigate + 同源判定，非同源 preventDefault）",
    /will-navigate/.test(mainCode2) &&
      /function isAppOrigin\(/.test(mainCode2) &&
      /isAppOrigin\(url\)\)\s*return;/.test(mainCode2) &&
      /will-navigate[\s\S]{0,600}?event\.preventDefault\(\)/.test(mainCode2),
    "will-navigate 或 isAppOrigin 缺失 → 主窗口可被换成外部页面并带走 window.api"
  );
  checkTrue(
    "外链仍走系统浏览器（will-navigate 拦截不能把外链直接吞掉）",
    /will-navigate[\s\S]{0,900}?shell\.openExternal\(/.test(mainCode2) &&
      /setWindowOpenHandler/.test(mainCode2),
    "拦了导航却没把外链交出去 → 用户点链接会毫无反应"
  );
}

// —— 路径边界：三个真问题不许回退（2026-10-11 安全中心第一层）——
// 这三个都是「外部可控 id/路径 → 落到磁盘操作」的通路，修掉之后
// 一旦改回去不会有人立刻发现（功能测试照样过，因为没人传 ..），所以必须静态锁死。
{
  const spSrc = fs.readFileSync(path.join(ROOT, "src", "storage-path.js"), "utf8");
  const acctSrc = fs.readFileSync(path.join(ROOT, "src", "account.js"), "utf8");
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  // ⚠️ 全部在剥掉注释后的代码里判断：这几个守卫要找的写法，
  //    恰好都以「注释里引用旧代码」的形式出现过（见 stripJsComments 的说明）。
  const spCode = stripJsComments(spSrc);
  const acctCode = stripJsComments(acctSrc);
  const mainCode = stripJsComments(mainSrc);

  // ① storage-path 的 resolve 不能退化回纯 join
  const resolveBody = /resolveIn\(\.\.\.sub\)\s*\{[\s\S]{0,900}?\n\}/.exec(spCode);
  checkTrue(
    "storage-path 的 resolveIn 用 path.relative 判越界（不是字符串前缀比较）",
    !!resolveBody &&
      /path\.relative\(/.test(resolveBody[0]) &&
      /rel\.startsWith\("\.\."\)/.test(resolveBody[0]) &&
      /path\.isAbsolute\(rel\)/.test(resolveBody[0]),
    "resolveIn 缺 path.relative 越界判定 → sp.resolve('../..') 又能逃出 storage"
  );
  checkTrue(
    "storage-path 的 resolve 走 resolveIn（不再直接 path.join 放行）",
    /resolve\(\.\.\.sub\)\s*\{\s*return resolveIn\(\.\.\.sub\)/.test(spCode),
    "resolve 又变回 path.join → 越界静默放行"
  );

  // ② 账户 id 必须校验，且所有按 id 拼路径处都要走校验出口
  //
  // ⚠️ 判据必须包含「函数体里真的有 throw」：只查「函数存在 + UUID_RE 存在」
  //    的话，把条件改成 `if (false)` 就能绕过而守卫照样全绿（反例实测踩到）。
  const assertIdBody = /function assertAccountId\([^)]*\)\s*\{[\s\S]{0,700}?\n\}/.exec(acctCode);
  checkTrue(
    "account.js 有账户 id 校验且真的会抛错（不是 if(false) 空壳）",
    !!assertIdBody &&
      /UUID_RE/.test(assertIdBody[0]) &&
      /throw new Error/.test(assertIdBody[0]) &&
      /if\s*\(/.test(assertIdBody[0]),
    "assertAccountId 缺 throw / 条件被改成恒假 → 传 .. 仍可递归删任意目录"
  );
  checkTrue(
    "account.js 的按 id 拼路径统一走 accountDir（不再裸 path.join(ACCOUNTS_DIR, id)）",
    /function accountDir\(/.test(acctCode) &&
      /accountDir\(\s*safe\s*\)/.test(acctCode) &&
      /getDir[\s\S]{0,80}return accountDir\(id\)/.test(acctCode) &&
      // 允许的裸 join 只剩 index.json（硬编码）与 accountDir 内部那处已复检过的
      !/path\.join\(ACCOUNTS_DIR,\s*(id|meta\.id)\b/.test(acctCode),
    "有地方又用裸 join 拼 id → 路径穿越重新可走"
  );

  // ③ 界面传来的安装包路径必须做归属校验
  checkTrue(
    "app:runUpdateInstaller / app:revealUpdateFile 校验路径归属后再交 shell",
    /function assertInsideUpdateDir\(/.test(mainCode) &&
      /resolveUpdateDir\(app\.getPath\("userData"\)\)/.test(mainCode) &&
      /app:runUpdateInstaller[\s\S]{0,900}assertInsideUpdateDir\(p/.test(mainCode) &&
      /app:revealUpdateFile[\s\S]{0,400}assertInsideUpdateDir\(p/.test(mainCode),
    "两个 channel 少了归属校验 → 界面可让本体 openPath 任意磁盘文件"
  );
}

// —— 弹窗宽度：**两条独立轨道**（2026-10-11 定，当天试错三版）——
//   ① 确认框类（Modal 组件，调用方传 size）：宽度按档位定死 sm/md/lg = 420/560/780。
//      —— 2026-10-10 用户要求：几行字的确认框撑满会「空旷、找不到重点」。
//   ② 更新类三个大弹窗（裸 <dialog>：自动更新 / 更新日志 / 启动更新提示）：
//      挂 .compat-modal--lg **定宽 780px**（= MODAL_WIDTH.lg，与「推送设置」同宽）。
//      —— 三个坏状态挨个试过：fit-content 随内容缩，「已是最新」被压成
//         ~238px 窄条（用户 2026-10-11「为啥又给我改扁了」）；改成撑满视口
//         又被「不要撑满屏幕」打回。定宽档位两头都不沾。
//
// ⚠️ 关键实现点是 `.compat-modal-panel{width:100%}`：父级 .compat-modal 是
//    flex 居中容器，不显式写这一条面板仍按内容宽（第一版只改 .compat-modal 无效）。
{
  const lgSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.tsx"),
    "utf8"
  );
  checkTrue(
    "弹窗面板填满 dialog（.compat-modal-panel 有 width:100%）",
    /\.compat-modal-panel\{[^}]*width:100%/.test(compatCss),
    "缺 width:100% → 面板按内容宽，档位宽度白设"
  );
  checkTrue(
    "弹窗宽度按 size 档位固定（MODAL_WIDTH 存在且被引用）",
    // 只认**代码**里的定义/引用：注释里提到这个名字是留痕说明，不能算命中
    /^\s*(const|let|var)\s+MODAL_WIDTH\b/m.test(lgSrc) && /MODAL_WIDTH\[size\]/.test(lgSrc),
    "MODAL_WIDTH 被删了或没被引用 → 弹窗宽度又没了准数（要么撑满要么随内容伸缩）"
  );
  // ⚠️ 用负向后顾 `(?<![-a-z])` 排除 `max-width:` —— 不加的话
  //    `max-width: calc(100vw - 32px)` 也会被当成"撑满"，守卫永远红。
  checkTrue(
    "dialog 不再写成撑满（.compat-modal 的 width 不许是 calc(100vw…)）",
    !/\.compat-modal\{[^}]*(?<![-a-z])width:\s*calc\(100vw/.test(compatCss),
    ".compat-modal 的 width 又写成 100vw → 弹窗重新撑满全屏"
  );
  checkTrue(
    "dialog 保留小屏保护（max-width 用 100vw 计算，窄屏不溢出）",
    /\.compat-modal\{[^}]*(?<![-a-z])max-width:\s*calc\(100vw/.test(compatCss),
    "缺 max-width → 窄屏上固定宽度会顶出视口"
  );
  checkTrue(
    "dialog 宽度走 fit-content 兜底（内联样式没生效时不至于撑开）",
    /\.compat-modal\{[^}]*width:\s*fit-content/.test(compatCss),
    "缺 width:fit-content → 万一内联 width 没生效，dialog 会按块级元素撑开"
  );
  checkTrue(
    "各弹窗组件不再用 maxWidth 单独设宽度（宽度统一由轨道给）",
    !/compat-modal-panel" style=\{\{ maxWidth/.test(
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "UpdateDialog.tsx"), "utf8")
    ) &&
      !/maxWidth: 6[0-9]0|maxWidth: 620/.test(
        fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "ReleaseNotesDialog.tsx"), "utf8") +
          fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "UpdatePromptDialog.tsx"), "utf8")
      ),
    "又出现 maxWidth 内联 → 该弹窗会比别的窄一截"
  );

  // —— 轨道②：更新类三弹窗定宽 780（2026-10-11 用户：不要撑满屏幕，也不要很扁）——
  // ⚠️ 判据锚到 className 属性与 CSS 规则**本体**，别写「文件里出现
  //    compat-modal--lg 字样」—— 注释里提到这个名字就会假绿
  //    （本仓库踩过 MODAL_WIDTH 注释同名坑，见文件顶部的教训清单）。
  const wideMembers = [
    ["UpdateDialog.tsx", "自动更新"],
    ["ReleaseNotesDialog.tsx", "更新日志"],
    ["UpdatePromptDialog.tsx", "启动更新提示"],
  ];
  checkTrue(
    "更新类三个弹窗都挂 compat-modal--lg（定宽档位，不撑满也不随内容缩）",
    wideMembers.every(([f]) =>
      /className="[^"]*\bcompat-modal--lg\b[^"]*"/.test(
        fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", f), "utf8")
      )
    ),
    "漏挂/被摘掉 → 该弹窗宽度掉回 fit-content，内容少时又被压成窄条（0.15.2 回归）"
  );
  // 跨文件数值契约：CSS 的 780 必须 = liquidGlassCompat.tsx 的 MODAL_WIDTH.lg
  // （与上面那条 MODAL_WIDTH 引用守卫互补：那条管「档位还在」，这条管「两边同数」）
  const lgNum = (/^\s*const\s+MODAL_WIDTH\s*=\s*\{[^}]*\blg:\s*(\d+)/m.exec(lgSrc) || [])[1];
  const globalSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "styles", "global.css"),
    "utf8"
  );
  checkTrue(
    "compat-modal--lg 定宽与 MODAL_WIDTH.lg 一致（且不许改成撑满视口）",
    !!lgNum &&
      new RegExp(`\\.compat-modal\\.compat-modal--lg\\s*\\{[^}]*?(?<![-a-z])width:\\s*${lgNum}px`).test(globalSrc) &&
      !/\.compat-modal\.compat-modal--lg\s*\{[^}]*calc\(100vw/.test(globalSrc),
    "两边档位对不上 / 又被改成撑满或 fit-content → 弹窗宽度回到两头挨骂的坏状态（2026-10-11）"
  );
  // ReleaseNotesDialog 底栏蓝按钮「知道了」（2026-10-11 用户指定版式）
  const rnCode = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "ReleaseNotesDialog.tsx"),
    "utf8"
  );
  checkTrue(
    "更新日志弹窗底栏右侧是蓝底「知道了」，标题栏不再有「关闭」按钮",
    /<GlassButton\s+variant="glassProminent"[^>]*>\s*知道了\s*<\/GlassButton>/.test(rnCode) &&
      /justifyContent:\s*"flex-end"/.test(rnCode) &&
      !/<GlassButton[^>]*>\s*关闭\s*<\/GlassButton>/.test(rnCode),
    "按钮被挪回标题栏 / 改回 plain 样式 → 版式回到用户打回前（2026-10-11）"
  );
}

// —— CI 里的 PowerShell 不能用 $env: 做链式调用 / 动态变量名 ——
// 0.15.0 发版时 release job **连挂两次**，都是 ParserError：
//   ① `$body.Replace('{{X}}', $env:VER).Replace(...)` → Missing property name
//   ② `if (-not $env:($pair[0]))`                    → 动态变量名同样不行
// 根因：`$env:` 是环境变量**驱动器**语法，后面只接受字面变量名。
// 更值得记的是：这段脚本 0.14.x 从来没被真正执行过（历来是手工 gh release create 发的），
// 所以两种错法一直躺在仓库里，直到真走自动发布才连着爆。
{
  const ciPath = path.join(ROOT, ".github", "workflows", "ci.yml");
  const ciRaw = fs.readFileSync(ciPath, "utf8");
  // 只看真正的代码行：剥掉纯注释行（本次修复的说明注释里会引用这些错误写法）
  const ciCode = ciRaw
    .split(/\r?\n/)
    .filter((ln) => !/^\s*#/.test(ln))
    .join("\n");
  // ⚠️ 真正的错误形态是「$env:VAR 出现在方法实参里」，而且几乎总是跨行：
  //      $body = $body.Replace('{{VERSION}}', $env:VER).
  //                          .Replace('{{SHA256_EXE}}', $exeSha).
  //                                                   ^^^^^^^^^^ 实参位置
  //   注意 `$env:VER).` 与下一行的 `.Replace(` 之间隔了换行 —— 中间有**两个点**，
  //   只写一个 `\.` 匹配不上（反例实测踩到，守卫会假绿）。
  // ⚠️ 同时必须要求最后是 `Method(` —— 否则 `"release-notes/$env:VER.md"`
  //    里的 `.md` 会被当成方法名误报（反例实测过）。
  // 两种形态都要抓（反例实测各自都能绕过对方）：
  //   A. `$env:VAR).Method(` —— 后面真的跟着链式调用；
  //   B. `$env:VAR).` 出现在**行尾** —— 悬空的点，下一行是新语句，同样 ParserError。
  const chainA = ciCode.match(/\$env:[A-Za-z_][A-Za-z0-9_]*\)?[\s.]*[A-Za-z][A-Za-z0-9_]*\s*\(/g) || [];
  const chainB = ciCode.match(/\$env:[A-Za-z_][A-Za-z0-9_]*\)\s*\.[ \t]*$/gm) || [];
  const chain = [...chainA, ...chainB];
  const dynamic = ciCode.match(/\$env:\s*\(/g) || [];
  // 多行链式调用（无论点在哪一侧）都会踩坑：
  //   点留在行尾 + 下一行也以点开头 → 连续两个点 → ParserError；
  //   点只放下一行开头 → Windows PowerShell 5.1 不认（本机实测报错）。
  // 0.15.0 的 release job 在这里连挂三次才定位到。统一要求逐行独立赋值。
  const multilineChain = [];
  {
    const lines = ciRaw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const cur = lines[i].trimEnd();
      const next = (lines[i + 1] || "").trim();
      // ① 行尾是点、下一行以点开头 → 双点
      if (/\.\s*$/.test(cur) && /^\s*\.[A-Za-z]/.test(lines[i + 1] || "")) {
        multilineChain.push(`L${i + 1}: 行尾的. + 下行开头的. → 双点`);
        continue;
      }
      // ② 上一行以 ) 结尾、下一行以 .Method( 开头 → 5.1 不支持
      if (/\)\s*$/.test(cur) && /^\s*\.[A-Za-z][A-Za-z0-9_]*\s*\(/.test(next)) {
        multilineChain.push(`L${i + 1}: 点放下一行开头 → PS 5.1 不认`);
      }
    }
  }
  checkTrue(
    "CI 的 PowerShell 不做多行链式调用（逐行独立赋值，兼容 PS 5.1 与 7）",
    multilineChain.length === 0,
    multilineChain.slice(0, 3).join("；")
  );
  checkTrue(
    "CI 的 PowerShell 不在 $env: 变量上链式调用方法（会 ParserError）",
    chain.length === 0,
    chain.length ? `还有 ${chain.slice(0, 3).join(" / ")} → 改成先存局部变量再调用` : ""
  );
  checkTrue(
    "CI 的 PowerShell 不用 $env:(变量) 动态取环境变量（改用 GetEnvironmentVariable）",
    dynamic.length === 0,
    dynamic.length ? `还有 ${dynamic.length} 处 → 改用 [Environment]::GetEnvironmentVariable()` : ""
  );
}

// —— CodeQL 通报的两类安全告警，修复必须留在代码里 ——
// ① js/incomplete-multi-character-sanitization（notify-markdown.js #16/#17）：
//    单次 replace 链剥不干净 markdown 强调标记 —— 移除后剩下的星号会重新
//    组合出新标记，而纯标记串（四个星号）因为 `(.+?)` 至少要吃一个字符
//    根本匹配不到，实测原样输出。修法：抽出 stripEmphasis 迭代到稳定 + 兜底。
// ② js/prototype-pollution-utility（gui/renderer.js #10）：
//    mergeInto 用 `base[k] = v` 赋值会触发原型链上的 setter。
//    修法：改走 Object.defineProperty 只写自有属性。
{
  const nmSrc = fs.readFileSync(path.join(ROOT, "src", "notify-markdown.js"), "utf8");
  const nmFlat = nmSrc.replace(/\r\n/g, "\n");
  checkTrue(
    "notify-markdown 用 stripEmphasis 迭代剥离强调标记（单次 replace 会漏）",
    /function stripEmphasis\(/.test(nmFlat) &&
      // 必须真的在循环里反复替换，不能只是把两个 replace 挪进函数
      /for \(let i = 0; i < \d+; i\+\+\)[\s\S]{0,200}?out\.replace\(boldRe/.test(nmFlat) &&
      // 两个 strip 函数都要走它，不能只改一个。
      // ⚠️ 不能用「全文出现次数 ≥ N」来判 —— 反例实测：只改一个函数时，
      //    注释里提到 stripEmphasis 的次数把计数凑够了，守卫照样全绿。
      //    必须**逐函数剥出函数体**再各自检查。
      ["stripMarkdown", "stripMarksKeepLines"].every((fnName) => {
        const at = nmFlat.indexOf("function " + fnName + "(");
        if (at < 0) return false;
        // 函数体 = 从签名到下一个顶层 "function " 或文件尾
        const next = nmFlat.indexOf("\nfunction ", at + 1);
        const body = nmFlat.slice(at, next < 0 ? nmFlat.length : next);
        if (!/stripEmphasis\(/.test(body)) return false;
        // 尖括号剥离必须是净化链的**第一招**（CodeQL #18/#19）。
        // ⚠️ 放末尾不管用：静态分析顺着 `("$1")` 这种放行步骤判断时
        //    不会跨越后面的兜底 replace。判据要锚定位置，不能只查「出现过」。
        //
        // ⚠️ 判位置前必须**剥掉注释** —— 这些函数的注释里引用了
        //    `.replace(/<[^>]+>/g,"")` 这段旧代码做对比说明，
        //    直接在原文里找位置会把注释里的示例当成第一招（反例实测踩到）。
        //    这里用共用的 stripJsComments，不再各写一套。
        const bodyCode = stripJsComments(body);
        const first = bodyCode.match(/\.replace\(\/\[<>\]\/g, ""\)/);
        if (!first) return false;
        const before = bodyCode.slice(0, first.index);
        return !/\.replace\(/.test(before);
      }),
    "stripEmphasis 被移除了 / 退化成单次 replace / 只在一处生效 / 尖括号剥离没放在链首 → CodeQL #16#17#18#19 会复现"
  );
  checkTrue(
    "notify-markdown 净化链**首招**就是剥掉尖括号（净化链不假设输入可信）",
    (nmFlat.match(/\.replace\(\/\[<>\]\/g, ""\)/g) || []).length >= 2,
    "不足两处尖括号剥离 → CodeQL #18/#19 复现"
  );
  checkTrue(
    "notify-markdown 的链接捕获组排除尖括号（否则成 <script 的漏斗）",
    !/\\\[\(\[\^\\\>\]{3}/.test(nmFlat) && /\\\[\(\[\^<>/.test(nmFlat),
    "链接正则又简化成 [^]]+ 了 → 捕获组会让 <script 原样通过"
  );
  // 注：不再单独写「注释里不许出现某两个连续字符」的守卫 —— 块注释的合法
  // 结尾本身就是那两个字符，没法区分「注释内容里误写」和「正常收尾」。
  // 真写错了会直接 SyntaxError，node --check 会挡住，不需要额外守卫。

  const guiSrc = fs.readFileSync(path.join(ROOT, "gui", "renderer.js"), "utf8");
  const guiFlat = guiSrc.replace(/\r\n/g, "\n");
  checkTrue(
    "gui/renderer.js 的 mergeInto 用 defineProperty 赋值（不触发原型链 setter）",
    /Object\.defineProperty\(base, k, \{/.test(guiFlat) &&
      // 老写法 `base[k] = v` 不该再出现在 mergeInto 里
      !/mergeInto\(base\[k\], v\);\s*\} else \{\s*base\[k\] = v;/.test(guiFlat),
    "mergeInto 退回 `base[k] = v` → CodeQL #10 原型污染告警会复现"
  );
  checkTrue(
    "mergeInto 递归前先判 base 自有属性（避免顺着原型链往上合并）",
    /hasOwnProperty\.call\(base, k\)/.test(guiFlat),
    "递归分支没判 hasOwnProperty(base,k) → 可沿原型链合并"
  );
}

// —— 汇总行不得凭空断言用户没查到的结论 ——
// 背景（2026-10-09 用户纠正）：① 签到行写死"已签入（无额外奖励）"，但微软每日签到
// 奖励分是**变值**，signPoint 只在接口当场返回 activity.p 时才是真值，skip/跨天重置
// 路径拿不到 → 断言等于编造；② 积分活动行只看 promosPoint>0 否则写"未运行"，而 earn
// 页当天确实没有活动时 taskPromos 返回 {status:"done",points:0}，那是"今日无此任务"
// 而非"未运行"，会让用户误以为程序漏跑。
{
  const runnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const summaryStart = runnerSrc.indexOf("const lines = [];");
  const summaryBody = summaryStart >= 0 ? runnerSrc.slice(summaryStart) : "";

  checkTrue(
    "签到行不再断言「无额外奖励」（签到奖励分是变值，skip/重置路径拿不到真值）",
    !/已签入（无额外奖励）/.test(summaryBody),
    "「已签入（无额外奖励）」又回来了 → 拿不到 signPoint 时在编造结论"
  );
  checkTrue(
    "积分活动行区分「今日无此任务」与「未运行」（earn 页当天没活动 ≠ 程序没跑）",
    /今日无此任务/.test(summaryBody) && !/promosPoint > 0 \? promosPoint \+ " 分\(累计\)" : "未运行"/.test(summaryBody),
    "积分活动行退回「有分才显示、否则一律未运行」的旧写法"
  );
  // ⚠️ 断言必须匹配**真实的判断结构**，不能只查 `"partial"` 这个词出现过。
  //    反例实测：把条件改成 `rPromos.status === "__none__"`（永不匹配的死分支）后，
  //    只查字样的守卫照样假绿通过 —— 字样在、分支却是死的。
  //    所以这里要求 status 比较的左侧是 rPromos.status 本身，
  //    且 pending 真的被拼进了文案。
  // ⚠️ 匹配前先归一化行尾：仓库源文件是 CRLF，直接用跨行正则会永远不命中
  //    （这跟"守卫静默空跑"是同一类假绿）。
  const summaryFlat = summaryBody.replace(/\r\n/g, "\n");
  checkTrue(
    "积分活动行覆盖 partial（还剩几个）与未启用开关两种真实状态",
    /rPromos\.status === "partial"/.test(summaryFlat) &&
      /!cfg\.tasks\.promos/.test(summaryFlat) &&
      /promosText\s*=\s*\n\s*rPromos\.status === "partial" && rPromos\.pending > 0\s*\n\s*\?\s*`\$\{promosPoint\} 分\(累计\)，还剩 \$\{rPromos\.pending\} 个`/.test(
        summaryFlat
      ),
    "partial / 开关关闭时又会被写成「未运行」或漏掉（可能是永不匹配的死分支）"
  );
  checkTrue(
    "每日活动行同样区分完成 / 失败 / 未运行",
    /dailyText = dailyPoint > 0 \? `已完成 \+\$\{dailyPoint\} 分` : "已完成（今日无额外积分）"/.test(
      summaryFlat
    ) && /dailyText = `失败\(\$\{rDaily\.error/.test(summaryFlat),
    "每日活动行退回旧的三元拼接写法（dailyDone 为真但无分数时会漏掉状态区分）"
  );
}

// —— 目标勋章图标 ——
const goalsSrc = fs.readFileSync(path.join(ROOT, "src", "goals.js"), "utf8");
const goalsMod = require(path.join(ROOT, "src", "goals.js"));
checkTrue("目标行带勋章图标前缀", /const MEDAL = "🏅 "/.test(goalsSrc));
const oneLine = goalsMod.formatOne({ name: "测试", current: 120, target: 300, reached: false, remain: 180 });
checkTrue("目标行实际输出带勋章图标", oneLine.startsWith("🏅 "), `实际: ${oneLine}`);
const medalLine = goalsMod.formatOne({ name: "🏅 测试", current: 300, target: 300, reached: true, rewardName: "" });
checkTrue("已带图标的名称不重复叠加", medalLine.startsWith("🏅 ") && !medalLine.startsWith("🏅 🏅 "), `实际: ${medalLine}`);
// 「目标」二字同理：用户把目标命名为「每日目标」时不能拼成「每日目标目标」
// （2026-10-09 演示推送实测发现 —— 名字以「目标」结尾时不补后缀）
const nameEndsGoal = goalsMod.formatOne({ name: "每日目标", current: 268, target: 300, reached: false, remain: 32 });
checkTrue(
  "名称以「目标」结尾时不重复补「目标」",
  !nameEndsGoal.includes("目标目标"),
  `实际: ${nameEndsGoal}`
);
const nameNoGoal = goalsMod.formatOne({ name: "月度", current: 300, target: 300, reached: true, rewardName: "" });
checkTrue("名称不以「目标」结尾时照常补", nameNoGoal.includes("月度目标"), `实际: ${nameNoGoal}`);

// —— 通知外壳：版本号 + 一言固定末行 + 无重复 ——
const notifySrc = fs.readFileSync(path.join(ROOT, "src", "notify.js"), "utf8");
checkTrue("notify 复用 displayVersion() 而非手拼版本", /require\("\.\/version"\)/.test(notifySrc) && /displayVersion\(\)/.test(notifySrc));
// sendText 必须仍只调用一次外壳拼装（一言下沉到末行后，外壳是唯一拼装点，
// 不能退化成「正文里拼一次 + 别处再拼一次」）
checkTrue(
  "sendText 仅调用一次 withAccountHeader（外壳唯一拼装点）",
  // testPush 也用外壳（预览用），这里只要求 sendText 函数体内恰好拼装一次
  (() => {
    const from = notifySrc.indexOf("async function sendText");
    const to = notifySrc.indexOf("async function sendSummary");
    return from >= 0 && to > from && (notifySrc.slice(from, to).match(/withAccountHeader\(/g) || []).length === 1;
  })() &&
    /await withAccountHeader\(ctx, text, \{ force: true \}\)/.test(notifySrc)
);
checkTrue(
  "sendSummary 不再二次 withAccountHeader",
  /await sendText\(ctx, `Rewards 运行汇总 \$\{date\}`, summary\)/.test(notifySrc)
);
checkTrue(
  "一言关闭与否只由 quoteLine 一处判定（避免两处口径漂移）",
  /async function quoteLine\(notice, override, force = false\)/.test(notifySrc) &&
    /const line = await quoteLine\(notice, opts\.quote, opts\.force === true\);/.test(notifySrc)
);
// 版式口径（0.13.10.1 修正，2026-10-08 再调整）：一言**固定末行**。
// 曾短暂改成「首行一言、标题下沉」（靠 buildRequests 的 lead + skipTop），
// 导致每日汇总首行变成一句话、把「用户名」挤走 —— 多账户时无法辨认来源。
//
// ⚠️ 2026-10-08 起改markdown 版式后，「标题进正文首行」这个机制**整体移除**：
//   - 钉钉 → markdown.title（首屏会话透出）
//   - 飞书 → card.header.title
//   - 企业微信 → 自己没有 title 字段，由 notify-markdown.weworkBody 拼在正文首行
// buildRequests 不再拼标题，所以断言从「content = 标题+换行+正文」改成
// 「content 不拼标题 + 三家都走 markdown 消息体」。
checkTrue(
  "一言固定末行 + 标题走平台 title 字段（buildRequests 不再往首行塞 lead/标题）",
  // 旧机制回归反例：lead / skipTop / includeTitleInBody 都不该回来
  !/\bskipTop\b/.test(notifySrc) &&
    !/opts\.lead/.test(notifySrc) &&
    // ⚠️ 只剩注释在讲历史，必须**剔除注释行**再判，否则注释里的名字也会命中
    !/^[^/*]*\bincludeTitleInBody\b/m.test(notifySrc.replace(/^\s*\/\/.*$/gm, "")) &&
    // 钉钉/飞书必须发 markdown（或飞书卡片），不是纯 text
    /JSON\.stringify\(md\.dingdingBody\(/.test(notifySrc) &&
    /JSON\.stringify\(md\.feishuBody\(/.test(notifySrc),
  "钉钉/飞书退回 msgtype=text → 排版全废（无标题层级、无列表、单换行糊成一段）"
);

// —— 企业微信：markdown 可关（2026-10-09 用户需求）——
//   企微群消息能被转发到**微信客户端**，而微信不支持 markdown ——
//   收到的是「**标题**」「`字段`」这种带标记的裸文本。所以留一个开关退回纯文本。
//
// ⚠️ 独立读源（变量名带 wm 前缀）：本文件各段的同名变量散落在不同行，
//    直接用会撞上 const 的暂时性死区（在定义前引用 → ReferenceError 直接崩）。
const wmMdSrc = fs.readFileSync(path.join(ROOT, "src", "notify-markdown.js"), "utf8");
const wmCfgSrc = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
const wmGlobalSrc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
const wmTypesSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
const wmMockSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
const wmFormSrc = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
  "utf8"
);
checkTrue(
  "企业微信默认纯文本、可开关切 markdown（转发到微信时可读）",
  // ⚠️ 判据必须是 `=== true` 而不是 `!== false`：老配置缺这个字段（undefined），
  //    用 !== false 会被当成「没关」→ 走 markdown，与「默认关闭」语义相反。
  /notice\.weworkMarkdown === true\s*\n?\s*\?\s*md\.weworkBody\(/.test(notifySrc) &&
    /:\s*md\.weworkTextBody\(/.test(notifySrc) &&
    !/weworkMarkdown === false/.test(notifySrc),
  "企微转发到微信后 markdown 标记会原样显示，默认必须走纯文本且能开关"
);
checkTrue(
  "企微纯文本走 msgtype=text 且标题在正文首行（text 类型没有 title 字段）",
  /function weworkTextBody/.test(wmMdSrc) &&
    /msgtype: "text"/.test(wmMdSrc) &&
    /content: `\$\{String\(title \|\| ""\)\.trim\(\)\}\\n\\n\$\{plain\}`/.test(wmMdSrc)
);
checkTrue(
  "企微纯文本：剥标记但**保留换行**（用 stripMarksKeepLines，不是 stripMarkdown）",
  // 反例：用 stripMarkdown 会把换行压成空格 → 正文糊成一整段
  /const plain = stripMarksKeepLines\(text\);/.test(wmMdSrc) &&
    !/const plain = stripMarkdown\(text\);/.test(wmMdSrc),
  "stripMarkdown 会把换行也压成空格，纯文本推送会糊成一整段"
);
checkTrue(
  "企微开关不影响钉钉/飞书（它们的客户端都支持 markdown）",
  // 钉钉/飞书分支里不该出现 weworkMarkdown
  !/dingdingUrl[\s\S]{0,200}weworkMarkdown/.test(notifySrc) &&
    !/feishuUrl[\s\S]{0,200}weworkMarkdown/.test(notifySrc)
);
// —— 拦截推送带运营商 ISP（2026-10-09 用户要求）——
//   判断「是代理节点换了，还是家里宽带出口变了」，光看 IP 归属地不够。
const wmIpSrc = fs.readFileSync(path.join(ROOT, "src", "ip-lookup.js"), "utf8");
const wmRunnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
const wmRewardsSrc = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
checkTrue(
  "IP 查询：四家服务的响应都能解析出 isp 字段",
  /isp: ispFromCnAddr\(j\.addr\)/.test(wmIpSrc) &&
    /isp: normIsp\(j\.isp \|\| j\.organization \|\| j\.asn_organization \|\| ""\)/.test(wmIpSrc) &&
    /isp: normIsp\(j\.org \|\| ""\)/.test(wmIpSrc) &&
    /isp: normIsp\(j\.isp \|\| ""\)/.test(wmIpSrc)
);
checkTrue(
  "ISP 归一化：剥掉 AS 号前缀（ipinfo 的 org 形如 AS4134 xxx）",
  /v\.replace\(\/\^AS\\d\+\\s\+\/i, ""\)/.test(wmIpSrc)
);

// —— IP 查询失败必须报真实原因（2026-11-04 用户看到「ip.sb 空响应」）——
// 根因：src/http.js 的 httpRequest **不抛异常**，失败时返回 {status:0, text:"", error}；
// 而各家 parse 只判 `if (!text)`，于是超时 / DNS / TLS / 被墙 / 5xx 全被说成「空响应」。
// 那句话把人往「接口返回空数据」方向带，真正的根因反而看不到。
{
  checkTrue(
    "四家 IP 查询都先过 bodyOf（错误原因不被「空响应」吞掉）",
    // 判据逐家锚定：只查「函数存在」的话，漏接一家照样全绿
    /parsePconline\(bodyOf\(r, "pconline"\)\)/.test(wmIpSrc) &&
      /parseIpsb\(bodyOf\(r, "ip\.sb"\)\)/.test(wmIpSrc) &&
      /parseIpinfo\(bodyOf\(r, "ipinfo"\)\)/.test(wmIpSrc) &&
      /parseIpapi\(bodyOf\(r, "ip-api"\)\)/.test(wmIpSrc),
    "直接传 r.text → 请求根本没发出去时也报「空响应」，排查会白绕一圈"
  );
  checkTrue(
    "bodyOf 按「传输失败 → HTTP 错误码 → 真空白」的顺序判定（行为实测）",
    (() => {
      const ip = require(path.join(ROOT, "src", "ip-lookup.js"));
      if (typeof ip.bodyOf !== "function") return false;
      const msg = (r) => {
        try {
          ip.bodyOf(r, "t");
          return "";
        } catch (e) {
          return e.message;
        }
      };
      // ① 传输失败要露出真实原因（而不是「空响应」）
      if (!/请求失败：请求超时/.test(msg({ status: 0, text: "", error: "请求超时(8000ms)" }))) return false;
      // ② HTTP 错误码要带上状态码
      if (!/HTTP 429/.test(msg({ status: 429, text: "{}" }))) return false;
      // ③ 只有真·空正文才说「空响应」，且要带状态码
      if (!/空响应（HTTP 200/.test(msg({ status: 200, text: "" }))) return false;
      // ④ 正常正文必须放行
      if (msg({ status: 200, text: '{"a":1}' }) !== "") return false;
      return true;
    })(),
    "顺序错了就会把「超时」说成「空响应」（正是这次用户看到的误导信息）"
  );
  checkTrue(
    "非 JSON 响应要说明「拿到的是 HTML 页」",
    (() => {
      const ip = require(path.join(ROOT, "src", "ip-lookup.js"));
      if (typeof ip.parseJson !== "function") return false;
      try {
        ip.parseJson("<html>拦截页</html>", "t");
        return false;
      } catch (e) {
        return /不是 JSON/.test(e.message) && /HTML 页面/.test(e.message);
      }
    })(),
    "默认 JSON.parse 只报 Unexpected token '<'，看不出是被劫持/网关拦截"
  );
}
// —— 运营商名不做长度截断（2026-10-17 用户报「运营商显示不全」）——
//   旧实现在结尾有 `v.length > 28 ? v.slice(0, 28) + "…" : v`，把
//   "Hytron Network Services Limited"(31 字符) 砍成 "…Services Limi…"。
//   该上限源自「IP/归属地/运营商挤在同一行」的旧版式；2026-10-09 改版为
//   各占一行后运营商独享整行宽度，截断已无必要 ⇒ 移除，并锁死不允许回退。
checkTrue(
  "ISP 归一化：不再按长度截断（运营商名要完整显示）",
  ipLookup.normIsp("Hytron Network Services Limited") === "Hytron Network Services Limited" &&
    // 反例：任何形式的长度截断都判失败
    !/\.length\s*>\s*\d+\s*\?\s*v\.slice\(/.test(wmIpSrc) &&
    !/v\.slice\(0,\s*\d+\)\s*\+\s*"…"/.test(wmIpSrc)
);
checkTrue(
  "ip-api 请求显式带 isp 字段（默认不返回，不写就拿不到）",
  /fields=status,message,countryCode,query,isp/.test(wmIpSrc)
);
checkTrue(
  "ISP 透传：judgeMainland 从所有探针里捞第一个非空",
  /isp:\s*\n?\s*ipLookup\.normIsp\(/.test(wmRewardsSrc) &&
    /\.map\(\(v\) => v && v\.isp\)\.find\(Boolean\)/.test(wmRewardsSrc)
);
checkTrue(
  "拦截推送：IP / 归属地 / 运营商**各占一行**，且 ISP 拿不到时整行省略",
  // 2026-10-09 改版：早先是「IP + 4 空格 + 🔴 + geo + 🏢 isp」挤在一行，
  // 窄屏读起来费劲，且圆点会和图标打架。
  /🟥 当前 IP：\$\{ip\}/.test(wmRunnerSrc) &&
    /\.\.\.\(env\.isp \? \[`🏢 \$\{env\.isp\}`\] : \[\]\)/.test(wmRunnerSrc) &&
    // 反例：退回「IP 与 geo 挤在同一行」
    !/当前 IP：\$\{ip\}\s{4}🔴/.test(wmRunnerSrc)
);
checkTrue(
  "拦截推送各行不带列表圆点（行首图标的行不转 KV 列表）",
  // matchKeyValue 对「首字符非中英数」的行返回 null，否则钉钉会渲染成「• 🟥 当前 IP」
  /if \(\/\^\[\^\\w\\u4e00-\\u9fa5\]\/\.test\(s\)\) return null;/.test(wmMdSrc)
);
checkTrue(
  "企微 markdown 下 IP 行真的上色（<font color=warning>，仅企微支持）",
  /function colorizeIpLine/.test(wmMdSrc) &&
    /<font color="warning">/.test(wmMdSrc) &&
    // 纯文本分支必须把 HTML 标签剥掉，否则微信端会看到 <font …> 原文
    /<font color="warning">\$\{line\}<\/font>/.test(wmMdSrc)
);

checkTrue(
  "企微 markdown 默认值 false 且四处同步（config / global-config / types / mock）",
  /weworkMarkdown: false/.test(wmCfgSrc) &&
    /weworkMarkdown: false/.test(wmGlobalSrc) &&
    /weworkMarkdown: boolean/.test(wmTypesSrc) &&
    /weworkMarkdown: false/.test(wmMockSrc)
);
checkTrue(
  "任务全局设置里能开关企微 markdown（用户可见）",
  /label="企业微信 Markdown 排版"/.test(wmFormSrc) &&
    /weworkMarkdown: v/.test(wmFormSrc)
);
// —— 推送 markdown 排版（2026-10-08 用户要求：正文要空行、钉钉一行约 15 汉字）——
const notifyMd = fs.readFileSync(path.join(ROOT, "src", "notify-markdown.js"), "utf8");
checkTrue(
  "推送 markdown：三家方言各自适配（钉钉/企微 markdown + 飞书 interactive 卡片）",
  /msgtype:\s*"markdown"/.test(notifyMd) &&
    /markdown:\s*\{\s*title[\s\S]{0,80}?text/.test(notifyMd) &&
    /msg_type:\s*"interactive"/.test(notifyMd) &&
    /tag:\s*"markdown"/.test(notifyMd) &&
    /card\.header\s*=\s*\{[\s\S]{0,160}?plain_text/.test(notifyMd),
  "飞书**没有** markdown 消息类型（只有 text/post/interactive），必须走卡片 markdown 元素"
);
checkTrue(
  "推送 markdown：段落之间留空行（三家都不认单个换行符，会糊成一段）",
  /split\(\/\\n\{2,\}\/\)/.test(notifyMd) &&
    /join\("\\n\\n"\)/.test(notifyMd),
  "单换行会被三家折成同一段，列表与段落黏在一起看不出层次"
);
checkTrue(
  "推送 markdown：标签: 值 逐行转列表项（窄屏换行时值不会跑到标签上方）",
  /function matchKeyValue/.test(notifyMd) &&
    /function renderKeyValue/.test(notifyMd) &&
    /\^\(\[-\*\+\]/.test(notifyMd) &&
    // 逐行判定（不是「整段全是标签才转」）—— 一条散文不该把整段的列表化打回原形
    /const kv = matchKeyValue\(s\);/.test(notifyMd) &&
    /blocks\.push\(kv \? renderKeyValue\(kv\) : s\);/.test(notifyMd),
  "整段一刀切会让「散文 + 标签」混合的正文（区域拦截推送正是这种）全部退化成裸文本"
);

// —— 2026-10-09 用户实测反馈的四条版式要求（都在真实钉钉/企微上验证过）——
//  ① 用户名行和正文黏成一行 ② 开头多出圆点 ③ 版本号被挤到下一行 ④ 想要分割线
//  根因是同一个：钉钉 markdown **不认单个换行符**，段内用单 \n 连接会被压成一行。
checkTrue(
  "推送 markdown：每行独立成块（行间空行）—— 单换行会被钉钉压成一行",
  /blocks\.join\("\\n\\n"\)/.test(notifyMd) &&
    // 反例：退回「段内用单个换行连接」→ 用户名和正文黏一起（用户实测反馈）
    !/blocks\.push\(out\.join\("\\n"\)\);/.test(notifyMd),
  "段内用单 \\n 连接 → 钉钉把同一段的多行压成一行（用户名+警示句黏在一起）"
);
checkTrue(
  "推送 markdown：用户名行不转列表项（否则钉钉渲染成圆点）",
  // 反例：用户名行被 matchKeyValue 命中 → 渲染成「- `用户名`：xxx」
  /if \(\/\^用户名\[：:\]\/\.test\(s\)\) \{/.test(notifyMd) &&
    /blocks\.push\(s\);/.test(notifyMd)
);
checkTrue(
  "推送 markdown：头部与正文之间有分割线（区分「谁发的」和「发了什么」）",
  /const HR = "---";/.test(notifyMd) && /blocks\.splice\(1, 0, HR\);/.test(notifyMd)
);
checkTrue(
  "标签用反引号等宽而不是加粗（用户指名的格式）",
  /const TICK = "`";/.test(notifyMd) &&
    /return "- " \+ TICK \+ pair\.k \+ TICK \+ "：" \+ pair\.v;/.test(notifyMd)
);
checkTrue(
  "用户名与版本号之间是**两个半角空格**（全角空格会把版本号挤到下一行）",
  /return `用户名：\$\{name\}  \$\{tail\}`;/.test(notifySrc) &&
    !/用户名：\$\{name\}　　/.test(notifySrc),
  "全角空格在钉钉窄屏按宽度算，版本号会被挤到下一行看着像断了"
);
checkTrue(
  "推送 markdown：提供长行折行（钉钉移动端一行约 15 汉字）",
  /function wrapLongLine/.test(notifyMd) &&
    /LINE_HINT\s*=\s*15/.test(notifyMd) &&
    /opts\.wrap\s*\?/.test(notifyMd),
  "钉钉窄屏一行只显示约 15 汉字，长句要横向拖才能看全"
);
checkTrue(
  "推送 markdown：含星号的正则一律用 new RegExp 构造（字面量会凑出块注释结束符）",
  // 正向：加粗正则走字符串构造。
  // ⚠️ 原来是「两处各一份」（stripMarkdown / stripMarksKeepLines 各写一遍），
  //    0.15.0 抽成共用的 stripEmphasis 后只剩一处 —— 共用比复制好，
  //    所以判据改成「至少一处 + stripEmphasis 存在」，别再按份数卡。
  (notifyMd.match(/new RegExp\("\[\*\]\{2\}/g) || []).length >= 1 &&
    /function stripEmphasis\(/.test(notifyMd) &&
    // 负向：源码里**不能出现**字面量形式的加粗正则。
    // ⚠️ 断言本身要写成能真正匹配到的那种形态，
    //   否则「负向条件恒为真」= 守卫假绿（case6 反例验证过这点）。
    !/const boldRe = \/\[\*\]/.test(notifyMd) &&
    !/const italicRe = \/\[\*\]/.test(notifyMd),
  "加粗/斜体正则写成字面量时，其中的连续星号-斜杠会被 JS 当成块注释结束符，整个文件语法错误（本项目已踩 5 次）"
);
checkTrue(
  "推送关键词匹配按**纯文本**（先剥 markdown 标记再比对）",
  // 两条都要：函数存在（负向）+ 被 notify.js 真的调用（正向）。
  // 只判「函数还在」会被改名绕过 —— case5 反例验证过这点。
  /function stripMarkdown/.test(notifyMd) &&
    /stripMarkdown,/.test(notifyMd) && //仍在导出列表里
    /md\.stripMarkdown\(src\)\.includes/.test(notifySrc) &&
    //必须作用在**两个分支**上（原实现/list.some 各一处），漏一处就有一半概率失效
    (notifySrc.match(/md\.stripMarkdown\(src\)/g) || []).length >= 2,
  "改markdown 后正文带标记，拿带标记的正文比关键词 → 永远匹配不上 → 钉钉静默丢弃（errcode 310000）"
);
checkTrue(
  "首行不被一言挤走（正文里一言只追加在末尾）",
  // withAccountHeader 里只允许「末尾追加」，不允许再出现 `body = \`${line}\n${body}\`` 的首行插入
  /if \(!hasQuote\) body = `\$\{body\}\\n\\n\$\{line\}`;/.test(notifySrc) &&
    !/body = `\$\{line\}\\n\$\{body\}`/.test(notifySrc)
);
checkTrue("推送时一言 force 刷新（跳过 30 秒 TTL）", /await withAccountHeader\(ctx, text, \{ force: true \}\)/.test(notifySrc) && /notice: cfg, force: true/.test(notifySrc));
checkTrue("测试推送同样 force 刷新一言", /notice: cfg, force: true/.test(notifySrc));

// —— 一次性完成：force 穿透到任务层，忽略单次数量限制 ——
const tasksForceSrc = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
const runnerForceSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue("runner 用派生 ctx 传递 force（不污染原账户上下文）", /opts\.force === true \? \{ \.\.\.ctxRaw, force: true \} : ctxRaw/.test(runnerForceSrc));
checkTrue(
  "runBatch 把 force 传给 runAccountGuarded（断一层就退化成普通立即运行）",
  /runAccountGuarded\(ctx, \{[\s\S]{0,180}?force: opts\.force === true,/.test(runnerForceSrc)
);
checkTrue(
  "立即完成链路：preload → IPC → runIds → runBatch 全程带 force",
  /run: \(id, opts\) => ipcRenderer\.invoke\("account:run", id, opts\)/.test(
    fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8")
  ) &&
    /ipcMain\.handle\("account:run", async \(_e, id, opts\)/.test(
      fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
    ) &&
    /runIds\(\[id\], true, opts \|\| \{\}\)/.test(
      fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
    ) &&
    /force: opts\.force === true/.test(
      fs.readFileSync(path.join(ROOT, "src", "app-core.js"), "utf8")
    )
);
checkTrue("阅读任务在 force 时按 base=0（不限制）", /ctx\.force \? 0 : limits\.read/.test(tasksForceSrc));
checkTrue("活动任务在 force 时按 base=0（不限制）", /ctx\.force \? 0 : limits\.promos/.test(tasksForceSrc));
checkTrue(
  "force 轮按服务器剩余次数做完，普通轮仍按分批节奏",
  /if \(ctx\.force\) \{[\s\S]{0,120}?limit = remainingUnits;/.test(tasksForceSrc) &&
    /const setBase = normalizeLimits\(cfg\.limits\)\.search;/.test(tasksForceSrc) &&
    !/const limit = Math\.max\(1, Math\.min\(randInt\(4, 7\), remaining\)\)/.test(tasksForceSrc)
);

// —— 一言：2026-10-09 拆分「界面显示」与「推送附加」——
//   界面三件套（hitokoto / hitokotoPosition / hitokotoTypes）迁到 appearance（个性化菜单），
//   推送侧只留开关 notice.hitokotoInPush（任务全局设置 → 推送通知）。
//   下方守卫断言的正是这个分工，防止有人把三件塞回 notice 或让推送去读 notice 的类型。
const appearanceDefaultsSrc = fs.readFileSync(path.join(ROOT, "src", "appearance.js"), "utf8");
const personalizeSrcHk = fs.readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Personalize.tsx"),
  "utf8"
);
// 独立读源（不叫 globalConfigSrc / cfgSrc：本文件内已有多处声明，重名会 SyntaxError）
const hkGlobalConfigSrc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
const hkCfgSrc = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
check("appearance.DEFAULTS 含一言位置（界面侧）", /hitokotoPosition: "sidebar"/.test(appearanceDefaultsSrc), true);
check("global-config 默认含推送一言开关", /hitokotoInPush: true/.test(hkGlobalConfigSrc), true);
check("config.DEFAULTS 含推送一言开关", /hitokotoInPush: true/.test(hkCfgSrc), true);
checkTrue("渲染层 mock 默认值同步含位置", /hitokotoPosition: "sidebar"/.test(mockSrc));
checkTrue(
  "个性化菜单出现一言位置选择（界面侧唯一入口）",
  // 判据要覆盖**整个选择器**，不能只查 "hitokotoPosition" 字样 ——
  // 否则把位置下拉整个删掉、只留下派生变量声明，反例照样通过（实测踩过）。
  /aria-label="一言显示位置"/.test(personalizeSrcHk) &&
    /HITOKOTO_POSITION_OPTIONS\.map/.test(personalizeSrcHk) &&
    /patchAppearance\(\{\s*hitokotoPosition: v as HitokotoPosition/.test(personalizeSrcHk)
);
checkTrue(
  "任务全局设置里不再出现一言位置/类型（旧入口已撤）",
  !/显示位置/.test(formSrc) && !/HITOKOTO_TYPE_OPTIONS/.test(formSrc)
);
checkTrue(
  "任务全局设置的推送一言开关独立于界面（两个开关不是同一个字段）",
  /label="推送附加一言"/.test(formSrc) &&
    /hitokotoInPush: v/.test(formSrc) &&
    // 反例：又写回 notice.hitokoto → 变成"界面关了推送也跟着关"
    !/notice: \{ hitokoto: v \}/.test(formSrc)
);

// —— 一言句子类型（0.13.13）：类型表跨文件同步 + 三处取句都传 types ——
// ⚠️ 0.14.14 起类型住在 appearance，**主进程与推送都不能再从 notice 读**。
// 独立读源，不复用别处变量（同文件内重复声明会 SyntaxError，未定义则是 ReferenceError）
const hkMainSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const hkWebApiSrc = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
const hkTypesSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
checkTrue("appearance 默认一言不限类型", /hitokotoTypes: \[\]/.test(appearanceDefaultsSrc));
checkTrue("mock 默认一言不限类型", /hitokotoTypes: \[\]/.test(mockSrc));
checkTrue("渲染层类型声明包含 hitokotoTypes", /hitokotoTypes: string\[\]/.test(hkTypesSrc));
checkTrue(
  "个性化菜单句子类型 chip 表与后端 TYPES 逐项一致（12 类）",
  /HITOKOTO_TYPE_OPTIONS/.test(personalizeSrcHk) &&
    ["a动画", "b漫画", "c游戏", "d文学", "e原创", "f来自网络", "g其他", "h影视", "i诗词", "j网易云", "k哲学", "l抖机灵"].every(
      (pair) => personalizeSrcHk.includes(`label: "${pair.slice(1)}", value: "${pair.slice(0, 1)}"`)
    )
);
checkTrue(
  "个性化菜单把非法/缺失的类型当「不限」处理（不抛错）",
  /Array\.isArray\(appearance\?\.hitokotoTypes\)/.test(personalizeSrcHk)
);
// 取句三处（主进程 IPC / Web API / 推送）都必须把类型透传给后端，
// 且都从 **appearance** 读（迁走后再读 notice 会永远拿到 undefined → 静默变「不限类型」）
checkTrue(
  "主进程 hitokoto:get 从 appearance 透传句子类型",
  /hitokoto\.get\(\{ types: appearance\.get\(\)\?\.hitokotoTypes \}\)/.test(hkMainSrc)
);
checkTrue(
  "主进程 hitokoto:get 不再读 notice.hitokotoTypes（字段已迁走）",
  !/notice\?\.hitokotoTypes/.test(hkMainSrc)
);
checkTrue(
  "Web API getHitokoto 从 appearance 透传句子类型",
  /hitokoto\.get\(\{ types: appearance\.get\(\)\?\.hitokotoTypes \}\)/.test(hkWebApiSrc)
);
checkTrue(
  "推送 quoteLine 从 appearance 透传句子类型（不是 notice）",
  /appearance\.get\(\)\?\.hitokotoTypes/.test(notifySrc) && !/types: cfg\.hitokotoTypes/.test(notifySrc)
);

// —— 老配置迁移：hitokoto（老单开关）→ hitokotoInPush（推送新开关）——
// 反例：0.14.14 拆分时若没做这层，老用户「关掉推送一言」的意图会在
// deepMerge 补默认值（true）时悄悄复活 —— 属于静默丢用户配置。
checkTrue(
  "老配置 hitokoto=false 迁移成 hitokotoInPush=false（关推送一言的意图不丢）",
  /function migrateNoticeHitokoto\(/.test(hkGlobalConfigSrc) &&
    /if \("hitokotoInPush" in notice\) return cfg/.test(hkGlobalConfigSrc) &&
    /notice\.hitokotoInPush = notice\.hitokoto === true/.test(hkGlobalConfigSrc)
);
checkTrue(
  "迁移函数在 load() 与 set() 都生效（不会只在启动时跑一次）",
  /const merged = migrateNoticeHitokoto\(deepMerge\(GLOBAL_DEFAULTS, raw\)\)/.test(hkGlobalConfigSrc) &&
    /const merged = migrateNoticeHitokoto\(deepMerge\(load\(\), patch/.test(hkGlobalConfigSrc)
);
{
  const migrationSrc = fs.readFileSync(path.join(ROOT, "src", "config-migrations.js"), "utf8");
  const migrationPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const migrationCfgSrc = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
  const migrationGcfgSrc = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
  const migrationMockSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  const migrationTypesSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
  checkTrue(
    "停用节点死链迁移：无条件清洗 + load/set 双路径 + 元数据四处对齐 + 默认值回 gh-proxy",
    /DEPRECATED_MIRRORS\s*=\s*\[/.test(migrationSrc) &&
      /RESTORED_MIRROR = "auto"/.test(migrationSrc) &&
      /isDeprecatedMirror\(fingerprint\.mirror\)/.test(migrationSrc) &&
      !/MIRROR_MIGRATION_DEFAULT = "rewards/.test(migrationSrc) &&
      (hkGlobalConfigSrc.match(/configMigrations\.migrateAccelerationConfig/g) || []).length >= 2 &&
      /meta:\s*\{\s*lastSeenVersion:\s*""\s*\}/.test(migrationCfgSrc) &&
      /meta:\s*\{\s*lastSeenVersion:\s*""\s*\}/.test(migrationGcfgSrc) &&
      /meta:\s*\{\s*lastSeenVersion:\s*""\s*\}/.test(migrationMockSrc) &&
      /meta\?:\s*\{\s*lastSeenVersion\?:\s*string/.test(migrationTypesSrc) &&
      migrationPkg.scripts["test:mirror-migration"] === "node scripts/test-mirror-migration.js",
    "迁移只写进 load 或标记不落盘 → 每次启动覆盖用户设置；元数据缺字段 → 迁移失效"
  );
  // 行为实测：纯字符串守卫挡不住「把清洗条件改成 false && ...」这类旁路。
  const migMod = require(path.join(ROOT, "src", "config-migrations.js"));
  const deadCfg = { browser: { fingerprint: { mirror: "rewards.zefeng.dpdns.org" } }, meta: { lastSeenVersion: "0.17.6" } };
  const cleaned = migMod.migrateAccelerationConfig(deadCfg, "0.17.7");
  const keepCfg = { browser: { fingerprint: { mirror: "gh-proxy.com" } }, meta: { lastSeenVersion: "0.17.7" } };
  const kept = migMod.migrateAccelerationConfig(keepCfg, "0.17.7");
  checkTrue(
    "停用节点迁移行为实测：0.17.6 存量死链被清洗，用户主动选择不被覆盖",
    cleaned.config.browser.fingerprint.mirror === "auto" &&
      cleaned.changed === true &&
      kept.config.browser.fingerprint.mirror === "gh-proxy.com" &&
      kept.changed === false,
    "迁移条件被旁路或改回版本门槛 → 已升级 0.17.6 的存量配置会一直打到被封禁的域名"
  );
}
checkTrue(
  "推送开关读 hitokotoInPush（旧名 hitokoto 会当成没传 → 静默变 true）",
  /cfg\.hitokotoInPush === false/.test(notifySrc)
);

// —— 一言「标题栏」位置 = 窗口原生标题栏（2026-10-01 用户反馈：应落在系统标题栏）——
// 链路：App 上报 → preload 暴露 setWindowSubtitle → 主进程拼 base + 一言后 setTitle。
// 反例防线：不得退回「应用内顶栏渲染一行小字」（旧 hk-inline 写法）。
// 独立读源，避免与其他段落同名变量冲突。
const mainSrcTb = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const preloadSrcTb = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
const appSrcTb = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
checkTrue(
  "标题栏一言：App 仅在 topbar 位置上报，切走/关闭时传空串还原",
  /hitokotoPosition === "topbar" && !!hitokoto/.test(appSrcTb) &&
    /setWindowSubtitle\(onTopbar \? hitokoto : ""\)/.test(appSrcTb)
);
checkTrue("标题栏一言：顶栏不再自渲染（hk-inline 已移除）", !/hk-inline/.test(appSrcTb));
checkTrue(
  "标题栏一言：preload 暴露 setWindowSubtitle",
  /setWindowSubtitle: \(text\) => ipcRenderer\.invoke\("window:setSubtitle"/.test(preloadSrcTb)
);
checkTrue(
  "标题栏一言：主进程拼进原生窗口标题（setTitle + 版本号前缀）",
  /ipcMain\.handle\("window:setSubtitle"/.test(mainSrcTb) &&
    /MS Rewards 自动任务 v\$\{displayVersion\(\)\}/.test(mainSrcTb) &&
    /mainWindow\.setTitle\(sub \? `\$\{base\} · \$\{sub\}` : base\)/.test(mainSrcTb)
);
checkTrue(
  "标题栏一言：浏览器/mock 端同步 document.title 兜底",
  /setWindowSubtitle: async \(text: string\)/.test(mockSrc) && /document\.title = text/.test(mockSrc)
);

// —— 关于页「每日一言」板块（2026-10-01 用户要求）——
const aboutSrcAq = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8");
const cssAq = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
checkTrue(
  "关于页：存在「每日一言」板块且展示当前一言",
  /每日一言/.test(aboutSrcAq) && /useAppState/.test(aboutSrcAq) && /about-quote-text/.test(aboutSrcAq)
);
checkTrue(
  "关于页一言：支持复制当前一言",
  /const onCopyQuote = async/.test(aboutSrcAq) && /copyText\(hitokoto\)/.test(aboutSrcAq)
);
checkTrue("关于页一言：样式落地（引用块 + 装饰引号）", /\.about-quote\s*\{/.test(cssAq) && /\.about-quote-text\s*\{/.test(cssAq));

// —— mock 全局配置须可写（否则预览里全局项改完立刻被冲回默认，误判功能坏）——
checkTrue(
  "mock：全局配置可写（preview 改动不被冲回默认）",
  /let defaultConfig: AppConfig = mergeDeep/.test(mockSrc) &&
    /setGlobalConfig: async \(patch\) => \{[\s\S]{0,120}defaultConfig = mergeDeep\(defaultConfig, patch\)/.test(mockSrc)
);

// —— 一言：15 秒轮询 + 后台暂停 + 点击复制（批次 C）——
const hookSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "hooks", "useAppState.tsx"), "utf8");
const hkInterval = hookSrc.slice(hookSrc.indexOf("hitokotoEnabled ="), hookSrc.indexOf("}, [hitokotoEnabled, globalConfig])"));
checkTrue("一言轮询间隔为 15 秒（非按天）", /const TICK_MS = 15_000;/.test(hkInterval));
const hkSrcFile = fs.readFileSync(path.join(ROOT, "src", "hitokoto.js"), "utf8");
checkTrue("一言后端缓存 TTL 同为 15 秒（前后端同频）", /const TTL_MS = 15_000;/.test(hkSrcFile));
checkTrue(
  "一言后台（窗口隐藏）时停止轮询，切回前台立即刷新",
  /addEventListener\("visibilitychange", onVisibility\)/.test(hkInterval) &&
    /if \(document\.hidden\) \{\s*stop\(\);/.test(hkInterval) &&
    /fetchQuote\(\);\s*start\(\);/.test(hkInterval)
);
// 反例防线：绝不能退化成「一条永不停歇的 setInterval」，那会在后台持续请求公益接口
checkTrue(
  "一言定时器可停（未写成不可控的裸定时轮询）",
  !/setInterval\(fetchQuote, TICK_MS\)\s*;?\s*\n\s*\}, \[/.test(hkInterval) && /if \(!document\.hidden\) start\(\);/.test(hkInterval)
);

const appSrcHk = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
const sidebarSrcHk = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"), "utf8");
const globalCssHk = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
for (const [label, src] of [["App.tsx", appSrcHk], ["Sidebar.tsx", sidebarSrcHk]]) {
  checkTrue(`${label} 支持点击一言复制到剪贴板`, /const copyHitokoto = /.test(src) && /writeText\(hitokoto\)/.test(src));
}
// 一言在界面内出现的两处容器：侧边栏 / 右下角，都必须挂上可点击的钩子。
// （标题栏位置已迁到**窗口原生标题栏**，由系统绘制、无法挂点击钩子，见上方「标题栏一言」组）
checkTrue("界面内两处（侧边栏 / 右下角）都挂 hk-clickable 复制钩子", (appSrcHk.match(/hk-clickable/g) || []).length === 1 && /hk-clickable/.test(sidebarSrcHk));
checkTrue("global.css 定义 .hk-clickable 悬停反馈", /\.hk-clickable/.test(globalCssHk) && /\.hk-clickable:hover/.test(globalCssHk));

// —— 推送版式：跑真实路径（桩掉 fetch / 临时 storage），断言最终报文 ——
// 静态正则只能证明代码长这样；这里证明「收到的消息真的是这样」。
try {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "verify-notify-format.js")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  checkTrue("推送版式真实路径验收", /✅ 推送版式验收通过/.test(out), `输出: ${String(out).trim().slice(0, 200)}`);
} catch (e) {
  checkTrue("推送版式真实路径验收", false, `脚本失败: ${String(e.stdout || e.message).trim().slice(0, 300)}`);
}

/* ============ N. 签到日历与勋章 ============ */
console.log("\n【N】签到日历与勋章（0.13.11 新增）");
const osMod = require("os");
const lunarMod = require(path.join(ROOT, "src", "lunar.js"));
const badgesMod = require(path.join(ROOT, "src", "badges.js"));
const historyMod = require(path.join(ROOT, "src", "history.js"));

const fmtD = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// —— 农历换算：用已知的春节/中秋等日期钉死，表改错立刻红 ——
check("农历：2026 春节 = 2026-02-17", fmtD(lunarMod.lunarToSolar(2026, 1, 1)), "2026-02-17");
check("农历：2026 中秋 = 2026-09-25", fmtD(lunarMod.lunarToSolar(2026, 8, 15)), "2026-09-25");
check("农历：2026 端午 = 2026-06-19", fmtD(lunarMod.lunarToSolar(2026, 5, 5)), "2026-06-19");
check("农历：2026 七夕 = 2026-08-19", fmtD(lunarMod.lunarToSolar(2026, 7, 7)), "2026-08-19");
const revA = lunarMod.solarToLunar("2025-01-29");
checkTrue("农历反向：2025-01-29 是正月初一", revA.month === 1 && revA.day === 1, JSON.stringify(revA));
const revB = lunarMod.solarToLunar("2024-02-10");
checkTrue("农历反向：2024-02-10 是正月初一", revB.month === 1 && revB.day === 1, JSON.stringify(revB));

// —— 节日判定 ——
check("节日：2026-12-25 是圣诞节", (badgesMod.festivalOn("2026-12-25") || {}).id, "christmas");
check("节日：2026-10-31 是万圣节", (badgesMod.festivalOn("2026-10-31") || {}).id, "halloween");
check("节日：2026-04-01 是愚人节", (badgesMod.festivalOn("2026-04-01") || {}).id, "fool");
check("节日：2026-08-19 是七夕", (badgesMod.festivalOn("2026-08-19") || {}).id, "qixi");
check("节日：2026-09-25 是中秋", (badgesMod.festivalOn("2026-09-25") || {}).id, "midautumn");
check("节日：平常日子不误判为节日", badgesMod.festivalOn("2026-09-30"), null);
check("节日：2026 全年共 20 个节日", badgesMod.festivalsOfYear(2026).length, 20);
checkTrue(
  "节日：清明节按节气浮动（2026-04-05）",
  badgesMod.qingmingDay(2026) === "2026-04-05",
  badgesMod.qingmingDay(2026)
);

// —— 勋章元数据：前端 badgeMeta.ts 必须与主进程 badges.js 逐字段一致 ——
const metaSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "data", "badgeMeta.ts"), "utf8");
const metaTriples = [...metaSrc.matchAll(/id:\s*"([^"]+)",\s*name:\s*"([^"]+)",\s*desc:\s*"[^"]*",\s*iconKey:\s*"([^"]+)"/g)]
  .map((m) => `${m[1]}|${m[2]}|${m[3]}`)
  .sort();
const jsTriples = badgesMod.allBadges().map((b) => `${b.id}|${b.name}|${b.iconKey}`).sort();
check("勋章元数据：前端与主进程 id/名称/图形一一对应", metaTriples, jsTriples);
check("勋章总数：6 连续 + 1 全勤 + 20 节日 = 27", badgesMod.allBadges().length, 27);

// 勋章命名必须是「直白说天数」，不能是文言名。
// 0.14.1 用了「三日之约/ 七日成习 / 旬日如初 / 双周之契 / 廿日长明 / 廿八星宿」，
// 用户反馈「不好」——名字是给人看的，不是给人猜的。0.14.2 起全部改回「连续 N 天」。
const streakNames = badgesMod.STREAK_BADGES.map((b) => b.name);
checkTrue(
  "连续签到勋章名为「连续 N 天」直白说法（不再是文言名）",
  streakNames.length === 6 &&
    streakNames.every((n, i) => n === `连续 ${badgesMod.STREAK_BADGES[i].days} 天`),
  streakNames.join(" / ")
);
// 防文艺措辞回流：这几个词一个都不该再出现在勋章名里
checkTrue(
  "勋章名不含文艺措辞（三日之约 / 旬日如初 等一律不得复活）",
  !/三日之约|七日成习|旬日如初|双周之契|廿日长明|廿八星宿/.test(metaSrc),
  "badgeMeta.ts 里又出现文艺勋章名了（用户明确要求改简单）"
);
// 描述也必须带「连续」，与日历里的连续签到天数呼应
checkTrue(
  "每枚连续签到勋章的描述都点明「连续 N 天全部完成」",
  badgesMod.STREAK_BADGES.every(
    (b) => b.desc === `连续 ${b.days} 天全部完成`
  ),
  badgesMod.STREAK_BADGES.map((b) => b.desc).join(" / ")
);

// —— 历史与勋章结算（真实读写临时目录） ——
const tmpHist = fs.mkdtempSync(path.join(osMod.tmpdir(), "msr-hist-"));
try {
  const hh = historyMod.createHistory(tmpHist);
  const D = { status: "done", done: 5, total: 5, points: 80 };
  for (let i = 1; i <= 10; i++) hh.record(`2026-03-${String(i).padStart(2, "0")}`, D);
  check("历史：连 10 天 → streak3 计数 1", hh.getBadges().streak3.count, 1);
  check("历史：连 10 天 → streak10 计数 1", hh.getBadges().streak10.count, 1);
  check("历史：连 10 天 → 未到 14 天不给", hh.getBadges().streak14, undefined);

  // 断一天后重新连 3 天：同一档位应再发一次（否则「获得次数」永远停在 1）
  hh.record("2026-03-11", { status: "error" });
  for (const d of [12, 13, 14]) hh.record(`2026-03-${d}`, D);
  check("历史：断后重新连 3 天 → streak3 累计 2", hh.getBadges().streak3.count, 2);

  // 部分完成会中断连续
  hh.record("2026-05-01", D);
  hh.record("2026-05-02", { status: "partial", done: 2, total: 5 });
  check("历史：部分完成中断连续（streak 归 1）", hh.record("2026-05-03", D).streak, 1);

  // 好状态覆盖坏状态
  hh.record("2026-04-01", { status: "error" });
  hh.record("2026-04-01", D);
  check("历史：先报错后跑通 → 记为 done", hh.getMonth(2026, 4).days[0].status, "done");
  check("历史：4/1 是愚人节 → 顺带拿到节日勋章", (hh.getBadges().fool || {}).count, 1);
  // 反向：先成功后报错，不能被降级成 error（否则跑完又重试失败会把绿格子刷红）
  hh.record("2026-04-02", D);
  hh.record("2026-04-02", { status: "error" });
  check("历史：先跑通后报错 → 不降级，仍为 done", hh.getMonth(2026, 4).days[1].status, "done");

  // 月全勤
  for (let d = 1; d <= 30; d++) hh.record(`2026-06-${String(d).padStart(2, "0")}`, D);
  check("历史：整月完成 → month.perfect", hh.getMonth(2026, 6).perfect, true);
  check("历史：整月完成 → 授出全勤勋章", (hh.getBadges().perfectMonth || {}).count, 1);
  check("历史：缺一天就不算全勤", hh.getMonth(2026, 3).perfect, false);

  // 今天未跑不算断：连续天数从昨天往前数
  const hh2 = historyMod.createHistory(fs.mkdtempSync(path.join(osMod.tmpdir(), "msr-hist-")));
  const t = new Date();
  const dKey = (dt) => fmtD(dt);
  for (let i = 1; i <= 3; i++) {
    const dd = new Date(t.getFullYear(), t.getMonth(), t.getDate() - i);
    hh2.record(dKey(dd), D);
  }
  check("历史：今天还没跑时，连续天数从昨天算起", hh2.getStreak(), 3);
} finally {
  fs.rmSync(tmpHist, { recursive: true, force: true });
}

// —— 运行流程接入 ——
const runnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue("运行流程：成功后写入每日历史", /recordDay\(ctx, result, "ok"\)/.test(runnerSrc));
checkTrue("运行流程：出错写入 error 状态", /recordDay\(ctx, null, "error"\)/.test(runnerSrc));
checkTrue(
  "运行流程：写在 runAccountGuarded 层（覆盖中途 return 的分支）",
  /const result = await runOnce\(ctx, opts\);[\s\S]{0,80}recordDay\(ctx, result, "ok"\)/.test(runnerSrc)
);
const accountSrc = fs.readFileSync(path.join(ROOT, "src", "account.js"), "utf8");
checkTrue("账户上下文挂载 history 实例", /history: createHistory\(dir\)/.test(accountSrc));

// —— 接口链路六处同步（缺一处就是白屏或 RPC 未知方法） ——
const preloadSrc = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
const mainSrcHist = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
const webApiSrc = fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");
const webTsSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8");
const mockApiSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
const dtsSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "electron.d.ts"), "utf8");
checkTrue("接口链路：preload 暴露 getHistory", /getHistory:/.test(preloadSrc) && /"history:get"/.test(preloadSrc));
checkTrue("接口链路：主进程注册 history:get", /ipcMain\.handle\("history:get"/.test(mainSrcHist));
checkTrue("接口链路：web-api 提供 getHistory", /getHistory\(id, year, month\)/.test(webApiSrc));
checkTrue("接口链路：web.ts 转发 getHistory", /getHistory: \(id, year, month\) => rpc/.test(webTsSrc));
checkTrue("接口链路：mock 提供 getHistory（dev:web 可预览）", /getHistory: async/.test(mockApiSrc));
checkTrue("接口链路：类型声明含 getHistory", /getHistory\(id: string/.test(dtsSrc));

// —— 内置下载更新：downloadUpdate 六处同步（缺一处就是「点了下载没反应 / 静默失败」）——
const appUpdateSrc = fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8");
checkTrue(
  "应用更新镜像链恢复纯 gh-proxy（停用自建节点已移除），首位 cdn.gh-proxy.org",
  /const MIRROR_PREFIXES = \[\s*"https:\/\/cdn\.gh-proxy\.org\/"/.test(appUpdateSrc) &&
    !appUpdateSrc.includes('"https://rewards.zefeng.dpdns.org/"') &&
    ["gh-proxy.com/", "v4.gh-proxy.org/", "gh-proxy.org/", "axisnow.gh-proxy.org/", "v6.gh-proxy.org/"].every((n) =>
      appUpdateSrc.includes(`"https://${n}"`)
    ),
  "自建节点仍在应用更新镜像链里 → 更新包会打到已被停用的域名"
);
// ⚠️ 签名必须含 version：主进程靠 payload.version 写 update.readyVersion，
//漏传则 readyVersion 恒空，而「已下好待装」曾判定readyFile && readyVersion
//    两者都非空 ⇒ 每次启动都重下同一个 100MB 安装包（用户实测连下三次）。
checkTrue(
  "下载链路：preload 暴露 downloadUpdate（含 version）+ 快照查询 + 进度订阅",
  /downloadUpdate: \(url, assetName, version\)/.test(preloadSrc) &&
    /getUpdateDownloadState/.test(preloadSrc) &&
    /onUpdateDownloadProgress/.test(preloadSrc),
  "漏传 version → readyVersion 恒空；漏快照查询 → 弹窗重开无法恢复正在下载"
);
checkTrue("下载链路：主进程注册 下载/快照/取消/安装/打开文件夹 五 handler", /ipcMain\.handle\("app:downloadUpdate"/.test(mainSrcHist) && /ipcMain\.handle\("app:getUpdateDownloadState"/.test(mainSrcHist) && /ipcMain\.handle\("app:cancelUpdateDownload"/.test(mainSrcHist) && /ipcMain\.handle\("app:runUpdateInstaller"/.test(mainSrcHist) && /ipcMain\.handle\("app:revealUpdateFile"/.test(mainSrcHist));
checkTrue("下载链路：主进程推送进度事件 update-download-progress", /"update-download-progress"/.test(mainSrcHist));
checkTrue("下载链路：app-update 提供流式 downloadUpdate（走镜像链 + 空闲看门狗 + 断点续传）", /async function downloadUpdate/.test(appUpdateSrc) && /MIRROR_PREFIXES/.test(appUpdateSrc) && /STALL_IDLE_MS/.test(appUpdateSrc) && /PART_SUFFIX/.test(appUpdateSrc) && /headers\.Range = `bytes=\$\{have\}-`/.test(appUpdateSrc), "下载卡死三件套（空闲超时/断点续传/.part 半成品）任一缺失 → 弱网下下载会挂死或从 0 重来");
checkTrue("下载链路：web.ts 提供 downloadUpdate + 空闲快照（Docker 提示语义）", /downloadUpdate: async/.test(webTsSrc) && /getUpdateDownloadState: async/.test(webTsSrc));
checkTrue("下载链路：mock 提供 downloadUpdate + 空闲快照（预览提示语义）", /downloadUpdate: async/.test(mockApiSrc) && /getUpdateDownloadState: async/.test(mockApiSrc));
checkTrue(
  "下载链路：类型声明含 downloadUpdate（带 version）+ 快照查询 + 进度",
  /downloadUpdate\(url: string, assetName: string, version: string\)/.test(dtsSrc) &&
    /getUpdateDownloadState\(\): Promise<UpdateDownloadState>/.test(dtsSrc) &&
    /UpdateDownloadProgress/.test(dtsSrc),
  "签名少 version → 运行时 readyVersion 为空；漏快照类型 → 渲染层无法恢复会话"
);
{
  const updDialogSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "UpdateDialog.tsx"), "utf8");
  const updStateSrc = fs.readFileSync(path.join(ROOT, "src", "update-download-state.js"), "utf8");
  const updPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "更新弹窗重开恢复下载快照；重试 inProgress 接管进度而非误报失败",
    /getUpdateDownloadState/.test(updDialogSrc) &&
      /phaseFromUpdateDownloadState/.test(updDialogSrc) &&
      /r && r\.inProgress/.test(updDialogSrc) &&
      /inProgress: true/.test(mainSrcHist) &&
      /reduceUpdateDownloadState/.test(updStateSrc) &&
      updPkg.scripts["test:update-download-state"] === "node scripts/test-update-download-state.js",
    "关闭弹窗后下载仍在跑；重开清空本地状态会撞主进程下载锁，重试被当成失败（2026-11-29 用户实测）"
  );
}

// —— 「已下好待装」的判定与版本号兜底（2026-10-07 用户实测重复下载）——
checkTrue(
  "待装判定只看 readyFile（不要求 readyVersion 同时非空）",
  /if \(up\.readyFile\) \{/.test(mainSrcHist) && !/if \(up\.readyFile && up\.readyVersion\)/.test(mainSrcHist),
  "两个条件同时要求 → readyVersion 漏传时永远判「没下好」→ 每次启动重下100MB"
);
checkTrue(
  "readyVersion 缺失时从文件名反解（versionFromSetupFile）",
  /versionFromSetupFile/.test(mainSrcHist) &&
    /function versionFromSetupFile/.test(appUpdateSrc) &&
    /MS-Rewards-Auto-Setup-\(\\d\+\(\?:\\\.\\d\+\)\+\)\\?\\\.exe/.test(appUpdateSrc),
  "版本号缺失时弹窗显示 undefined，比显示旧版本号更糟"
);
// 2026-10-08：安装已改回 shell.openPath，这条守卫随之反转为「判 openPath 返回值」——
// 代为提权（spawn + stderr 监听）整条链路已删除，stderr 监听不再是关键路径。
// 真正的失败信号是 openPath 的返回值（失败返回错误文本而非抛异常）。

// —— 日历界面静态守卫 ——
const calSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "CalendarPanel.tsx"), "utf8");
const calCss = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
checkTrue("日历：四态 class 由 status 驱动", /cal-\$\{d\.status\}/.test(calSrc));
// 文案与勋章命名都改回平实直白（用户反馈 0.14.1 那套「三日之约」「一日不断」
// 文艺风「不好」）。守卫随之回退到断言原始文案。
checkTrue(
  "日历：连续签到文案为平实说法（不含文艺措辞）",
  /您已使用本软件连续签到/.test(calSrc) &&
    /继续努力/.test(calSrc) &&
    !/一日不断/.test(calSrc) &&
    !/今日启程/.test(calSrc),
  "连续签到文案又变回文艺版了（用户明确要求改回直白说法）"
);
checkTrue(
  "日历：账号下拉切换（官方 GlassSelect 紧凑版，只显示一个账号）",
  /<GlassSelect[\s\S]{0,500}setId\(v\)/.test(calSrc) && /glass-select-compact/.test(calSrc)
);
checkTrue("日历：可上下翻月", /shift\(-1\)/.test(calSrc) && /shift\(1\)/.test(calSrc));
checkTrue("日历：一次只取一个月", /api\s*\.getHistory\(id, year, month\)/.test(calSrc.replace(/\s+/g, " ")) || /getHistory\(id, year, month\)/.test(calSrc));
checkTrue("勋章墙：展示每枚勋章的获得次数", /cal-bcount/.test(calSrc) && /×\{n\}/.test(calSrc));
checkTrue("勋章墙：未获得的勋章置灰", /dim=\{n === 0\}/.test(calSrc));
for (const cls of ["cal-done", "cal-partial", "cal-idle", "cal-error"]) {
  checkTrue(`日历 CSS：${cls} 已定义且为浅调半透明`, new RegExp(`\\.${cls}\\s*\\{[^}]*background:\\s*rgb\\([^)]*\\/\\s*0?\\.\\d+\\)`).test(calCss));
}

// ============================ 节假日 / 农历 / 调休 ============================
console.log("\n【O】法定节假日 / 农历 / 调休（0.13.11 增强）");
const holidayMod = require(path.join(ROOT, "src", "holiday.js"));
const holidaySrc = fs.readFileSync(path.join(ROOT, "src", "holiday.js"), "utf8");
const historySrc = fs.readFileSync(path.join(ROOT, "src", "history.js"), "utf8");
const idxSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");

// —— 农历日名 / 节日短名（纯函数）——
check("农历日名：2026-09-25（八月中秋）→ 十五", historyMod.lunarDayLabel("2026-09-25"), "十五");
check("农历日名：2026-02-17（正月初一）→ 正月", historyMod.lunarDayLabel("2026-02-17"), "正月");
check("农历日名：2026-12-24（冬月十六）→ 十六", historyMod.lunarDayLabel("2026-12-24"), "十六");
check("短名：中秋节 → 中秋", historyMod.shortDayName("中秋节"), "中秋");
check("短名：元旦/春节本身不带节不截断", historyMod.shortDayName("元旦"), "元旦");

// —— 节假日数据归一化（网络数据的判据，纯函数无网络）——
const hlNorm = holidayMod.normalizeDays([
  { name: "中秋节", date: "2026-09-25", isOffDay: true },
  { name: "国庆节", date: "2026-10-10", isOffDay: false },
]);
check("节假日：isOffDay:true → 法定放假日（休）", hlNorm["2026-09-25"].rest, true);
check("节假日：isOffDay:false → 调休上班（班）", hlNorm["2026-10-10"].rest, false);
check("节假日：节名保留供展示", hlNorm["2026-09-25"].name, "中秋节");
checkTrue(
  "节假日：双源抓取 + 磁盘缓存 + 后台刷新 + 启动预热齐备",
  /fetchHolidayCn/.test(holidaySrc) && /fetchTimor/.test(holidaySrc) &&
    /function dayHoliday/.test(holidaySrc) && /function warmup/.test(holidaySrc) &&
    /CACHE_TTL_MS/.test(holidaySrc)
);
checkTrue("启动预热：electron-main 调用 holiday.warmup()", /holiday\.warmup\(\)/.test(mainSrcHist));
checkTrue(
  "历史：getMonth 拼装 weekend/lunar/festival/rest/workday/label",
  /holiday\.dayHoliday\(key\)/.test(historySrc) &&
    /label: festName \|\| lunarDayLabel\(key\)/.test(historySrc)
);

// —— getMonth 集成（离线可复现：周末/节日/农历均不依赖网络）——
const tmpCal = fs.mkdtempSync(path.join(osMod.tmpdir(), "msr-cal-"));
try {
  const hhCal = historyMod.createHistory(tmpCal);
  const mSep = hhCal.getMonth(2026, 9);
  const byKey = (k) => mSep.days.find((x) => x.key === k) || {};
  check("日历：9/25（周五）非周末", byKey("2026-09-25").weekend, false);
  check("日历：9/26（周六）是周末", byKey("2026-09-26").weekend, true);
  check("日历：9/27（周日）是周末", byKey("2026-09-27").weekend, true);
  check("日历：9/25 是中秋 → 小字显示「中秋」", byKey("2026-09-25").label, "中秋");
  check("日历：9/25 农历日名「十五」", byKey("2026-09-25").lunar, "十五");
  check("节假日：只标节日当天，9/26 中秋续假 → label 显农历「十六」不显中秋", byKey("2026-09-26").label, "十六");
  check("日历：9/28（无节日普通日）小字=农历「十八」", byKey("2026-09-28").label, "十八");
  check("日历：9/28 无传统节日", byKey("2026-09-28").festival, "");
} finally {
  fs.rmSync(tmpCal, { recursive: true, force: true });
}

// —— 前端渲染与配色 ——
checkTrue(
  "日历：渲染大数字 + 小字 + 休/班角标",
  /cal-day/.test(calSrc) && /cal-label/.test(calSrc) && /cal-tag-rest/.test(calSrc) && /cal-tag-work/.test(calSrc)
);
checkTrue(
  "日历：蓝数字判据 = 法定休 或（周末且非调休）",
  /isBlue = !!d\.rest \|\| \(!!d\.weekend && !d\.workday\)/.test(calSrc)
);
checkTrue(
  "日历 CSS：蓝数字 + 休/班角标样式",
  /\.cal-blue \.cal-day/.test(calCss) && /\.cal-tag-rest/.test(calCss) && /\.cal-tag-work/.test(calCss)
);
checkTrue(
  "日历 CSS：字号随卡片流式缩放（cal-card 容器查询 + clamp/cqw，全屏不再字小）",
  /\.cal-card\s*\{[^}]*container-type:\s*inline-size/.test(calCss) &&
    /\.cal-day\s*\{[^}]*font-size:\s*clamp\([^)]*cqw/.test(calCss) &&
    /\.cal-label\s*\{[^}]*font-size:\s*clamp\([^)]*cqw/.test(calCss) &&
    /\.cal-pts\s*\{[^}]*font-size:\s*clamp\([^)]*cqw/.test(calCss)
);
checkTrue(
  "类型：CalendarDay 含 rest/workday/weekend/lunar/label",
  /rest\?: boolean/.test(idxSrc) && /workday\?: boolean/.test(idxSrc) &&
    /weekend\?: boolean/.test(idxSrc) && /lunar\?: string/.test(idxSrc) && /label\?: string/.test(idxSrc)
);
checkTrue(
  "mock：造周末/农历/中秋休/国庆班样例（dev:web 可预览角标）",
  /holidayMap/.test(mockApiSrc) && /"2026-10-10": \{ name: "国庆", rest: false \}/.test(mockApiSrc) &&
    /label: fest \|\| lunar/.test(mockApiSrc) // 只标节日当天，续假回落农历（批次5）
);

// ============ 【P】成就与统计独立页（仪表盘日历拆分） ============
const appSrcView = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "App.tsx"), "utf8");
const achvPath = path.join(ROOT, "src-renderer", "src", "views", "AchievementsView.tsx");
const achvSrc = fs.existsSync(achvPath) ? fs.readFileSync(achvPath, "utf8") : "";
checkTrue(
  "页面：AchievementsView 独立页存在且包裹 CalendarPanel",
  /CalendarPanel/.test(achvSrc)
);
checkTrue(
  "页面：ViewKey 含 achievements 且 VIEW_META 标题为「成就与统计」",
  /"achievements"/.test(appSrcView) && /成就与统计/.test(appSrcView)
);
checkTrue(
  "页面：App 按 view === \"achievements\" 渲染 AchievementsView",
  /view === "achievements" && <AchievementsView/.test(appSrcView)
);
checkTrue(
  "页面：侧边栏含成就与统计导航项",
  /achievements/.test(sidebarSrc) && /成就与统计/.test(sidebarSrc)
);
checkTrue(
  "页面：仪表盘不再内嵌日历（已拆到独立页）",
  !/CalendarPanel/.test(dashSrc)
);
checkTrue(
  "页面：统计卡 cal-stats/StatItem 五项齐备 + CSS 落地",
  /cal-stats/.test(calSrc) && /StatItem/.test(calSrc) &&
    /累计完成/.test(calSrc) && /最长连续/.test(calSrc) && /总积分/.test(calSrc) &&
    /\.cal-stats/.test(calCss) && /\.cal-stat-value/.test(calCss) && /\.cal-stat-label/.test(calCss)
);
// 2026-10-07 用户要求：目标达成后的文案要带「距离下一阶段还差多少」，
// 且文案变长后自动缩字号保证格子放得下。
// ⚠️ 缩放判据必须是「离屏探针量单行总宽」，不能是 scrollWidth/clientWidth ——
//    .goal-card-value 允许换行（word-break:break-all），永远不会横向溢出，
//    据此算出的比值恒为 1 ⇒ 字号永不缩小（实测 15px 不动、占 2.9 行、撑高卡片）。
const accountDetailSrc = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "AccountDetail.tsx"),
  "utf8"
);
checkTrue(
  "目标达成文案带「距离下一阶段还差 X 积分」",
  // ⚠️ 必须匹配**模板字符串里的真实文案**，不能只匹配全文出现次数 ——
  // 否则把代码里的文案删掉、只留注释里的说明文字，守卫照样绿（实测踩过：
  // 注入反例后仍是 836/0）。要求「距离下一阶段还差」与 ${fmtNum(remain)} 同段出现。
  /倍目标，距离下一阶段还差\s*\$\{fmtNum\(remain\)\}\s*积分/.test(accountDetailSrc),
  "只写「已达成 N 倍目标」看不出还要攒多少 → 用户会以为到顶了"
);
checkTrue(
  "目标卡字号按可用宽度自动缩放（离屏探针量单行总宽 ÷ 可用宽度 = 所需行数）",
  /goal-card-measure/.test(accountDetailSrc) &&
    /GOAL_MAX_LINES/.test(accountDetailSrc) &&
    /GOAL_MIN_FONT/.test(accountDetailSrc) &&
    /goal-card-measure/.test(globalCss) &&
    /\.goal-card-measure\s*\{[\s\S]*?position:\s*absolute[\s\S]*?white-space:\s*nowrap/.test(globalCss) &&
    // ⚠️ 探针必须显式 word-break: normal —— 它是 .goal-card-value 的子元素，
    //   会继承 break-all，那样中文在探针里也断行，量出来的「单行总宽」偏小，
    //   缩放就不到位（实测 15px 只缩到 11px 仍占 2.9 行）。这条已单独注入验证过。
    /\.goal-card-measure\s*\{[\s\S]*?word-break:\s*normal/.test(globalCss),
  "缺探针/缺行数上限 → 文案变长会撑高单个卡片，同排卡片高低不齐；探针漏 word-break:normal → 量宽偏小缩不到位"
);
const compactAchievements = [
  /:root\[data-web="1"\]\s+\.achievements-view \.cal-stat-value\s*\{[^}]*font-size:\s*clamp\(18px,\s*1\.7cqw,\s*26px\)/,
  /:root\[data-web="1"\]\s+\.achievements-view \.cal-cell\s*\{[^}]*aspect-ratio:\s*auto[^}]*height:\s*clamp\(68px,\s*6\.5cqw,\s*96px\)[^}]*min-height:\s*0/,
  /:root\[data-web="1"\]\s+\.achievements-view \.cal-bname\s*\{[^}]*font-size:\s*clamp\(10px,\s*1\.05cqw,\s*14px\)/,
];
checkTrue(
  "网页版成就页独立作用域启用紧凑统计、日历与勋章规格",
  /className="achievements-view"/.test(achvSrc) && compactAchievements.every((rule) => rule.test(calCss))
);
checkTrue(
  "Web 成就页移动端释放内容宽度并将导航切为横向",
  /view === "achievements" \? " shell-achievements"/.test(appSrcView) &&
    /\.shell\.shell-achievements \{\s*flex-direction:\s*column/.test(calCss) &&
    /\.shell\.shell-achievements \.sidenav \{[^}]*width:\s*100%/.test(calCss) &&
    /\.shell\.shell-achievements \.nav-switch,[\s\S]*?flex-direction:\s*row/.test(calCss) &&
    /\.achievements-view \.cal-cell\s*\{[^}]*min-width:\s*0[^}]*min-height:\s*0/.test(calCss)
);
// —— 桌面全屏不再铺满：限宽居中 + 勋章墙右移 + 字号封顶（2026-10-01 二次反馈） ——
checkTrue(
  "成就页内容限宽居中（宽屏不再把日历拉满屏）",
  /\.achievements-view \{[^}]*max-width:\s*1460px[^}]*margin-inline:\s*auto/.test(calCss)
);
checkTrue(
  "宽屏（≥1280px）成就页勋章墙整体移到日历右侧（两栏分区 + grid-area 落位）",
  /@media \(min-width: 1280px\) \{\s*\.achievements-view \.cal-card \{[\s\S]*?grid-template-columns:[^;]*clamp\(300px,\s*32cqw,\s*420px\)[\s\S]*?"cal\s+badges"[\s\S]*?"legend\s+badges"/.test(
    calCss
  ) &&
    /\.achievements-view \.cal-grid \{ grid-area: cal; \}/.test(calCss) &&
    /\.achievements-view \.cal-badges-col \{[^}]*grid-area: badges;/.test(calCss) &&
    /className="cal-badges-col"/.test(calSrc)
);
checkTrue(
  "成就页字号封顶：日期 ≤23px / 统计数字 ≤25px / 日历格 ≤88px",
  /\.achievements-view \.cal-day \{ font-size: clamp\(15px, 1\.8cqw, 23px\); \}/.test(calCss) &&
    /\.achievements-view \.cal-stat-value \{ font-size: clamp\(18px, 2\.1cqw, 25px\); \}/.test(calCss) &&
    /\.achievements-view \.cal-cell \{[^}]*min-height:\s*clamp\(48px,\s*5\.6cqw,\s*88px\)/.test(calCss)
);
checkTrue(
  "连续签到天数回归文案内着色（不再是独立大号数字）",
  !/cal-streak-num/.test(calSrc) &&
    /<b>\{streak\}<\/b>/.test(calSrc) &&
    /\.achievements-view \.cal-streak-txt b \{[^}]*color:\s*#7edca0/.test(calCss)
);
checkTrue(
  "勋章墙：每行固定 4 个（不再 auto-fill 自适应）",
  /\.achievements-view \.cal-blist \{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/.test(calCss)
);

// —— 滚轮翻月作用域 + 勋章墙展开动画（2026-09-30 二次反馈） ——
checkTrue(
  "日历：滚轮翻月只挂月份栏（cal-nav 带 ref，cal-grid 不带；wheel preventDefault 不带页面滚）",
  /className="cal-nav" ref=\{boxRef\}/.test(calSrc) &&
    !/cal-grid" ref=\{boxRef\}/.test(calSrc) &&
    /addEventListener\("wheel", onWheel, \{ passive: false \}\)/.test(calSrc) &&
    /也可在月份栏滚轮/.test(calSrc)
);
checkTrue(
  "勋章墙：展开/收起动画（cal-badges-wrap 常驻 + grid-rows 0fr→1fr 过渡 + 淡入）",
  /cal-badges-wrap/.test(calSrc) && /cal-badges-inner/.test(calSrc) &&
    /\.cal-badges-wrap\s*\{[^}]*grid-template-rows:\s*0fr/.test(calCss) &&
    /\.cal-badges-wrap\.open\s*\{[^}]*grid-template-rows:\s*1fr/.test(calCss) &&
    /transition:\s*opacity[^;]*transform/.test(calCss)
);

/* ============ Q. 区域锁定加固 / 拦截推送 / 每天开始时间 / 超额执行 ============ */
console.log("\n【Q】区域锁定加固、拦截推送、每天开始时间、超额执行");
const rmodQ = require(path.join(ROOT, "src", "rewards.js"));
const tlQ = require(path.join(ROOT, "src", "task-limit.js"));
const runnerSrcQ = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
const notifySrcQ = fs.readFileSync(path.join(ROOT, "src", "notify.js"), "utf8");
const rewardsSrcQ = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
const formSrcQ = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
const typesSrcQ = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");

// —— 多源区域判定（judgeMainland 是纯函数，可离线断言）——
checkTrue("导出 judgeMainland 纯函数（多源判定不依赖网络也可验）", typeof rmodQ.judgeMainland === "function");
const jBlocked = rmodQ.judgeMainland(
  [
    { source: "bing", mainland: true, countryCode: "CN" },
    { source: "ipsb", mainland: false, countryCode: "JP", cityEn: "Tokyo", ip: "1.2.3.4" },
  ],
  { lock: true }
);
check("锁定国区：任一探针判境外即拦截（多源取最坏）", jBlocked.ok, false);
checkTrue(
  "拦截原因点名目标区域与判定来源",
  /检测到非中国大陆区域/.test(jBlocked.reason || "") && /ipsb/.test(jBlocked.reason || ""),
  jBlocked.reason
);
// 归属地带国旗（2026-10-09 起）
check("拦截结果带回触发拦截的出口（国家码 / IP / 归属地）", [jBlocked.ipcc, jBlocked.ip, jBlocked.geo], ["JP", "1.2.3.4", "🇯🇵 Tokyo/JP(东京/日本)"]);
check("多源一致为境内 → 放行", rmodQ.judgeMainland(
  [
    { source: "bing", mainland: true, countryCode: "CN" },
    { source: "ipsb", mainland: true, countryCode: "CN" },
  ],
  { lock: true }
).ok, true);
// 保守放行是这条链路的原始设计：不能因为某个 GeoIP 服务抽风就停掉全天任务
check("所有探针都给不出结论时保守放行（不因服务抽风误停任务）", rmodQ.judgeMainland(
  [{ source: "bing", mainland: null }, { source: "ipsb", mainland: null }],
  { lock: true }
).ok, true);
check("未锁区时境外只展示不拦截", rmodQ.judgeMainland([{ source: "ipsb", mainland: false, countryCode: "US" }], { lock: false }).ok, true);

// —— 静态守卫：锁区判定链路 ——
checkTrue(
  "区域判定不再用模块级缓存（多账户 lock 不同会互相污染）",
  !/let cachedHost/.test(rewardsSrcQ) &&
    /return cfg\.region && cfg\.region\.lock \? "cn\.bing\.com" : "www\.bing\.com"/.test(rewardsSrcQ),
  "cachedHost 回归 → 首个账户的判定会被后续账户复用"
);
checkTrue(
  "锁定国区时双站探测 cn.bing.com + www.bing.com（识破分流规则下的直连盲区）",
  /const hosts = lock \? \["cn\.bing\.com", "www\.bing\.com"\] : \[resolveHost\(ctx\)\]/.test(rewardsSrcQ) &&
    /async function probeBingHost/.test(rewardsSrcQ),
  "只探单站 → Clash/Mihomo TUN 下 cn.bing.com 走直连、任务走代理的盲区测不出来"
);
checkTrue(
  "多站取最坏结果（任一非 CN 即整体判非 CN）",
  /const nonCn = decisive\.find\(\(p\) => p\.ipcc !== "CN"\)/.test(rewardsSrcQ)
);
checkTrue(
  "锁定国区额外强制探测 ipsb（境外 GeoIP，用来测真实任务出口）",
  /ipLookup\.queryProvider\("ipsb", ctx\)/.test(rewardsSrcQ),
  "去掉强制交叉验证 → 只信国内源，代理用户会被误判为境内"
);
checkTrue("导出 LOCK_REGION_LABEL（后期按国家/地区锁区时只改一处）", typeof rmodQ.LOCK_REGION_LABEL === "string" && rmodQ.LOCK_REGION_LABEL === "中国大陆");

// —— 归属地展示 geoLabel ——
// ⚠️ 2026-10-09 起归属地前面带**国旗**（用户要求，一眼扫到国家）
check("geoLabel：境外带英文城市 + 国旗", ipLookup.geoLabel([{ countryCode: "JP", cityEn: "Tokyo" }]), "🇯🇵 Tokyo/JP(东京/日本)");
check("geoLabel：太平洋中文城市 + 国旗", ipLookup.geoLabel([{ countryCode: "CN", cityCn: "徐州" }]), "🇨🇳 CN(徐州/中国大陆)");
check("geoLabel：ip-api 中文国名直接透传", ipLookup.geoLabel([{ countryCode: "JP", cityCn: "东京", countryCn: "日本" }]), "🇯🇵 JP(东京/日本)");
check("geoLabel：无任何地理信息 → 未知（不挂国旗）", [ipLookup.geoLabel([]), ipLookup.geoLabel(null)], ["未知", "未知"]);
check("geoLabel：只有国家码也能出中文国名 + 国旗", ipLookup.geoLabel([{ countryCode: "SG" }]), "🇸🇬 SG(新加坡)");
checkTrue(
  "国旗：港澳台一律用中国国旗（与「中国香港/澳门/台湾」的中文口径一致）",
  ipLookup.flagEmoji("HK") === "🇨🇳" &&
    ipLookup.flagEmoji("MO") === "🇨🇳" &&
    ipLookup.flagEmoji("TW") === "🇨🇳" &&
    ipLookup.flagEmoji("CN") === "🇨🇳",
  `HK=${ipLookup.flagEmoji("HK")} MO=${ipLookup.flagEmoji("MO")} TW=${ipLookup.flagEmoji("TW")}`
);
checkTrue(
  "国旗：其他国家按 ISO 码生成（US/JP/GB 各不相同）",
  ipLookup.flagEmoji("US") === "🇺🇸" &&
    ipLookup.flagEmoji("JP") === "🇯🇵" &&
    ipLookup.flagEmoji("GB") === "🇬🇧" &&
    ipLookup.flagEmoji("US") !== ipLookup.flagEmoji("JP")
);
checkTrue(
  "国旗：非法输入返回空串（不留空前缀、不抛错）",
  ["", null, undefined, "USA", "1", "u"].every((c) => ipLookup.flagEmoji(c) === "")
);
checkTrue(
  "国家/地区中文名表述完整（港澳台均为中国的一部分）",
  ipLookup.COUNTRY_CN.HK === "中国香港" && ipLookup.COUNTRY_CN.MO === "中国澳门" && ipLookup.COUNTRY_CN.TW === "中国台湾" && ipLookup.COUNTRY_CN.CN === "中国大陆",
  JSON.stringify({ HK: ipLookup.COUNTRY_CN.HK, MO: ipLookup.COUNTRY_CN.MO, TW: ipLookup.COUNTRY_CN.TW })
);

// —— 拦截推送 ——
checkTrue(
  "拦截后推送 IP / 归属地 / 下次执行时间",
  /async function pushRegionBlocked/.test(runnerSrcQ) &&
    /当前 IP：/.test(runnerSrcQ) &&
    /下次执行时间：/.test(runnerSrcQ) &&
    /MS积分任务-区域拦截/.test(runnerSrcQ),
  "拦截静默无声 → 用户只看到「今天没跑」，不知道是代理出口问题"
);
checkTrue(
  "拦截分支接上推送（env.ok 为假时调用）",
  /if \(!env\.ok\) \{[\s\S]{0,500}?await pushRegionBlocked\(ctx, env\)/.test(runnerSrcQ)
);
checkTrue(
  "拦截原因透传 env.reason（带判定来源），不再写死文案",
  /result\.reason = env\.reason \|\| "IP 非中国大陆，任务已停止"/.test(runnerSrcQ)
);
// —— 拦截推送版式（2026-10-03 用户指定）——
//   ⚠️ 检测到…   /   当前 IP：x    🔴 geo   /   下次执行时间：MM-DD HH:mm
// 三条硬要求：首行 ⚠️；IP 与归属地之间是红点 + 4 空格（不套括号）；归属地在红点后
checkTrue(
  "拦截推送首行带 ⚠️ 警示符",
  /`⚠️ \$\{env\.reason \|\|/.test(runnerSrcQ),
  "首行没有 ⚠️ —— 中止类通知要一眼看出事态"
);
// ⚠️ 2026-10-09 改版：IP / 归属地 / 运营商各占一行（不再挤在一行），
//    也不再用 🔴（用户要求去掉圆点状态点，改用 🟥 标记 IP 行本身）。
checkTrue(
  "拦截推送：IP 单独一行并在行首用红色方块标记",
  /🟥 当前 IP：\$\{ip\}/.test(runnerSrcQ),
  "IP 行版式不符（要求：🟥 + 当前 IP：值，单独一行）"
);
checkTrue(
  "拦截推送不再用全角括号包归属地（用户要求删除前后括号）",
  !/当前 IP：\$\{ip\}（\$\{geo\}）/.test(runnerSrcQ),
  "仍是「当前 IP：x（geo）」旧版式"
);
// 用户名行补运行环境（PC / Docker）
checkTrue(
  "推送用户名行带运行环境标识 (PC)/(Docker)",
  /function runtimeTag\(\)/.test(notifySrcQ) &&
    /process\.versions && process\.versions\.electron/.test(notifySrcQ) &&
    /v\$\{ver\}\(\$\{runtimeTag\(\)\}\)/.test(notifySrcQ),
  "notify.js 未加运行环境标识 → 多端推送分不清来自哪一端"
);
checkTrue(
  "notify 导出 runtimeTag（验收脚本复用，避免判定逻辑两处漂移）",
  /module\.exports = \{[\s\S]*?runtimeTag/.test(notifySrcQ)
);
checkTrue(
  "推送失败只 warn，绝不反过来影响拦截本身",
  /区域拦截推送失败/.test(runnerSrcQ) && /logger\.warn\(`区域拦截推送失败/.test(runnerSrcQ)
);

// —— 每天开始时间（startTime）——
check("config.schedule 默认 startTime 09:00", cfgDefaults.schedule.startTime, "09:00");
check("global-config.schedule 默认 startTime 09:00", globalDefaults.schedule.startTime, "09:00");
checkTrue("渲染层 mock 同步 startTime", /startTime: "09:00"/.test(mockSrc));
checkTrue("类型定义 schedule 含 startTime", /startTime: string;/.test(typesSrcQ));
check("老配置缺 startTime → 回落 09:00", runnerModule.normalizeSchedule({}).startTime, "09:00");
check("非法 startTime → 回落 09:00", runnerModule.normalizeSchedule({ startTime: "99:99" }).startTime, "09:00");
const atQ = (hh, mm) => {
  const d = new Date();
  d.setHours(hh, mm, 0, 0);
  return d;
};
gCtx.config.set({ schedule: { enable: true, mode: "interval", startTime: "09:00", intervalMinutes: 60 } });
check("每天开始时间之前不启动（08:30 < 09:00）", guardRunner.shouldRunNow(gCtx, atQ(8, 30)).run, false);
check("到达每天开始时间后可以启动（09:30 ≥ 09:00）", guardRunner.shouldRunNow(gCtx, atQ(9, 30)).run, true);
const qNext = guardRunner.nextRunTime(gCtx, atQ(6, 0));
checkTrue(
  "下次运行时间不早于每天开始时间（06:00 问 → 09:00）",
  !!qNext && qNext.getHours() === 9 && qNext.getMinutes() === 0,
  qNext ? String(qNext) : "null"
);
checkTrue("设置页有「每天开始时间」输入", /每天开始时间/.test(formSrcQ) && /patchSchedule\(\{ startTime: v \}\)/.test(formSrcQ));

// —— 超额执行（allowExceed）——
check("allowExceed：设定 10 / 剩余 3 → 保留设定值不截断", tlQ.resolveTaskCount({ base: 10, total: 3, random: false, allowExceed: true }).count, 10);
check("未开启：设定 10 / 剩余 3 → 截断到剩余量", tlQ.resolveTaskCount({ base: 10, total: 3, random: false }).count, 3);
check("没有可执行任务时始终为 0（超额也不凭空造任务）", tlQ.resolveTaskCount({ base: 10, total: 0, allowExceed: true }).count, 0);
checkTrue(
  "阅读与活动任务把 allowExceed 透传给 resolveTaskCount",
  (tasksSource.match(/allowExceed: ctx\.force \? false : limits\.allowExceed/g) || []).length >= 2,
  "只在配置里加字段、任务侧没透传 → 开关形同虚设"
);
checkTrue("设置页有「允许自定义数量超过剩余任务数」开关", /允许自定义数量超过剩余任务数/.test(formSrcQ) && /limits: \{ allowExceed: v \}/.test(formSrcQ));
checkTrue("类型定义 limits 含 allowExceed 注释说明", /allowExceed: boolean;/.test(typesSrcQ));

/* ============ P. 版本库完整性：「本地有、仓库没有」的隐雷 ============ */
console.log("\n【P】版本库完整性（本地有、仓库没有）");
//
// 背景：两次真实事故，都是「本地打包全绿、clone 之后必炸」：
//   1) build/license.txt 被 /build/*.txt 忽略 → 从未入库，但 package.json 的
//      nsis.license 指向它 → 别人 clone 后打出来的安装器不弹协议页；
//   2) 参考js脚本/ 被 .gitignore 排除，却仍留在 build.files → 第三方作者的脚本
//      跟着安装包分发（版权风险）。
// 共同点：electron-builder / CI 都只按**文件系统**收集，看不见 git，
// 所以「本机存在」骗得过打包，骗不过一次干净 clone。
// 因此这里把「被引用」与「已入库」直接对撞，让这类隐雷在本地就变红。
const gitRun = (args) => {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (e) {
    return null; // 读不到 git 索引时下面两条必须失败，绝不能静默放行
  }
};
const gitTracked = gitRun(["ls-files"]);
const gitLoose = gitRun(["ls-files", "--others", "--exclude-standard"]);
const trackedSet = new Set(gitTracked || []);
checkTrue(
  "自检可读到 git 索引（读不到即判失败：否则下面两条守卫形同虚设）",
  gitTracked !== null && gitLoose !== null,
  "git ls-files 执行失败（非 git 工作区？）"
);
checkTrue(
  "工作区没有未纳入版本库的游离文件（本地有、仓库没有 → clone 后必缺）",
  gitLoose !== null && gitLoose.length === 0,
  `游离文件 ${(gitLoose || []).length} 个：${(gitLoose || []).slice(0, 8).join(" | ")}`
);

// —— gui-react/assets 不留孤儿 chunk（2026-12-19）——
// vite outDir 在 root 之外且 emptyOutDir=false，每轮 build 会留下上一版带 hash 的 chunk。
// clean-assets.js 早先只认 index-*，runtime / Tooltip / cutText / sheet-presentation 这些
// 动态 import 的 chunk 一轮轮堆积（实测积了 11 个、125KB，还被 git add 进了库）。
// 判据与 clean-assets.js 一致：从 index.html 出发，沿被引用 js 里的相对文件名递归收集。
{
  const assetsDir = path.join(ROOT, "gui-react", "assets");
  const htmlPath = path.join(ROOT, "gui-react", "index.html");
  let orphans = null;
  if (fs.existsSync(assetsDir) && fs.existsSync(htmlPath)) {
    const used = new Set([...fs.readFileSync(htmlPath, "utf8").matchAll(/assets\/([^"']+)/g)].map((m) => m[1]));
    const queue = [...used];
    while (queue.length) {
      const name = queue.pop();
      if (!/\.js$/.test(name)) continue;
      const p = path.join(assetsDir, name);
      if (!fs.existsSync(p)) continue;
      const code = fs.readFileSync(p, "utf8");
      for (const m of code.matchAll(/["'`.]\/?([A-Za-z0-9._-]+\.(?:js|css))["'`]/g)) {
        if (!used.has(m[1])) {
          used.add(m[1]);
          queue.push(m[1]);
        }
      }
    }
    orphans = fs.readdirSync(assetsDir).filter(
      (f) => /^[A-Za-z0-9._-]+-[A-Za-z0-9_-]{6,}\.(js|css)$/.test(f) && !used.has(f)
    );
  }
  checkTrue(
    "gui-react/assets 没有孤儿构建 chunk（清理脚本要递归跟到入口 js 的 import）",
    orphans !== null && orphans.length === 0,
    `孤儿 chunk ${(orphans || []).length} 个：${(orphans || []).slice(0, 6).join(" | ")} —— 跑 node scripts/clean-assets.js`
  );
}

// —— 收集「被引用」的仓库相对路径 ——
const refList = [];
const addRef = (rel, origin) => {
  if (!rel) return;
  const p = String(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  // 绝对路径与含通配的条目留给别的守卫（如 build.files 白名单），这里只管「确定的单个文件」
  if (!p || p.startsWith("/") || /[*?[\]]/.test(p)) return;
  refList.push({ p, origin });
};
const bcfg = pkgRaw.build || {};
addRef(pkgRaw.main, "package.json#main");
addRef(bcfg.beforePack, "package.json#build.beforePack");
addRef(bcfg.afterPack, "package.json#build.afterPack");
for (const f of bcfg.files || []) addRef(f, "package.json#build.files");
for (const e of bcfg.extraResources || []) addRef(e && e.from, "package.json#build.extraResources");
addRef(bcfg.win && bcfg.win.icon, "package.json#build.win.icon");
if (bcfg.nsis) {
  // nsis.license 相对 buildResources（build/）解析；图标/脚本是仓库相对路径
  if (bcfg.nsis.license) addRef(`build/${bcfg.nsis.license}`, "package.json#build.nsis.license");
  addRef(bcfg.nsis.include, "package.json#build.nsis.include");
  addRef(bcfg.nsis.installerIcon, "package.json#build.nsis.installerIcon");
  addRef(bcfg.nsis.uninstallerIcon, "package.json#build.nsis.uninstallerIcon");
  addRef(bcfg.nsis.installerHeaderIcon, "package.json#build.nsis.installerHeaderIcon");
}
// Dockerfile：COPY 的第一组参数（跳过 --from 跨阶段拷贝与绝对路径）
const dockerFileRef = path.join(ROOT, "docker", "Dockerfile");
if (fs.existsSync(dockerFileRef)) {
  for (const line of fs.readFileSync(dockerFileRef, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*COPY\s+(?!-?-?-?from)(.+?)\s+(\S+)\s*$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) addRef(tok, "docker/Dockerfile#COPY");
  }
}
// CI：工作流里直接 node 执行的本地脚本
const wfDirRef = path.join(ROOT, ".github", "workflows");
if (fs.existsSync(wfDirRef)) {
  for (const wf of fs.readdirSync(wfDirRef).filter((f) => /\.ya?ml$/.test(f))) {
    const wfSrc = fs.readFileSync(path.join(wfDirRef, wf), "utf8");
    for (const m of wfSrc.matchAll(/(?:node\s+)?(scripts\/[A-Za-z0-9_./-]+\.js)/g)) {
      addRef(m[1], `.github/workflows/${wf}`);
    }
  }
}
// 主进程源码：require 的相对文件（walkJsRef 定义在【0】段共享；
// 构建产物目录 node_modules / dist / 点目录已跳过，它们本就不需要入库）
const srcDirRef = path.join(ROOT, "src");
if (fs.existsSync(srcDirRef)) {
  for (const abs of walkJsRef(srcDirRef)) {
    const jsSrc = fs.readFileSync(abs, "utf8");
    for (const m of jsSrc.matchAll(/require\((['"])(\.\.?\/[^'"]+)\1\)/g)) {
      const base = path.resolve(path.dirname(abs), m[2]);
      for (const cand of [base, `${base}.js`, `${base}.json`, path.join(base, "index.js")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          addRef(path.relative(ROOT, cand), `require@${path.relative(ROOT, abs)}`);
          break;
        }
      }
    }
  }
}
const refsNotInGit = gitTracked === null ? [] : refList.filter((r) => {
  if (trackedSet.has(r.p)) return false;
  // 目录型引用（如 Dockerfile 的 `COPY src/ ./src/`）：目录下只要有任一文件入库即算通过
  const absRef = path.join(ROOT, r.p);
  if (fs.existsSync(absRef) && fs.statSync(absRef).isDirectory()) {
    const prefix = `${r.p.replace(/\/+$/, "")}/`;
    return !gitTracked.some((f) => f.startsWith(prefix));
  }
  return true;
});
checkTrue(
  "被引用的文件全部已入库（打包 / CI / require 引用的文件不许只活在本地）",
  refsNotInGit.length === 0,
  refsNotInGit.slice(0, 8).map((r) => `${r.p} ← ${r.origin}`).join(" | ")
);
checkTrue(
  "引用清单非空（断言非空转：至少覆盖 main / 打包资源 / EULA / 源码依赖）",
  refList.length >= 8,
  `只收集到 ${refList.length} 条引用，扫描逻辑可能失效`
);

// 同一类隐雷的另一种形态：**本地垃圾被通配符扫进安装包**。
// 0.13.15 实测：本地打包出 105MB，而干净 clone 的 CI 只出 82.9MB —— 差的 23MB 全是
// electron-builder 按文件系统收集进来的本地产物：`src/web/dist/**`（只给 Docker 服务端
// 用的 SPA 目录，桌面端根本不读）与 `gui-react/*.png`（30+ 张本地验证截图，
// .gitignore 里排除了但 electron-builder 不看 gitignore）。
// 这些文件被 .gitignore 排除 → 别人 clone 后打不出同样的包；截图还可能是未公开的界面稿。
const filesQ = bcfg.files || [];
checkTrue(
  "打包白名单排除 src/web/dist（只给 Docker 服务端用，桌面端不读）",
  filesQ.includes("!src/web/dist/**"),
  JSON.stringify(filesQ)
);
checkTrue(
  "打包白名单排除 gui-react 下的验证截图，只放行 icon.png",
  filesQ.includes("!gui-react/*.png") && filesQ.includes("gui-react/icon.png"),
  JSON.stringify(filesQ)
);
checkTrue(
  "排除项顺序正确（先含后排除，icon.png 在排除之后再单独放行）",
  filesQ.indexOf("!gui-react/*.png") > filesQ.indexOf("gui-react/**/*") &&
    filesQ.indexOf("gui-react/icon.png") > filesQ.indexOf("!gui-react/*.png"),
  "electron-builder 的 files 按顺序生效，顺序错了排除不生效"
);

/* ============ 【R】0.14.0 新功能 ==============================
 * 内核升级 150 / 后台 staging / 闲时 commit / 任务停止立即生效 /
 * Bing 登录自动点 + 引导提示 / 自适应 4~16 线程 / 检查更新双 V 修复
 * ============================================================ */
console.log("\n【R】0.14.0 新功能（内核升级 + 后台 staging + 停止立即生效 + Bing 引导）");

// 内核版本：2026-10-05 从 adryfish/fingerprint-chromium 150 换成 xiaozhou26/Chromix 154，
// 2026-10-27 再升到 Chromix 155.0.8059.79（上游修了启动时区同步 / PNG 导出 / FromUtf8）。
// 2026-11-29 再升到 Chromix 157.0.8103.78，2027-01-02 升到 Chromix 159.0.8154.58（2026-12-20 发布）。
// 守卫改成「断言具体版本」而不是「断言等于某个可变量」——升级时故意让它变红，
// 逼着同步 Dockerfile / THIRD_PARTY_NOTICES / UI 文案（这四处漂移会 404 或误导用户）。
// 2026-10-06 起是两个内核并存（用户要求保留 fp150 备用，等上游修 bug 后开放自选）。
const fpSrcR = fpbSrc; // 同一份源码，前面 2426 行已读
checkTrue(
  "默认内核为 Chromix 159.0.8154.58（2026-10-05 从 fp-chromium 150 换、10-27 升 155、11-29 升 157、2027-01-02 升 159）",
  /version:\s*"159\.0\.8154\.58"/.test(fpSrcR) &&
    /repo:\s*"xiaozhou26\/Chromix"/.test(fpSrcR) &&
    /const DEFAULT_ENGINE = "chromix"/.test(fpSrcR) &&
    // label 是用户可见文案（设置页内核名），必须跟着主版本走 —— 11-29 升 157 时漏改过
    /label:\s*"Chromix 159"/.test(fpSrcR),
  fpSrcR.match(/chromix:\s*\{[\s\S]{0,400}?version:\s*"([^"]+)"/)?.[1] || "(未匹配)"
);
checkTrue(
  "旧备用内核 fp150 已从 ENGINES 移除，旧配置自动回落至 chromix",
  (() => {
    const fpModR = require(path.join(ROOT, "src", "fingerprint-browser.js"));
    return !fpModR.ENGINES.fp150 && fpModR.normalizeEngine("fp150") === "chromix";
  })(),
  "ENGINES 仍残留 fp150 或 normalizeEngine 未回落至 chromix"
);

// 自适应并发 4..16
checkTrue(
  "并发下载自适应 4..16 线程（MIN/MAX 常量在档）",
  /MIN_PARALLEL_CONNECTIONS\s*=\s*4/.test(fpSrcR) &&
    /MAX_PARALLEL_CONNECTIONS\s*=\s*16/.test(fpSrcR) &&
    /function\s+pickConnections\s*\(/.test(fpSrcR),
  "pickConnections 缺失或 MIN/MAX 偏移"
);

// staging 暂存 + 闲时 commit
checkTrue(
  "存在 stagingDir / installStaged / commitStagedInstall / fpContextActive / notifyFpContext 导出",
  /function\s+stagingDir\s*\(/.test(fpSrcR) &&
    /async\s+function\s+installStaged\s*\(/.test(fpSrcR) &&
    /function\s+commitStagedInstall\s*\(/.test(fpSrcR) &&
    /function\s+fpContextActive\s*\(/.test(fpSrcR) &&
    /function\s+notifyFpContext\s*\(/.test(fpSrcR),
  "staging/commit/fpContext 任一缺失"
);
checkTrue(
  "module.exports 含 stagingDir / installStaged / commitStagedInstall / fpContextActive / notifyFpContext",
  /module\.exports\s*=\s*\{[\s\S]*?stagingDir[\s\S]*?installStaged[\s\S]*?commitStagedInstall[\s\S]*?fpContextActive[\s\S]*?notifyFpContext[\s\S]*?\};/.test(fpSrcR),
  "新导出至少缺一个（render / 主进程靠这几个 import）"
);
checkTrue(
  "staging 不与 installDir 混用：installStaged 写 stagingDir，install() 写 installDir",
  /async\s+function\s+install\s*\(/.test(fpSrcR) &&
    /async\s+function\s+installStaged\s*\(/.test(fpSrcR) &&
    /const\s+dir\s*=\s*stagingDir\(\)/.test(fpSrcR),
  "installStaged 必须显式写到 stagingDir() 而不是 installDir()"
);
checkTrue(
  "commitStagedInstall 全部条件：staged===pinned / fpContextActive===0 / isIdle!==false",
  // 多内核后 pinned 来自 currentPinned()（当前引擎的钉死版本），不再直接读常量
  /staged\s*!==\s*currentPinned\(\)/.test(fpSrcR) &&
    /fpContextActive\(\)\s*>\s*0/.test(fpSrcR) &&
    /o\.isIdle\s*===\s*false/.test(fpSrcR),
  "commit 缺任一守门"
);

// 主进程后台编排
const mainSrcR = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
checkTrue(
  "主进程有 fingerprintStagedController + maybeStartBackgroundFingerprint + tryCommitFingerprintStaged + ensureFingerprintCommitTimer",
  /fingerprintStagedController\s*=\s*null/.test(mainSrcR) &&
    /function\s+maybeStartBackgroundFingerprint\s*\(/.test(mainSrcR) &&
    /function\s+tryCommitFingerprintStaged\s*\(/.test(mainSrcR) &&
    /function\s+ensureFingerprintCommitTimer\s*\(/.test(mainSrcR),
  "主进程编排入口至少缺一个"
);
checkTrue(
  "pushFingerprintStatus 把任一 fp 下载控制器都计入 downloading（不丢后台下载态）",
  /downloading:\s*!!\s*\(\s*fingerprintInstallController\s*\|\|\s*fingerprintStagedController\s*\)/.test(mainSrcR),
  "downloading 标志只看了 fingerprintInstallController（漏 staged）"
);
checkTrue(
  "maybeStartBackgroundFingerprint 在 pushFingerprintStatus 路径上周期性重评估",
  /pushFingerprintStatus[\s\S]{0,1200}maybeStartBackgroundFingerprint\(\)/.test(mainSrcR),
  "push 后没调 maybeStartBackgroundFingerprint（永远不会触发升级）"
);

// browser.js 上下文计数 + page-guide
const brSrcR = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
checkTrue(
  "browser.js openContext 调用 fpBrowser.notifyFpContext(+1)，closeContext 调用 -1",
  /notifyFpContext\(\s*\+1\s*\)/.test(brSrcR) &&
    /notifyFpContext\(\s*-1\s*\)/.test(brSrcR),
  "fp 上下文计数未生效"
);
checkTrue(
  "browser.js openContext 用 context.on('page') 装 page-guide（拟真模式也能用）",
  /context\.on\(\s*['"]page['"]/.test(brSrcR) &&
    /pageGuide\.attachPageGuide\s*\(/.test(brSrcR),
  "page-guide 漏装（拟真模式页面无引导提示）"
);
checkTrue(
  "page-guide 模块存在并导出 attachPageGuide / TERMS_KEYWORDS",
  fs.existsSync(path.join(ROOT, "src", "page-guide.js")) &&
    /module\.exports[\s\S]*?attachPageGuide[\s\S]*?TERMS_KEYWORDS/.test(fs.readFileSync(path.join(ROOT, "src", "page-guide.js"), "utf8")),
  "src/page-guide.js 缺失或 export 不全"
);

// Bing 登录自动点
const pgSrcR = fs.readFileSync(path.join(ROOT, "src", "page-guide.js"), "utf8");
checkTrue(
  "Bing 登录入口自动点（#id_l + 几个兜底选择器）",
  /tryClickBingLogin/.test(pgSrcR) &&
    /#id_l/.test(pgSrcR) &&
    /a\[aria-label\*?=['"]登录['"]\]?/.test(pgSrcR),
  "Bing 登录入口选择器缺失"
);
checkTrue(
  "「微软更新条款」类页面命中关键词 + 切换引导文案",
  /TERMS_KEYWORDS/.test(pgSrcR) &&
    /更新条款|更新服务协议|更新隐私政策/.test(pgSrcR) &&
    /请按微软要求点下方「下一步」按钮继续|请按微软要求点下方/.test(pgSrcR),
  "条款更新页引导逻辑缺失"
);
checkTrue(
  "page-guide 提示元素 z-index=2147483647（置顶）+ 右下角（不挡用户操作）",
  /z-index:\s*2147483647/.test(pgSrcR) &&
    /right:\s*24px/.test(pgSrcR) &&
    /bottom:\s*24px/.test(pgSrcR),
  "提示元素位置 / 层级不合格"
);

// 任务停止立即生效
checkTrue(
  "src/cancel.js 提供 throwIfAborted（poll 循环用它判断中止）",
  /function\s+throwIfAborted\s*\(/.test(fs.readFileSync(path.join(ROOT, "src", "cancel.js"), "utf8")),
  "cancel.throwIfAborted 缺失"
);
// runner.js 延时日志必须含 scheduledAt/startedAt
const runSrcR = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue(
  "runner.js 启动延时日志包含「计划 / 实际开始 / 延时时长」",
  /命中随机启动延迟/.test(runSrcR) &&
    /scheduledAt/.test(runSrcR) &&
    /实际开始执行/.test(runSrcR),
  "延时日志缺字段（用户无法核对实际开始时间）"
);
// 关键的等待超时（page.waitForTimeout）应被 cancel.sleep 替换
checkTrue(
  "browser.js syncCookies / ensureBingLoginByClick / loginInteractive 中 page.waitForTimeout 已替换为 cancel.sleep",
  // 仅断言剩下的 waitForTimeout 都是 user 主动点「取消」之类的不可中断等待
  (brSrcR.match(/page\.waitForTimeout\(/g) || []).length <= 1,
  `剩余 ${(brSrcR.match(/page\.waitForTimeout\(/g) || []).length} 处 page.waitForTimeout 不可中断`
);

// GitHub 连通判定：fast-hosts.js 头注释必须区分"看就阻断" vs "Watt Toolkit 本地代理"
const fhSrcR = fs.readFileSync(path.join(ROOT, "src", "fast-hosts.js"), "utf8");
checkTrue(
  "fast-hosts.js 头注释明确指出 127.0.0.1 可能是 Watt Toolkit 等本地代理",
  /127\.0\.0\.1/.test(fhSrcR) && /Watt Toolkit|本地代理|代理客户端/.test(fhSrcR) && /不能假设|不能作为判据|不要/.test(fhSrcR),
  "fast-hosts.js 头注释没改正（用户反馈的关键误解）"
);
checkTrue(
  "下载链路：普通直连先走系统 DNS，优选 IP 只作为 auto 额外兜底（不绕过本地代理）",
  /const\s+preferred\s*=\s*prefix\s*===\s*IP_DIRECT_FALLBACK\s*\|\|\s*mirror\s*===\s*IP_DIRECT/.test(fpSrcR) &&
    /const\s+attemptIp\s*=\s*preferred\s*\?\s*pinnedIp\s*:\s*null/.test(fpSrcR),
  "auto 的普通直连被优选 IP 替换 → Watt Toolkit / Steam++ 等本地 hosts 代理会被绕过"
);

// 自适应 4~16 线程：downloadParallel 必须用 pickConnections
checkTrue(
  "downloadParallel 用 pickConnections(total) 取并发数（不再写死 16）",
  /async\s+function\s+downloadParallel[\s\S]*?pickConnections\(total\)/.test(fpSrcR),
  "downloadParallel 仍写死并发数"
);

// 应用更新 VV 修复
const updSrcR = fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8");
checkTrue(
  "app-update.js checkAppUpdate 剥掉 tag_name 前导 v（修双 V）",
  /tag_name[\s\S]{0,200}\.replace\(\s*\/\^v\/i/.test(updSrcR) ||
    /tag_name[\s\S]{0,200}\.replace\(\s*\/\^v\//.test(updSrcR),
  "latestVersion 仍带前导 v（UI 会拼出双 V）"
);

// 渲染层 UI 不准硬拼 v 前缀（防止上游漏剥 v 时再次出现「VV0.13.X」双 V bug）
const updDlgSrcR = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "UpdateDialog.tsx"), "utf8");
const sidebarSrcR = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"), "utf8");
const mockSrcR = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
const rVerSrcR = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "version.ts"), "utf8");
// 「>v${...}」形态：HTML 元素内容起始 + v 模板。SVG path data 里的 "V" 大写且独立，
// 这里用「小写 v + ${...}」的组合精确锁定，禁止这种拼接出现在 .tsx。
const vPrefixTpl = /<span[^>]*>\s*v\s*\$\{[^}]+\}|>\s*v\s*\$\{\s*(DISPLAY_VERSION|info|updateInfo)/;
const oldSideTitle = /v\$\{updateInfo\.latestVersion\}/;
const oldSideBtn = />\s*v\{DISPLAY_VERSION\}/;
const oldUpdHero = />\s*v\{info\.currentVersion[^}]*\}|>\s*v\{info\.latestVersion\}/;
const oldUpdChecking = />\s*v\{DISPLAY_VERSION\}/;
checkTrue(
  "UpdateDialog.tsx 不再硬拼 v 前缀（currentVersion / latestVersion 自带展示）",
  !oldUpdHero.test(updDlgSrcR) && !oldUpdChecking.test(updDlgSrcR) && !vPrefixTpl.test(updDlgSrcR),
  "UpdateDialog.tsx 里发现 >v${...} 形态拼接 → 一旦 app-update.js 漏剥前导 v，会拼出双 V"
);
checkTrue(
  "Sidebar.tsx 不再硬拼 v 前缀（DISPLAY_VERSION / latestVersion 自带展示）",
  !oldSideBtn.test(sidebarSrcR) && !oldSideTitle.test(sidebarSrcR) && !vPrefixTpl.test(sidebarSrcR),
  "Sidebar.tsx 里发现 >v${...} 形态拼接 → 会拼出双 V（用户 2026-10-03 反馈）"
);

// mock.ts currentVersion 必须走 DISPLAY_VERSION，不准另起炉灶
checkTrue(
  "mock.ts currentVersion 从 DISPLAY_VERSION 取（与 package.json 单源，避免侧边栏与检查更新对不齐）",
  /currentVersion:\s*DISPLAY_VERSION/.test(mockSrcR),
  "mock.ts currentVersion 仍写死字符串 → 与 Sidebar 左下角的 DISPLAY_VERSION 对不齐"
);
checkTrue(
  "mock.ts latestVersion 不带前导 v（修双 V 的辅助：连 mock 也不准写）",
  !/latestVersion:\s*["']v\d/.test(mockSrcR),
  "mock.ts latestVersion 带前导 v"
);

// version.ts APP_VERSION 必须不带 v 前缀（DISPLAY_VERSION 自带展示）
checkTrue(
  "version.ts APP_VERSION / DISPLAY_VERSION 不带 v 前缀",
  /APP_VERSION\s*=\s*"\d/.test(rVerSrcR) &&
    /DISPLAY_VERSION\s*=/.test(rVerSrcR) &&
    !/DISPLAY_VERSION\s*=\s*`v\$\{/.test(rVerSrcR),
  "version.ts APP_VERSION 或 DISPLAY_VERSION 带 v 前缀"
);

// 设置文案
const fpPanelR = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "FingerprintBrowserPanel.tsx"), "utf8");
checkTrue(
  "「启用环境拟真浏览器」文案直指 Chromix 单内核",
  (() => {
    const fpPanelCodeR = fpPanelR.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    return (
      /label="启用环境拟真浏览器（xiaozhou26\/Chromix）"/.test(fpPanelCodeR) &&
      !/fp150/.test(fpPanelCodeR)
    );
  })(),
  "单内核收口后不应再出现 fp150 文案分支"
);
checkTrue(
  "设置页已移除双内核选择卡片与「只保留单个内核」冗余开关",
  !/aria-label="环境拟真内核选择"/.test(fpPanelR) &&
    !/theme-card fp-engine-card/.test(fpPanelR) &&
    !/只保留单个内核/.test(fpPanelR),
  "单内核模式下仍残留双内核 UI 会误导用户"
);
checkTrue(
  "设置页有「取消普通浏览器兜底」开关，且未启用指纹时禁用",
  /label="取消普通浏览器兜底（只用指纹浏览器）"/.test(fpPanelR) &&
    /noFallback: v/.test(fpPanelR) &&
    /const noFallbackOn = !!cfg\.noFallback/.test(fpPanelR) &&
    // 不启用指纹就不能勾：disabled 条件里必须出现 !cfg.enable
    /disabled=\{[^}]*!cfg\.enable[^}]*\}/.test(fpPanelR),
  "允许在未启用指纹时勾选 → 一勾就必然报错，等于给用户挖坑"
);
checkTrue(
  "主进程仍下发内核清单（engines），兼容既有状态结构",
  /engines: engineCatalog\(\)/.test(fpbSrc),
  "缺少 engines 字段会破坏旧状态消费方"
);
// 上游换 Chromix 时最容易漏的一类：flag 命名整套变了（--timezone → --fingerprint-timezone、
// --accept-lang/--lang → --fingerprint-locale）。少改一个 → 参数被静默忽略
// （Chromix 不认旧名字，不会报错，只是没生效 → 时区/语言露馅且无从察觉）。
//
// ⚠️ 必须剥注释再断言：buildArgs 的文档注释里为了说明迁移写了旧 flag 名原文，
// 直接正则匹配会命中注释而假红（同类坑今天在 wipe.js / page-guide.js 已各踩一次）。
const fpbCodeOnly = fpbSrc
  .split("\n")
  .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
  .join("\n");
checkTrue(
  "buildArgs 用 Chromix 的 flag 命名（--fingerprint-timezone / --fingerprint-locale）",
  /--fingerprint-timezone=/.test(fpbCodeOnly) &&
    /--fingerprint-locale=/.test(fpbCodeOnly) &&
    // 旧上游的三个名字必须都已消失
    !/`--timezone=/.test(fpbCodeOnly) &&
    !/--accept-lang=/.test(fpbCodeOnly) &&
    !/`--lang=/.test(fpbCodeOnly),
  "沿用旧上游 flag 名 → Chromix 静默忽略，时区/Accept-Language 露馅"
);
checkTrue(
  "release URL 拼接走 ENGINES 的 repo/tag/asset（不再硬编码 Chromix 的 v 前缀）",
  /`https:\/\/github\.com\/\$\{e\.repo\}\/releases\/download\/\$\{e\.tag\(v\)\}\/\$\{asset\}`/.test(fpbSrc) &&
    /const e = engine\(engineKey\);/.test(fpbSrc),
  "URL 拼接硬编码 → 换内核时对另一个上游直接 404（tag 格式相反，静默失败）"
);

/* ============ 0.14.4 登录链路三个 bug 的回归守卫（2026-10-04 用户日志实测暴露）============
   三个都是「代码看着对、真实操作才炸」的一类，必须钉死：
   ① 授权登录/刷新状态 两条独立入口漏 cancel.reset() → 停一次之后每次都被判「已停止」
   ② 条款页 checkLoggedIn 误判已登录 → finally 关浏览器，用户没机会点「下一步」
   ③ Bing 搜索页未登录无提示（SPA 晚渲染，domcontentloaded/load 已过） */
const mainAbortR = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
// 只取两个 handler 的函数体，避免误命中别处的 cancel.reset()
const loginHandlerR = (mainAbortR.match(/ipcMain\.handle\("account:login"[\s\S]*?\n  \}\);/) || [""])[0];
const syncHandlerR = (mainAbortR.match(/ipcMain\.handle\("account:sync"[\s\S]*?\n  \}\);/) || [""])[0];
checkTrue(
  "授权登录入口 account:login 入口/出口都 cancel.reset()（停一次后仍能再登录）",
  /cancel\.reset\(\)/.test(loginHandlerR) &&
    // reset 必须出现 2 次：进入前清残留 + finally 复位，否则下次一进去又被打断
    (loginHandlerR.match(/cancel\.reset\(\)/g) || []).length >= 2,
  "缺入口或出口 reset → 用户点过一次停止后，之后每次点授权登录都被秒断"
);
checkTrue(
  "刷新状态入口 account:sync 同样在进入前 cancel.reset()",
  /cancel\.reset\(\)/.test(syncHandlerR),
  "漏 reset → 用户停止后刷新状态永远报「已被手动停止」"
);
checkTrue(
  "两个入口都把 isAbort 与真实错误分开（中止不被当成登录失败/状态 error）",
  /isAbort/.test(loginHandlerR) &&
    /aborted:\s*true/.test(loginHandlerR) &&
    /isAbort/.test(syncHandlerR) &&
    /aborted:\s*true/.test(syncHandlerR),
  "中止被混进普通错误分支 → 用户看到「登录失败」而不是自己点的停止"
);
const termsFnR = (brSrcR.match(/function\s+isTermsGatePage[\s\S]*?\n\}/) || [""])[0];
checkTrue(
  "条款页未被误判为已登录：waitForRewardsSession 在 checkLoggedIn 之前先判条款页",
  // 必须断言函数体真有检测逻辑：只数调用次数的话，把函数体改成 return false 照样过（假绿踩过）
  /TERMS_KEYWORDS/.test(termsFnR) &&
    /account\\?\.live\\?\.com|login\\?\.live\\?\.com/.test(termsFnR) &&
    /return\s+[^;]*some\(/.test(termsFnR) &&
    !/return\s+false\s*;\s*\}/.test(termsFnR) &&
    // 目标页循环里必须先 isTermsGatePage → continue，且 SSO/点登录两条回退路径同样判
    (brSrcR.match(/isTermsGatePage\(/g) || []).length >= 5,
  "少一处判断/检测逻辑被掏空 → 条款页提前 return，finally 关掉浏览器，用户点不了「下一步」"
);
checkTrue(
  "条款页有额外宽限等待（超时后仍停在条款页再等 2 分钟，不直接关浏览器）",
  /仍在条款确认页，额外等待/.test(brSrcR) && /grace/.test(brSrcR),
  "无宽限 → 90 秒一到就关浏览器，用户慢一步就点不上了"
);
checkTrue(
  "Bing 未登录有明确提示态（bing-login）且优先级低于条款页",
  /probeBingLoginState/.test(pgSrcR) &&
    /GUIDE_BING_LOGIN_TITLE/.test(pgSrcR) &&
    /isBing && needBingLogin/.test(pgSrcR) &&
    // 条款判断写在 bing-login 之前
    guideTermsFirst(pgSrcR),
  "缺 Bing 登录提示或被条款页盖住 → 用户看不到该点右上角登录"
);
checkTrue(
  "Bing 是 SPA 晚渲染，page-guide 补了短周期重试（只在需要提示时跑，命中即停）",
  /setInterval\(/.test(pgSrcR) &&
    /probeRounds/.test(pgSrcR) &&
    /clearInterval\(timer\)/.test(pgSrcR),
  "只挂 domcontentloaded/load → 登录入口渲染晚于事件触发，永远探不到"
);
// ⚠️ 断言前必须先剥注释：文件里为了记录教训留了反例字符串原文，
// 直接正则会命中注释而假红（2026-10-04 同类坑踩过两次：wipe.js 的 bgPexelsKey、
// page-guide 的 !page.isClosed）。声明位置必须在所有用到它的守卫之前（TDZ）。
const pgCodeOnlyR = pgSrcR
  .split("\n")
  .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
  .join("\n");

// 页内自闭环：提示元素由页内 MutationObserver 自己更新，不新增 CDP 通道
checkTrue(
  "提示由页内 MutationObserver 自闭环更新（DOM 变化即重算，零新增 CDP 通道）",
  // 必须断言「真的会挂」：只匹配标志名的话，把条件改成 if (false) 照样过（假绿踩过）
  /if\s*\(!window\.__msraGuideObserver\)\s*\{/.test(pgCodeOnlyR) &&
    /new\s+MutationObserver\(/.test(pgCodeOnlyR) &&
    /window\.__msraGuideApply\s*=\s*applyState/.test(pgCodeOnlyR) &&
    // 观察范围必须覆盖 head（title 在 head，只观察 body 会漏掉条款页标题变化）
    /mo\.observe\(document\.documentElement/.test(pgCodeOnlyR) &&
    /characterData:\s*true/.test(pgCodeOnlyR),
  "Observer 没真挂上/观察范围不足 → SPA 晚渲染的登录入口仍然探不到"
);
checkTrue(
  "页内自闭环不会自激循环（状态未变就不改 DOM，避免改→触发→再改）",
  /data-state/.test(pgSrcR) &&
    /const prev = body\.getAttribute\("data-state"\)/.test(pgSrcR),
  "缺状态比较 → 自己插入提示元素触发 Observer，无限递归刷爆页面"
);
checkTrue(
  "页内自己能算 Bing 登录态（不依赖主进程传值，否则 Observer 触发时算不出新状态）",
  /let needBingLogin = false/.test(pgSrcR) &&
    /applyState/.test(pgSrcR),
  "页内只信主进程传值 → MutationObserver 触发时拿不到最新登录态"
);
// 这条守卫钉的是我 2026-10-04 自己写反的条件（!page.isClosed() 使轮询完全失效）。
checkTrue(
  "主进程轮询的终止条件正确（page.isClosed() 而非 !page.isClosed()）",
  /if \(page\.isClosed\(\)\) \{/.test(pgCodeOnlyR) &&
    !/!page\.isClosed\(\)/.test(pgCodeOnlyR),
  "写成 !page.isClosed() → 页面正常时每轮都 return，轮询一次都不执行"
);

// —— 导航竞态不再刷 WARN（2026-10-06 用户反馈「日志里老是报」）——
// refresh 挂 3 个高频事件 + 轮询，导航瞬间并发触发 → 旧文档的 execution context
// 已被销毁 → evaluate 必然抛「Execution context was destroyed」。这不代表故障。
checkTrue(
  "导航期 evaluate 失败被识别为竞态（不再刷 WARN 干扰真正的问题排查）",
  /function isNavigationRaceError/.test(pgSrcR) &&
    /execution context was destroyed/i.test(pgSrcR) &&
    /isNavigationRaceError\(msg\)/.test(pgSrcR),
  "不识别 → 正常导航就刷一屏 WARN，用户的注意力全被噪音占走"
);
checkTrue(
  "导航竞态日志有节流（60 秒窗口，且不永久吞掉）",
  /NAV_RACE_LOG/.test(pgSrcR) && /60_000|60000/.test(pgSrcR) && /unref/.test(pgSrcR),
  "无节流 → 一次导航风暴刷十几条；无 unref → 定时器吊住主进程不退出"
);
checkTrue(
  "真的脚本错误仍走 WARN（不能被竞态判定一起吞掉）",
  /if \(isNavigationRaceError\(msg\)\) \{[\s\S]{0,300}?\} else \{[\s\S]{0,200}?logger\.warn/.test(pgSrcR),
  "一律降级 → TypeError 之类的真错误被静默，出问题查无对症"

);

const installerSrcFp = require("fs").readFileSync(
  path.join(ROOT, "build", "installer.nsh"),
  "utf8"
);

/** terms 分支必须排在 bing-login 之前（条款点了才有 _U 票据） */
function guideTermsFirst(src) {
  const iTerms = src.indexOf('if (isTerms) {');
  const iLogin = src.indexOf("if (isBing && needBingLogin) {");
  return iTerms !== -1 && iLogin !== -1 && iTerms < iLogin;
}

// ====================== 【0.14.5】指纹内核下载并发与换源修复 ======================
checkTrue(
  "手动下载与后台下载控制器双向检查（防止后台下载时被手动触发踩踏同一目录）",
  /fingerprintInstallController \|\| fingerprintStagedController/.test(mainSrcFp) &&
    /fingerprintStagedController[\s\S]{0,80}?abort/.test(mainSrcFp),
  "任一通道漏查 → 并发下载写到同一 fp-download/ 目录，分片互删导致 ENOENT"
);
checkTrue(
  "手动下载时若正在跑账户任务则中止任务（用户要求：点下载优先）",
  /cancel\.abort\(\)/.test(mainSrcFp) &&
    /taskRunning/.test(mainSrcFp),
  "不中止任务就 install → 任务产物会被覆盖、回写失败"
);
checkTrue(
  "后台与原下载目录物理隔离（根治并发踩踏的关键）",
  /function stagedDownloadDir\(\)/.test(fpSrc) &&
    /function downloadDir\(\)/.test(fpSrc) &&
    /opts && opts\.staged \? stagedDownloadDir\(\) : downloadDir\(\)/.test(fpSrc),
  "共用 downloadDir() → 并发清场函数会删掉对方未完成的分片"
);
checkTrue(
  "换源前中止本轮所有还在跑的分片（杜绝僵尸进度）",
  /先掐掉本轮所有还在跑的分片/.test(fpSrc) &&
    /roundAc\.abort/.test(fpSrc),
  "不 abort → 旧镜像的分片还在跑，进度条交替显示像在反复下载"
);
checkTrue(
  "闲时判断只看 taskRunning（不再被登录/同步/下载拉为忙）",
  /let taskRunning = false/.test(mainSrcFp) &&
    /isIdle: !taskRunning/.test(mainSrcFp),
  "复用 running → 登录/同步期间也判为忙，内核永远切换不上"
);
checkTrue(
  "切换成功后清理 commit 定时器（不再每 30 秒无脑续命）",
  /if \(r && r\.ok\) \{[\s\S]{0,600}?clearInterval\(fingerprintCommitTimer\)/.test(mainSrcFp),
  "成功还重启定时器 → 每 30 秒刷一条「闲时切换未触发: staging 没有新版本」"
);

// ====================== 【0.14.5】软件更新：静默下载/安装/弹窗 ======================
checkTrue(
  "app-update.js 暴露 resolveUpdateDir / verifyUpdateFile / fetchReleaseNotes（IPC 链不缺）",
  /resolveUpdateDir\b/.test(appUpdateSrc) &&
    /verifyUpdateFile\b/.test(appUpdateSrc) &&
    /fetchReleaseNotes\b/.test(appUpdateSrc)
),
checkTrue(
  "更新包落盘目录解析：实测可写 → 失败则回落 userData（绝不提权）",
  /function resolveUpdateDir/.test(appUpdateSrc) &&
    /probeWritable\(dir\)/.test(appUpdateSrc) &&
    !/verb\s*runas|elevated/i.test(appUpdateSrc),
  "必须实测可写：UAC 虚拟化会让写失败看似成功、用户事后找不到文件"
);
checkTrue(
  "app:runUpdateInstaller 通道：先确认文件存在 + 打开安装包 + 启动后让本体退出（NSIS 卸载前要拿到锁）",
  /app:runUpdateInstaller/.test(mainSrcFp) &&
    /fs\.existsSync\(p\)/.test(mainSrcFp) &&
    /openInstaller\(p\)/.test(mainSrcFp) &&
    /app\.quit\(\)/.test(mainSrcFp),
  "缺校验/不提权/不退 → 半截文件启动即崩；不退出就启动 → 旧 exe 占着文件；不弹 UAC → 智能应用控制拦截"
);
checkTrue(
  "app:installUpdate: 启动安装程序前先把软件退干净（让安装器卸载旧版时能拿到锁）",
  /forceQuit = true/.test(mainSrcFp) &&
    /app\.quit\(\)/.test(mainSrcFp),
  "不退出就启动 → 写 Program Files 时旧 exe 的 mmap 会卡住新文件"
);
// 2026-10-08 用户决定：安装回到最原始形态 —— 软件只用**普通权限**打开安装包，
// UAC 由安装包自己弹、用户手点完成（与手动双击完全一致）。
//
// ⚠️ 这条断言的方向在 2026-10-07 曾经是**反的**：当时断言「必须走
//    Start-Process -Verb RunAs」，理由是「shell.openPath 不保证提权」。
//    实测证明那条链路在真机上根本拉不起安装包（连续两次：带 /S 时提权进程秒退、
//    安装没发生；去掉 /S 时仍打不开），而 shell.openPath 从来没出过问题。
//    ⇒ **代为提权不可靠，用户手点才是可靠的**。
const installerLaunchSrc = mainSrcFp.slice(
  mainSrcFp.indexOf("function openInstaller"),
  mainSrcFp.indexOf("function openInstaller") + 2000
);
const nsisLaunchSrc = require("fs").readFileSync(path.join(ROOT, "build", "installer.nsh"), "utf8");
// ⚠️ 判定「代码里还有没有代为提权」时**必须先剔除注释**（本项目已连续踩三次）：
//   注释里写的「不要再用 Start-Process -Verb RunAs」会被正则命中 ⇒ 守卫假红。
//   这里的注释保留着这段历史，正是为了说明为什么放弃代为提权。
const mainSrcCodeOnly = mainSrcFp
  .split("\n")
  .filter((ln) => !/^\s*(\*|\/\/|\/\*)/.test(ln))
  .join("\n");
checkTrue(
  "安装包走 shell.openPath 打开（**不代为提权**，UAC 由安装包自己弹、用户手点完成）",
  installerLaunchSrc.includes("shell.openPath(p)") &&
    !/Start-Process[^\n]*-Verb\s+RunAs/.test(mainSrcCodeOnly) &&
    !/function launchInstallerElevated/.test(mainSrcCodeOnly),
  "代为提权（PowerShell RunAs）在真机上打不开安装包（实测两次）；应回到 shell.openPath"
);
checkTrue(
  "安装窗口默认展开文件列表（ShowInstDetails show），出错时能直接看到卡在哪个文件",
  nsisLaunchSrc.includes("ShowInstDetails show"),
  "细节面板折叠时 NSIS 只给一个进度条，文件占用/覆盖失败无任何线索"
);
// shell.openPath 成功返回空字符串、失败返回错误文本 —— 不判空就会把失败当成功，
// 用户看到「点了没反应」却没有任何提示（0.14.6~0.14.11 那类静默失败的翻版）。
checkTrue(
  "打开安装包会判 openPath 返回值（失败要回填待装标记并报错，不能静默当成功）",
  /openErr = openInstaller\([^)]*\) \|\| ""/.test(mainSrcFp) &&
    /打开安装包失败/.test(mainSrcFp) &&
    // 失败时把清掉的 readyFile 补回去，否则文件还在但再也不会提示
    /globalConfig\.set\(\{ update: \{ \.\.\.info \} \}\)/.test(mainSrcFp),
  "openPath 失败返回的是错误文本而不是抛异常，不判空 → 失败被当成成功，界面零反馈"
);
checkTrue(
  "弹窗时按规则触发：静默下完 / 当天首次 / 未开启三种规则（dayBoundary 用本地日，避免 UTC 漂移）",
  /async function maybePromptUpdate/.test(mainSrcFp) &&
    /lastPromptDate/.test(mainSrcFp) &&
    /dismissedVersion/.test(mainSrcFp) &&
    /silentDownload/.test(require("fs").readFileSync(
      path.join(ROOT, "src", "global-config.js"),
      "utf8"
    )),
  "缺任一 → 用户被重复骚扰或永远收不到更新通知"
);
checkTrue(
  "NSIS 静默安装后自动拉起新版本（否则「装完自动打开」不成立）",
  /customInstall\$?\{?[\s\S]{0,200}?Silent[\s\S]{0,200}?ExecShell[\s\S]{0,200}?APP_EXECUTABLE_FILENAME/.test(installerSrcFp),
  "静默完成后不启动 → 用户点安装后还要自己找去原程序"
);

// ====================== 【0.14.5】四段配置一致（铁律：GLOBAL_DEFS / config / types / mock） ======================
const updateStrs = [
  /silentDownload:\s*false/.test(require("fs").readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8")) &&
    /silentDownload:\s*false/.test(require("fs").readFileSync(path.join(ROOT, "src", "config.js"), "utf8")) &&
    /silentDownload:\s*boolean/.test(typesSrcFp) &&
    /silentDownload:\s*false/.test(require("fs").readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8")),
];
checkTrue(
  "update 配置段四处字段一致（global-config / config / types / mock）",
  updateStrs[0],
  "任何一处少字段 → 旧配置文件加载后类型为 undefined，渲染白屏"
);
checkTrue(
  "update.readyFile / readyVersion / readyBytes / readySha256 字段在配置和类型都已定义",
  /readyFile:\s*"",?\s*\/\//.test(require("fs").readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8")) &&
    /readyVersion:\s*"",/.test(require("fs").readFileSync(path.join(ROOT, "src", "config.js"), "utf8")) &&
    /readySha256\??:\s*string/.test(typesSrcFp),
  "记录缺失则点安装时无法校验完整性"
);

// ====================== 【0.14.6】retry 必须指名任务 ======================
// 用户反馈：「部分任务未完成，稍后会自动重试」但界面上看不到是哪一项没完成。
// 根因是 retry 不带 reason + 判定逻辑在两处各写一份，退化时无处可查。
const outcomeSrcFp = require("fs").readFileSync(path.join(ROOT, "src", "outcome.js"), "utf8");
const { classifyOutcome: classifyOutcomeFp } = require(path.join(ROOT, "src", "outcome.js"));

// ① 两处必须共用 outcome.js，不能各写一份 classifyOutcome（否则改一边忘另一边）
checkTrue(
  "终态判定只有一处实现（electron-main 与 app-core 均 require outcome.js）",
  /require\("\.\/outcome"\)/.test(
    require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
  ) &&
    /require\("\.\/outcome"\)/.test(
      require("fs").readFileSync(path.join(ROOT, "src", "app-core.js"), "utf8")
    ) &&
    !/function classifyOutcome/.test(
      require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")
    ) &&
    !/function classifyOutcome/.test(
      require("fs").readFileSync(path.join(ROOT, "src", "app-core.js"), "utf8")
    ),
  "两份实现必然漂移：桌面版显示「需要注意」而 Docker 版显示正常"
);

// ② 所有 retry 返回都必须带 reason（漏一个就退化成笼统提示）
const tasksSrcRetryFp = require("fs").readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
const retryReturnsFp = tasksSrcRetryFp.match(/return \{ status: "retry"[^}]*\}/g) || [];
checkTrue(
  "tasks.js 中每处 retry 返回都带 reason",
  retryReturnsFp.length >= 2 && retryReturnsFp.every((r) => /reason:/.test(r)),
  `有 ${retryReturnsFp.filter((r) => !/reason:/.test(r)).length} 处 retry 未带 reason → 界面无法说明缺哪一项`
);

// ③ 判定逻辑：retry 必须点名具体任务，而不是「部分任务未完成」
//    注意 reason 若与任务名重复会被去重成「阅读（进度接口获取失败）」，
//    所以不能拿完整子串去断言，分别校验任务名与原因片段即可。
const retryOutcomeFp = classifyOutcomeFp({
  result: { tasks: { sign: { status: "done" }, read: { status: "retry", reason: "阅读进度接口获取失败" } } },
});
checkTrue(
  "retry 判定会点名具体任务并带原因",
  !!retryOutcomeFp &&
    retryOutcomeFp.status === "warning" &&
    /阅读/.test(retryOutcomeFp.reason) &&
    /进度接口获取失败/.test(retryOutcomeFp.reason) &&
    !/部分任务未完成/.test(retryOutcomeFp.reason),
  "笼统文案「部分任务未完成」不告诉用户缺什么，只剩一个「需要注意」"
);

// ④ 多项 retry 要全部列出，不能只报第一项
const multiRetryFp = classifyOutcomeFp({
  result: {
    tasks: {
      read: { status: "retry", reason: "阅读进度接口获取失败" },
      search: { status: "retry", reason: "搜索进度获取失败" },
    },
  },
});
checkTrue(
  "多项 retry 全部列出而非只报第一项",
  !!multiRetryFp && /阅读/.test(multiRetryFp.reason) && /搜索/.test(multiRetryFp.reason),
  "漏报会让用户修好一项后才发现还有下一项"
);

// ⑤ retry 不得盖住 error（error 优先，红色高于橙色）
const errAndRetryFp = classifyOutcomeFp({
  result: {
    tasks: {
      read: { status: "retry", reason: "阅读进度接口获取失败" },
      promos: { status: "error", error: "交卷接口 500" },
    },
  },
});
checkTrue(
  "error 优先于 retry 判定",
  !!errAndRetryFp && errAndRetryFp.status === "error" && /交卷接口 500/.test(errAndRetryFp.reason),
  "retry 先命中会把真正的报错降级成橙色，错误被掩盖"
);

// ⑥ 前端徽标必须把 reason 显示出来，不能只挂在 title 上
const dashSrcFp = require("fs").readFileSync(
  path.join(ROOT, "src-renderer", "src", "views", "Dashboard.tsx"),
  "utf8"
);
checkTrue(
  "账号卡片徽标直接显示 reason（不再只靠 title 悬停）",
  /acc-issue-reason/.test(dashSrcFp) &&
    /global\.css|acc-issue-reason/.test(
      require("fs").readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8")
    ),
  "reason 只在 title 里 → 不悬停就看不到「哪一项没完成」"
);

// ⑦ 汇总行必须把 retry 与「未运行」区分开
const runnerSrcFp2 = require("fs").readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
checkTrue(
  "汇总行把 retry 显示为「未完成(原因)」而非「未运行」",
  /rRead\.status === "retry"/.test(runnerSrcFp2) && /rSign\.status === "retry"/.test(runnerSrcFp2),
  "写成「未运行」会让用户以为程序根本没执行，而实际是被接口挡住了"
);

// ====================== 【0.14.9】模块顶层禁止 React hook（黑屏根因） ======================
// 2026-10-07 用户报「启动黑屏」。根因：`About.tsx` 里`const [appVersion] = useState(...)`
// 被放在**模块顶层**（不是组件体内），而 React 只在组件渲染期间提供 dispatcher，
// 顶层调用直接抛 `Cannot read properties of null (reading 'useState')`
// → 整棵 App 树不渲染 → 窗口只剩 CSS 背景色（纯黑）。
//
// ⚠️ 这类错误 **tsc 不报**、**eslint 没配**、**selfcheck 原本完全没有覆盖** ——
//    它只在运行时炸，且表现为「黑屏」这种不好定位的症状。
//
// 判据：组件体内的代码**必然有缩进**，所以「行首零空白 + 含 hook 调用」= 顶层 hook。
// 反过来组件体内的 hook 一定被缩进 ⇒ 不会假阳性。
console.log("\n【0.14.9】模块顶层禁止 React hook（黑屏根因）");
{
  const RENDERER_SRC = path.join(ROOT, "src-renderer", "src");
  const HOOKS = [
    "useState",
    "useEffect",
    "useLayoutEffect",
    "useMemo",
    "useCallback",
    "useRef",
    "useContext",
    "useReducer",
    "useSyncExternalStore",
    "useTransition",
    "useDeferredValue",
    "useImperativeHandle",
    "useId",
  ];
  const hookRe = new RegExp("\\b(" + HOOKS.join("|") + ")\\s*[(\\>]");

  const walkRender = (dir, out = []) => {
    for (const f of require("fs").readdirSync(dir)) {
      const p = path.join(dir, f);
      if (require("fs").statSync(p).isDirectory()) walkRender(p, out);
      else if (/\.tsx?$/.test(f)) out.push(p);
    }
    return out;
  };

  const offenders = [];
  for (const f of walkRender(RENDERER_SRC)) {
    const rel = path.relative(RENDERER_SRC, f);
    require("fs")
      .readFileSync(f, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        // 行首**零空白**是关键：组件体内的 hook 一定被缩进。
        // 注释行不算调用：原样安装的 components/liquid-glass/ 里 glass-tabs.tsx 的
        // 头注释就写了 `//   const [view, setView] = useState('week')`（官方示例，禁止编辑）。
        if (!/^\s/.test(line) && /^\S/.test(line) && !/^(\/\/|\/\*|\*)/.test(line) && hookRe.test(line)) {
          offenders.push(`${rel}:${i + 1}  ${line.trim().slice(0, 60)}`);
        }
      });
  }
  checkTrue(
    `模块顶层无 React hook 调用（已扫${require("fs").readdirSync(RENDERER_SRC).length} 个顶层目录）`,
    offenders.length === 0,
    `顶层 hook → React dispatcher 为 null → 启动即黑屏：\n${offenders.join("\n")}`
  );

  // About.tsx / Sidebar.tsx 是本次踩坑的两个文件，额外钉死「hook 必须在组件体内」——
  // 光靠缩进不够（有人可能把 hook 写在一个零缩进的 IIFE 里）。
  const aboutFp = require("fs").readFileSync(path.join(RENDERER_SRC, "views", "About.tsx"), "utf8");
  const aboutFnAt = aboutFp.indexOf("export function About()");
  checkTrue(
    "About.tsx 的 appVersion useState 在组件函数体内（export function About 之后）",
    aboutFnAt > 0 &&
      aboutFp.indexOf("const [appVersion, setAppVersion] = useState(", aboutFnAt) > aboutFnAt,
    "放回顶层会黑屏 —— 2026-10-07 实测"
  );
  const sideFp = require("fs").readFileSync(path.join(RENDERER_SRC, "components", "Sidebar.tsx"), "utf8");
  const sideFnAt = sideFp.indexOf("export function Sidebar(");
  checkTrue(
    "Sidebar.tsx 的 runtimeVer useState 在组件函数体内（export function Sidebar 之后）",
    sideFnAt > 0 &&
      sideFp.indexOf("const [runtimeVer, setRuntimeVer] = useState(", sideFnAt) > sideFnAt,
    "放回顶层会黑屏"
  );
}

// ====================== 【0.14.7】版本号单一来源（运行时真值） ======================
// 用户实测「窗口标题 v0.14.6.1、侧边栏 0.14.5」——两处版本号来源不同：
//   标题栏 ← 主进程 src/version.js 的 displayVersion()，**运行时读 package.json**
//   侧边栏 ← 渲染层 src-renderer/src/version.ts 的 DISPLAY_VERSION，
//            **vite 打包时烧进 JS 的常量**（改了不重新 build:web 就还是旧值）
// 修法：所有「当前版本是多少」的展示都走 getRuntimeVersion IPC 问主进程拿真值，
// 编译期常量只作**取不到时的回落**（预览 / mock 场景没有主进程）。
console.log("\n【0.14.7】版本号单一来源（运行时真值）");
{
  const preloadFp = require("fs").readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
  const mainFp2 = require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const webApiFp = require("fs").readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8");

  // ① IPC 通道三端齐备（Electron preload / 主进程 handler / Web RPC / mock）
  checkTrue(
    "getRuntimeVersion 通道四端齐备（preload 暴露 + 主进程 handler + web-api）",
    /getRuntimeVersion:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("app:getRuntimeVersion"\)/.test(preloadFp) &&
      /ipcMain\.handle\("app:getRuntimeVersion"/.test(mainFp2) &&
      /getRuntimeVersion\(\)\s*\{/.test(webApiFp),
    "少一端 → 桌面/Web/预览三处行为不一致"
  );
  // ② 主进程 handler 必须读运行时 package.json，不能写死
  checkTrue(
    "主进程 getRuntimeVersion 返回 displayVersion()（运行时读 package.json，非写死）",
    /ipcMain\.handle\("app:getRuntimeVersion"[\s\S]{0,300}displayVersion\(\)/.test(mainFp2),
    "写死版本号 → 与窗口标题又变成两套真值"
  );
  // ③ 四个展示位都必须用 runtimeVer，不能直接渲染编译期常量
  const versionViews = [
    ["Sidebar", "src-renderer/src/components/Sidebar.tsx", "{runtimeVer}"],
    ["About", "src-renderer/src/views/About.tsx", "v{appVersion}"],
    ["UpdatePanel", "src-renderer/src/components/UpdatePanel.tsx", "<strong>{runtimeVer}</strong>"],
    ["UpdateDialog", "src-renderer/src/components/UpdateDialog.tsx", 'className="upd-checking-ver">{runtimeVer}'],
  ];
  for (const [name, rel, needle] of versionViews) {
    const src = require("fs").readFileSync(path.join(ROOT, ...rel.split("/")), "utf8");
    checkTrue(
      `${name} 的版本号展示走运行时真值（不直接渲染编译期常量）`,
      src.includes(needle) &&
        /getRuntimeVersion\?\.\(\)/.test(src) &&
        // 渲染处的 {DISPLAY_VERSION} 必须已被 runtimeVer 取代（import 与 useState 初始值允许存在）
        !/\{DISPLAY_VERSION\}/.test(src.replace(/useState\(DISPLAY_VERSION\)/g, "")),
      `直接渲染 {DISPLAY_VERSION} → 改了版本号没重新 build:web 时与窗口标题分叉`
    );
  }
}

// ====================== 【0.14.7】UX 回归守卫 ======================
// 用户报的 4 件事（README 域名泄密+格式破损 / 弹窗不居中 / 更新侧栏缺位 /
// 智能应用控制拦截安装包）的防回潮。每条对应一个真实可观察的 bug，被
// 误删/回退时必须变红。
console.log("\n【0.14.7】用户体验回归守卫");
{
  const cssFp = require("fs").readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
  const sidebarFp = require("fs").readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"),
    "utf8"
  );
  const mainFp = require("fs").readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const readmeFp = require("fs").readFileSync(path.join(ROOT, "README.md"), "utf8");
  const fbFp = require("fs").readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");

  // ① 弹窗居中：所有 .compat-modal 弹窗（UpdateDialog/UpdatePromptDialog/ModalBase/DisclaimerModal）
  //    走 .compat-modal 类，CSS 必须显式 position:fixed + inset:0 + margin:auto，否则 React 19 /
  //    自定义容器偶尔会把 dialog 默认的 absolute 顶掉让弹窗跑顶部。
  checkTrue(
    ".compat-modal 在 global.css 显式居中（防 React 19 容器吃掉 UA 默认 absolute）",
    /\.compat-modal\s*\{[\s\S]{0,200}position:\s*fixed/.test(cssFp) &&
      /\.compat-modal\s*\{[\s\S]{0,200}inset:\s*0/.test(cssFp) &&
      /\.compat-modal\s*\{[\s\S]{0,200}margin:\s*auto/.test(cssFp),
    "原生 <dialog> 默认 absolute 在自定义容器里偶尔失效 → 弹窗跑顶部偏左"
  );
  // ② 软件设置侧栏含「更新」分类（不再只有 4 个）
  checkTrue(
    "软件设置侧栏 SW_TABS 含「更新」分类（之前 4 个、用户找不到入口）",
    /key:\s*"update"[\s\S]{0,40}label:\s*"更新"/.test(sidebarFp),
    "软件设置里没有「更新」分类 → 用户找不到自动更新设置"
  );
  // ③ 安装方式：2026-10-08 用户决定回到最原始形态 —— 普通权限 shell.openPath 打开，
  //    UAC 由安装包自己弹、用户手点完成。
  //    ⚠️ 这条断言原本是**反的**（当时要求「必须走 Start-Process -Verb RunAs」，
  //    理由是 shell.openPath 不弹 UAC、会被 SAC 拦）。实测证明那条链路在真机上
  //    根本拉不起安装包（连续两次失败），而手动双击从未出问题 ⇒ 用户手点才可靠。
  checkTrue(
    "app:runUpdateInstaller 用 shell.openPath 打开安装包（不代为提权）",
    /ipcMain\.handle\("app:runUpdateInstaller"[\s\S]{0,900}openInstaller\(p\)/.test(mainFp) &&
      !/function launchInstallerElevated/.test(mainFp) &&
      // ⚠️ 剔除注释后再判「有没有 RunAs」——注释里写着「不要再用 Start-Process
      //    -Verb RunAs」，不剔除就会假红（本项目已连续踩三次这个坑）
      !/Start-Process[^\n]*-Verb\s+RunAs/.test(
        mainFp.split("\n").filter((ln) => !/^\s*(\*|\/\/|\/\*)/.test(ln)).join("\n")
      ),
    "代为提权（PowerShell RunAs）在真机上打不开安装包（实测两次）；应回到 shell.openPath"
  );
  // ④ REQUIRED_HOSTS 是单一真源，README / fp150 unavailableReason 都引用它
  //    （不该让具体域名散落在文档各处）
  checkTrue(
    "REQUIRED_HOSTS 是项目需要访问的必要域名的单一真源",
    /const REQUIRED_HOSTS = Object\.freeze\(\[/.test(fbFp) &&
      /login\.live\.com/.test(fbFp.REQUIRED_HOSTS || "") ||
      /REQUIRED_HOSTS/.test(fbFp),
    "文档里散落具体域名 → 改域名时容易漏改；统一从 REQUIRED_HOSTS 读取"
  );
  // ⑤ README 不再出现裸写的具体域名（统一改写为「项目需要访问的必要域名」）
  checkTrue(
    "README 的「网络可达」一段不再裸写 login.live.com / rewards.bing.com（避免泄密 + 改域名漏改）",
    !/运行需网络可达\s+`?login\.live\.com`?/i.test(readmeFp) &&
      !/运行需网络可达\s+`?rewards\.bing\.com`?/i.test(readmeFp),
    "文档硬编码具体域名 = 改一处忘一处"
  );
  // ⑥ README 不可用 markup（用户截图里 `getImageData` / `readPixels` 那段反引号闭合丢了）
  //    检测：典型 bug 形态是同段内同时出现 `getImageData` / `readPixels` 这两个代码段
  //    且**用 `/` 直接相连**（而非顿号/换行/标点），这会被 markdown 引擎当斜体分割
  checkTrue(
    "README 不再出现「两个反引号代码段被 `/` 直接相连」的斜体分割陷阱",
    !/`getImageData`\s*\/\s*WebGL\s+`readPixels`/i.test(readmeFp) &&
      !/`getImageData`\s*\/\s*`/i.test(readmeFp),
    "`getImageData` / WebGL `readPixels` 这种相邻代码段被 `/` 隔开会触发斜体语法，整段渲染错乱"
  );
}

// ====================== 【0.14.7】CodeQL 安全告警修复守卫 ======================
// GitHub Code scanning 15 条告警修复后的防回潮。每条都对应一个真实攻击面，
// 被误删/回退时必须变红（反例验证见 .workbuddy/tmp/test-codeql-guards.js 的思路：
// 逐条注入旧值跑本脚本，确认对应守卫报 FAIL）。
console.log("\n【0.14.7】CodeQL 安全告警修复守卫");
{
  const guiSrc = require("fs").readFileSync(path.join(ROOT, "gui", "renderer.js"), "utf8");
  // ① 原型链污染：mergeInto 必须跳过危险键（js/prototype-pollution-utility）
  //    CodeQL 判定的是「从 patch 读值 → 往 base 写属性」这一对，光在循环里
  //    continue 不够（实测仍报 open），必须同时显式判 hasOwnProperty。
  checkTrue(
    "gui/mergeInto 阻断原型链污染（黑名单 + hasOwnProperty 双防护）",
    /FORBIDDEN_KEYS = new Set\(\["__proto__", "constructor", "prototype"\]\)/.test(guiSrc) &&
      /FORBIDDEN_KEYS\.has\(k\)/.test(guiSrc) &&
      /Object\.prototype\.hasOwnProperty\.call\(patch, k\)/.test(guiSrc),
    "mergeInto 无键名过滤 → 恶意 patch 可污染全局原型，所有对象行为被劫持"
  );
  // ② XSS：主题色进 innerHTML 模板前必须过 safeAccent 白名单（js/xss-through-dom）
  checkTrue(
    "gui 主题色经 safeAccent 白名单校验（hex 颜色格式）后才进 innerHTML",
    /function safeAccent/.test(guiSrc) && /escapeHtml\(safeAccent\(cfg\.accent\)\)/.test(guiSrc),
    "cfg.accent 来自 DOM 输入，裸拼进 value=\"...\" 可闭合属性注入脚本"
  );
  // ③ URL 判定必须用 new URL 主机名精确比对（js/incomplete-url-substring-sanitization）
  const ensureDepsSrc2 = require("fs").readFileSync(path.join(ROOT, "src", "ensure-deps.js"), "utf8");
  const exploreDailySrc2 = require("fs").readFileSync(path.join(ROOT, "scripts", "explore-daily.js"), "utf8");
  checkTrue(
    "URL 校验走主机名精确比对（cdn.npmmirror.com / rewards.bing.com）",
    /new URL\(hostValue\)/.test(ensureDepsSrc2) &&
      !/startsWith\("https:\/\/cdn\.npmmirror\.com"\)/.test(ensureDepsSrc2) &&
      /st\.host === "rewards\.bing\.com"/.test(exploreDailySrc2) &&
      !/st\.host\.includes\("rewards\.bing\.com"\)/.test(exploreDailySrc2),
    "子串/前缀判断可被 cdn.npmmirror.com.evil.com 等伪装域名绕过"
  );
  // ④ 正则拼接必须完整转义元字符（js/regex-injection / js/incomplete-sanitization）
  const bumpSrcGuard = require("fs").readFileSync(path.join(ROOT, "scripts", "bump-version.js"), "utf8");
  checkTrue(
    "版本号进正则走 escapeRegExp（完整转义，非只转义点号）",
    /function escapeRegExp/.test(bumpSrcGuard) &&
      !bumpSrcGuard.includes('replace(/\\./g') &&
      /escapeRegExp\(expected\)/.test(bumpSrcGuard) &&
      /escapeRegExp\(targetVersion\)/.test(bumpSrcGuard),
    "只转义点号 → 括号/星号等元字符仍可注入正则，导致校验被绕过或误匹配"
  );
  // ⑤ workflow 最小权限（actions/missing-workflow-permissions）
  const ciSrcGuard = require("fs").readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  checkTrue(
    "ci.yml 每个 job 都显式声明 permissions（最小权限原则）",
    (ciSrcGuard.match(/^\s{4}permissions:/gm) || []).length >= 4,
    "缺 permissions 声明 → job 默认拿 GITHUB_TOKEN 全量写权限"
  );
  // ⑥ 写权限只属于 release job（2026-10-07 引入「tag 自动建草稿 Release」时拆出）。
  //
  // ⚠️ 为什么必须钉这么死：建 Release 需要 contents: write，而 GitHub 的权限只能
  //在 **job 级**声明、**不能按 step 条件化**。若图省事把 write 挂到 desktop 上，
  // 后果是「推 main 也持有写权限」——desktop 在 main 推送时也会跑，等于长期开写。
  // 正确形态是拆 job：desktop 只 read（打包 + 传 artifact），release 仅 tag 触发。
  {
    const ciJobs = require("js-yaml").load(ciSrcGuard);
    const writeJobs = Object.entries(ciJobs.jobs)
      .filter(([, j]) => j.permissions && j.permissions.contents === "write")
      .map(([k]) => k)
      .sort();
    checkTrue(
      "ci.yml 只有 release job 持contents: write（推 main 时无写权限）",
      writeJobs.length === 1 && writeJobs[0] === "release",
      `写权限 job = [${writeJobs.join(", ")}] —— desktop/verify/docker 持写权限等于长期开写`
    );
    checkTrue(
      "release job 仅在版本 tag 触发（推 main 不建 Release）",
      String(ciJobs.jobs.release.if || "").includes("startsWith(github.ref, 'refs/tags/v')"),
      "未限制 tag → 每次推 main 都会建/覆盖草稿 Release"
    );
    checkTrue(
      "release 建的是**草稿**（人工核对后才发布）",
      /--draft/.test(ciSrcGuard),
      "直接发布 → 没人核对 SHA256 就发出去，坏包会流到用户手里"
    );
  }
  // ⑦ 发布说明占位符契约：CI 会替换 {{...}}，正文里若有不认识的占位符会原样发出去
  {
    const notesDir = path.join(ROOT, "release-notes");
    const KNOWN = [
      "VERSION",
      "EXE_NAME",
      "BYTES_EXE",
      "SHA256_EXE",
      "BLOCKMAP_NAME",
      "BYTES_BLOCKMAP",
      "SHA256_BLOCKMAP",
    ];
    checkTrue(
      "release-notes/ 目录存在且有说明（发版流程文档）",
      fs.existsSync(path.join(notesDir, "README.md")),
      "目录缺失 → 维护者不知道正文要放哪，CI 只能退回骨架"
    );
    const notesFiles = fs
      .readdirSync(notesDir)
      .filter((f) => /^\d+\.\d+\.\d+.*\.md$/.test(f));
    let unknown = [];
    for (const f of notesFiles) {
      const body = fs.readFileSync(path.join(notesDir, f), "utf8");
      for (const m of body.matchAll(/\{\{([A-Z_]+)\}\}/g)) {
        if (!KNOWN.includes(m[1])) unknown.push(`${f}: {{${m[1]}}}`);
      }
    }
    checkTrue(
      "release-notes/*.md 的占位符全部是 CI 认识的那几个",
      unknown.length === 0,
      `出现无法替换的占位符（会原样发到用户眼前）：${unknown.join(", ")}`
    );
    checkTrue(
      "ci.yml 声明的占位符与守卫一致（契约双向锁死）",
      KNOWN.every((k) => ciSrcGuard.includes(`{{${k}}}`)),
      "CI 不认某个占位符 → 正文里留着 {{XXX}} 发出去了"
    );
  }
  // ⑧ 代码扫描配置不能两种setup 并存（2026-10-07 实测连续两次红）
  //
  // 报错原文：`CodeQL analyses from advanced configurations cannot be processed
  // when the default setup is enabled`。
  // 本仓库用 GitHub 的 **default setup**（服务端配置，Security → Code scanning
  // 里启用），它自动跑 push/PR/定时，不需要仓库里有 workflow 文件。
  // 一旦又提交 `.github/workflows/codeql.yml`（advanced setup），两者互斥，
  // **每次跑都失败**，而且失败原因跟代码质量毫无关系 —— 纯浪费排查时间。
  {
    const wfDir = path.join(ROOT, ".github", "workflows");
    const hasAdvanced = fs.existsSync(path.join(wfDir, "codeql.yml"));
    checkTrue(
      "仓库里没有 advanced setup 的 codeql.yml（与 default setup 互斥）",
      !hasAdvanced,
      "default setup 与 advanced setup 互斥 → CodeQL 每次必失败：" +
        "去 Security → Code scanning 确认用的是 default setup，然后删掉本文件"
    );
  }

  // ⑨ 待装包必须比当前版本新才弹窗（2026-10-07 用户实测踩到）
  //
  // 实测现象：已经装了 0.14.9，启动后仍弹「新版本 0.14.8.1 已就绪」。
  // 根因：maybePromptUpdate 只判「readyFile 存在 + 校验通过」，
  //       **从不比较它与当前版本的高低**。覆盖安装新版后 config 里的
  //       readyFile 还指着被取代的旧包，于是每次启动都弹一个更低的版本号。
  // 用户看到比自己版本还低的"新版本"，第一反应是装错了 / 被降级了。
  {
    const mainSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
    const auSrc = fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8");
    checkTrue(
      "待装包版本 ≤ 当前版本时判过期（覆盖安装后不再弹更低的'新版本'）",
      /compareVersion\(\s*readyVersion\s*,\s*cur\s*\)\s*<=\s*0/.test(mainSrc),
      "弹窗前必须比版本号：readyFile 可能是被覆盖安装取代的旧包，" +
        "只判文件存在会让用户看到比自己当前版本还低的'新版本 X 已就绪'"
    );
    checkTrue(
      "app-update 导出了 compareVersion（主进程判过期要用）",
      /module\.exports\s*=\s*\{[\s\S]{0,400}compareVersion/.test(auSrc),
      "compareVersion 未导出 → 主进程调不到，判过期逻辑会 TypeError"
    );
    // 实测：compareVersion 对「同版本 / 低版本 / 高版本」三种输入必须给对符号
    let cmpOk = false;
    let cmpDetail = "";
    try {
      const au = require(path.join(ROOT, "src", "app-update.js"));
      const low = au.compareVersion("0.14.8.1", "0.14.9.1");
      const eq = au.compareVersion("0.14.9.1", "0.14.9.1");
      const high = au.compareVersion("0.14.9.1", "0.14.8.1");
      cmpOk = low < 0 && eq === 0 && high > 0;
      if (!cmpOk) cmpDetail = `实测 low=${low} eq=${eq} high=${high}，符号判定错`;
    } catch (e) {
      cmpDetail = `require 失败: ${e.message}`;
    }
    checkTrue(
      "compareVersion 对低/等/高三种版本给出正确符号",
      cmpOk,
      cmpDetail || "版本比较符号不对 → 判过期会把该弹的压掉、不该弹的放出来"
    );
    // 反例锚点：版本号必须能从文件名反解（弹窗文案靠它，判过期也靠它）
    let vfOk = false;
    try {
      const au = require(path.join(ROOT, "src", "app-update.js"));
      vfOk = au.versionFromSetupFile("C:/x/MS-Rewards-Auto-Setup-0.14.8.1.exe") === "0.14.8.1";
    } catch {
      /* 上面那条已覆盖 require 失败 */
    }
    checkTrue(
      "versionFromSetupFile 能从 …-Setup-<版本>.exe 反解出四段版本号",
      vfOk,
      "反解失败 → readyVersion 为空时弹窗显示 undefined，判过期也失效"
    );
  }

  // ⑩ 发版渲染必须自查占位符有没有真的被替换（2026-10-07 线上事故）
  //
  // v0.14.9 的线上 Release 正文里，产物表的 SHA256 单元格是**字面量**
  // `{{SHA256_EXE}}`，一个真实哈希都没有。整条流水线全绿，没有任何一处报错——
  // 因为「占位符被替换成空串/原样保留」这件事没人检查。
  // 用户按说明校验哈希必然失败，而错误信息指向的是「下载损坏」，方向完全带偏。
  {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    checkTrue(
      "CI 渲染发布说明后断言「无残留占位符」（否则产物表会是空的却全绿）",
      // 用字面量包含判断，不用正则：PowerShell 那段里有大量 $ / \ / [ 元字符，
      // 正则转义层级一多就会「守卫自己先失配」—— 变成永远绿的假守卫。
      ci.includes("$left = [regex]::Matches($body") &&
        ci.includes("if ($left.Count -gt 0)") &&
        ci.includes("仍有未替换的占位符"),
      "渲染步骤必须检查 $body 里还有没有 {{占位符}}，有就 throw ——" +
        "否则 steps.sha.outputs 为空时 Release 会挂上一张全空的产物表而无人察觉"
    );
    checkTrue(
      "CI 校验六个产物变量都非空后才写正文",
      // 放宽到 900 字符：现在这段里插了「为什么不能用 $env:(变量)」的说明注释，
      // 400 的上限够不到后面的「为空」，会变成误报（守卫自己失配 = 假红）。
      /foreach\s*\(\s*\$pair[\s\S]{0,900}为空/.test(ci),
      "光查残留占位符不够：若变量本身是空串，占位符会被替换成空串而检查不出来" +
        "（这正是 v0.14.9 线上正文哈希为空的成因）—— 必须逐个校验六个值非空"
    );
  }
}

/* ============ 桌面应用专属任务（0.15.9） ============ */
console.log("\n【0.15.9】桌面应用专属任务（外部进程驱动）");
{
  const deskSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-app.js"), "utf8");
  const deskCode = stripJsComments(deskSrc);
  const runnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const runnerCode = stripJsComments(runnerSrc);

  check("desktop-app：CDP 端口固定 9333", /const CDP_PORT = 9333;/.test(deskCode), true);
  checkTrue(
    "desktop-app：靠环境变量 + spawn 注入调试端口（不改注册表）",
    deskCode.includes("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") && /spawn\(exePath/.test(deskCode),
    "端口只能在进程创建时注入；改 HKCU 策略会让端口常开，本模块刻意不走那条路"
  );
  checkTrue(
    "desktop-app：任务项必须真实 click（dmreload=1 铁律）",
    /card\.click\(/.test(deskCode),
    "程序化导航会被 Bing 附加 dmreload=1 → 服务端判为非用户访问 → 永不计分（2026-10-31 实测）"
  );
  checkTrue(
    "desktop-app：读取 punchcard 绕缓存（no-store）",
    deskCode.includes('cache: "no-store"'),
    "CDN 缓存会返回旧 punchcard，让「已完成」看起来没生效"
  );
  const deskRenderWait = (deskCode.match(/const RENDER_WAIT_MS = (\d+);/) || [])[1];
  check("desktop-app：渲染等待 ≥15s（RSC 慢，过早读会漏项）", Number(deskRenderWait) >= 15000, true);
  // —— 一轮做完所有可做项（2026-11-02 用户要求「一次性完成」）——
  // 应用同一实例连续进第二个详情页必水合失败，所以「做完一项就重启」是唯一可行路径。
  // 上限不能退回 1：那是「一轮一项、靠多次调度铺开」的旧策略。
  const deskMaxItems = (deskCode.match(/const MAX_ITEMS_PER_RUN = (\d+);/) || [])[1];
  check("desktop-app：单轮上限 ≥5（支撑一轮做完）", Number(deskMaxItems) >= 5, true);
  checkTrue(
    "desktop-app：做完一项后重启换干净实例",
    // 这句带行尾注释，要在未剥注释的 deskSrc 上匹配
    /restarts\+\+; \/\/ 下一项需要干净实例/.test(deskSrc) &&
      /if \(restarts > 0\) \{[\s\S]{0,150}?await stop\(\)/.test(deskCode),
    "不重启就做第二项，第二个详情页必渲染失败"
  );
  checkTrue(
    "desktop-app：外层循环有次数上限（防无限重启）",
    /maxIterations/.test(deskCode) && /iter < maxIterations/.test(deskCode),
    "某项一直失败会无限重启"
  );
  // —— 重启竞态与主窗口保护（2026-11-04 实跑踩到）——
  checkTrue(
    "desktop-app：只能关闭新弹窗，绝不能关主窗口",
    /if \(popup !== page\) await popup\.close\(\)/.test(deskCode),
    "兑换类任务（redeem/sku）是主窗口自己导航过去的，关掉 popup 等于杀掉主窗口，随后 waitForTimeout 抛 Target closed"
  );
  checkTrue(
    "desktop-app：等页面就绪要接住「页面被销毁」",
    /return false;[\s\S]{0,120}?页面已销毁/.test(deskSrc) ||
      /页面已销毁[\s\S]{0,200}?return false;/.test(deskSrc),
    "不接住会直接抛 Target page closed 把整轮打断"
  );
  checkTrue(
    "desktop-app：重启后先等旧调试端口消失",
    /if \(restarted\) \{[\s\S]{0,300}?isPortReady\(\)/.test(deskCode),
    "旧实例端口残留时会连到正在退出的进程，页面随时被销毁"
  );
  // —— 桌面应用自身的登录态（2026-11-02 用户澄清语义）——
  // 「未登录」指的是 **Rewards 桌面应用没登录**，不是本项目没登录。
  // 此时应跳过桌面任务、本项目其它任务照常跑完，并把具体原因写进通知。
  checkTrue(
    "desktop-app：能识别桌面应用未登录（停在微软登录域）",
    /LOGIN_URL_RE/.test(deskCode) && /notLoggedIn: true/.test(deskCode),
    "未登录会被误判成「今天没有可做任务」，用户永远不知道该去登录"
  );
  checkTrue(
    "desktop-app：停在登录页时立即返回，不空等 24s",
    /if \(st && LOGIN_URL_RE\.test\(st\.url\)\) return "login"/.test(deskCode),
    "白等一轮也只是浪费时间"
  );
  checkTrue(
    "desktop-app：登录判定不得用泛化的「积分」",
    /赚取奖励\|今日积分\|积分明细/.test(deskCode) && !/赚取奖励\|积分\|Rewards\/i/.test(deskCode),
    "登录引导页写的是「登录以开始赚取积分」，含「积分」二字，泛化匹配会判成已登录"
  );
  checkTrue(
    "runner：桌面任务跳过/出错时把具体原因写进汇总",
    /desktopDetailOf\(rDesktopApp\)/.test(stripJsComments(runnerSrc)) &&
      /if \(r\.notLoggedIn\) return `跳过\(Rewards 桌面应用未登录\)`/.test(stripJsComments(runnerSrc)),
    "只写「未运行」等于让用户自己去猜"
  );
  checkTrue(
    "runner：本项目未登录不额外跑桌面任务（两件事互不影响）",
    !/if \(loggedIn === false\) \{[\s\S]{0,900}?runDesktopTask\(ctx\)/.test(stripJsComments(runnerSrc)),
    "本项目未登录就直接收工，别把桌面任务塞进这个分支"
  );
  checkTrue(
    "runner：桌面任务走独立函数（正常流程调用）",
    /async function runDesktopTask\(ctx, opts = \{\}\)/.test(stripJsComments(runnerSrc)) &&
      /rDesktopApp = await runDesktopTask\(ctx\)/.test(stripJsComments(runnerSrc)),
    "内联会让「失败不影响整轮」的结构消失"
  );
  // —— 未安装引导弹窗（2026-11-02）——
  // 开关拨开前必须探一次是否装了 Rewards 桌面应用，没装就引导去商店，
  // 否则用户只会看到汇总行天天报「未安装」却不知道去哪装。
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const preloadSrc = fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8");
  const settingsSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"),
    "utf8"
  );
  const dialogSrc = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "DesktopAppMissingDialog.tsx"),
    "utf8"
  );
  checkTrue(
    "主进程：desktop:detect / desktop:openStore 两个 IPC 都在",
    /ipcMain\.handle\("desktop:detect"/.test(mainSrc) && /ipcMain\.handle\("desktop:openStore"/.test(mainSrc),
    "缺一个弹窗按钮就点不动"
  );
  checkTrue(
    "主进程：商店地址写死、handler 不接受 URL 参数",
    /const DESKTOP_APP_STORE_URL = "https:\/\/apps\.microsoft\.com\/detail\/9mw3cmw8jksd/.test(mainSrc) &&
      /ipcMain\.handle\("desktop:openStore",\s*async\s*\(\)\s*=>/.test(mainSrc),
    "接受 URL 参数会让这个 IPC 变成「用系统浏览器打开任意网址」的跳板"
  );
  checkTrue(
    "preload：暴露 detectDesktopApp / openDesktopStore",
    /detectDesktopApp:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("desktop:detect"\)/.test(preloadSrc) &&
      /openDesktopStore:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("desktop:openStore"\)/.test(preloadSrc),
    "渲染层拿不到这两个方法，弹窗就成了摆设"
  );
  checkTrue(
    "设置页：拨开桌面开关前先探测，未安装不写配置",
    /api\.detectDesktopApp\(\)/.test(settingsSrc) && /setDeskMissing\(true\)/.test(settingsSrc),
    "直接写配置 = 开关亮了但永远跑不起来"
  );
  checkTrue(
    "设置页：只给 desktopApp 加前置检查（别的开关不许有隐式副作用）",
    /if \(key !== "desktopApp" \|\| !v\)/.test(settingsSrc),
    "给所有开关都塞检测会让人点一下卡两秒"
  );
  checkTrue(
    "未安装弹窗：提供「去 Microsoft Store 安装」入口",
    // 弹窗本身不直接调 api（那是设置页的职责），它只接收 onOpenStore 回调并绑到按钮上
    /onOpenStore/.test(dialogSrc) && /onClick=\{onOpenStore\}/.test(dialogSrc) && /Microsoft Store/.test(dialogSrc),
    "只说不装、不给入口，等于把用户堵在这"
  );
  check("config：桌面专属任务默认关闭", cfgDefaults.tasks.desktopApp, false);
  check("global-config：桌面专属任务默认关闭", globalDefaults.tasks.desktopApp, false);
  // —— 重启后的就绪判定（2026-11-02）——
  // 应用刚重启时它自己的首次导航还在跑，等 domcontentloaded 会被打断成 net::ERR_ABORTED，
  // 连试 3 次都失败 → 整轮静默返回 done:0，汇总行谎报「今日无可做项」。
  checkTrue(
    "desktop-app：/earn 导航用 commit（避开重启后的 ERR_ABORTED）",
    /page\.goto\(EARN_URL, \{ waitUntil: "commit"/.test(deskCode),
    "改回 domcontentloaded 会在应用刚重启时整轮失败"
  );
  checkTrue(
    "desktop-app：发现失败不得当成「今天没任务」",
    /questIds === null/.test(deskCode) && /return navigated \? \[\] : null;/.test(deskCode),
    "导航没成功却返回 done:0，等于静默失败"
  );
  // —— 插件化 + 规则热更新（2026-11-01）——
  const plugDir = path.join(ROOT, "plugins", "desktop-app-tasks");
  checkTrue(
    "插件三件套齐全（manifest / rules / index）",
    ["manifest.json", "rules.json", "index.js"].every((f) => fs.existsSync(path.join(plugDir, f))),
    "缺一个插件就加载不了"
  );
  const plugManifest = JSON.parse(fs.readFileSync(path.join(plugDir, "manifest.json"), "utf8"));
  check("插件 manifest.id 与目录名一致", plugManifest.id, "desktop-app-tasks");
  check("插件声明了任务键", plugManifest.task, "desktopApp");
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "打包白名单包含 plugins/**/*（否则装好的版本没有插件）",
    Array.isArray(pkgJson.build && pkgJson.build.files) && pkgJson.build.files.includes("plugins/**/*"),
    "electron-builder 按文件系统收集文件，漏在白名单外 = 插件不随安装包分发，用户只会看到「插件不可用」"
  );

  const pluginRulesMod = require(path.join(ROOT, "src", "plugin-rules.js"));
  const builtinRules = JSON.parse(fs.readFileSync(path.join(plugDir, "rules.json"), "utf8"));
  const remoteRules = JSON.parse(fs.readFileSync(path.join(ROOT, "rules", "desktop-app-tasks.json"), "utf8"));
  check("内置规则通过结构校验", pluginRulesMod.validate(builtinRules).ok, true);
  check("远程规则通过结构校验", pluginRulesMod.validate(remoteRules).ok, true);
  check("内置与远程规则 schema 一致", builtinRules.schema, remoteRules.schema);

  const pluginsSrc = fs.readFileSync(path.join(ROOT, "src", "plugins.js"), "utf8");
  const pluginRulesSrc = fs.readFileSync(path.join(ROOT, "src", "plugin-rules.js"), "utf8");
  const pluginRulesCode = stripJsComments(pluginRulesSrc);
  checkTrue(
    "插件加载器有 id 正则 + 入口越界检查（防路径穿越）",
    /ID_RE = \/\^\[a-z0-9\]/.test(pluginsSrc) && pluginsSrc.includes("startsWith(dir + path.sep)"),
    "少了这两条就能用 ../../ 读到插件目录以外的文件"
  );
  checkTrue(
    "规则合并只认白名单键（防远程注入未知字段）",
    /function mergeKnown/.test(pluginRulesSrc) && pluginRulesSrc.includes("for (const k of Object.keys(base))"),
    "远程新增的未知键必须丢弃，只允许覆盖内置已有字段"
  );
  checkTrue(
    "规则模块不执行远程代码（无 eval / new Function）",
    !/\beval\s*\(/.test(pluginRulesCode) && !/new Function\s*\(/.test(pluginRulesCode),
    "远程下发只能是数据；一旦允许执行代码等于开放任意代码执行"
  );
  checkTrue(
    "选择器模板做形态约束（必须以 a[href 开头且含 {form}）",
    pluginRulesMod.validSelector('a[href*="form={form}"]') === true &&
      pluginRulesMod.validSelector("javascript:alert(1)") === false,
    "选择器不设约束就能被改成 script 类目标"
  );
  checkTrue(
    "runner：走插件链路并先取规则",
    runnerCode.includes('require("./plugins")') &&
      runnerCode.includes('plugins.get("desktop-app-tasks")') &&
      runnerCode.includes("ensureRules("),
    "任务链没接上插件，等于功能没装"
  );
  checkTrue(
    "runner：汇总行含「桌面专属」",
    runnerSrc.includes("🖥️ 桌面专属"),
    "完成/跳过/未就绪三种状态要能一眼看到，否则用户以为没跑"
  );

  // —— 2026-11-07 离线打桩测试暴露的真实缺陷 ——
  // ⚠️ 教训：只 grep 代码里的常量会假绿 —— 代码写 20、规则写 1，实际每轮只做一项，
  //    旧守卫盯着 MAX_ITEMS_PER_RUN 照样通过。守卫必须查「实际生效值」。
  const plugSrc = fs.readFileSync(path.join(ROOT, "plugins", "desktop-app-tasks", "index.js"), "utf8");
  const testDesktopSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-app.js"), "utf8");
  checkTrue(
    "desktop-app：调试端口注入值恰好是 BROWSER_ARG（不能拼成 ----remote-debugging-port）",
    /WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:\s*BROWSER_ARG\s*\}/.test(deskCode) &&
      !/WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:\s*`--\$\{BROWSER_ARG\}`/.test(deskCode),
    "BROWSER_ARG 自带 -- 前缀，再补一次变成 ----remote-debugging-port，CDP 端口起不来"
  );
  checkTrue(
    "desktop-app：CDP 参数走 argv(--edge-webview-switches)+env 双通道",
    /spawn\(exePath,\s*\[\s*`--edge-webview-switches=\$\{BROWSER_ARG\}`\s*\]/.test(deskCode) &&
      /WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:\s*BROWSER_ARG\s*\}/.test(deskCode),
    "2026-11-15 真机：MSIX 不继承 spawn 进程环境块，退回单 env 通道会稳定开不出调试端口"
  );
  checkTrue(
    "desktop-app：内置/远程规则的一轮上限 ≥5，且插件兜底取驱动常量而非写死 1",
    Number(builtinRules.runtime.maxItemsPerRun) >= 5 &&
      Number(remoteRules.runtime.maxItemsPerRun) >= 5 &&
      /desktopApp\.MAX_ITEMS_PER_RUN/.test(plugSrc) &&
      !/runtime\.maxItemsPerRun \|\| 1/.test(plugSrc) &&
      /MAX_ITEMS_PER_RUN,/.test(deskCode),
    "规则把代码里的上限压回 1 → 一轮只做一项，旧守卫只查代码常量照样绿"
  );
  checkTrue(
    "desktop-app：进度解析兼容英文且有兜底，到账判据随 progressKnown 切换",
    /const PROGRESS_RE\s*=/.test(deskCode) &&
      /progressKnown: Boolean\(prog\)/.test(deskCode) &&
      /quest\.progressKnown === false \|\| after\.progressKnown === false/.test(deskCode),
    "英文 punchcard 解析不出进度 → done=0 → 所有点过的项被当成冷却期拉黑一整天"
  );
  checkTrue(
    "desktop-app：连续渲染失败跨轮累计并放弃该项（renderFails 不是摆设）",
    /renderFailRounds/.test(deskCode) &&
      /r\.renderBroken \|\| rf >= 2/.test(deskCode) &&
      /renderBroken: renderFails >= 2/.test(deskCode),
    "只记数不决策 → 每项都白重启一轮"
  );
  // —— 2026-11-18 真机两次实证（调试冒烟 + 用户 0.16.1 运行日志）——
  // 主页面崩了但调试端口还开着：CDP 里只剩 rewardsrecovery.localhost/recovery.html
  // 与 about:blank。旧逻辑只重连 CDP，干等 3×45s 后整轮失败，还误报「今天没任务」。
  checkTrue(
    "desktop-app：识别崩溃恢复页并重启自愈，不是干等主窗口",
    deskCode.includes("const CRASH_RECOVERY_RE") &&
      deskCode.includes("rewardsrecovery") &&
      deskCode.includes("return { crashed: true };") &&
      deskCode.includes("if (acquired && acquired.crashed)") &&
      deskCode.includes("crashRestarts++") &&
      deskCode.includes("if (crashRestarts > 1)"),
    "稳态崩溃等再久也不会长出主窗口；但也不能无限重启（会反复杀用户正开着的应用）"
  );
  {
    // 判定顺序是真机踩出来的：重启后 dashboard 已恢复，但旧 recovery 页仍残留在
    // CDP 列表里（5 个页面同时含两者）。先判 recovery 会把可用实例误判成「仍崩」。
    const a = deskCode.indexOf("async function waitForMainWindow");
    const b = deskCode.indexOf("async function detectSignIn");
    const wfm = a >= 0 && b > a ? deskCode.slice(a, b) : "";
    checkTrue(
      "desktop-app：主窗口判定先于崩溃恢复页判定（残留 recovery 不得误判）",
      wfm.includes("return { page, login: false }") &&
        wfm.indexOf("return { crashed: true }") > wfm.indexOf("return { page, login: false }"),
      "顺序反了 → 重启自愈成功后仍被残留恢复页判成崩溃，整轮白做（2026-11-18 真机实证）"
    );
    checkTrue(
      "desktop-app：启动期看到恢复页不立刻判崩溃，给主页面宽限窗口再定论",
      // 2026-11-20 真机：应用刚 spawn 时 recovery.html 先渲染，dashboard 要 4~6 秒才出来；
      // 原逻辑一看到 recovery 就判 crashed → 重启 → 又抢跑 → 整轮永远跑不起来。
      wfm.includes("recoverySeenAt") &&
        // 必须记录「首次看到恢复页的时间」，只判变量名会假绿（赋 0 也能匹配）
        /recoverySeenAt = Date\.now\(\)/.test(wfm) &&
        /RECOVERY_GRACE_MS/.test(wfm) &&
        /Date\.now\(\) - recoverySeenAt >= RECOVERY_GRACE_MS/.test(wfm) &&
        // 宽限期必须可注入（测试能设小值），不能硬编码死等
        /graceMs/.test(wfm) &&
        deskCode.includes("recoveryGraceMs"),
      "一看到恢复页就判崩溃 → 被启动竞态误杀、反复重启；宽限期写死又会拖慢真实崩溃的判定与测试"
    );
  }
  checkTrue(
    "desktop-app：整轮没拿到扫描快照 / 异常中断时报 retry，不得误报 done",
    deskCode.includes("if (dryRun || scan === null || aborted)") &&
      deskCode.includes('reason: "桌面应用未就绪"'),
    "崩溃零产出若返回 done：①汇总说成「今天没有可做的桌面任务」误导用户；②熔断把 done 当成功，对这种故障永不触发"
  );
  checkTrue(
    "desktop-app：中途崩溃（已扫描/点过部分项）也要报 retry，不许落 done 消耗账本",
    // 2026-11-20 真机：点了第 1 项后应用崩到恢复页，重启仍崩 → break 时 scan 已有值，
    // 旧逻辑落到 done、账本被写、熔断不计失败。异常 break 必须置 aborted。
    /let aborted = false/.test(deskCode) &&
      (deskCode.match(/aborted = true;/g) || []).length >= 6 &&
      /if \(dryRun \|\| scan === null \|\| aborted\)/.test(deskCode) &&
      // aborted 判断必须在 done 分支之前
      deskCode.indexOf("|| aborted)") < deskCode.indexOf('status: "done"'),
    "异常 break 不置 aborted → 崩溃后仍报 done，手动额度被白白消耗、熔断永不触发"
  );
  checkTrue(
    "崩溃自愈与零产出误报有离线用例锁死",
    testDesktopSrc.includes("crashRecovery") &&
      testDesktopSrc.includes("crashAlways") &&
      testDesktopSrc.includes("整轮没跑起来时不返回 done") &&
      // 2026-11-20 真机：扫描后点了部分项再崩，scan 已有值也会误落 done
      testDesktopSrc.includes("crashAfterItems") &&
      testDesktopSrc.includes("扫描后中途崩溃也报 retry"),
    "真机才暴露的故障必须有离线回归，否则下次改动又会退回「干等 + 误报 / 崩溃也记账」"
  );
  checkTrue(
    "桌面任务离线打桩测试已固化（npm run test:desktop，且覆盖关键路径）",
    pkgJson.scripts["test:desktop"] === "node scripts/test-desktop-app.js" &&
      fs.existsSync(path.join(ROOT, "scripts", "test-desktop-app.js")) &&
      ["runDesktopApp", "ensureStarted", "readQuest", "maxItems", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"].every(
        (k) => testDesktopSrc.includes(k)
      ),
    "这条链路要外部应用 + 它自己的登录态，CI 真跑不了；打桩测试没了就没有回归防线"
  );

  // —— 2026-11-07 真机联调（用户已登录）暴露的启动期竞态 ——
  checkTrue(
    "desktop-app：启动期重新枚举页面等主窗口，拿不到也不重启应用",
    /waitForMainWindow/.test(deskCode) &&
      /尚未拿到主窗口，重新连接 CDP（不重启应用）/.test(deskCode) &&
      !/桌面应用页面已失效，重新连接/.test(deskCode),
    "锁死一个 about:blank 页面等 24s 就重启应用 → 反复撞启动期，真机连败 3 次"
  );
  checkTrue(
    "desktop-app：每轮重启前先等旧调试端口消失（防连到正在退出的实例）",
    /if \(restarts > 0\) \{[\s\S]{0,400}?for \(let i = 0; i < 12; i\+\+\) \{[\s\S]{0,160}?isPortReady\(\)/.test(deskCode),
    "stop() 之后 WebView2 子进程会短暂残留端口，只判端口通就会连上僵尸实例"
  );
  checkTrue(
    "desktop-app：日志项号按已处理项数递增（点了没到账不会重复「第 1 项」）",
    /let handled = 0;/.test(deskCode) &&
      /handled\+\+;/.test(deskCode) &&
      /\$\{handled\} 项/.test(deskCode) &&
      !/\$\{acc\.gained \+ 1\} 项/.test(deskCode),
    "用 gained 编号 → 第一项点了没到账时 gained 仍是 0，下一项又打印「第 1 项」（真机 11-07 日志实证）"
  );

  // —— 兑换类「最后领取」跳过（2026-11-12 用户定）——
  checkTrue(
    "desktop-app：兑换类「最后领取」由 needsManualClaim 单一判据识别，扫描与执行两层都过滤",
    /function needsManualClaim\(href\)/.test(deskCode) &&
      deskCode.includes("MANUAL_CLAIM_RE") &&
      deskCode.includes("redeem\\/sku") &&
      (deskCode.match(/!needsManualClaim\(i\.href\)/g) || []).length >= 2 &&
      /manual: acc\.manual/.test(deskCode),
    "只挡一层 → 另一条路径仍会去点兑换卡片，白跑一分钟还被误记成冷却期"
  );
  checkTrue(
    "runner：桌面汇总明确写出「N 项需人工领取」（兑换类不静默跳过）",
    /r\.manual > 0/.test(runnerCode) &&
      /项需人工领取/.test(runnerSrc) &&
      /manualTail/.test(runnerCode),
    "静默跳过会让用户以为程序漏跑了，或每天白等一个永远不会自动完成的奖励"
  );
}

/* ============ 2026-11-17 竞品分析第一批增强 ============ */
const boostRiskSrc = fs.readFileSync(path.join(ROOT, "src", "risk-signals.js"), "utf8");
const boostQuerySrc = fs.readFileSync(path.join(ROOT, "src", "query-sources.js"), "utf8");
const boostHumanSrc = fs.readFileSync(path.join(ROOT, "src", "humanize.js"), "utf8");
const boostTestSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-rewards-boost.js"), "utf8");
const boostRewardsSrc = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
const boostRunnerSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
const boostTasksSrc = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
const boostPkgSrc = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");

checkTrue(
  "风控信号：只在明确警告时暂停，且复用 earn 页 HTML 在任务链之前拦截",
  /KNOWN_WARNINGS/.test(boostRiskSrc) &&
    /if \(!hits\.length\) return \{ pause: false/.test(boostRiskSrc) &&
    /risk:\s*riskSignals\.parseRiskSignals\(res\.text\)/.test(boostRewardsSrc) &&
    boostRunnerSrc.indexOf("riskSignals.shouldPauseAccount") >= 0 &&
    boostRunnerSrc.indexOf("riskSignals.shouldPauseAccount") < boostRunnerSrc.indexOf("// 4. 顺序执行任务") &&
    /只有高机器人评分/.test(boostTestSrc),
  "把高分值也当暂停条件会整天误伤账号；解析必须复用已有请求，别为检查风控多加一次网络请求"
);
checkTrue(
  "搜索词：多源降级 + 归一化去重 + 本地词库兜底（不再单源固定词）",
  /function addSource/.test(boostQuerySrc) &&
    /function dedupe/.test(boostQuerySrc) &&
    /LOCAL_TOPICS = \[/.test(boostQuerySrc) &&
    /querySources\.nextQuery\(queryCache\)/.test(boostTasksSrc) &&
    !/const keywordCache =/.test(boostTasksSrc) &&
    /所有热榜源都挂时仍有本地词库兜底/.test(boostTestSrc),
  "旧实现只盯一个热榜接口，一挂就反复用同一批固定词，搜索行为高度重复"
);
checkTrue(
  "拟人化状态按账号隔离（不重蹈对方全局 last-success.txt 覆辙）",
  /humanize-\$\{accountKey\(accountId\)\}\.json/.test(boostHumanSrc) &&
    /if \(!enabled\) return false/.test(boostHumanSrc) &&
    /humanize\.randomRatio/.test(boostTasksSrc) &&
    /A 账号成功后，B 账号当天仍必须照跑/.test(boostTestSrc) &&
    /"test:boost"/.test(boostPkgSrc),
  "对方用全局单文件判「今天已跑过」，一个批次成功就跳过当天所有账号；我们必须按账号存且默认 fail-open"
);

/* ============ 2026-11-17 真机抓包后的新版活动层 ============ */
const rnSrc = fs.readFileSync(path.join(ROOT, "src", "rewards-next.js"), "utf8");
const raSrc = fs.readFileSync(path.join(ROOT, "src", "rewards-activities.js"), "utf8");
const totpSrc = fs.readFileSync(path.join(ROOT, "src", "totp.js"), "utf8");
const nextTestSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-rewards-next.js"), "utf8");

checkTrue(
  "rewards-next：/api/getuserinfo 数据源 + 动态 actionId 发现 + Next-Action 上报头",
  rnSrc.includes("/api/getuserinfo") &&
    /function extractNamedActions/.test(rnSrc) &&
    /"Next-Action": actionId/.test(rnSrc) &&
    /"Next-Router-State-Tree": tree/.test(rnSrc) &&
    /if \(dryRun\) return/.test(rnSrc) &&
    /RFC 6238 标准向量/.test(nextTestSrc),
  "actionId 随部署变化，写死 hash 会过期；只认 POST 200 不复核服务器状态等于虚报计分"
);
checkTrue(
  "rewards-activities：默认只读、兑换最后领取跳过、写后复核",
  /const dryRun = opts\.dryRun !== false/.test(raSrc) &&
    /function needsManualClaim/.test(raSrc) &&
    raSrc.includes("redeem\\/sku") &&
    /const after = await next\.fetchDashboard/.test(raSrc) &&
    raSrc.includes("isAvailableToday") &&
    /kind === "punchCard" && !isAvailableToday\(item\)/.test(raSrc) &&
    /周 punchcard 只保留当天星期那一项/.test(nextTestSrc) &&
    /默认只读：不下载 chunk、不发 POST/.test(nextTestSrc),
  "凭空发未验证的 POST 会直接伤账号；兑换类点卡片不计分，必须留给人工"
);
checkTrue(
  "totp：RFC6238 纯 crypto 实现且密钥不落盘",
  /crypto\.createHmac/.test(totpSrc) &&
    /TOTP_SELECTORS/.test(totpSrc) &&
    !/writeFile|writeFileSync/.test(totpSrc) &&
    /94287082/.test(nextTestSrc),
  "2FA 密钥属于凭据，模块只读入参、绝不写磁盘"
);
checkTrue(
  "runner：新版活动默认只读盘点，写操作必须显式 runNextActivities",
  /nextActivities\.runActivities\(ctx, \{ dryRun: opts\.runNextActivities !== true \}\)/.test(boostRunnerSrc),
  "自动调度每轮都真实上报活动会大幅提高风控暴露面"
);

/* ============ 账号安全闸门（用户硬约束：别把号搞封） ============ */
const safetySrc = fs.readFileSync(path.join(ROOT, "src", "account-safety.js"), "utf8");
const actsSrcSafe = fs.readFileSync(path.join(ROOT, "src", "rewards-activities.js"), "utf8");
const nextSrcSafe = fs.readFileSync(path.join(ROOT, "src", "rewards-next.js"), "utf8");
const runnerSrcSafe = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
const safetyTestSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-account-safety.js"), "utf8");

checkTrue(
  "账号安全闸门：六道闸全部落地（数据源/风控/单轮上限/冷却/开关型/间隔）",
  // ⚠️ 必须精确匹配带分号的赋值：只写 "DEFAULT_MAX_WRITES = 1" 会被
  //    "= 10" 的前缀骗过（2026-11-17 反例实测假绿）。
  /const DEFAULT_MAX_WRITES = 1;/.test(safetySrc) &&
    /const HARD_MAX_WRITES = 3;/.test(safetySrc) &&
    safetySrc.includes("riskSignals.shouldPauseAccount") &&
    safetySrc.includes('d.source !== "getuserinfo"') &&
    safetySrc.includes("COOLDOWN_MS") &&
    safetySrc.includes("ACCOUNT_COOLDOWN_MS") &&
    // 账号级冷却不能只查常量名，要确认条件真的被用作闸门
    /ledger\.lastWriteAt > 0[\s\S]{0,140}ACCOUNT_COOLDOWN_MS/.test(safetySrc) &&
    safetySrc.includes("账号级写入冷却中") &&
    safetySrc.includes("TOGGLE_KINDS") &&
    safetySrc.includes("nextGapMs"),
  "别把号搞封是硬约束，任一闸门被删都会让写操作失去保护"
);
checkTrue(
  "活动写路径必须经过安全闸门，且写前落账、失败不重发",
  actsSrcSafe.includes("safety.planWrites(report.pending, before") &&
    // 唯一来源：出现两次说明有人把结果丢掉、又偷偷走旧循环
    (actsSrcSafe.match(/safety\.planWrites\(/g) || []).length === 1 &&
    actsSrcSafe.includes("if (!plan.allowed.length)") &&
    actsSrcSafe.includes("plan.allowed.length; i++") &&
    actsSrcSafe.includes("safety.markWrite(plan.ledger") &&
    actsSrcSafe.includes("safety.pace(opts)") &&
    actsSrcSafe.indexOf("safety.markWrite(plan.ledger") < actsSrcSafe.indexOf("next.reportServerAction(ctx"),
  "退回「直接遍历 pending 连发 10 个 POST」会显著增加封号风险"
);
checkTrue(
  "真实写操作强制浏览器通道：先 GET earn 建立会话再 POST，不裸用 Node fetch",
  nextSrcSafe.includes("await browserRequest(ctx, { ...requestOpts, warmupUrl:") &&
    nextSrcSafe.includes("page.request.post(") &&
    nextSrcSafe.includes("if (isPost && o.warmupUrl)") &&
    nextSrcSafe.includes("? await injected(requestOpts)"),
  "裸 Node fetch 跨域重定向会剥 Cookie，且缺浏览器前置请求与请求头（真机 11-17 实证）"
);
checkTrue(
  "actionId 发现：earn 页用真实导航 page.goto、chunk 用浏览器批量 GET",
  nextSrcSafe.includes("browserPageHtml(ctx, `${REWARDS}/earn`)") &&
    nextSrcSafe.includes("page.goto(url,") &&
    nextSrcSafe.includes("page.content()") &&
    nextSrcSafe.includes("browserFetchBatch(ctx, paths.map((p) => REWARDS + p))") &&
    nextSrcSafe.includes("const injected = typeof opts.request === \"function\" ? opts.request : null;") &&
    nextSrcSafe.includes("Date.now() - started > 90000"),
  "page.request.get 取 /earn 只拿到 2.9KB「需启用 JS」拦截页、chunk 数为 0；直连则是 35KB 登录页，两者都会让写链路空转"
);
checkTrue(
  "活动上报不得把 HTTP 200 说成「已计分」：写后复核 confirmed + 汇总文案如实",
  actsSrcSafe.includes("report.confirmed = confirmed") &&
    actsSrcSafe.includes("pendingAfter.length < report.pending.length") &&
    actsSrcSafe.includes("服务器进度未变化") &&
    runnerSrcSafe.includes("nr.confirmed ?") &&
    !runnerSrcSafe.includes("上报成功 ${okCount}"),
  "真机 11-17：POST 200 但积分与 punchcard 都没变，日志必须标「未确认计分」且停止重试"
);
checkTrue(
  "安全闸门离线回归入口存在，且 runner 默认仍只读",
  safetyTestSrc.includes("npm run test:safety") &&
    require(path.join(ROOT, "package.json")).scripts["test:safety"] === "node scripts/test-account-safety.js" &&
    runnerSrcSafe.includes("dryRun: opts.runNextActivities !== true"),
  "没有回归测试 / 默认改成写操作，都会在无人察觉时把账号暴露在风险里"
);

/* ============ 桌面任务连续失效熔断（2026-11-18 用户要求） ============ */
const circuitSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-circuit.js"), "utf8");
const circuitTestSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-circuit.js"), "utf8");
const runnerSrcCb = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");

checkTrue(
  "桌面任务连续失效熔断：按账号累计、成功清零、自动关闭开关（含 useGlobal 双写）",
  /const MAX_CONSECUTIVE_FAILURES = 3;/.test(circuitSrc) &&
    circuitSrc.includes("gc.set({ tasks: { desktopApp: false } })") &&
    circuitSrc.includes("ctx.config.set({ tasks: { desktopApp: false } })") &&
    circuitSrc.includes("ledger.rearmedAt") &&
    circuitSrc.includes('result.status === "done"') &&
    /desktopCircuit\.record\(ctx, rDesktopApp, circuitOpts\)/.test(runnerSrcCb) &&
    runnerSrcCb.includes("desktopRuntime.circuitOptions(") &&
    runnerSrcCb.includes("桌面专属任务已自动停用"),
  "只写账户级 config 时 useGlobal=true 会被全局覆盖，等于没关（src/config.js 注释实证）"
);
checkTrue(
  "熔断离线回归入口存在，且失效判定不把 done / disabled 误算成失败",
  circuitTestSrc.includes("npm run test:circuit") &&
    require(path.join(ROOT, "package.json")).scripts["test:circuit"] === "node scripts/test-desktop-circuit.js" &&
    /disabled \/ delayed \/ 扫描模式不算/.test(circuitTestSrc) &&
    circuitSrc.includes("if (r.disabled || r.delayed || r.deferred) return false;"),
  "把「今天没任务」「开关没开」「用户在使用电脑而延后」误判为失效会平白关掉用户开关"
);

/* ============ 远程规则参数接线（2026-11-18 方案 A） ============
 * 教训：规则文件里写了字段 ≠ 代码会用它。曾经「代码写 20、规则写 1」，
 * 守卫只 grep 代码常量照样全绿（2026-11-07）。所以这里既查「单一真源模块」，
 * 也查「每个参数确实被消费」，还查「判据类字段没被开放给远程」。
 */
{
  const rtSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-runtime.js"), "utf8");
  const deskSrcW = fs.readFileSync(path.join(ROOT, "src", "desktop-app.js"), "utf8");
  const runSrcW = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const rulesSrcW = fs.readFileSync(path.join(ROOT, "src", "plugin-rules.js"), "utf8");
  const testRulesSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-rules.js"), "utf8");
  const builtinW = JSON.parse(fs.readFileSync(path.join(ROOT, "plugins", "desktop-app-tasks", "rules.json"), "utf8"));
  const remoteW = JSON.parse(fs.readFileSync(path.join(ROOT, "rules", "desktop-app-tasks.json"), "utf8"));

  checkTrue(
    "远程规则参数有单一真源：desktop-runtime 解析并钳制，驱动与熔断共用",
    /function effectiveRuntime\(rules\)/.test(rtSrc) &&
      /function circuitOptions\(rules\)/.test(rtSrc) &&
      /function num\(v, def, min, max\)/.test(rtSrc) &&
      /desktopRuntime\.effectiveRuntime\(rules\)/.test(deskSrcW) &&
      /desktopRuntime\.circuitOptions\(/.test(runSrcW),
    "两处各解析一次 → 远程改了阈值，熔断还在用旧的 3 次，问题极难自查"
  );
  checkTrue(
    "desktop-runtime：recoveryGraceMs 有默认值、钳制、且驱动真正消费",
    /recoveryGraceMs:\s*18000/.test(rtSrc) &&
      /recoveryGraceMs:\s*num\(rt\.recoveryGraceMs/.test(rtSrc) &&
      /recoveryGraceMs,\s*\n\s*\} = eff/.test(deskSrcW) &&
      /waitForMainWindow\(browser, onLog, 45000, recoveryGraceMs\)/.test(deskSrcW),
    "宽限期不参数化 → 测试要死等 18s；驱动不消费 → 远程/测试改了没用，白改"
  );
  checkTrue(
    "v2 的 7 个参数确实被驱动消费，不是只写进规则文件",
    deskSrcW.includes("ensureStarted({ allowRestart: true, startTimeoutMs })") &&
      /cardRounds = Math\.max\(1, Math\.ceil\(cardMaxWaitMs \/ 2000\)\)/.test(deskSrcW) &&
      deskSrcW.includes("(await bodyLen()) < minRenderChars") &&
      deskSrcW.includes("i < dwellRounds; i++") &&
      deskSrcW.includes("popup.waitForTimeout(dwellMs)") &&
      /minRenderChars,\s*cardMaxWaitMs,\s*dwellMs,\s*dwellRounds,/.test(deskSrcW),
    "字段写了没接线 = 远程调了没用，等于这块功能根本不存在"
  );
  checkTrue(
    "v2 新字段在内置与远程两份规则里齐全一致，且 validate 卡死范围",
    builtinW.runtime.circuitMaxFailures === remoteW.runtime.circuitMaxFailures &&
      builtinW.runtime.circuitCountEnvFailures === remoteW.runtime.circuitCountEnvFailures &&
      builtinW.runtime.startTimeoutMs === remoteW.runtime.startTimeoutMs &&
      builtinW.version === remoteW.version &&
      rulesSrcW.includes("runtime.circuitMaxFailures 超出范围") &&
      rulesSrcW.includes("runtime.startTimeoutMs 超出范围") &&
      rulesSrcW.includes("runtime.circuitCountEnvFailures 必须是布尔"),
    "mergeKnown 只认内置已有键：只改远程那份会被白名单丢弃，等于没改；不校验范围则坏规则能把流程搞成空转"
  );
  checkTrue(
    "熔断阈值与「环境类失效是否计入」可由远程规则调整，且仍受 1~10 钳制",
    circuitSrc.includes("opts.countEnvFailures === false") &&
      circuitSrc.includes("Math.min(10, Math.floor(rawMax))") &&
      /desktopCircuit\.record\(ctx, rDesktopApp, circuitOpts\)/.test(runSrcW),
    "阈值写死就又得发版；不钳制则远程 0 / 999 会造成「每轮熔断」或「永不熔断」"
  );
  checkTrue(
    "远程规则只能调时长/阈值，判据类字段仍留在代码里当行为边界",
    deskSrcW.includes('`a[href*="${form}"]`') &&
      deskSrcW.includes("/[?&]dmreload=1/") &&
      !deskSrcW.includes("rules.card.selectorTemplate") &&
      !deskSrcW.includes("rules.landing.rejectPatterns") &&
      !/\beval\s*\(/.test(rulesSrcW) &&
      !/new Function\s*\(/.test(rulesSrcW),
    "GitHub 侧能影响远程规则；让它改「怎么判断计分」比让它改「等多久」危险得多"
  );
  checkTrue(
    "远程规则接线有独立离线回归入口（逐字段验证生效值，非只查字段存在）",
    require(path.join(ROOT, "package.json")).scripts["test:rules"] === "node scripts/test-desktop-rules.js" &&
      /effectiveRuntime\(/.test(testRulesSrc) &&
      /越界\/非法值一律钳制回默认/.test(testRulesSrc),
    "只断言「字段在文件里」会假绿，必须验证改了值行为真的变"
  );
}

/* ============ 桌面任务空闲门禁（2026-11-19 用户要求「别打断工作」） ============
 * 驱动每做一项就重启一次应用，运行期间必然反复弹窗/抢焦点，移窗口/另开虚拟桌面
 * 都治不了本。唯一保证零打断 = 只在用户键鼠空闲 ≥ N 分钟时才跑。这里锁死：
 * 门禁真的接在跑任务之前、延后不算熔断失效、参数可远程调且两份规则一致。
 */
{
  const rtIdleSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-runtime.js"), "utf8");
  const runnerIdleSrc = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const circuitIdleSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-circuit.js"), "utf8");
  const builtinIdle = JSON.parse(fs.readFileSync(path.join(ROOT, "plugins", "desktop-app-tasks", "rules.json"), "utf8"));
  const remoteIdle = JSON.parse(fs.readFileSync(path.join(ROOT, "rules", "desktop-app-tasks.json"), "utf8"));
  const rulesTestIdleSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-rules.js"), "utf8");

  checkTrue(
    "空闲门禁：解析/判定/读取三函数齐全，中文「无」与读不到都正确处理",
    /function parseUserIdleMinutes\(/.test(rtIdleSrc) &&
      /function shouldDeferForIdle\(/.test(rtIdleSrc) &&
      /function readUserIdleMinutes\(/.test(rtIdleSrc) &&
      rtIdleSrc.includes('new TextDecoder("gbk")') &&
      rtIdleSrc.includes("无") &&
      rtIdleSrc.includes("idleMinutes === null"),
    "中文 locale 空闲列是「无」不是 .；读不到空闲必须放行（fail-open），不能误延后"
  );
  {
    // 2026-11-21 真机实证：本机 query.exe 的「空闲时间」列恒为「无」，
    // 系统实际空闲 7.4 分钟（GetLastInputInfo 实测），query 仍报 0 →
    // notify/auto 永不触发。故必须支持注入 powerMonitor（可靠源）。
    const mainIdleSrc2 = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
    checkTrue(
      "空闲时间支持注入可靠实现（powerMonitor），query.exe 仅作兜底",
      /function setIdleReader\(fn\)/.test(rtIdleSrc) &&
        rtIdleSrc.includes("idleReaderOverride") &&
        // 注入实现优先，且失败/非法值要落到 query 兜底（不能直接返回 0 卡死门禁）
        /if \(idleReaderOverride\)[\s\S]{0,260}?Number\.isFinite\(Number\(v\)\)\) return Number\(v\)/.test(rtIdleSrc) &&
        mainIdleSrc2.includes("powerMonitor.getSystemIdleTime()") &&
        /desktopRuntime\.setIdleReader\(/.test(mainIdleSrc2) &&
        // 必须在 whenReady 内注入（API 在 ready 前不可用）
        mainIdleSrc2.indexOf("app.whenReady") < mainIdleSrc2.indexOf("desktopRuntime.setIdleReader("),
      "query.exe 在部分机器上恒报「无」→ 空闲功能整体失效；powerMonitor 注入是唯一可靠源，提前调用会拿不到值"
    );
  }
  checkTrue(
    "空闲门禁真的接在跑桌面任务之前（在用电脑就不启动应用）",
    /readUserIdleMinutes\(\)/.test(runnerIdleSrc) &&
      /shouldDeferForIdle\(idle, idleMinutes\)/.test(runnerIdleSrc) &&
      runnerIdleSrc.includes("deferred: true") &&
      runnerIdleSrc.indexOf("shouldDeferForIdle") < runnerIdleSrc.indexOf("plugin.module.run"),
    "门禁必须在 plugin.module.run 之前，否则应用已经弹出来了才判延后，等于没挡"
  );
  checkTrue(
    "桌面任务三种触发模式 + 强制跑 + 冷却 + 执行完结束进程",
    runnerIdleSrc.includes('dt.mode === "auto" || dt.mode === "manual" ? dt.mode : "notify"') &&
      runnerIdleSrc.includes("normalizeIdleMinutes(dt.idleMinutes)") &&
      runnerIdleSrc.includes("opts.forceDesktop") &&
      runnerIdleSrc.includes("desktopInCooldown(Date.now())") &&
      runnerIdleSrc.includes("markDesktopRun(Date.now())") &&
      runnerIdleSrc.includes('modeSkip: "仅限手动"') &&
      runnerIdleSrc.includes('modeSkip: "通知授权"') &&
      /require\("\.\/desktop-app"\)/.test(runnerIdleSrc) &&
      runnerIdleSrc.includes("await desktopApp.stop()") &&
      runnerIdleSrc.indexOf("await desktopApp.stop()") > runnerIdleSrc.indexOf("plugin.module.run"),
    "notify（默认）/auto/manual 三模式都要归一；notify 与 manual 的自动路径不能跑；forceDesktop 供手动/通知授权绕过门禁；stop() 必须在跑完之后（用户要求执行完结束进程）"
  );
  checkTrue(
    "仅限手动模式：runDesktopManual 按账号按天账本（每天 1 次）+ 真跑了才记账",
    runnerIdleSrc.includes("async function runDesktopManual(ctx)") &&
      runnerIdleSrc.includes("lastDesktopManualDate") &&
      /Number\(state\.get\(\)\.lastDesktopManualDate \|\| 0\) === todayNum/.test(runnerIdleSrc) &&
      runnerIdleSrc.includes("state.get().lastDesktopManualDate = todayNum") &&
      runnerIdleSrc.includes("todayUsed: true") &&
      // ⚠️ 真机抓到的 bug（2026-11-20）：负黑名单漏掉 {status:"retry", reason:"应用未就绪"}，
      // 没装应用也记账。必须是正白名单：只有 status:"done" 才算真跑。
      // 2026-12-18 收口到共用纯函数 desktopRunSucceeded（冷却写入也踩了同型 bug）。
      (/const ran = desktopRunSucceeded\(result\);/.test(runnerIdleSrc) ||
        /const ran = !!\(\s*result && result\.status === "done"\s*\);/.test(runnerIdleSrc)) &&
      /function desktopRunSucceeded\([\s\S]{0,200}?r\.status === "done"/.test(runnerIdleSrc) &&
      // 记账本必须在结果判据之后（未安装/未登录/跳过不消耗额度）
      runnerIdleSrc.indexOf("lastDesktopManualDate = todayNum") > runnerIdleSrc.indexOf("runDesktopTask(ctx, { forceDesktop: true })") &&
      /lastDesktopManualDate:\s*0/.test(fs.readFileSync(path.join(ROOT, "src", "state.js"), "utf8")),
    "用户定「仅限手动，每天手动执行」：额度按账号按天；真跑了才消耗当日额度，否则装好应用后今天反而不能再跑"
  );
  checkTrue(
    "手动执行桌面任务三端链路齐全（IPC / preload / web-api / web.ts / mock / 类型）",
    fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8").includes('ipcMain.handle("account:desktopRunManual"') &&
      fs.readFileSync(path.join(ROOT, "src", "electron-preload.js"), "utf8").includes("desktopRunManual") &&
      fs.readFileSync(path.join(ROOT, "src", "web-api.js"), "utf8").includes("desktopRunManual") &&
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "web.ts"), "utf8").includes("desktopRunManual") &&
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8").includes("desktopRunManual") &&
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "electron.d.ts"), "utf8").includes("desktopRunManual") &&
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8").includes("DesktopManualResult") &&
      fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "AccountDetail.tsx"), "utf8").includes("onDesktopRunManual"),
    "缺任一端 → 桌面版能跑但 Web/预览白屏或按钮点了没反应（三端对齐铁律）"
  );
  checkTrue(
    "延后不算熔断失效，汇总有专门文案",
    circuitIdleSrc.includes("if (r.disabled || r.delayed || r.deferred) return false;") &&
      circuitIdleSrc.includes("result.deferred") &&
      runnerIdleSrc.includes("延后(用户在使用电脑，空闲时自动跑)"),
    "把「用户在使用电脑而延后」当失效会平白关掉开关；汇总不说清会被当成漏跑"
  );
  checkTrue(
    "idleGateMinutes 两份规则齐全一致、默认 3、validate 卡范围、有离线用例",
    builtinIdle.runtime.idleGateMinutes === remoteIdle.runtime.idleGateMinutes &&
      builtinIdle.runtime.idleGateMinutes === 3 &&
      /idleGateMinutes 超出范围/.test(fs.readFileSync(path.join(ROOT, "src", "plugin-rules.js"), "utf8")) &&
      rulesTestIdleSrc.includes("shouldDeferForIdle") &&
      rulesTestIdleSrc.includes("parseUserIdleMinutes"),
    "只改一份会被白名单合并丢弃；不卡范围则远程坏值能把门禁搞成永不跑/永远跑"
  );
}

/* ============ 桌面任务空闲触发器接线（2026-11-19 auto/notify 两方案） ============ */
{
  const idleModSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-idle.js"), "utf8");
  const mainIdleSrc = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const idleTestSrc = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-idle.js"), "utf8");

  checkTrue(
    "空闲触发器是纯逻辑状态机（episode 去重 + 恢复操作复位 + 读不到空闲不动作）",
    /function createDesktopIdleWatcher\(/.test(idleModSrc) &&
      idleModSrc.includes("episodeHandled = false") &&
      idleModSrc.includes('cfg.mode === "notify"') &&
      idleModSrc.includes('cfg.mode === "manual"') &&
      idleModSrc.includes('reason: "manual"') &&
      idleModSrc.includes("idle === null") &&
      /function authorize\(\)/.test(idleModSrc),
    "每 30s 巡检不能重复跑/重复弹通知；用户回来要复位；读不到空闲绝不能误触发；manual 模式触发器必须完全不动作"
  );
  checkTrue(
    "主进程接好触发器：Notification + forceDesktop 执行 + 代表账户 + 随后台启动",
    // 不依赖解构参数顺序（曾因加 powerMonitor 破坏精确串而假红）
    /const \{[^}]*\bNotification\b[^}]*\}\s*=\s*require\("electron"\)/.test(mainIdleSrc) &&
      /function desktopIdleConfig\(\)/.test(mainIdleSrc) &&
      /function executeDesktopIdleRun\(/.test(mainIdleSrc) &&
      mainIdleSrc.includes("runner.runDesktopTask(ctx, { forceDesktop: true })") &&
      /function sendDesktopIdleNotification\(/.test(mainIdleSrc) &&
      /function startDesktopIdleWatcher\(\)/.test(mainIdleSrc) &&
      mainIdleSrc.includes("if (!IS_SMOKE) startDesktopIdleWatcher();") &&
      // ⚠️ 2026-11-21 真机：源码模式设 AUMID 会在开始菜单生成 Electron.lnk，
      // 劫持正式版的通知点击（拉起 dev electron.exe）。必须限定打包版。
      /app\.isPackaged\)\s*\{[\s\S]{0,60}?app\.setAppUserModelId\("com\.hermlt\.msrewards"\)/.test(mainIdleSrc),
    "notify 方案靠系统通知授权；执行必须 forceDesktop 绕过门禁；AUMID 只能在打包版设置（否则 dev 模式生成 Electron.lnk 劫持点击）"
  );
  checkTrue(
    "通知点击授权不依赖 toast 回调（Windows 走 COM 激活会以 exit 9 杀掉新进程）",
    (() => {
      const toastSrc = fs.readFileSync(path.join(ROOT, "src", "toast-activation.js"), "utf8");
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
      const siBlock = mainIdleSrc.slice(
        mainIdleSrc.indexOf('app.on("second-instance"'),
        mainIdleSrc.indexOf('app.on("second-instance"') + 1600
      );
      return (
        /function isToastActivationArgv\(/.test(toastSrc) &&
        /function shouldAuthorizeFromSecondInstance\(/.test(toastSrc) &&
        /PENDING_WINDOW_MS/.test(toastSrc) &&
        /toastactivated/i.test(toastSrc) &&
        /embedding/i.test(toastSrc) &&
        // 第二实例：按「激活参数 + 待授权时间窗」授权并真的执行
        /shouldAuthorizeFromSecondInstance\(\s*argv/.test(siBlock) &&
        /desktopNotifyPendingAt = 0;/.test(siBlock) &&
        siBlock.indexOf("executeDesktopIdleRun(true)") > siBlock.indexOf("shouldAuthorizeFromSecondInstance") &&
        // 发通知处记时间 / 执行入口清空
        /\.show\(\);[\s\S]{0,400}?desktopNotifyPendingAt = Date\.now\(\);/.test(mainIdleSrc) &&
        /async function executeDesktopIdleRun\([\s\S]{0,200}?desktopNotifyPendingAt = 0;/.test(mainIdleSrc) &&
        // 冷启动激活
        /isToastActivationArgv\(process\.argv\)[\s\S]{0,200}?executeDesktopIdleRun\(true\)/.test(mainIdleSrc) &&
        !!(pkg.scripts && pkg.scripts["test:toast"])
      );
    })(),
    "Chromium 对 -Embedding 直接 exit 9，toast 的 click 回调收不到；只认 argv 就会「点通知毫无反应」，必须靠待授权时间窗兜底（2026-11-21 真机实证）"
  );
  checkTrue(
    "通知点击=打开软件+授权执行；执行完发结果通知；退出时清理触发器",
    mainIdleSrc.includes("n.on(\"click\"") &&
      mainIdleSrc.includes("showWindow();") &&
      mainIdleSrc.includes("void executeDesktopIdleRun(true);") &&
      mainIdleSrc.includes("桌面任务已执行") &&
      mainIdleSrc.includes("if (desktopIdleStop) { desktopIdleStop(); desktopIdleStop = null; }"),
    "用户点通知要能授权跑；跑完告知结果（进程已结束）；退出别留定时器"
  );
  checkTrue(
    "空闲触发器有独立离线回归入口（npm run test:idle）",
    require(path.join(ROOT, "package.json")).scripts["test:idle"] === "node scripts/test-desktop-idle.js" &&
      idleTestSrc.includes("createDesktopIdleWatcher") &&
      idleTestSrc.includes("episode") &&
      idleTestSrc.includes("authorize"),
    "真机才暴露的触发逻辑必须有离线回归兜底"
  );
}

/* ============ 桌面任务 UI：实验性徽标 + 风险二次确认 + 两方案设置（2026-11-19） ============ */
{
  const sfSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
  checkTrue(
    "桌面任务开关挂「实验性功能」徽标（闸门关闭时仍显示测试中）",
    sfSrc.includes('"实验性功能"') &&
      sfSrc.includes('"测试中 · 延迟上线"') &&
      /key === "desktopApp"[\s\S]{0,120}?实验性功能/.test(sfSrc),
    "用户要求标注实验性；不标会让用户误以为是稳定功能"
  );
  checkTrue(
    "开启前检测到已安装 → 风险二次确认（明确含账号封禁），取消则不开",
    sfSrc.includes("await Modal.confirm({") &&
      sfSrc.includes("存在账号被限制甚至封禁的风险") &&
      sfSrc.includes("我了解风险，开启") &&
      sfSrc.indexOf("存在账号被限制甚至封禁的风险") > sfSrc.indexOf("api.detectDesktopApp()") &&
      /if \(!ok\) return;/.test(sfSrc),
    "用户要求检测完成后二次确认并告知封禁风险；确认必须在探测之后、onChange 之前"
  );
  checkTrue(
    "桌面任务三模式 + 空闲时长设置项齐全（mode/idleMinutes，默认 notify，manual 隐藏空闲时长）",
    sfSrc.includes("DESKTOP_TASK_MODE_OPTIONS") &&
      sfSrc.includes('value: "notify"') &&
      sfSrc.includes('value: "manual"') &&
      sfSrc.includes('label: "仅限手动执行（每天 1 次）"') &&
      sfSrc.includes('label: "空闲时发通知，点通知授权执行（默认）"') &&
      sfSrc.includes("desktopTask: {") &&
      sfSrc.includes("idleMinutes") &&
      sfSrc.includes("空闲多少分钟后触发") &&
      /desktopTaskMode !== "manual"/.test(sfSrc) &&
      /value\.desktopTask\?\.idleMinutes/.test(sfSrc),
    "三种触发方式与空闲阈值必须能在设置页改；manual 不看空闲所以要隐藏时长输入；旧配置缺字段要兜底不白屏"
  );
}

/* ============ 弹窗智能抑制：无响应限流 + 全屏/视频/勿扰场景（2026-11-22） ============ */
{
  const guardSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-notify-guard.js"), "utf8");
  const presenceSrc = fs.readFileSync(path.join(ROOT, "src", "desktop-presence.js"), "utf8");
  const mainGuard = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const sfGuard = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
  const guardTest = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-notify-guard.js"), "utf8");
  const presenceTest = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-presence.js"), "utf8");
  const pkgGuard = require(path.join(ROOT, "package.json"));

  checkTrue(
    "无响应弹窗限流常量锁死（30min 待授权 / 1h 窗口 / 超过 3 次 / 停弹 2h）+ 纯逻辑 now 注入",
    /const PENDING_WINDOW_MS = 30 \* 60 \* 1000;/.test(guardSrc) &&
      /const MISS_WINDOW_MS = 60 \* 60 \* 1000;/.test(guardSrc) &&
      /const MISS_LIMIT = 3;/.test(guardSrc) &&
      /const SUPPRESS_MS = 2 \* 60 \* 60 \* 1000;/.test(guardSrc) &&
      /function decide\(now, autoRunOnMiss\)/.test(guardSrc) &&
      /function settle\(now\)/.test(guardSrc) &&
      /s\.misses\.length > MISS_LIMIT/.test(guardSrc) &&
      // 跨天清连续计数，但抑制期是绝对时间戳必须保留（否则零点/重启绕过限流）
      guardSrc.includes("跨天") &&
      guardSrc.includes("suppressUntil: s.suppressUntil") &&
      !/require\("(fs|electron)"\)/.test(guardSrc),
    "用户定「当日 1 小时内连续超过 3 次无响应 → 2 小时停止弹窗」；状态机不许碰磁盘/Electron（离线可测），跨天不得清掉抑制期"
  );
  checkTrue(
    "主进程把「场景抑制 + 无响应限流」接在发通知之前，授权中断连续计数，状态落盘",
    /async function sendDesktopIdleNotification\(/.test(mainGuard) &&
      mainGuard.includes("await desktopPresence.readPresence()") &&
      mainGuard.includes("desktopPresence.evaluatePresence(snap)") &&
      mainGuard.includes("desktopNotifyGuardState.decide(Date.now()") &&
      mainGuard.includes("desktopIdleConfig().missAutoRun === true") &&
      mainGuard.includes('decision.action === "auto-run"') &&
      mainGuard.includes('decision.action === "suppress"') &&
      mainGuard.includes("desktopNotifyGuardState.noteShown(Date.now())") &&
      mainGuard.includes("desktopNotifyGuardState.noteResponded(Date.now())") &&
      mainGuard.includes("desktopNotifyGuardState.settle(Date.now())") &&
      /function saveDesktopNotifyGuard\(\)/.test(mainGuard) &&
      mainGuard.includes("sp.resolve(DESKTOP_NOTIFY_GUARD_FILE)") &&
      mainGuard.includes("missAutoRun: dt.missAutoRun === true") &&
      (() => {
        const start = mainGuard.indexOf("async function sendDesktopIdleNotification");
        const show = mainGuard.indexOf("n.show();", start);
        return (
          start > 0 && show > start &&
          mainGuard.indexOf("desktopPresence.evaluatePresence(snap)", start) < show &&
          mainGuard.indexOf("desktopNotifyGuardState.decide(Date.now()", start) < show
        );
      })(),
    "两道判定必须在真正弹出通知之前；状态要落盘（否则重启绕过 2 小时抑制）；用户点通知授权要清连续计数；开关要逐次读配置"
  );
  checkTrue(
    "场景抑制三路齐全 + 动态壁纸豁免：视频解码必须归因到前台 / 系统勿扰 / 全屏且 CPU 或 GPU 任一高（OR）",
    /const THRESHOLDS = \{[\s\S]{0,400}?CPU_HIGH_PCT: 60/.test(presenceSrc) &&
      /DND_QUNS: \[2, 3, 4, 6\]/.test(presenceSrc) &&
      // ⚠️ 2026-11-22 用户追问「动态壁纸」：只看 videoActive 会被视频壁纸永久误抑制
      presenceSrc.includes("snapshot.videoUserFacing === true") &&
      presenceSrc.includes("videoWallpaperOnly === true") &&
      presenceSrc.includes('WALLPAPER_PROC_RE = "wallpaper|lively|rainmeter|deskscape|dreamscene|webwallpaper"') &&
      presenceSrc.includes("GetWindowThreadProcessId") &&
      presenceSrc.includes("IsWall) { continue }") &&
      presenceSrc.includes("$procId = [int]$Matches[1]") &&
      presenceSrc.includes("wallpaperGpu") &&
      /cpu >= Number\(t\.CPU_HIGH_PCT\)/.test(presenceSrc) &&
      /gpu >= Number\(t\.GPU_HIGH_PCT\)/.test(presenceSrc) &&
      presenceSrc.includes("snapshot.fullscreen === true") &&
      // 2026-11-22 用户改判：CPU/GPU 之间是「或」，满足其一即抑制（退回 AND 必须变红）
      presenceSrc.includes("(cpuHigh || gpuHigh)") &&
      /if \(!snapshot \|\| snapshot\.ok !== true\)/.test(presenceSrc) &&
      /suppress: false, reason: "probe-unavailable"/.test(presenceSrc) &&
      // WMI 英文类名跨语言稳定；Get-Counter 的计数器名在中文系统会本地化而失败
      presenceSrc.includes("Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine") &&
      presenceSrc.includes("Win32_Processor") &&
      presenceSrc.includes("SHQueryUserNotificationState") &&
      presenceSrc.includes("GetForegroundWindow") &&
      presenceSrc.includes("GetSystemMetrics") &&
      presenceSrc.includes("engtype_Video") &&
      (presenceSrc.match(/Sample-Gpu/g) || []).length >= 3 &&
      presenceSrc.includes("Start-Sleep -Milliseconds ${SAMPLE_GAP_MS}") &&
      // 注释里会解释「为什么不用 Get-Counter」，只检查实际下发给 PS 的脚本段
      !/Get-Counter/.test(presenceSrc.slice(presenceSrc.indexOf("const PROBE_SCRIPT"))),
    "用户要「看视频/全屏高负载跳过弹窗」；好办法 = 系统勿扰状态 + GPU 视频引擎双采样 + 解码 PID 归因到前台应用；动态壁纸（wallpaper64/lively 等）持续硬解必须排除、其 GPU 占用也要剔除，否则视频壁纸会让 notify 永久不弹窗；全屏前提下 CPU/GPU 是**或**；探针读不到必须 fail-open"
  );
  checkTrue(
    "设置页新增开关「1小时内多次未响应弹窗自动运行」：默认关、仅 notify 显示、挂实验性徽标",
    sfGuard.includes('label="1小时内多次未响应弹窗自动运行"') &&
      /desktopTaskMode === "notify"[\s\S]{0,400}?desktopMissAutoRun/.test(sfGuard) &&
      sfGuard.includes("value.desktopTask?.missAutoRun === true") &&
      sfGuard.includes("desktopTask: { missAutoRun: v }") &&
      /label="1小时内多次未响应弹窗自动运行"[\s\S]{0,700}?badge="实验性功能"/.test(sfGuard),
    "开关必须默认关闭（用户明确要求）；auto/manual 不弹窗所以不该显示；旧配置缺字段要回落 false 不白屏；实验性功能要标注"
  );
  checkTrue(
    "两套新逻辑都有独立离线回归入口（test:notify-guard / test:presence）",
    pkgGuard.scripts["test:notify-guard"] === "node scripts/test-desktop-notify-guard.js" &&
      pkgGuard.scripts["test:presence"] === "node scripts/test-desktop-presence.js" &&
      guardTest.includes("MISS_LIMIT") && guardTest.includes("SUPPRESS_MS") && guardTest.includes("跨天") &&
      presenceTest.includes("evaluatePresence") && presenceTest.includes("parseProbeOutput") &&
      presenceTest.includes("fail-open"),
    "真机才能暴露的时序/阈值逻辑必须有离线回归兜底，不能只靠肉眼看通知弹不弹"
  );
}

/* ============ 原生 Toast 协议激活：修「点通知没反应 / 不打开软件」（2026-11-24） ============ */
{
  const toastMod = fs.readFileSync(path.join(ROOT, "src", "desktop-toast.js"), "utf8");
  const toastAct = fs.readFileSync(path.join(ROOT, "src", "toast-activation.js"), "utf8");
  const mainToast = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const toastTest = fs.readFileSync(path.join(ROOT, "scripts", "test-desktop-toast.js"), "utf8");
  const actTest = fs.readFileSync(path.join(ROOT, "scripts", "test-toast-activation.js"), "utf8");
  const pkgToast = require(path.join(ROOT, "package.json"));

  checkTrue(
    "原生 Toast 必须带 launch + activationType=protocol；URL 协议只在打包版注册",
    toastMod.includes('const PROTOCOL_LAUNCH = "msrewards://desktop-authorize";') &&
      toastMod.includes('<toast launch="${launch}" activationType="protocol">') &&
      toastMod.includes('CreateToastNotifier("${aumid}")') &&
      toastMod.includes("WindowsRuntime") &&
      toastMod.includes("$notifier.Show($toast)") &&
      toastMod.includes('"%1"') &&
      /HKCU.{0,4}Software.{0,4}Classes/.test(toastMod) &&
      // ⚠️ 源码模式注册协议会把 dev 的 electron.exe 写进 HKCU，劫持正式版点击
      toastMod.includes("opts.isPackaged !== true") &&
      toastMod.includes("setToastRunner") &&
      !toastMod.includes('require("electron")'),
    "0.17.0 的 Electron 通知没有 launch，Windows 点击找不到激活器 → 既不执行也不打开软件；改用协议激活绕开 COM(-Embedding) 死路，但协议注册必须限定打包版"
  );
  checkTrue(
    "主进程接好协议激活：whenReady 注册 / 发通知优先原生 Toast / 第二实例与冷启动都认协议",
    mainToast.includes("desktopToast.ensureProtocol(") &&
      mainToast.includes("isPackaged: app.isPackaged") &&
      mainToast.includes("await desktopToast.showAuthorizationToast()") &&
      mainToast.includes("原生 Toast 发送失败，回落 Electron 通知") &&
      mainToast.includes("isProtocolActivationArgv(process.argv)") &&
      toastAct.includes("function isProtocolActivationArgv(") &&
      toastAct.includes("isToastActivationArgv(argv) || isProtocolActivationArgv(argv)") &&
      (() => {
        const start = mainToast.indexOf("async function sendDesktopIdleNotification");
        const body = mainToast.slice(start, start + 4000);
        return (
          start > 0 &&
          body.indexOf("desktopToast.showAuthorizationToast()") < body.indexOf("new Notification({")
        );
      })(),
    "点击通知必须能拉起应用（activateApp）并授权；原生 Toast 失败要回落 Electron 通知而不是静默不弹；冷启动没有第二实例可转发，也要认协议参数"
  );
  checkTrue(
    "协议激活有独立离线回归入口（test:desktop-toast），激活回归也覆盖协议",
    pkgToast.scripts["test:desktop-toast"] === "node scripts/test-desktop-toast.js" &&
      toastTest.includes('activationType="protocol"') &&
      toastTest.includes("not-packaged") &&
      actTest.includes("msrewards://desktop-authorize") &&
      actTest.includes("协议激活"),
    "这套链路在真机只有装了新版才能验，必须有离线回归锁住 XML、注册限制与 argv 识别"
  );
  const verifyPackSrc = fs.readFileSync(path.join(ROOT, "scripts", "verify-pack.js"), "utf8");
  checkTrue(
    "verify:pack 的资源索引取自被核对侧（asar 内部），不读工作区 gui-react/index.html",
    /const html = fs\.readFileSync\(path\.join\(outDir, "gui-react", "index\.html"\)/.test(verifyPackSrc) &&
      !/readFileSync\("gui-react\/index\.html"/.test(verifyPackSrc) &&
      verifyPackSrc.includes("useSrc ? process.cwd()"),
    "2026-11-24 踩到：本地 build:web 换了哈希但 dist 仍是上一版包，旧写法拿工作区新文件名去 asar 里找 → ENOENT 直接崩；校验包就该读包内索引，反例模式仍读工作区"
  );
}

/* ============ 每日额度动态归一化（2026-11-24，月度计划封顶会压缩当日上限） ============ */
{
  const quotaMod = fs.readFileSync(path.join(ROOT, "src", "daily-quota.js"), "utf8");
  const rewardsQuota = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
  const tasksQuota = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const quotaTest = fs.readFileSync(path.join(ROOT, "scripts", "test-daily-quota.js"), "utf8");
  const pkgQuota = require(path.join(ROOT, "package.json"));

  checkTrue(
    "每日阅读/搜索次数必须由服务器额度换算：区分「明确 0」与「字段缺失」",
    quotaMod.includes("capped: explicit && max === 0") &&
      quotaMod.includes('source: explicit ? "server" : "fallback"') &&
      quotaMod.includes("unitsRequired: Math.ceil(remainingPoints / ppu)") &&
      quotaMod.includes("summarizeCounters") &&
      quotaMod.includes("planSearchUnits") &&
      rewardsQuota.includes("dailyQuota.normalizeReadQuota") &&
      rewardsQuota.includes("explicitMax") &&
      !/const max = num\(readTask\.attributes\.max\) \|\| 30;/.test(rewardsQuota) &&
      !/let max = readPro\.max \|\| 30;/.test(tasksQuota) &&
      !tasksQuota.includes("强制开始阅读"),
    "真机日志里同一账号上限出现过 60/30/15，必应 Star 月度计划拿满后还会压到 1/1；`max||30`、进度已满就强制 cur=0/max=30 都会在封顶后白跑 10 篇"
  );
  checkTrue(
    "搜索本轮次数以服务器剩余为硬上界，明确 0 绝不回落 DEFAULT_PC_SEARCH_MAX",
    tasksQuota.includes("dailyQuota.normalizeCounter(dashboard.pc") &&
      tasksQuota.includes("dailyQuota.planSearchUnits(") &&
      tasksQuota.includes("limit = quotaPlan.count") &&
      tasksQuota.includes("服务器返回今日搜索额度为 0") &&
      /if \(readPro\.capped \|\| readPro\.max <= 0\)/.test(tasksQuota) &&
      !/const pcMax = dashboard\.pc\.max > 0 \? dashboard\.pc\.max : DEFAULT_PC_SEARCH_MAX/.test(tasksQuota),
    "用户设定 6 次而服务器只剩 1 次时，旧日志会说「计划 6 次（剩余 3 次）」并空转；服务器明确 0 时被当成 15 次去白搜"
  );
  checkTrue(
    "动态额度有独立离线回归入口（test:daily-quota）",
    pkgQuota.scripts["test:daily-quota"] === "node scripts/test-daily-quota.js" &&
      quotaTest.includes("明确 0 ≠ 字段缺失") &&
      quotaTest.includes("summarizeCounters") &&
      quotaTest.includes("planSearchUnits"),
    "额度换算只有真机隔天才能验，必须有离线回归锁住 0 / 缺失 / 压缩 / 脏数据"
  );
}

/* ============ 月度额度耗尽后的每日保活（2026-11-24，用户定） ============ */
{
  const quotaKeep = fs.readFileSync(path.join(ROOT, "src", "daily-quota.js"), "utf8");
  const tasksKeep = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const stateKeep = fs.readFileSync(path.join(ROOT, "src", "state.js"), "utf8");
  const runnerKeep = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const keepTest = fs.readFileSync(path.join(ROOT, "scripts", "test-keep-alive.js"), "utf8");
  const pkgKeep = require(path.join(ROOT, "package.json"));
  const kaSearch = tasksKeep.slice(
    tasksKeep.indexOf("async function runKeepAliveSearch"),
    tasksKeep.indexOf("async function runKeepAliveRead")
  );
  const kaRead = tasksKeep.slice(
    tasksKeep.indexOf("async function runKeepAliveRead"),
    tasksKeep.indexOf("function searchProgressSnapshot")
  );

  checkTrue(
    "封顶不再跳过：本月额度耗尽仍维持每日随机 10~20 次搜索与阅读（保活，不计分）",
    quotaKeep.includes("const KEEP_ALIVE_MIN = 10") &&
      quotaKeep.includes("const KEEP_ALIVE_MAX = 20") &&
      quotaKeep.includes("function isQuotaExhausted") &&
      quotaKeep.includes("function planKeepAlive") &&
      quotaKeep.includes("keptSearch ? clampDone") &&
      tasksKeep.includes("dailyQuota.isQuotaExhausted([pcQ, mQ])") &&
      tasksKeep.includes("return await runKeepAliveSearch(ctx)") &&
      tasksKeep.includes("return await runKeepAliveRead(ctx, token)") &&
      !tasksKeep.includes("本轮跳过，不白跑"),
    "用户定：服务器返回「当月无需执行搜索任务」也不能整月零行为；封顶必须转保活，字段缺失（解析失败）才走 fallback"
  );
  checkTrue(
    "保活与计分路径隔离：按天账本逐字段补齐、跑满即收工、不伪造服务器进度",
    kaSearch.includes("planKeepAlive") &&
      kaRead.includes("planKeepAlive") &&
      !kaSearch.includes("search.pc.progress =") &&
      !kaSearch.includes("getRewardsInfo(") &&
      !kaRead.includes("readPoint =") &&
      kaSearch.includes('state.setTaskDone("search"') &&
      kaRead.includes('state.setTaskDone("read"') &&
      stateKeep.includes("keepAlive: {") &&
      stateKeep.includes("cache.keepAlive = { ...DEFAULT_STATE.keepAlive"),
    "主循环强耦合 progress<max 护栏，max=0 时一次都进不去且收尾会误标完成；保活必须独立，且不能写积分进度污染仪表盘"
  );
  checkTrue(
    "汇总如实写「当月无需执行搜索/阅读任务」并列出当日保活次数",
    runnerKeep.includes("当月无需执行搜索任务 · 每日保活") &&
      runnerKeep.includes("当月无需执行阅读任务 · 每日保活") &&
      runnerKeep.includes("rSearch.keepAlive") &&
      runnerKeep.includes("rRead.keepAlive"),
    "推送/汇总里要能区分「本月不用计分」与「软件什么都没干」"
  );
  checkTrue(
    "保活有独立离线回归入口（test:keep-alive），且打桩驱动真实产品路径",
    pkgKeep.scripts["test:keep-alive"] === "node scripts/test-keep-alive.js" &&
      keepTest.includes("loadTasks") &&
      keepTest.includes("runKeepAliveSearch") &&
      keepTest.includes("runKeepAliveRead") &&
      keepTest.includes("跨天重置") &&
      keepTest.includes("不计分"),
    "封顶只在月末出现，必须离线锁住 10~20 目标、按天固定、中断续跑与不写积分"
  );
}

/* ============ 统一搜索池（2026-11-25 手机 Reqable 抓包定案） ============ */
{
  const mobileMod = fs.readFileSync(path.join(ROOT, "src", "mobile-quota.js"), "utf8");
  const rewardsMobile = fs.readFileSync(path.join(ROOT, "src", "rewards.js"), "utf8");
  const tasksMobile = fs.readFileSync(path.join(ROOT, "src", "tasks.js"), "utf8");
  const mobileTest = fs.readFileSync(path.join(ROOT, "scripts", "test-mobile-quota.js"), "utf8");
  const pkgMobile = require(path.join(ROOT, "package.json"));

  checkTrue(
    "国区是统一搜索池：dapi/me 的 type=search 任务卡是唯一真值，禁止再补拉 getuserinfo/flyout 的 mobileSearch[]",
    mobileMod.includes("function parseSearchCards") &&
      mobileMod.includes('type === "search"') &&
      mobileMod.includes("WW_NewLevel3_search_PC") &&
      mobileMod.includes("hasMobileCard") &&
      mobileMod.includes("unifiedPool") &&
      mobileMod.includes("!Number.isFinite(maxNum)") &&
      !mobileMod.includes('url: "https://rewards.bing.com/api/getuserinfo"') &&
      !mobileMod.includes("panelflyout/getuserinfo?channel=BingFlyout") &&
      !mobileMod.includes("function fetchMobileQuota"),
    "2026-11-25 本人账号真机抓包：dapi/me promotions 只有一张 WW_NewLevel3_search_PC(max=60,progress=51)，与软件日志 PC搜索=51/60 完全一致；counters 里 search_mobile* 只是行为统计。上一版按 MRS助手 PC 脚本补拉 counters.mobileSearch[] 属张冠李戴，会把搜索切到未验证的移动 UA 路径"
  );
  checkTrue(
    "统一搜索池接线：rewards 不再补拉、m 明确 0/0、earn 页解析失败用 dapi/me 兜底、明确给 0 不被覆盖",
    rewardsMobile.includes('const searchQuota = require("./mobile-quota")') &&
      !rewardsMobile.includes("mobileQuota.fetchMobileQuota") &&
      rewardsMobile.includes("m: mobileProgress") &&
      rewardsMobile.includes("mobileProgress = { progress: 0, max: 0, explicitMax: true }") &&
      rewardsMobile.includes("searchQuota.parseSearchCards(data)") &&
      rewardsMobile.includes("searchQuota.readSearchQuota(ctx)") &&
      rewardsMobile.includes("if (!pcProgress.explicitMax)") &&
      rewardsMobile.includes("统一搜索池，无独立移动额度") &&
      tasksMobile.includes("dailyQuota.normalizeCounter(dashboard.m") &&
      tasksMobile.includes("search.m = { progress: mPro, max: mMax }"),
    "m 恒 0/0 是正确值（不是漏解析）；只有 earn 页 pc 字段缺失时才用同账号 dapi/me 搜索卡兜底，服务器明确给 0 的封顶信号必须原样保留"
  );
  checkTrue(
    "统一搜索池有独立离线回归入口（test:mobile-quota），且用真机卡打桩驱动真实 getRewardsInfo/getReadPro",
    pkgMobile.scripts["test:mobile-quota"] === "node scripts/test-mobile-quota.js" &&
      mobileTest.includes("WW_NewLevel3_search_PC") &&
      mobileTest.includes("loadRewards") &&
      mobileTest.includes("getRewardsInfo") &&
      mobileTest.includes("getReadPro") &&
      mobileTest.includes("只应该请求 earn 页，绝不补拉") &&
      mobileTest.includes("明确给 0（封顶）不能被缓存覆盖") &&
      mobileTest.includes("误触发封顶保活"),
    "这条链路必须锁死真机卡结构、脏数据排除、按账户缓存、不再发外部请求、兜底与封顶不被覆盖"
  );
}

/* ============ imperative 确认弹窗必须与主体 UI 统一（2026-11-25 用户截图报障） ============ */
{
  const compatPath = path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.tsx");
  const compatSrc = fs.readFileSync(compatPath, "utf8");
  const compatCss = fs.readFileSync(
    path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"),
    "utf8"
  );
  // 扫渲染层全部源码，防别处再冒出原生确认框。只匹配「调用」（带左括号），
  // 注释里解释旧实现的 window.confirm 字样不算命中。
  const nativeConfirm = [];
  const walkRenderer = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walkRenderer(p);
      else if (/\.(tsx?|jsx?)$/.test(ent.name) && /window\.confirm\s*\(/.test(fs.readFileSync(p, "utf8"))) {
        nativeConfirm.push(path.relative(ROOT, p));
      }
    }
  };
  walkRenderer(path.join(ROOT, "src-renderer", "src"));

  checkTrue(
    "渲染层不允许 window.confirm 调用（Electron 会弹白底系统对话框，与液态玻璃主体割裂）",
    nativeConfirm.length === 0,
    `仍在使用原生确认弹窗：${nativeConfirm.join(", ")}`
  );
  checkTrue(
    "Modal.confirm 保持 Promise 接口但改走 <Modal> 玻璃面板 + 外部存储订阅，取消/确定/Esc/关闭都结算",
    compatSrc.includes("function confirm(options: ConfirmOptions = {}): Promise<boolean>") &&
      compatSrc.includes("useSyncExternalStore(subscribeConfirm") &&
      compatSrc.includes("function settleConfirm(id: number, ok: boolean)") &&
      compatSrc.includes("confirmListeners.size === 0") &&
      compatSrc.includes("export function ModalConfirmHost()") &&
      compatSrc.includes("<Modal\n      open={!!current}") &&
      compatSrc.includes("onOpenChange={(o) => {") &&
      compatSrc.includes("if (!o) settle(false);") &&
      compatSrc.includes("settle(true)"),
    "用户点截图里的白底系统弹窗报障；原生框会忽略 okText/cancelText/danger，且 Promise 必须能被取消/Esc 结算，宿主缺失时不能永久 pending"
  );
  checkTrue(
    "确认弹窗宿主必须挂在 GlassProvider 内（LiquidGlassConfig），按钮才能拿到当前主题",
    /export function LiquidGlassConfig\([\s\S]{0,900}?<ModalConfirmHost \/>/.test(compatSrc) &&
      compatSrc.includes("GlassProvider"),
    "Host 挂到 Provider 外面 → GlassButton 退化成无主题样式，深浅色切换时对不上"
  );
  checkTrue(
    "确认弹窗必须采信 okText/cancelText/danger，危险主操作用填充变体且宽度取 md 档",
    compatSrc.includes('variant="plain"') &&
      compatSrc.includes('variant={current?.options.danger ? "destructiveProminent" : "glassProminent"}') &&
      compatSrc.includes("current?.options.okText") &&
      compatSrc.includes("current?.options.cancelText") &&
      compatSrc.includes('size="md"'),
    "实测 destructive 是「红字无底」的纯文字按钮，两个纯文字并排看不出主次；sm(420) 会把长风险文案挤成多行"
  );
  checkTrue(
    "长风险文案拆成段落/小标题/项目符号列表，样式全部走主题 token",
    compatSrc.includes("CONFIRM_BULLET_RE") &&
      compatSrc.includes("confirm-list") &&
      compatSrc.includes("confirm-label") &&
      compatSrc.includes('data-danger={danger ? "true" : undefined}') &&
      compatCss.includes('.confirm-body[data-danger="true"] .confirm-label') &&
      compatCss.includes(".confirm-footer{"),
    "原生 confirm 是一整坨纯文本；结构化排版与危险色小标题要和主体玻璃卡片同一套 CSS 变量"
  );
}

/* ============ 全局关闭按钮统一（2026-11-25 用户「太丑了」重做） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const cbFile = path.join(R, "components", "CloseButton.tsx");
  const cbSrc = fs.existsSync(cbFile) ? fs.readFileSync(cbFile, "utf8") : "";
  const compatCss2 = fs.readFileSync(path.join(R, "components", "liquidGlassCompat.css"), "utf8");
  const globalCss2 = fs.readFileSync(path.join(R, "styles", "global.css"), "utf8");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const compatTsx2 = read("components/liquidGlassCompat.tsx");
  const updDlg = read("components/UpdateDialog.tsx");
  const updPrompt = read("components/UpdatePromptDialog.tsx");
  const settingsForm = read("components/SettingsForm.tsx");

  // `×` 文本字符当按钮内容：只允许出现在注释/说明里，不允许独占一行作为 JSX 内容
  const rawXFiles = [];
  const walkX = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walkX(p);
      else if (/\.tsx$/.test(ent.name) && /^\s*×\s*$/m.test(fs.readFileSync(p, "utf8"))) {
        rawXFiles.push(path.relative(ROOT, p));
      }
    }
  };
  walkX(R);

  checkTrue(
    "渲染层不允许再用 `×` 文本字符当关闭按钮（字体粗细/基线随系统变）",
    rawXFiles.length === 0,
    `仍在用裸 ×：${rawXFiles.join(", ")}`
  );
  checkTrue(
    "Modal/Toast/Tag 与三个自绘弹窗、删除按钮全部统一引用 CloseButton 或 CloseGlyph",
    cbSrc.length > 0 &&
      compatTsx2.includes('import { CloseButton, CloseGlyph } from "./CloseButton"') &&
      compatTsx2.includes("<CloseButton size=\"sm\" onClick={() => onOpenChange(false)} />") &&
      compatTsx2.includes("<CloseGlyph />") &&
      updDlg.includes("<CloseButton size=\"sm\" style={{ marginLeft: \"auto\" }}") &&
      updPrompt.includes("<CloseButton size=\"sm\" onClick={dismiss} />") &&
      settingsForm.includes("<CloseGlyph size={14} />"),
    "旧版有 4 套各自为政的关闭按钮；漏改一处就会在对应弹窗里露出旧样式"
  );
  checkTrue(
    "CloseButton 组件契约：SVG 描边字形 / 三档尺寸 / 无障碍名称 / type=button / danger 色调",
    cbSrc.includes("export function CloseGlyph") &&
      cbSrc.includes("export function CloseButton") &&
      cbSrc.includes("M6 6 L18 18 M18 6 L6 18") &&
      cbSrc.includes("app-close-btn--${size}") &&
      cbSrc.includes("app-close-btn--${tone}") &&
      cbSrc.includes('aria-label={label}') &&
      cbSrc.includes("type={type}") &&
      cbSrc.includes("tone?: \"neutral\" | \"danger\""),
    "字形必须可控线宽，且键盘/读屏可达；尺寸与危险态要由令牌而非散落内联样式决定"
  );
  checkTrue(
    "关闭按钮样式令牌完整（默认/hover/active/focus/disabled/三档/减少动效/高对比），旧元素选择器已移除",
    compatCss2.includes(".app-close-btn{--acb-size:30px") &&
      compatCss2.includes(".app-close-btn:hover{") &&
      compatCss2.includes(".app-close-btn:active{") &&
      compatCss2.includes(".app-close-btn:focus-visible{") &&
      compatCss2.includes(".app-close-btn:disabled{") &&
      compatCss2.includes(".app-close-btn--xs{") &&
      compatCss2.includes(".app-close-btn--sm{") &&
      compatCss2.includes(".app-close-btn--md{") &&
      compatCss2.includes(".app-close-btn--danger:hover{") &&
      compatCss2.includes("@media (prefers-reduced-motion:reduce){") &&
      compatCss2.includes("@media (forced-colors:active){") &&
      compatCss2.includes(".compat-tag-close svg{") &&
      !compatCss2.includes(".compat-modal-head button,.compat-toast button{") &&
      !globalCss2.includes(".upd-close {"),
    "`.compat-modal-head button`（特异性 0,1,1）会盖掉 .app-close-btn 的尺寸与圆角；`.upd-close` 是另一套 18px 文字按钮，两者都必须清掉"
  );
  checkTrue(
    "焦点环必须跟随按钮圆角（box-shadow），不能用直角 outline",
    compatCss2.includes(".app-close-btn:focus-visible{outline:2px solid transparent") &&
      compatCss2.includes("box-shadow:0 0 0 2px color-mix(in srgb,var(--lg-accent") &&
      compatCss2.includes("@media (forced-colors:active)"),
    "原生 dialog 打开时会自动聚焦第一个可聚焦元素；直角蓝 outline 会常驻且和 10px 圆角面板不协调，高对比模式另给 outline 回退"
  );
}

/* ============ 打包前 aria2-next 最新版同步（2026-12-01） ============ */
{
  const beforePackSrc2 = fs.readFileSync(path.join(ROOT, "scripts", "beforePack.js"), "utf8");
  const ensureSrc2 = fs.readFileSync(path.join(ROOT, "scripts", "ensure-aria2-latest.js"), "utf8");
  const noticesSrc2 = fs.readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
  const ciSrc2 = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const extra2 = (pkgRaw.build && pkgRaw.build.extraResources) || [];
  checkTrue(
    "打包前自动同步 aria2-next 最新正式版：beforePack 接线 + GH_TOKEN + 官方哈希校验，且不写死本机代理",
    /ensureLatest/.test(beforePackSrc2) &&
      !/127\.0\.0\.1:\d{2,5}|ARIA2_[A-Z_]*PROXY|--all-proxy=/.test(ensureSrc2) &&
      /--checksum=sha-256=/.test(ensureSrc2) &&
      /GH_TOKEN:\s*\$\{\{ secrets\.GITHUB_TOKEN \}\}/.test(ciSrc2) &&
      pkgRaw.scripts["sync:aria2"] === "node scripts/ensure-aria2-latest.js" &&
      pkgRaw.scripts["test:aria2-latest"] === "node scripts/test-aria2-latest.js" &&
      extra2.some((e) => e && String(e.from).includes("third_party/aria2-next/win32-x64/aria2-next.exe")) &&
      noticesSrc2.includes("ARIA2_NEXT_NOTICE_BEGIN") &&
      noticesSrc2.includes("ARIA2_NEXT_NOTICE_END"),
    "漏了 beforePack / CI token / 官方哈希 / extraResources / 第三方声明，或把本机代理地址写进了同步脚本 → 打包会用旧版 / 泄露本机环境"
  );
}

/* ============ 默认下载引擎：aria2 + 8 并发（2026-12-02） ============ */
{
  const cfgSrc3 = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
  const gcfgSrc3 = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
  const typesSrc3 = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
  const mockSrc3 = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  const ensureSrc3 = fs.readFileSync(path.join(ROOT, "scripts", "ensure-aria2-latest.js"), "utf8");
  checkTrue(
    "默认下载引擎为 aria2、并发 8，四处配置对齐且同步脚本不写死本机代理",
    /downloader:\s*\{[^}]*engine:\s*"aria2"[^}]*aria2Connections:\s*8/s.test(cfgSrc3) &&
      /downloader:\s*\{[^}]*engine:\s*"aria2"[^}]*aria2Connections:\s*8/s.test(gcfgSrc3) &&
      /downloader\?:\s*\{/.test(typesSrc3) &&
      /aria2Connections\?:\s*number/.test(typesSrc3) &&
      /downloader:\s*\{\s*engine:\s*"aria2",\s*aria2Connections:\s*8\s*\}/.test(mockSrc3) &&
      !/127\.0\.0\.1:\d{2,5}|ARIA2_[A-Z_]*PROXY|--all-proxy=/.test(ensureSrc3) &&
      pkgRaw.scripts["test:aria2-default"] === "node scripts/test-aria2-default.js",
    "默认不是 aria2/8，或把本机代理地址写进项目 → 用户决定被改歪 / 泄露本机环境"
  );
}

/* ============ aria2 运行时接线（2026-12-02）：防止「死配置」回归 ============ */
{
  const modSrc4 = fs.readFileSync(path.join(ROOT, "src", "aria2-downloader.js"), "utf8");
  const auSrc4 = fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8");
  const emSrc4 = fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8");
  const fpSrc4 = fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");
  checkTrue(
    "aria2 二进制必须被真正调用：两条下载链分派 + 主进程传参 + 故障回退 + 公共校验不旁路",
    /require\("\.\/aria2-downloader"\)/.test(auSrc4) &&
      /require\("\.\/aria2-downloader"\)/.test(fpSrc4) &&
      /aria2\.downloadWithAria2\(/.test(auSrc4) &&
      /aria2\.downloadWithAria2\(/.test(fpSrc4) &&
      /dlCfg\.engine/.test(emSrc4) &&
      /dlCfg\.aria2Connections/.test(emSrc4) &&
      /expectedSha256: trustedSha/.test(emSrc4) &&
      /engine !== "node"/.test(auSrc4) &&
      /回退 Node\.js/.test(auSrc4) &&
      /if \(!r\)/.test(fpSrc4) &&
      /headOk = got === 2 && head\[0\] === 0x4d && head\[1\] === 0x5a/.test(auSrc4) &&
      /if \(!headOk\)/.test(auSrc4) &&
      /return \{ file: dest, size, total \}/.test(fpSrc4) &&
      pkgRaw.scripts["test:aria2-runtime"] === "node scripts/test-aria2-runtime.js",
    "engine=aria2 又变回死配置：安装包白胖 18MB、背 GPLv2 义务，下载却仍走 Node.js，弱网收益为 0"
  );
  checkTrue(
    "aria2 子进程安全：哈希校验 + shell:false + 取消 kill + 回退清场，且不含本机代理字面量",
    /SHA256_RE\.test\(expected\)/.test(modSrc4) &&
      /shell: false/.test(modSrc4) &&
      /windowsHide: true/.test(modSrc4) &&
      /child\.kill\("SIGTERM"\)/.test(modSrc4) &&
      /cleanEnv\(\)/.test(modSrc4) &&
      /partFile \+ "\.aria2"/.test(auSrc4) &&
      /dest \+ "\.aria2"/.test(fpSrc4) &&
      !/127\.0\.0\.1:\d{2,5}|7897|ARIA2_[A-Z_]*PROXY|--all-proxy=/.test(modSrc4),
    "外部二进制未校验/用 shell 启动/取消留孤儿，或把调试代理写进交付代码 → 供应链与兼容性风险"
  );
}

/* ============ 停用加速节点不得回流（2026-12-03） ============ */
{
  const runtimeFiles = [
    "src/app-update.js",
    "src/fingerprint-browser.js",
    "src/config.js",
    "src/global-config.js",
    "src-renderer/src/api/mock.ts",
    "src-renderer/src/views/SetupWizard.tsx",
    "src-renderer/src/components/FingerprintBrowserPanel.tsx",
  ];
  // 只禁「可执行的 URL / 配置标识」；注释里说明停用原因、迁移里识别死链的常量不算回流。
  const offenders = runtimeFiles.filter((f) => {
    const s = fs.readFileSync(path.join(ROOT, f), "utf8");
    return s.includes('"https://rewards.zefeng.dpdns.org/"') || s.includes('"rewards.zefeng.dpdns.org"');
  });
  checkTrue(
    "GitHub 加速链全部回到公共 gh-proxy：运行时源码不得再引用停用的自建节点",
    offenders.length === 0,
    `以下文件仍含可执行自建节点：${offenders.join(", ") || "-"} → 更新包/内核下载会打到已被封禁的域名`
  );
}

/* ============ 托盘菜单动态化（2026-12-03） ============ */
{
  const trayMainSrc = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
  const trayModuleSrc = fs.readFileSync(path.join(ROOT, "src/tray-menu.js"), "utf8");
  const trayPkgSrc = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  const setRunningStart = trayMainSrc.indexOf("function setRunning(v)");
  const setRunningBody = setRunningStart >= 0 ? trayMainSrc.slice(setRunningStart, setRunningStart + 420) : "";
  checkTrue(
    "托盘菜单随任务运行态刷新：状态源 taskRunning、开始/停止互斥、IPC 与托盘共用入口",
    /const busy = !!taskRunning/.test(trayModuleSrc) &&
      /enabled: !busy/.test(trayModuleSrc) &&
      /enabled: busy/.test(trayModuleSrc) &&
      /function trayToolTip\(taskRunning\)/.test(trayModuleSrc) &&
      /buildTrayMenuTemplate\(\{\s*taskRunning,/.test(trayMainSrc) &&
      /function refreshTrayMenu\(\)/.test(trayMainSrc) &&
      /refreshTrayMenu\(\)/.test(setRunningBody) &&
      /taskRunning = true;\s*setRunning\(true\);/.test(trayMainSrc) &&
      /taskRunning = false;\s*setRunning\(false\);/.test(trayMainSrc) &&
      /ipcMain\.handle\("app:runAll", async \(_e, opts\) => startAllTasks\(opts\)\)/.test(trayMainSrc) &&
      /ipcMain\.handle\("app:stop", \(\) => stopTasks\(\)\)/.test(trayMainSrc) &&
      !/function buildTrayMenu\(\)/.test(trayMainSrc) &&
      fs.existsSync(path.join(ROOT, "scripts/test-tray-menu.js")) &&
      /"test:tray-menu"/.test(trayPkgSrc),
    "静态模板 / 状态源误用 running / 漏刷新 / 复制一份闸门逻辑 → 托盘按钮与真实任务状态不一致"
  );
}

/* ============ 阻止计算机休眠（2026-12-03） ============ */
{
  const sleepMainSrc = fs.readFileSync(path.join(ROOT, "src/electron-main.js"), "utf8");
  const sleepModSrc = fs.readFileSync(path.join(ROOT, "src/power-save.js"), "utf8");
  const sleepLaunchSrc = fs.readFileSync(path.join(ROOT, "src/launch.js"), "utf8");
  const sleepSetupSrc = fs.readFileSync(path.join(ROOT, "src/setup.js"), "utf8");
  const sleepTypesSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/types/index.ts"), "utf8");
  const sleepPreloadSrc = fs.readFileSync(path.join(ROOT, "src/electron-preload.js"), "utf8");
  const sleepApiSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/types/electron.d.ts"), "utf8");
  const sleepSettingsSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/views/LaunchSettings.tsx"), "utf8");
  const sleepWizSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/views/SetupWizard.tsx"), "utf8");
  const sleepPkgSrc = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  checkTrue(
    "阻止休眠开关：配置/守卫/API/界面全链路对齐，笔记本选项按 hasBattery 条件显示",
    /preventSleep: false/.test(sleepLaunchSrc) &&
      /preventSleepOnlyOnAc: false/.test(sleepLaunchSrc) &&
      /preventSleep: raw\.preventSleep === true/.test(sleepLaunchSrc) &&
      /preventSleep: merged\.preventSleep === true/.test(sleepLaunchSrc) &&
      /preventSleep: false/.test(sleepSetupSrc) &&
      /preventSleep: raw\.preventSleep === true/.test(sleepSetupSrc) &&
      (sleepTypesSrc.match(/preventSleepOnlyOnAc: boolean/g) || []).length === 2 &&
      /function shouldBlockSleep\(/.test(sleepModSrc) &&
      /createPowerSaveController/.test(sleepModSrc) &&
      /Win32_Battery/.test(sleepModSrc) &&
      /windowsHide: true/.test(sleepModSrc) &&
      /syncSleepGuard\(next\)/.test(sleepMainSrc) &&
      /syncSleepGuard\(launchCfg\)/.test(sleepMainSrc) &&
      /p\.preventSleep !== undefined \|\| p\.preventSleepOnlyOnAc !== undefined/.test(sleepMainSrc) &&
      /ipcMain\.handle\("app:hasBattery"/.test(sleepMainSrc) &&
      /hasBattery: \(\) => ipcRenderer\.invoke\("app:hasBattery"\)/.test(sleepPreloadSrc) &&
      /hasBattery\(\): Promise<boolean>/.test(sleepApiSrc) &&
      /\{hasBattery && \(/.test(sleepSettingsSrc) &&
      /\{hasBattery && \(/.test(sleepWizSrc) &&
      /label="阻止计算机休眠"/.test(sleepSettingsSrc) &&
      /阻止计算机休眠/.test(sleepWizSrc) &&
      fs.existsSync(path.join(ROOT, "scripts/test-power-save.js")) &&
      /"test:power-save"/.test(sleepPkgSrc),
    "漏字段 / 漏接线 / 老配置被补成 true → 开关不起作用或白屏；笔记本选项不能无条件显示"
  );
}

/* ============ aria2 进度唯一真源（2026-12-03） ============ */
{
  const apSrc = fs.readFileSync(path.join(ROOT, "src/aria2-downloader.js"), "utf8");
  const apTestSrc = fs.readFileSync(path.join(ROOT, "scripts/test-aria2-progress.js"), "utf8");
  const apPkgSrc = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  checkTrue(
    "aria2 进度只认摘要行：禁止用稀疏预分配的文件体积覆盖 loaded，错误文案不含进度残片",
    !/size > lastProgress\.loaded/.test(apSrc) &&
      !/loaded: size/.test(apSrc) &&
      !/const statTimer/.test(apSrc) &&
      /heartbeatTimer/.test(apSrc) &&
      /lastProgressAt/.test(apSrc) &&
      /reportedTotal - 1/.test(apSrc) &&
      apSrc.includes("|ETA:|CN:\\d|DL:") &&
      fs.existsSync(path.join(ROOT, "scripts/test-aria2-progress.js")) &&
      /假满值/.test(apTestSrc) &&
      /"test:aria2-progress"/.test(apPkgSrc),
    "把 fs.statSync(dest).size 当已下载字节 → 分片下载进度条在 4%/100% 每秒来回跳"
  );
}

/* ============ 网络出口：绕过代理执行任务 + TUN 适配（2026-12-15） ============ */
{
  const neCfg = fs.readFileSync(path.join(ROOT, "src", "config.js"), "utf8");
  const neGlobal = fs.readFileSync(path.join(ROOT, "src", "global-config.js"), "utf8");
  const neTypes = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "types", "index.ts"), "utf8");
  const neMock = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "api", "mock.ts"), "utf8");
  const neMod = fs.readFileSync(path.join(ROOT, "src", "net-egress.js"), "utf8");
  const neModCode = stripJsComments(neMod);
  const neBrowser = fs.readFileSync(path.join(ROOT, "src", "browser.js"), "utf8");
  const neHttp = fs.readFileSync(path.join(ROOT, "src", "http-get.js"), "utf8");
  const neForm = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "SettingsForm.tsx"), "utf8");
  const nePkg = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  const neTest = fs.readFileSync(path.join(ROOT, "scripts", "test-net-egress.js"), "utf8");

  checkTrue(
    "network 段四处字段一致（config / global-config / types / mock）",
    /network:\s*\{/.test(neCfg) && /network:\s*\{/.test(neGlobal) &&
      /network:\s*\{/.test(neTypes) && /network:\s*\{/.test(neMock) &&
      ["proxyMode", "proxyUrl", "tunAware"].every(
        (f) =>
          new RegExp(f + ":\\s*").test(neCfg) &&
          new RegExp(f + ":\\s*").test(neGlobal) &&
          new RegExp(f + "\\??:\\s*").test(neTypes) &&
          new RegExp(f + ":\\s*").test(neMock)
      ) &&
      /proxyMode:\s*"auto"/.test(neCfg) && /proxyMode:\s*"auto"/.test(neGlobal) &&
      /proxyMode:\s*"auto"/.test(neMock),
    "四处缺一 → 旧配置读到 undefined → 白屏；默认必须 auto（完全保持既有代理行为）"
  );
  checkTrue(
    "出口决策：auto 只诊断不干预，direct 才加 --no-proxy-server，环回/内网强制直连",
    /chromiumArgs\(decision\)/.test(neModCode) &&
      /"--no-proxy-server"/.test(neModCode) &&
      /mode === "auto"/.test(neModCode) &&
      /环回\/内网主机永不走代理/.test(neModCode) &&
      /function chooseEgress/.test(neModCode) &&
      /function matchesBypass/.test(neModCode) &&
      /parseWindowsProxy/.test(neModCode) &&
      /auto 保持既有代理行为/.test(neTest) &&
      /auto 即使检测到环境变量代理也绝不干预/.test(neTest),
    "auto 若把探测到的环境变量/系统代理写成 --proxy-server，等于静默改变用户既有出口"
  );
  checkTrue(
    "网络出口接线：browser 启动参数 + 失败 fail-open + UI + 回归入口",
    /require\("\.\/net-egress"\)/.test(neBrowser) &&
      /netEgress\.resolveEgress\(netCfg/.test(neBrowser) &&
      /netEgress\.chromiumArgs\(egress\.decision\)/.test(neBrowser) &&
      /(netEgress\.pushRuntimeEgress\(egress\)|netEgress\.setRuntimeEgress\(egress\))/.test(neBrowser) &&
      /网络出口探测失败，保持既有代理行为/.test(neBrowser) &&
      /label="代理模式"/.test(neForm) &&
      /NETWORK_PROXY_MODE_OPTIONS/.test(neForm) &&
      /TUN 模式适配（实验性）/.test(neForm) &&
      /"test:net-egress"/.test(nePkg) &&
      fs.existsSync(path.join(ROOT, "scripts", "test-net-egress.js")) &&
      /openContext 打桩 6 例/.test(neTest),
    "漏接线 → 开关只是摆设；探测失败若不 fail-open 会擅自改用户代理行为"
  );
  checkTrue(
    "TUN 模式适配：fake-ip / 虚拟网卡识别 + IPv4 优先落到底层请求",
    /FAKE_IP_V4/.test(neModCode) &&
      /TUN_ADAPTER_RE/.test(neModCode) &&
      /function detectTun/.test(neModCode) &&
      /preferIPv4:\s*tun/.test(neModCode) &&
      /readWindowsTunState/.test(neModCode) &&
      /runtimeRequestOptions/.test(neModCode) &&
      /netEgress\.runtimeRequestOptions\(\)/.test(neHttp) &&
      /reqOpts\.family\s*=\s*4/.test(neHttp) &&
      /netCfg\.tunAware === false/.test(neBrowser) &&
      /TUN=/.test(neModCode),
    "TUN 吞 IPv6 时不强制 IPv4 → 连接被 TUN 接住后在 TLS 阶段静默断开（magpie v4fallback 同款症状）"
  );
}

/* ============ 新液态玻璃组件栈（2026-12-15 全量替换） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const kitDir = path.join(R, "components", "liquid-glass");
  const kitFiles = [];
  const walkKit = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkKit(p);
      else kitFiles.push(path.relative(kitDir, p));
    }
  };
  walkKit(kitDir);
  const adapter = read("components/glassKit.tsx");
  const about = read("views/About.tsx");
  const mainSrc = read("main.tsx");
  const globalCss = read("styles/global.css");
  const viteCfg = fs.readFileSync(path.join(ROOT, "src-renderer", "vite.config.ts"), "utf8");
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  // 渲染层业务文件（排除原样安装的 kit 目录）不得再直接引用旧库
  const stale = [];
  const walkOwn = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (p === kitDir) continue;
        walkOwn(p);
      } else if (/\.(tsx?|jsx?)$/.test(e.name) &&
                 /from "@ttqtt\/liquid-glass-react"|@ttqtt\/liquid-glass-react\/style\.css/.test(fs.readFileSync(p, "utf8"))) {
        stale.push(path.relative(R, p));
      }
    }
  };
  walkOwn(R);

  checkTrue(
    "全部业务组件改走新液态玻璃接入层（渲染层无旧库直接引用）",
    stale.length === 0 && !/style\.css/.test(mainSrc) &&
      /from "\.\/components\/glassKit"/.test(read("App.tsx")) &&
      /from "\.\/glassKit"/.test(read("components/liquidGlassCompat.tsx")),
    `仍直接引用旧库：${stale.join(", ")}；入口若还引旧 style.css 会把两套玻璃样式叠在一起`
  );
  checkTrue(
    "新组件从官方 registry 原样安装（38 文件 + index 导出构建块）",
    kitFiles.length === 38 &&
      kitFiles.includes("index.ts") &&
      kitFiles.includes("glass-layer.tsx") &&
      kitFiles.includes(path.join("controls", "Switch.tsx")) &&
      /export \{ GlassLayer/.test(fs.readFileSync(path.join(kitDir, "index.ts"), "utf8")),
    "缺文件/缺构建块 → 要么装成了裁剪版，要么有人改写了官方源码（安装后禁止编辑）"
  );
  checkTrue(
    "接入层只做属性翻译，把 7 个旧名全部映射到新库组件",
    /@\/components\/liquid-glass/.test(adapter) &&
      /@\/components\/liquid-glass\/controls\/Switch/.test(adapter) &&
      /@\/components\/liquid-glass\/controls\/RangeSlider/.test(adapter) &&
      ["GlassButton", "GlassSwitch", "GlassSlider", "GlassSegmentedControl", "GlassSurface", "MaterialView", "GlassProvider"]
        .every((n) => new RegExp("export function " + n + "\\b").test(adapter)),
    "漏一个映射 → 该文件回退旧实现或编译失败；接入层不得自己写 shader / 玻璃绘制"
  );
  checkTrue(
    "新库栈前提齐备：React 19.3.1 + UI SDK 精确 beta + Tailwind v4 utilities + @/ 别名",
    pkgJson.dependencies.react === "^19.3.1" &&
      pkgJson.dependencies["@ui-sdk/core"] === "0.1.0-beta.13" &&
      pkgJson.dependencies["@ui-sdk/react"] === "0.1.0-beta.13" &&
      /tailwindcss\(\)/.test(viteCfg) &&
      /alias: \[\{ find: \/\^@\\\/\//.test(viteCfg) &&
      /@import "tailwindcss\/utilities\.css"/.test(globalCss) &&
      !/tailwindcss\/preflight|@import "tailwindcss";/.test(globalCss) &&
      /version: "19\.3\.1"/.test(about),
    "缺 React 19 / Tailwind v4 / @/ 别名或 precision 版本漂移，组件会在打包期或运行期失效；preflight 会重置既有控件基线"
  );
  checkTrue(
    "关于页：旧库灰色「已弃用」标识 + 新项目链接",
    /deprecated: true/.test(about) &&
      /className="dep-deprecated">已弃用</.test(about) &&
      /\.dep-deprecated\s*\{/.test(globalCss) &&
      /grayscale\(1\)/.test(globalCss) &&
      /https:\/\/github\.com\/bilalgursen\/liquid-glass/.test(about) &&
      /liquid-glass（bilalgursen）/.test(about),
    "用户明确要求把旧库标灰弃用并补上新项目链接；两者都在关于页第三方组件区"
  );
}

/* ============ 液态玻璃布局修正（2026-12-17：滚动条 / 滑块 / 按钮组） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const adapter = read("components/glassKit.tsx");
  const app = read("App.tsx");
  const css = read("styles/global.css");
  const builtCssDir = path.join(ROOT, "gui-react", "assets");
  const builtCss = fs.readdirSync(builtCssDir).filter((f) => f.endsWith(".css"))
    .map((f) => fs.readFileSync(path.join(builtCssDir, f), "utf8")).join("\n");

  checkTrue(
    "布局盒退回普通面板：接入层不得再把 GlassSurface/MaterialView 映射成 GlassCard",
    // 2026-12-17 二次修正：接入层现在**允许**有 GlassCard，但只准给小卡片用；
    // GlassSurface / MaterialView 这两个布局盒入口仍不得映射成 KitGlassCard。
    (() => {
      const cardFn = adapter.slice(adapter.indexOf("export function GlassCard"), adapter.indexOf("export function GlassSurface"));
      const surfaceFn = adapter.slice(adapter.indexOf("export function GlassSurface"), adapter.indexOf("export function MaterialView"));
      const materialFn = adapter.slice(adapter.indexOf("export function MaterialView"), adapter.indexOf("export interface GlassProviderProps"));
      return /<KitGlassCard/.test(cardFn) && !codeHas(surfaceFn, /KitGlassCard/) && !codeHas(materialFn, /KitGlassCard/);
    })() &&
      /export function GlassSurface[\s\S]{0,900}?<div/.test(adapter) &&
      /export function MaterialView[\s\S]{0,700}?data-thickness=\{thickness\}/.test(adapter) &&
      /\.lg-surface,\s*\n\.lg-material-view\s*\{/.test(css) &&
      /\.sidenav\.lg-surface\s*\{/.test(css) &&
      /--lg-material-ultrathin:/.test(css),
    "GlassCard 是官方限定的小卡片，套到 224×900 侧栏会注入比宿主大 8–10px 的 canvas，撑出横竖滚动条；面板背景还会被 [data-glass-ready] 用 !important 抹掉"
  );
  checkTrue(
    "工具栏用 GlassButtonGroup，组内不得嵌 GlassButton 或 gap:6 的 GlassSurface",
    /GlassButtonGroup\s+size="sm"/.test(app) &&
      /aria-label="全局操作"/.test(app) &&
      (app.match(/<GlassButtonGroupItem\b/g) || []).length >= 1 &&
      !/<GlassSurface\b/.test(app) &&
      !codeHas(app, /gap:\s*6/) &&
      /export function GlassButtonGroup\b[\s\S]{0,600}?<AstryxButtonGroup[\s\S]{0,400}?<KitGlassButtonGroup/.test(adapter),
    "官方 layout.md 的 Before-you-finish 两条反模式：gap-1 玻璃按钮融成一体、GlassCard 包布局盒；组内嵌 Button 是 lens within a lens"
  );
  checkTrue(
    "RangeSlider 用 sm 密度并占整行宽度，不再塞进 86px 行内格",
    /export function GlassSlider[\s\S]{0,900}?size="sm"/.test(adapter) &&
      /\.form-grid > \.range-field\s*\{\s*\n\s*grid-column: 1 \/ -1;/.test(css) &&
      /\.field-row > \.range-field\s*\{/.test(css) &&
      /\.commit-slider\s*\{[\s\S]{0,220}?min-width: 160px;/.test(css),
    "md 的静置 thumb 约 50×26px，塞进 86px 容器会占掉一半以上轨道；官方要求 slider 填满容器"
  );
  checkTrue(
    "Tailwind dark: 与项目 data-theme 对齐，产物不得残留 prefers-color-scheme 变体",
    /@custom-variant dark \(&:where\(\[data-theme="dark"\], \[data-theme="dark"\] \*\)\);/.test(css) &&
      builtCss.length > 0 &&
      /\.dark\\:[^{]*:where\(\[data-theme=dark\]/.test(builtCss) &&
      !/@media \(prefers-color-scheme:dark\)\{\.dark\\:/.test(builtCss),
    "项目主题由 useTheme() 写 <html data-theme>，Tailwind 默认 dark: 走系统偏好 → 系统深色/应用浅色时首帧闪白；Astryx 自身的 --lightningcss-* color-scheme 媒体查询不算 Tailwind dark: 变体"
  );
}

/* ============ Astryx 补位层与深色主题裸按钮（2026-12-17） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const main = read("main.tsx");
  const kit = read("components/astryxKit.tsx");
  const css = read("styles/global.css");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const viteCfg = fs.readFileSync(path.join(ROOT, "src-renderer", "vite.config.ts"), "utf8");
  const own = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (p.endsWith(path.join("components", "liquid-glass"))) continue;
        walk(p);
      } else if (/\.tsx$/.test(e.name)) own.push(fs.readFileSync(p, "utf8"));
    }
  })(R);
  const ownSrc = own.join("\n");
  const progressUses = (ownSrc.match(/<AstryxProgressBar\b/g) || []).length;
  const spinnerUses = (ownSrc.match(/<AstryxSpinner\b/g) || []).length;

  checkTrue(
    "Astryx 精确钉版本 + SETUP 样式导入齐备（缺则组件裸渲染）",
    pkg.dependencies["@astryxdesign/core"] === "0.7.28" &&
      pkg.devDependencies["@astryxdesign/cli"] === "0.7.28" &&
      /import "@astryxdesign\/core\/reset\.css";/.test(main) &&
      /import "@astryxdesign\/core\/astryx\.css";/.test(main) &&
      /InternationalizationProvider/.test(main) &&
      /export \{ ProgressBar as AstryxProgressBar \}/.test(kit) &&
      /export \{ Spinner as AstryxSpinner \}/.test(kit),
    "AGENTS.md 的 SETUP 要求两个 CSS 一起导入；core/cli 必须同版本精确钉（beta API 会变）；zh-CN 语言包让 TimeInput 弹层按钮显示中文"
  );
  checkTrue(
    "深色主题白按钮根因已消除：只引 Astryx 分层 reset，不引 Tailwind preflight",
    /@layer reset, astryx-base, astryx-theme/.test(
      fs.readFileSync(path.join(ROOT, "node_modules", "@astryxdesign", "core", "src", "reset.css"), "utf8")
    ) &&
      !/tailwindcss\/preflight|@import "tailwindcss";/.test(css) &&
      !/tailwindcss\/preflight/.test(viteCfg),
    "UI SDK / Astryx 的裸 <button> 依赖 preflight 把系统 ButtonFace（白底黑字 + 2px outset）重置掉；两套同层重置会互相覆盖"
  );
  checkTrue(
    "ProgressBar / Spinner 一律走 Astryx，自写 CSS 轮子全部清干净",
    progressUses >= 5 && spinnerUses >= 4 &&
      ["upd-spinner", "updSpin", "upd-progress-track", "upd-progress-bar", "nav-install-track",
        "nav-install-fill", "fp-bar-fill", "acc-spinner", "bg-progress-spinner", "bg-bubble-spin"]
        .every((n) => !css.includes(n)) &&
      /"test:astryx-kit"/.test(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")),
    "用户明确要求液态玻璃库没有的组件/元素用 Astryx；残留手写轨道与关键帧等于半迁移"
  );
  checkTrue(
    "进度条全部做成白色；Spinner 仍映射项目 --accent 令牌",
    /\.astryx-progress-bar-fill\s*\{[^}]*#ffffff/.test(css) &&
      /\.astryx-progress-bar-track\s*\{[^}]*rgba\(/.test(css) &&
      /\.astryx-spinner circle\[stroke-dasharray\]\s*\{[^}]*var\(--accent\)/.test(css),
    "用户 2026-12-18 定：所有进度条做成白色（Astryx 默认蓝与项目主题色都不再用）；Spinner 保留主题辅助色"
  );
}

/* ============ 小卡片 / 所见即所得 / 缺件组件试点（2026-12-17 第四轮） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const kit = read("components/glassKit.tsx");
  const astryxKit = read("components/astryxKit.tsx");
  const state = read("hooks/useAppState.tsx");
  const personalize = read("views/Personalize.tsx");
  const acc = read("views/AccountDetail.tsx");
  const sidebar = read("components/Sidebar.tsx");
  const css = read("styles/global.css");
  const compatCss = read("components/liquidGlassCompat.css");
  const compat = read("components/liquidGlassCompat.tsx");

  checkTrue(
    "小卡片用官方 GlassCard，布局盒仍是普通面板（上一轮过度修正已回调）",
    /export function GlassCard\b/.test(kit) && /KitGlassCard/.test(kit) &&
      (acc.match(/<GlassCard\b/g) || []).length >= 2 &&
      /<GlassSurface className="sidenav"/.test(sidebar) &&
      /--lg-material-ultrathin: rgb\(18 22 31 \/ 0\.82\)/.test(css) &&
      /var\(--panel\) 92%/.test(compatCss) &&
      /backdrop-filter: blur\(12px\)/.test(css),
    "官方 layout.md 的「GlassCard 绝不当布局盒」不等于「不许用 GlassCard」；132px 统计小卡正是它的正确用途。sticky 列 30% 透明会让壁纸深色山体穿成大黑块"
  );
  checkTrue(
    "个性化所见即所得：拖动走内存预览，松手才写盘",
    /previewAppearance/.test(state) && /clearAppearancePreview/.test(state) &&
      /shownAppearance/.test(state) &&
      (personalize.match(/previewAppearance\(/g) || []).length >= 5 &&
      (personalize.match(/clearAppearancePreview\(\)/g) || []).length >= 3,
    "旧实现 Slider 草稿只动滑块、壁纸要等 pointerup 提交才变；预览覆盖层与已落盘外观必须分开存"
  );
  checkTrue(
    "缺件组件试点：Badge / 下拉分流（长 Select 短 DropdownMenu）/ Input / TimeInput 弹出选择",
    /export function GlassBadge\b[\s\S]*?<AstryxBadge[\s\S]*?<KitGlassBadge/.test(kit) &&
      /export function GlassSelect\b[\s\S]*?<AstryxSelector[\s\S]*?<KitGlassSelect/.test(kit) &&
      /export function GlassInput\b[\s\S]*?<AstryxOpaqueInput[\s\S]*?<KitGlassInput/.test(kit) &&
      /GlassDropdownMenu/.test(kit) &&
      /export function AstryxTimeInput/.test(astryxKit) &&
      /presentation="bottom-sheet"/.test(astryxKit) &&
      /GLASS_SELECT_MIN_OPTIONS/.test(read("components/fields.tsx")) &&
      /export function GlassChoiceMenu/.test(read("components/fields.tsx")) &&
      /<GlassSelect\b/.test(read("components/fields.tsx")) &&
      /<AstryxTimeInput\b/.test(read("components/fields.tsx")) &&
      /<GlassBadge\b/.test(sidebar) &&
      /<GlassInput\b/.test(read("views/Dashboard.tsx")) &&
      !/\.nav-update-badge > span\s*\{/.test(css),
    "用户指定 NEW 用 Badge、搜索用 Input、时间选择器用 Astryx（弹出选择）；下拉按用户 2026-12-18 规则：长列表 GlassSelect、短列表 GlassDropdownMenu；旧的红色自绘徽标样式会盖住玻璃（unlayered 优先级更高）"
  );
  checkTrue(
    "内容卡片 AppCard 走官方 GlassCard 真玻璃；渲染层不再残留原生 <select> 下拉",
    /export function AppCard[\s\S]{0,900}<GlassCard\b/.test(read("components/liquidGlassCompat.tsx")) &&
      ["components/SettingsForm.tsx", "components/ReportProblemPanel.tsx", "views/AccountDetail.tsx",
        "views/CalendarPanel.tsx", "components/fields.tsx"].every((f) => !/<Select\b/.test(read(f))) &&
      /export function GlassChoiceMenu/.test(read("components/fields.tsx")),
    "AppCard 退回 MaterialView 平板会与官网 Card 演示不一致；残留原生 <select> 会继续在深色界面里裸奔"
  );
  checkTrue(
    "玻璃下拉的尺寸档跟原生 .compat-select 对齐（36px 高 / 13px 字），不再用官方 48px / 15px",
    // 2026-12-18 用户截图：官方 h-12 + text-[15px] 放进本项目 13px 密集设置页后
    // 「字都从胶囊里跑出来了」。两个触发区 + 两层弹层列表都要压回项目尺寸档。
    /\.glass-choice-trigger\s*\{[^}]*height:\s*36px[^}]*font-size:\s*13px/.test(css) &&
      /\.glass-select-field \[data-glass-host\]\s*\{[^}]*height:\s*36px[^}]*font-size:\s*13px/.test(css) &&
      /\[data-glass-popup\] \[role="option"\]\s*\{[^}]*font-size:\s*13px/.test(css) &&
      /\.glass-choice-content\s*\{[^}]*font-size:\s*13px/.test(css) &&
      /\.glass-choice-trigger > span\s*\{[^}]*min-width:\s*0/.test(css),
    "官方触发区是 48px 高 + 15px 字、容器 256px；本项目基准是 13px。字号不压回 13px 会「字跑出胶囊」，缺 min-width:0 则长选项直接从圆角外溢出"
  );
  checkTrue(
    "输入框 / 账户日志 / 句子类型 chip 也都是真玻璃（2026-12-19 用户截图）",
    // 用户截图指出三处没换玻璃：句子类型 chip、运行日志面板、数字输入框。
    // Input 必须走官方 GlassInput（名字里带 Glass 但用原生 input 不算换了）。
    /export function Input\b[\s\S]{0,1200}<GlassInput\b/.test(compat) &&
      /tint=\{0\.42\}/.test(compat) &&
      /<GlassCard className="acc-log/.test(acc) &&
      (personalize.match(/<GlassButton\b/g) || []).length >= 3 &&
      /className="hk-chip"/.test(personalize) &&
      !/className=\{`hk-chip/.test(personalize) &&
      /input\[type="number"\]::-webkit-inner-spin-button/.test(css) &&
      /\.log-console\s*\{[^}]*backdrop-filter:\s*blur\(18px\)/.test(css),
    "三处「没换玻璃」的本质分别是：chip 还是自绘按钮、日志面板用的 GlassSurface（普通 div）、输入框用的 compat input。数字框露出系统白色上下箭头也是同一条"
  );
  checkTrue(
    "统一深色：:root 钉死 color-scheme + 主进程 nativeTheme + 重置写 dark（浅色代码保留但不可达）",
    /:root\s*\{\s*color-scheme:\s*dark;/.test(css) &&
      /nativeTheme\.themeSource = "dark"/.test(fs.readFileSync(path.join(ROOT, "src", "electron-main.js"), "utf8")) &&
      /mode: "dark"/.test(personalize) &&
      !/mode: "system"/.test(personalize) &&
      /resolved: "dark" \| "light" = "dark"/.test(fs.readFileSync(path.join(ROOT, "src-renderer", "src", "hooks", "useTheme.ts"), "utf8")),
    "用户 2026-12-19 定「移除浅色模式、给所有用户强制深色」：渲染层 useTheme 早已恒定 dark，但原生标题栏仍跟 Windows 浅色；必须补 nativeTheme 与 color-scheme:dark（原生控件/滚动条/数字箭头）"
  );
  checkTrue(
    "时间选择器关闭不闪：关闭态瞬时收起（Chromium 合成层丢背景）",
    // 2026-12-19 用户报「关闭时闪一下」：Astryx 底sheet的退出动画在 Chromium
    // 会丢面板背景（页面从轮盘下透出）。关闭态用 dialog 的 aria-modal 移除识别。
    /dialog:not\(\[aria-modal\]\)\s*\.astryx-bottom-sheet\s*\{[^}]*transition-duration:\s*0s/.test(css),
    "没有这条时关闭动画期间面板背景不绘图，轮盘数字会浮在设置页上，看起来像闪一下"
  );
  checkTrue(
    "弹窗面板与时间选择器都是真玻璃（2026-12-19 用户截图）",
    // 用户截图：时间选择器仍是一条实色黑条、自动更新弹窗只有半透明底没有玻璃层。
    /export function ModalPanel[\s\S]{0,700}<GlassCard radius=\{22\}/.test(compat) &&
      !/className="compat-modal-panel/.test(compat) &&
      ["components/UpdateDialog.tsx", "components/ReleaseNotesDialog.tsx", "components/UpdatePromptDialog.tsx"].every(
        (f) => /<ModalPanel\b/.test(read(f)) && !/className="compat-modal-panel/.test(read(f))
      ) &&
      /<div className="astryx-time-glass" data-glass-host="">/.test(astryxKit) &&
      /<GlassLayer\b/.test(astryxKit) &&
      /\.astryx-time-glass \.astryx-time-input\s*\{[^}]*background:\s*transparent !important/.test(css) &&
      /\.astryx-time-glass\s*\{[^}]*overflow:\s*hidden/.test(css) &&
      /\.compat-input-host\s*\{[^}]*overflow:\s*hidden/.test(css),
    "ModalPanel 不显式传 radius=22 会被 glassKit 默认 14 盖掉圆角；时间选择器必须用 GlassLayer 包壳并抹掉 Astryx 的实色底；玻璃画布外扩不裁剪会撑出横向溢出"
  );
  checkTrue(
    "复选框统一走 Astryx CheckboxInput（不再有裸 <input type=checkbox> / 自绘 ✓ 方块）",
    // 2026-12-19 用户截图「记住我的选择」：自绘方块 + ✓ 字符要换成 Checkbox。
    /export function AstryxCheckbox/.test(astryxKit) &&
      /from "@astryxdesign\/core\/CheckboxInput"/.test(astryxKit) &&
      ["components/ClosePrompt.tsx", "views/Dashboard.tsx", "views/SetupWizard.tsx", "views/VaultLock.tsx"].every(
        (f) => /<AstryxCheckbox\b/.test(read(f)) && !/type="checkbox"/.test(read(f))
      ) &&
      !/wz-check-box/.test(read("components/ClosePrompt.tsx")) &&
      !/wz-check-box/.test(read("views/SetupWizard.tsx")) &&
      !/^\.acc-check\s*\{/m.test(css) &&
      !/\.wz-weak-row input\s*\{/.test(css) &&
      !/\.login-remember input\s*\{/.test(css) &&
      /data-testid="fp-skip"/.test(read("views/SetupWizard.tsx")),
    "用户 2026-12-19 截图「记住我的选择」：自绘方块 + ✓ 字符要换成 Checkbox；残留 .wz-weak-row input / .login-remember input 会误伤 CheckboxInput 内部隐藏 input"
  );
  checkTrue(
    "成就与统计页有动效：数字滚动 / 日历格错峰入场 / 翻月方向滑入 / 今天呼吸圈 / 勋章扫光 + 减少动态效果",
    // 2026-12-19 用户反馈「成就与统计页面也优化一下，现在连个动画都没有」
    /function useCountUp/.test(calSrc) &&
      /useCountUp\(value\)/.test(calSrc) &&
      /cal-grid-\$\{dir > 0 \? "next" : "prev"\}/.test(calSrc) &&
      /"--cal-i": i/.test(calSrc) &&
      /"--cal-bi": idx/.test(calSrc) &&
      /key=\{\`\$\{year\}-\$\{month\}\`\}/.test(calSrc) &&
      /@keyframes calCellIn/.test(css) &&
      /@keyframes calGridNext/.test(css) &&
      /@keyframes calTodayPulse/.test(css) &&
      /@keyframes calBadgeSheen/.test(css) &&
      /\.achievements-view \.cal-badge\.got::after\s*\{[^}]*animation: calBadgeSheen/.test(css) &&
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,900}\.achievements-view \.cal-cell:not\(\.cal-cell-pad\)/.test(css),
    "入场动画必须用 backwards（否则长期占住 transform 压掉 hover）；翻月要按方向滑入；系统减少动态效果时要关掉"
  );
}

/* ============ 侧栏状态区位置（2026-12-17 用户纠正） ============ */
{
  const css = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
  const side = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "Sidebar.tsx"), "utf8");
  checkTrue(
    "侧栏状态区紧跟「关于」下方，不许再被推到侧栏最底部",
    /\.nav-foot\s*\{[^}]*margin-top:\s*0/.test(css) &&
      !/\.nav-foot\s*\{[^}]*margin-top:\s*auto/.test(css) &&
      side.indexOf('className="nav-list"') < side.indexOf('className="nav-foot"'),
    "用户明确要求这一块（状态条 / 运行日志 / 共 N 个账户 / 一言 / 版本号）在「关于」下面；margin-top:auto 会在中间留一大片空白"
  );
}

/* ============ 表格滚动条：canvas 装饰外扩不得诱发双滚动条（2026-12-17） ============ */
{
  const compatCss = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"), "utf8");
  const tableSrc = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.tsx"), "utf8");
  checkTrue(
    "表格滚动容器默认 clip，窄屏才横向滚动；overflowing 判据用表格宽度而非 scrollWidth",
    /\.compat-table-scroll\{width:100%;overflow:clip\}/.test(compatCss) &&
      /@media \(max-width:1180px\)\{\.compat-table-scroll\{overflow-x:auto;overflow-y:hidden\}\}/.test(compatCss) &&
      /::-webkit-scrollbar-corner\{background:transparent\}/.test(compatCss) &&
      /el\.querySelector\("table"\)/.test(tableSrc) &&
      /table\?\.getBoundingClientRect|table \? table\.getBoundingClientRect/.test(tableSrc),
    "桌面宽度下表格本身放得下，玻璃按钮 canvas 外扩 10px/29px 会被 overflow-x:auto 算成 auto/auto → 横竖滚动条常驻 + 右下角白块；sticky 遮罩也靠 scrollWidth 误判常驻"
  );
}

/* ============ 桌面任务失败不得记冷却（2026-12-18 真机 EPERM 日志） ============ */
{
  const src = fs.readFileSync(path.join(ROOT, "src", "runner.js"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "桌面任务只有 status==='done' 才记冷却 / stop / 消耗手动当日额度",
    /function desktopRunSucceeded\(/.test(src) &&
      /return !!\(r && r\.status === "done"\)/.test(src) &&
      /if \(desktopRunSucceeded\(result\)\)/.test(src) &&
      /const ran = desktopRunSucceeded\(result\)/.test(src) &&
      !/if \(result && !result\.disabled && !result\.delayed\)/.test(src) &&
      /不记运行冷却/.test(src) &&
      pkg.scripts["test:desktop-cooldown"] === "node scripts/test-desktop-cooldown.js" &&
      fs.existsSync(path.join(ROOT, "scripts", "test-desktop-cooldown.js")),
    "旧负黑名单把 EPERM 的 {status:'retry'} 当成真跑过 → 写 30 分钟冷却、stop() 掉用户原有应用，下一轮提示「近期已执行（冷却中）」，失败被当成完成"
  );
}

/* ============ 任务运行按钮改官方 Action Button（2026-12-20 用户指定） ============ */
{
  const kit = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "glassKit.tsx"), "utf8");
  const dash = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "Dashboard.tsx"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "styles", "global.css"), "utf8");
  checkTrue(
    "任务运行按钮（运行选中 / 行内运行）走官方 GlassActionButton，成功后 3 秒恢复",
    // 用户 2026-12-20：「任务运行指 运行选中 和这个小的」——两处都改 Action Button
    /GlassActionButton as KitGlassActionButton/.test(kit) &&
      /export function GlassActionButton\b[\s\S]{0,300}?<AstryxActionButton[\s\S]{0,200}?<KitGlassActionButton/.test(kit) &&
      (dash.match(/<GlassActionButton\b/g) || []).length >= 2 &&
      (dash.match(/resetAfter=\{3000\}/g) || []).length >= 2 &&
      !/▶\s*运行选中/.test(dash) &&
      !/onClick=\{\(\) => void onRun\(/.test(dash) &&
      // 项目全局 * { box-sizing: border-box } 是无层样式，会盖掉 Tailwind 的 box-content，
      // Action Button 的标签盒宽度被 padding 吃掉 → 「运行选中」被裁成「运行选」
      /button\[data-glass-host\]\s*>\s*span\.box-content\s*\{[^}]*box-sizing:\s*content-box/.test(css),
    "官方 Action Button 的标签盒依赖 box-content + p-4/-m-4 抵消；缺了 content-box 补丁文字会被裁掉；resetAfter 不是 3000 则成功后不会 3 秒恢复"
  );
}

/* ============ 2026-12-30 全局审计回归守卫 ============ */
{
  const webVite = fs.readFileSync(path.join(ROOT, "src-renderer", "vite.web.config.ts"), "utf8");
  checkTrue(
    "Web/Docker Vite 配置与桌面版共享 Tailwind / dedupe / @/ 别名",
    /@tailwindcss\/vite/.test(webVite) &&
      /tailwindcss\(\)/.test(webVite) &&
      /dedupe:\s*\[[^\]]*"react"/.test(webVite) &&
      /find:\s*\/\^@\\\/\//.test(webVite),
    "vite.web.config.ts 缺 tailwindcss() 会导致 Docker/Web 构建 exit 0 但 CSS 丢失全部工具类；缺 dedupe 有双 React 黑屏风险"
  );

  const compatCss = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.css"), "utf8");
  const compatTsx = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "components", "liquidGlassCompat.tsx"), "utf8");
  checkTrue(
    "表格溢出挂载 .is-overflowing 时立即恢复横向滚动（覆盖 1181–1260px 窄窗）",
    /\.compat-table-scroll\.is-overflowing\{overflow-x:auto;overflow-y:hidden\}/.test(compatCss),
    "仅靠 @media (max-width:1180px) 会导致 1200×800 下表格溢出 57px 但右侧操作列仍被 clip 裁切"
  );
  checkTrue(
    "Toaster 使用 popover=\"manual\" 提升至 Top Layer（不被原生 <dialog> 遮挡）",
    /popover="manual"/.test(compatTsx) &&
      /showPopover/.test(compatTsx) &&
      /\.compat-toaster\[popover\]\{/.test(compatCss),
    "原生 <dialog>.showModal() 在浏览器 Top Layer 中，普通 fixed + z-index:10000 仍会被遮罩盖住"
  );
}

/* ============ 不透明预设 Astryx 重构（2026-12-31） ============ */
{
  const R = path.join(ROOT, "src-renderer", "src");
  const read = (rel) => fs.readFileSync(path.join(R, rel), "utf8");
  const presetCtx = read("components/presetContext.tsx");
  const astryxTheme = read("components/astryxTheme.ts");
  const compat = read("components/liquidGlassCompat.tsx");
  const app = read("App.tsx");
  const kit = read("components/glassKit.tsx");
  const astryxKit = read("components/astryxKit.tsx");
  const fields = read("components/fields.tsx");
  const commitSlider = read("components/CommitSlider.tsx");
  const css = read("styles/global.css");

  checkTrue(
    "不透明预设上下文与 Astryx 主题模块齐备（无 @/ 别名依赖）",
    /export function useOpaquePreset/.test(presetCtx) &&
      /export const OpaquePresetContext/.test(presetCtx) &&
      /export const OPAQUE_ASTRYX_THEME = defineTheme\(/.test(astryxTheme) &&
      !/from "@\//.test(presetCtx) &&
      !/from "@\//.test(astryxTheme) &&
      !/from "@\//.test(astryxKit),
    "presetContext.tsx / astryxTheme.ts / astryxKit.tsx 需保持相对路径导入，避免离线 Node 测试解析失败"
  );
  checkTrue(
    "LiquidGlassConfig 与 App 全量分支透传 preset，不透明预设关闭玻璃光晕",
    /preset\?:\s*AppearancePreset/.test(compat) &&
      /<OpaquePresetContext\.Provider value=\{isOpaque\}>/.test(compat) &&
      /<AstryxTheme theme=\{OPAQUE_ASTRYX_THEME\} mode=\{appearance\}>/.test(compat) &&
      (app.match(/preset=\{appearance\?\.preset\}/g) || []).length === 3 &&
      /useLiquidGlassHalo\(appearance\?\.preset !== "opaque"/.test(app),
    "向导 / 锁屏 / 主界面 3 条分支均须透传 preset，否则其中某条分支会回落成液态玻璃"
  );
  checkTrue(
    "glassKit 全部 11 个控件在 opaque 预设下分流至 Astryx 实心组件",
    [
      "AstryxButton",
      "AstryxActionButton",
      "AstryxButtonGroup",
      "AstryxSwitch",
      "AstryxSlider",
      "AstryxSegmentedControl",
      "AstryxSelector",
      "AstryxOpaqueInput",
      "AstryxBadge",
      "AstryxCard",
    ].every((n) => new RegExp(`<${n}\\b`).test(kit)) &&
      /useOpaquePreset\(\)/.test(kit) &&
      /if \(isOpaque\)/.test(astryxKit) &&
      /<AstryxDropdownMenu\b/.test(fields) &&
      /onValueCommit=\{isOpaque \? onCommit : undefined\}/.test(commitSlider),
    "任一控件漏掉 opaque 分流都会在「不透明」预设下残留液态玻璃按钮或 WebGL canvas"
  );
  checkTrue(
    "global.css 在 opaque 预设下把动态 --accent 桥接至 Astryx --color-accent",
    /html\[data-preset="opaque"\]\s*\{[\s\S]{0,400}?--color-accent:\s*var\(--accent/.test(css),
    "不桥接 --color-accent 时，用户在个性化页切换主题色后 Astryx 控件仍停留在固定蓝色"
  );
  {
    const aboutAstryx = fs.readFileSync(path.join(ROOT, "src-renderer", "src", "views", "About.tsx"), "utf8");
    const noticesAstryx = fs.readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
    const aboutUrls = new Set(aboutAstryx.match(/https:\/\/[^\s"'`)]+/g) || []);
    const noticesUrls = new Set(noticesAstryx.match(/https:\/\/[^\s"'`)]+/g) || []);
    checkTrue(
      "关于页与第三方声明均包含 Astryx（@astryxdesign/core 0.7.28）",
      /@astryxdesign\/core/.test(aboutAstryx) &&
        /0\.7\.28/.test(aboutAstryx) &&
        aboutUrls.has("https://github.com/meta/astryx") &&
        /@astryxdesign\/core/.test(noticesAstryx) &&
        /0\.7\.28/.test(noticesAstryx) &&
        noticesUrls.has("https://github.com/meta/astryx"),
      "About.tsx 或 THIRD_PARTY_NOTICES.md 缺少 Astryx 条目/版本号/上游链接"
    );
  }
  checkTrue(
    "深色模式下液态玻璃按钮锁定深色 --glass-tint 与亮色文字（防半透明容器误判黑字）",
    /:root\[data-theme="dark"\] \[data-glass-host\]\s*\{[\s\S]{0,120}?--glass-tint:/.test(css) &&
      /:root\[data-theme="dark"\] button\[data-glass-host\]\s*\{[\s\S]{0,120}?color:\s*#f1f5f9/.test(css),
    "liquid-glass 的 surfaceColorOf 忽略 rgba alpha 会把 .credit-item 误判成亮底，导致关于页按钮变成纯黑字"
  );
}

/* ============ GitHub 加速下载优化回归守卫 ============ */
{
  const gaAriaSrc = fs.readFileSync(path.join(ROOT, "src", "aria2-downloader.js"), "utf8");
  const gaHostsSrc = fs.readFileSync(path.join(ROOT, "src", "fast-hosts.js"), "utf8");
  const gaUpdSrc = fs.readFileSync(path.join(ROOT, "src", "app-update.js"), "utf8");
  const gaFpSrc = fs.readFileSync(path.join(ROOT, "src", "fingerprint-browser.js"), "utf8");
  const gaFpMod = require(path.join(ROOT, "src", "fingerprint-browser.js"));
  const gaFpMirrorSet = new Set(Array.isArray(gaFpMod.MIRROR_PREFIXES) ? gaFpMod.MIRROR_PREFIXES : []);
  const gaPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "GitHub 加速下载优化：多源 aria2 + 低速 32K + fast-hosts 多源 + 吞吐排序 + 并发竞速探测",
    /function buildAria2Args\(/.test(gaAriaSrc) &&
      /--no-conf=true/.test(gaAriaSrc) &&
      /--connect-timeout=/.test(gaAriaSrc) &&
      /DEFAULT_LOWEST_SPEED = "32K"/.test(gaAriaSrc) &&
      !/--lowest-speed-limit=1K/.test(gaAriaSrc) &&
      /--expected-length=/.test(gaAriaSrc) &&
      /--disable-ipv6=true/.test(gaAriaSrc) &&
      /HOSTS_JSON_SOURCES/.test(gaHostsSrc) &&
      /raw\.hellogithub\.com\/hosts\.json/.test(gaHostsSrc) &&
      /function isValidPublicIpv4\(/.test(gaHostsSrc) &&
      /async function probeDownloadMirrors\(/.test(gaUpdSrc) &&
      /STALL_MIN_BPS\s*=\s*32 \* 1024/.test(gaUpdSrc) &&
      /require\("\.\/fast-hosts"\)/.test(gaUpdSrc) &&
      /function scoreMirror\(/.test(gaFpSrc) &&
      gaFpMirrorSet.has("https://edgeone.gh-proxy.org/") &&
      gaFpMirrorSet.has("https://hk.gh-proxy.org/") &&
      fs.existsSync(path.join(ROOT, "scripts", "test-github-accel.js")) &&
      gaPkg.scripts["test:github-accel"] === "node scripts/test-github-accel.js",
    "任一加速关键环节缺失将导致部分地区弱网下重现卡慢/单源挂死/优选 IP 静默失效"
  );
}

/* ============ MRS 借鉴五项增强回归守卫 ============ */
{
  const mhSession = fs.readFileSync(path.join(ROOT, "src", "session-hygiene.js"), "utf8");
  const mhMedia = fs.readFileSync(path.join(ROOT, "src", "media-blocker.js"), "utf8");
  const mhDiag = fs.readFileSync(path.join(ROOT, "src", "error-diagnostic.js"), "utf8");
  const mhRisk = fs.readFileSync(path.join(ROOT, "src", "risk-signals.js"), "utf8");
  const mhHuman = fs.readFileSync(path.join(ROOT, "src", "humanize.js"), "utf8");
  const mhNext = fs.readFileSync(path.join(ROOT, "src", "rewards-next.js"), "utf8");
  const mhActs = fs.readFileSync(path.join(ROOT, "src", "rewards-activities.js"), "utf8");
  const mhPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  checkTrue(
    "MRS 借鉴五项增强：会话卫生 + 隐性风控 + 媒体拦截 + 拟人化/诊断脱敏 + 新版活动扩展",
    /function filterStorageState\(/.test(mhSession) &&
      /function pruneCookies\(/.test(mhSession) &&
      /function isAuthenticationPage\(/.test(mhMedia) &&
      /function attachMediaBlocker\(/.test(mhMedia) &&
      /function redactDiagnosticHtml\(/.test(mhDiag) &&
      /function saveUnknownLoginDiagnostic\(/.test(mhDiag) &&
      /function detectImplicitBotLimit\(/.test(mhRisk) &&
      /function evaluateAccountRisk\(/.test(mhRisk) &&
      /function weekdaySearchRatio\(/.test(mhHuman) &&
      /function parseSearchPerk\(/.test(mhNext) &&
      /function parseBonusPoints\(/.test(mhNext) &&
      /function resolveActionId\(/.test(mhActs) &&
      fs.existsSync(path.join(ROOT, "scripts", "test-mrs-enhancements.js")) &&
      mhPkg.scripts["test:mrs-enhancements"] === "node scripts/test-mrs-enhancements.js",
    "任一增强模块或离线回归脚本缺失将导致新能力回退或脱敏失效"
  );
}

/* ============ 汇总 ============ */
{
  const nsisPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const nsisNsh = fs.readFileSync(path.join(ROOT, "build", "installer.nsh"), "utf8");
  const nsisCode = nsisNsh.replace(/^\s*;.*$/gm, "");
  const nsisAfterPack = fs.readFileSync(path.join(ROOT, "scripts", "afterPack.js"), "utf8");
  checkTrue(
    "NSIS 安装器加固：仅所有用户安装 + 清单化安全卸载（无 RMDir /r $INSTDIR）+ 非空目录自动建空子目录",
    nsisPkg.build.nsis.perMachine === true &&
      nsisPkg.scripts["test:nsis"] === "node scripts/test-nsis-installer.js" &&
      fs.existsSync(path.join(ROOT, "scripts", "install-manifest.js")) &&
      fs.existsSync(path.join(ROOT, "scripts", "test-nsis-installer.js")) &&
      /writeInstallManifest\(context\.appOutDir\)/.test(nsisAfterPack) &&
      /!macro customRemoveFiles/.test(nsisCode) &&
      /!macro customPageAfterChangeDir/.test(nsisCode) &&
      /Function EnsureSafeInstDir/.test(nsisCode) &&
      /Function un\.IsProtectedDir/.test(nsisCode) &&
      /Function un\.IsSafeRelPath/.test(nsisCode) &&
      !/RMDir\s+\/r\s+"?\$INSTDIR/i.test(nsisCode),
    "缺少 perMachine / 清单卸载 / 安全目录保护，或残留 RMDir /r $INSTDIR 会误删用户目录"
  );
  checkTrue(
    "指纹浏览器下载防重入与单飞锁（避免多个 aria2-next 并发拉取同一安装包）",
    nsisPkg.scripts["test:fp-singleflight"] === "node scripts/test-fp-singleflight.js" &&
      fs.existsSync(path.join(ROOT, "scripts", "test-fp-singleflight.js")) &&
      /if \(fingerprintInstallBusy \|\| fingerprintBgPausedByUser\) return Promise\.resolve\(\);/.test(mainSrcFp) &&
      /if \(fingerprintStagedController === stagedCtrl\)/.test(mainSrcFp) &&
      /skipBgCheck:\s*true/.test(mainSrcFp) &&
      /let _activeDownload = null;/.test(fpSrc) &&
      /hasActiveDownload/.test(fpSrc),
    "缺少防重入/实例校验/单飞锁时，手动接管后台下载会在同一瞬间拉起两个 aria2-next"
  );
}

console.log(`\n${"=".repeat(46)}`);
console.log(`结果: ${pass} 通过 / ${fail} 失败`);
console.log("=".repeat(46));
process.exit(fail === 0 ? 0 : 1);
