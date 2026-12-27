/**
 * 微软 Rewards 桌面应用驱动模块（外部进程）
 *
 * 【为什么需要这个模块】
 * Rewards 有一类活动（「桌面奖励应用每周专属任务」、万圣节/月度 punchcard、
 * Duolingo 联名活动等）标着「必须在本应用内完成」，用软件自带的 Chromium 去做
 * **一律不计分**。2026-10-31 实测定位到根因：
 *
 *   程序化导航（`open_in_app` 调用 / `page.goto` / 纯 HTTP 复刻）会被 Bing
 *   附加 `dmreload=1` 参数，Rewards 据此判定「非用户主动访问」，不给活动归因；
 *   而应用内对卡片 <a> 做**真实点击**触发的导航不带该参数，10~20 秒内即计入。
 *
 *   同一批 URL、只换触发方式：invoke 传参 → 不计；真实点击 → 计入。
 *   ⇒ 判定看的是「谁的点击」，不是「访问了什么」。
 *
 * 所以这里不能用项目里那套浏览器，只能驱动微软自己的桌面应用（MSIX + Tauri +
 * WebView2）。驱动方式是给它开 DevTools 协议端口，用 CDP 接管。
 *
 * 【为什么由我们启动它，而不是让用户手动开端口】
 * 端口靠两条启动时注入的通道开启（见 ensureStarted 的双通道注释）：
 * 宿主 argv `--edge-webview-switches=` 为主，环境变量
 * `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 为兼容兜底。两者都只能在进程创建时
 * 注入，所以本模块自己启动/接管/断开，不写注册表，也不要求用户手工配置；
 * 端口只在被我们拉起的那个实例上存在。
 * ⚠️ 2026-11-15：MSIX 打包应用不保证继承 spawn 进程的环境块，只靠环境变量
 * 会整体失效（连附加的 user-agent 都不进 WebView2 命令行），argv 通道才是
 * 稳定可靠的主通道，别再退回单通道。
 *
 * ⚠️ 铁律：清理/点击只能走真实点击。任何「直接导航到任务 URL」的写法都会带上
 * `dmreload=1`，看起来一切正常但永远不计分——这是本项目踩过的最贵的坑。
 */

const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const logger = require("./logger");
const sp = require("./storage-path");
const desktopRuntime = require("./desktop-runtime");

/**
 * 当天「点了但没到账」的项（按活动归因码 form 记）。
 *
 * 为什么需要：有些任务本身带冷却期，不是点一次就完成。例如 Duolingo 的
 * 「继续搜索」——「14 天中有 5 天使用 Bing 搜索，每次搜索必须间隔至少 24 小时」，
 * 进度 2/5 时今天这次已经算过，再点不会增加。但它在列表里始终显示「可做」，
 * 不加这一层就会每轮都先试它，白跑两分钟还触发一次应用重启。
 *
 * 只记当天，第二天自动失效（冷却过了就该再试）。
 */
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function skipFilePath() {
  try {
    return sp.resolve("desktop-app-skip.json");
  } catch {
    return "";
  }
}

function loadSkipToday() {
  const f = skipFilePath();
  if (!f) return new Set();
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    if (j && j.date === localToday() && Array.isArray(j.forms)) return new Set(j.forms);
  } catch {}
  return new Set();
}

function addSkipToday(forms) {
  const arr = (forms || []).filter(Boolean);
  if (!arr.length) return;
  const f = skipFilePath();
  if (!f) return;
  const cur = loadSkipToday();
  for (const x of arr) cur.add(x);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ date: localToday(), forms: [...cur] }, null, 2));
  } catch {}
}

// ===== 常量（selfcheck 会对这些做断言，改动需同步守卫）=====
const CDP_PORT = 9333;
const PACKAGE_NAME = "Microsoft.24183918CCDA"; // 包名不含 "Rewards"，别用 *Rewards* 去查
const DEFAULT_APP_ID = "MicrosoftRewards"; // manifest 里 Application 的 Id，仅作兜底（优先实时查）
const EXE_NAME = "microsoft-rewards-desktop.exe";
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;
const BROWSER_ARG = `--remote-debugging-port=${CDP_PORT}`;
const EARN_URL = "https://rewards.bing.com/earn";

// RSC 页面渲染慢：实测 <10s 时卡片列表还没出来，会误判成「今天没有可做项」。
// 18s 是留够余量的值，别为了跑得快往下调。
const RENDER_WAIT_MS = 18000;
// 点击后到服务端记账的观察窗口（实测 10~20s，这里取 4s + 复查时页面自身等待）
const VERIFY_WAIT_MS = 4000;
const START_TIMEOUT_MS = 30000;

/**
 * 单轮最多做几项。
 *
 * 「一轮做完」的代价是每项都要重启一次应用（见 runDesktopApp 注释），
 * 一天通常 1~3 项，10 足够覆盖且不会失控；它同时充当循环上限的一部分。
 *
 * ⚠️ 插件规则 runtime.maxItemsPerRun 会覆盖这个值（validate 允许 1~10），
 *    三处必须同量级：曾经代码写 20、规则写 1，自检只查代码常量全绿，
 *    实际每轮只做一项（2026-11-07 离线打桩测出来的）。
 */
const MAX_ITEMS_PER_RUN = 10;

/**
 * 微软登录域。Rewards 桌面应用未登录时，主窗口会停在这些域上。
 *
 * 桌面应用有自己的登录态，与本项目 cookie 完全无关 —— 它没登录时我们什么都做不了，
 * 应当「跳过并通过通知说清楚原因」，而不是让它拖累本项目其它任务（用户 2026-11-02 定）。
 */
const LOGIN_URL_RE = /login\.(live|microsoft|microsoftonline)\.com/i;

/**
 * Rewards 应用自己的「崩溃恢复页」。
 *
 * WebView2 主页面崩掉后，应用会显示 rewardsrecovery.localhost/recovery.html，
 * 但**进程和调试端口都还活着**。这种「稳态崩溃」与启动期竞态完全不同：
 * 启动期再等几秒主窗口就会出来，崩溃态等再久也不会长出主窗口。
 * 2026-11-18 真机两次实证（调试冒烟 + 用户 0.16.1 运行日志）：
 * 旧逻辑只重连 CDP，干等 3×45s 后整轮失败，还误报成「今天没有可做的桌面任务」。
 * 识别到它就必须重启实例，而不是继续等。
 */
const CRASH_RECOVERY_RE = /rewardsrecovery\.localhost/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** execFile 的 Promise 包装：失败也返回字符串，交由调用方判空（探测类操作不该抛） */
function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? "" : String(stdout || ""));
    });
  });
}

/**
 * 解析应用可执行文件路径。
 * 不能硬编码版本号（`Microsoft.24183918CCDA_1.12.0.0_x64__8wekyb3d8bbwe` 会随更新变化），
 * 也不能列举 `C:\Program Files\WindowsApps`（该目录 ACL 禁止 scandir，EPERM）。
 * 可靠路径只有两条：Appx 包信息（未运行也能查）、运行中进程的可执行路径（兜底）。
 */
async function resolveExePath() {
  const out = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `(Get-AppxPackage -Name ${PACKAGE_NAME}).InstallLocation`,
  ]);
  const dir = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  if (dir) {
    const exe = path.join(dir, EXE_NAME);
    if (fs.existsSync(exe)) return exe;
  }
  // 兜底：应用已在运行时从进程模块拿路径
  const pids = await listPids();
  if (pids.length) {
    const ps = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pids[0]} -ErrorAction SilentlyContinue).Path`,
    ]);
    const p = ps.trim();
    if (p && fs.existsSync(p)) return p;
  }
  return "";
}

/** 列出应用进程 PID（tasklist 的 CSV 输出第二列） */
async function listPids() {
  const out = await run("tasklist", ["/FI", `IMAGENAME eq ${EXE_NAME}`, "/FO", "CSV", "/NH"]);
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^"[^"]*","(\d+)"/);
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

/** DevTools 端口是否可用 */
async function isPortReady() {
  try {
    const res = await fetch(`${CDP_BASE}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return false;
    const j = await res.json();
    return Boolean(j && j.webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

/** 当前环境是否装了微软的桌面应用 */
async function detect() {
  const exePath = await resolveExePath();
  const pids = await listPids();
  const portReady = await isPortReady();
  return { installed: Boolean(exePath), exePath, running: pids.length > 0, pids, portReady };
}

/** 结束应用（仅在我们需要重启出端口时用） */
async function stop() {
  const pids = await listPids();
  if (!pids.length) return true;
  await run("taskkill", ["/F", "/PID", ...pids.map(String)], 10000);
  // 等进程真正退出，否则紧接着 spawn 会因单实例锁失败
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if ((await listPids()).length === 0) return true;
  }
  return false;
}

/**
 * 确保存在一个「带调试端口」的实例。
 *
 * 三种情形：
 *   ① 端口already通 → 直接用（可能是上一次运行留下的，也可能是用户自己开的）
 *   ② 应用在跑但没端口 → 必须重启（纯 spawn 会撞单实例锁，新实例直接把参数丢给旧实例）
 *   ③ 没在跑 → 带环境变量 spawn
 *
 * @param {{ allowRestart?: boolean, startTimeoutMs?: number }} opts
 *        allowRestart=false 时，情形②会返回失败而不动用户的应用；
 *        startTimeoutMs 来自远程规则（已钳制），默认 START_TIMEOUT_MS。
 * @returns {Promise<{ ok: boolean, reason?: string, restarted?: boolean }>}
 */
async function ensureStarted(opts = {}) {
  const {
    allowRestart = true,
    // 单独调用（离线测试 / 调试）用内置常量；正常任务链由 runDesktopApp
    // 传入 desktop-runtime 解析后的远程规则值，两边默认都是 30s。
    startTimeoutMs = START_TIMEOUT_MS,
  } = opts;
  if (await isPortReady()) return { ok: true, restarted: false };

  const exePath = await resolveExePath();
  if (!exePath) return { ok: false, reason: "未安装微软 Rewards 桌面应用" };

  let restarted = false;
  if ((await listPids()).length > 0) {
    if (!allowRestart) return { ok: false, reason: "应用已在运行但未开启调试端口" };
    if (!(await stop())) return { ok: false, reason: "无法结束现有应用实例" };
    restarted = true;
  }

  /**
   * 刚杀掉的实例，调试端口会**短暂残留**（WebView2 子进程还没退干净）。
   *
   * 此时若直接往下走，isPortReady() 会返回 true，我们就把一个「正在退出」的实例
   * 当成可用的连上去 —— 页面随后被销毁，waitForTimeout 抛 Target page closed，
   * 整轮直接崩（2026-11-04 踩）。所以先等端口真正消失，再走后面的启动逻辑。
   */
  if (restarted) {
    for (let i = 0; i < 6; i++) {
      if (!(await isPortReady())) break;
      await sleep(500);
    }
  }

  /**
   * 双通道注入调试参数（2026-11-15 真机实证）。
   *
   * ① argv：--edge-webview-switches=<BROWSER_ARG> 是 WebView2 官方支持的宿主进程
   *    开关，运行时把它的值追加到 browser process 命令行（文档明确：在
   *    additionalBrowserArguments 之后处理，最后生效）。
   * ② env：WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，旧版/非打包应用依赖它。
   *
   * 只靠 ② 在 2026-11-15 突然整体失效：MSIX 打包应用没继承 spawn 进程的环境块，
   * 实测连 --user-agent=MSRDIAG123 都没进 WebView2 命令行，换端口/加参数/换通道
   * 全试过都不开端口；改用 ① 后 1.5 秒即就绪。两者同值、last-one-wins 无害，
   * 保留 ② 作兼容兜底。
   */
  // spawn 的失败有两种形态：同步 throw 与异步 error 事件。两者都必须落日志 ——
  // 2026-11-29 用户反馈「spawn EPERM 无法执行」时整份导出日志里一条记录都没有。
  // ⚠️ 2026-12-26 用户 0.18.0 真机反馈：直接 spawn WindowsApps 下的 exe 在部分机器上
  //    被系统拒绝（Node 里 UV_EPERM 不在异步白名单，会同步 throw EPERM）。
  //    此时不能立刻判死，先走「系统包激活」备用通道（Invoke-CommandInDesktopPackage），
  //    由 Windows 包激活上下文代为拉起并注入 --edge-webview-switches（本机 1.2s 实测就绪）。
  //    备用通道也失败才返回 describeSpawnError（合并两条通道的原因），且同样不空等超时。
  let spawnError = null;
  let child = null;
  let fallbackTried = false;

  const runFallbackAndReturn = async () => {
    if (fallbackTried) return { ok: false, reason: describeSpawnError(spawnError, exePath), restarted };
    fallbackTried = true;
    const fb = await tryPackageLaunch(exePath, { timeoutMs: startTimeoutMs });
    if (fb.ok) {
      logger.info("已通过系统包激活通道启动 Rewards 桌面应用（直接 exe 启动被拒后的自动降级）");
      return { ok: true, restarted, via: "package" };
    }
    logger.error(`桌面应用包激活备用通道也未成功: ${fb.reason || "未知原因"}`);
    return {
      ok: false,
      reason: describeSpawnError(spawnError, exePath, fb.reason),
      restarted,
    };
  };

  try {
    child = spawn(exePath, [`--edge-webview-switches=${BROWSER_ARG}`], {
      // ⚠️ BROWSER_ARG 自带 "--" 前缀，不能再补一次（曾拼成 ----remote-debugging-port=9333）。
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: BROWSER_ARG },
      detached: true,
      stdio: "ignore",
      // ⚠️ 绝对不要加 windowsHide:true（2026-11-01 踩）：
      // 它是 GUI 应用，隐藏窗口后 WebView2 的视口会塌成一条（实测 innerHeight=40），
      // 页面里的卡片全部落在视口外 → Playwright 判定不可点击 → 每项都 click 超时。
      // 注意：这只约束「直接 spawn exe」通道；包激活降级通道里的 windowsHide:true
      // 只隐藏中间的 PowerShell 宿主黑框，不影响系统激活器拉起的 GUI 窗口。
    });
  } catch (e) {
    spawnError = e;
    logger.error(`桌面应用启动被系统拒绝: ${e && e.message}（exe=${exePath}）`);
  }
  if (child) {
    child.on("error", (e) => {
      spawnError = e;
      logger.error(`桌面应用启动失败: ${e && e.message}（exe=${exePath}）`);
    });
    child.unref();
  }
  if (spawnError) return runFallbackAndReturn();

  const deadline = Date.now() + startTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    // 启动已经失败就别再空等到超时：立刻走备用通道，备用也不行才交回真实原因
    if (spawnError) return runFallbackAndReturn();
    if (await isPortReady()) return { ok: true, restarted };
  }
  // 超时末尾若出现异步 spawnError，同样先尝试备用通道
  if (spawnError) return runFallbackAndReturn();
  return { ok: false, reason: "应用已启动但调试端口未就绪", restarted };
}

/**
 * 包激活降级启动（不直接对 WindowsApps 下的 exe 调 CreateProcess）。
 *
 * 用系统自带 Appx 模块的 `Invoke-CommandInDesktopPackage` 在包身份下创建进程：
 *   - 创建动作由系统包执行上下文完成，绕过「第三方进程直接 spawn WindowsApps 内 exe」
 *     被权限 / 包身份 / 部分安全软件策略拒绝（EPERM）的问题，且无需管理员权限；
 *   - `-Args` 传 `--edge-webview-switches=...`，同时设子进程环境变量
 *     `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 作双通道注入；
 *   - PowerShell 宿主窗口 `windowsHide: true`（藏的是黑框，不是 Rewards 窗口）。
 *
 * 宿主生命周期（2026-12-27 本机对比实测，别再改错）：
 *   `Invoke-CommandInDesktopPackage` 把 GUI 目标进程拉起后**自身约 0.6~0.8s 就以 exit code=0 返回**，
 *   被拉起的 Rewards 是独立进程，约第 2 秒 CDP 端口才就绪。
 *   ⇒ 收到 `exit 0` **必须继续等端口**（绝不能当成目标已退出判失败）；
 *     只有 `error` 事件或 `exit` 非零退出码才代表激活本身失败、可立即早退不空等。
 * 超时清理只 kill 仍挂住的 PowerShell 宿主（若早已 exit 0 则 kill 是 no-op），绝不杀 Rewards 进程。
 *
 * @param {string} exePath
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function tryPackageLaunch(exePath, opts = {}) {
  const timeoutMs = Math.max(1500, Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : START_TIMEOUT_MS);
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  // 语句之间用换行分隔（PowerShell 换行即语句结束，避免 join(" ") 漏分号拼出语法错误）；
  // OutputEncoding 设 UTF8，否则中文系统下 stderr 的 GBK 中文被 Node 按 UTF-8 读会乱码。
  const psScript = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$ErrorActionPreference='Stop'",
    "try {",
    `$pkg = Get-AppxPackage -Name ${q(PACKAGE_NAME)} -ErrorAction Stop`,
    "$pfn = $pkg.PackageFamilyName",
    "$appId = ((Get-AppxPackageManifest $pkg).Package.Applications.Application | Select-Object -First 1).Id",
    `if (-not $appId) { $appId = ${q(DEFAULT_APP_ID)} }`,
    `$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = ${q(BROWSER_ARG)}`,
    `Invoke-CommandInDesktopPackage -PackageFamilyName $pfn -AppId $appId -Command ${q(exePath)} -Args ${q(`--edge-webview-switches=${BROWSER_ARG}`)}`,
    "} catch { [Console]::Error.WriteLine('MSR_PKGERR: ' + $_.Exception.Message); exit 1 }",
  ].join("\n");

  let child = null;
  let hostFailed = false;
  let stderrTail = "";
  try {
    child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden", "-Command", psScript,
    ], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (e) {
    return { ok: false, reason: `包激活宿主启动失败（${(e && e.message) || e}）` };
  }

  const cleanupHost = () => {
    try { child.kill(); } catch { /* 已退出 */ }
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on("error", (e) => {
      hostFailed = true;
      finish({ ok: false, reason: `包激活宿主不可用（${(e && e.message) || e}）` });
    });
    if (child.stderr && typeof child.stderr.on === "function") {
      child.stderr.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-400); });
    }
    child.on("exit", (code) => {
      // exit 0 = 激活请求已被系统接受，宿主正常返回；目标 GUI 进程独立启动中，继续等端口。
      if (Number(code) === 0) return;
      hostFailed = true;
      const rawErr = String(stderrTail || "");
      const m = rawErr.match(/MSR_PKGERR:\s*([^\r\n]+)/);
      const detail = (m ? m[1] : rawErr.replace(/^\s*\+.*$/gm, "").replace(/\s+/g, " "))
        .trim().slice(0, 160);
      finish({
        ok: false,
        reason: `包激活通道启动失败（code=${code}${detail ? `：${detail}` : ""}）`,
      });
    });

    (async () => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(1000);
        if (settled) return;
        if (hostFailed) { cleanupHost(); return; }
        if (await isPortReady()) {
          try { child.unref(); } catch { /* 测试桩可能无 unref */ }
          return finish({ ok: true });
        }
      }
      if (settled) return;
      cleanupHost();
      finish({ ok: false, reason: "包激活通道拉起后调试端口超时未就绪" });
    })();
  });
}

/**
 * 把 spawn 的错误翻译成人能操作的原因（纯函数，便于离线断言）。
 * EPERM/EACCES 在 Windows 上是系统拒绝直接创建该进程（安全软件拦截、WindowsApps
 * 目录执行策略或包身份限制）。第 3 参可附备用通道的失败说明，便于用户一次看清两条路。
 */
function describeSpawnError(e, exePath, fallbackReason) {
  const code = e && e.code ? String(e.code) : "";
  const extra = fallbackReason ? `（备用通道：${String(fallbackReason).slice(0, 120)}）` : "";
  if (code === "EPERM" || code === "EACCES") {
    return `系统拒绝启动 Rewards 桌面应用（${code}）${extra}：` +
      `多为安全软件拦截或权限限制；请将本软件加入安全软件信任区、以管理员身份运行本软件后重试，并重新打开桌面任务开关`;
  }
  if (code === "ENOENT") {
    return `找不到 Rewards 桌面应用可执行文件（${exePath || "路径为空"}）${extra}，请确认已安装微软 Rewards 应用`;
  }
  return `桌面应用启动失败（${code || (e && e.message) || "未知错误"}）${extra}`;
}

/**
 * 确保视口高度正常（2026-11-01 踩）。
 *
 * 应用窗口会被压成一条（实测 1101×41），此时 WebView2 的 innerHeight=40，
 * 页面卡片全部落在视口外 → Playwright 判定不可点击 → 每项都 10s 超时。
 * 端口、数据、跳转全都正常，只有「点」失败，极易被误判成选择器问题。
 *
 * 恢复走 CDP 的 Browser 域（不用 Win32，也不受本机 Add-Type 安全策略影响）：
 *   Browser.getWindowForTarget → getWindowBounds → setWindowBounds
 *
 * @returns {Promise<boolean>} 视口是否已可用
 */
async function ensureViewport(page) {
  const vh = await page.evaluate(() => window.innerHeight).catch(() => 0);
  if (vh >= 300) return true;

  let session;
  try {
    session = await page.context().newCDPSession(page);
    const { windowId } = await session.send("Browser.getWindowForTarget");
    const { bounds } = await session.send("Browser.getWindowBounds", { windowId });
    const left = Number.isFinite(bounds.left) ? bounds.left : 100;
    const top = Number.isFinite(bounds.top) ? bounds.top : 100;
    const width = Math.max(1100, Number(bounds.width) || 0);
    await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await session.send("Browser.setWindowBounds", { windowId, bounds: { left, top, width, height: 860 } });
    await page.waitForTimeout(1200);
    return (await page.evaluate(() => window.innerHeight).catch(() => 0)) >= 300;
  } catch {
    return false;
  } finally {
    if (session) await session.detach().catch(() => {});
  }
}

/**
 * 判定 URL 是否落在 rewards.bing.com（含其子域）。
 *
 * 用 hostname 精确比对而不是子串 includes：includes 会把
 * `https://evil.com/?x=rewards.bing.com` 或 `https://rewards.bing.com.evil.com`
 * 也判成真（CodeQL js/incomplete-url-substring-sanitization #20/#21/#23）。
 * endsWith(".rewards.bing.com") 只放行真子域，不会放行后缀伪装域名。
 */
function isRewardsUrl(u) {
  try {
    const h = new URL(String(u)).hostname;
    return h === "rewards.bing.com" || h.endsWith(".rewards.bing.com");
  } catch {
    return false;
  }
}

/** 把 RSC / 内联 JSON 的转义还原成可正则的明文 */
function decodePayload(text) {
  return String(text || "")
    .replace(/\\\\\\"/g, '"')
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\u0026/g, "&");
}

// 任务项结构：ariaLabel → href → isCompleted → isLocked
const ITEM_PATTERN = /"ariaLabel":"([^"]{0,90})"[\s\S]{0,400}?"href":"(https:[^"]{0,400})","edgeAction":[^,]{0,20},"isCompleted":(true|false),"isLocked":(true|false)/g;

/** 在页面上下文里 fetch（绕缓存），避免 CDN 返回旧的 punchcard 数据 */
async function fetchText(page, url) {
  return page.evaluate(async (u) => {
    const res = await fetch(u + (u.includes("?") ? "&" : "?") + "_cb=" + Date.now(), {
      cache: "no-store",
      credentials: "include",
    });
    return await res.text();
  }, url);
}

/**
 * 锁定「应用主窗口」。
 *
 * 非主窗口的 webview 上 open_in_app 会被 Tauri ACL 拒绝（报 `not allowed by ACL`），
 * 表现为点击成功但页面毫无反应 —— 所以不能按 URL 随便挑一个页面。
 */
async function pickMainPage(browser) {
  let pages = [];
  try {
    const ctxs = browser.contexts();
    pages = (ctxs && ctxs.length && ctxs[0].pages()) || [];
  } catch {
    // 浏览器/context 已关闭（应用正在退出），当作没有可用页面
    return null;
  }
  for (const p of pages) {
    if (await p.evaluate(() => window.__msRewardsIsMainWindow === true).catch(() => false)) return p;
  }
  return pages.find((p) => isRewardsUrl(p.url())) || pages[0] || null;
}

/**
 * 等主窗口真正可用。
 *
 * 端口就绪 ≠ 应用可用：WebView 还要几秒才把主窗口渲染出来，
 * 太早导航会直接拿到 net::ERR_ABORTED。
 *
 * @returns {Promise<true|"login"|false>} true=可用；"login"=停在登录页（别再等了）；false=超时
 */
async function waitPageReady(page, tries = 16) {
  for (let i = 0; i < tries; i++) {
    let st = null;
    try {
      st = await page.evaluate(() => ({ ready: document.readyState !== "loading", url: location.href }));
    } catch {
      // 页面已销毁 = 连到了正在退出的实例（重启竞态），交给上层重连。
      // 不接住会直接抛 Target page closed，把整轮打断（2026-11-04 踩）。
      return false;
    }
    // 未登录：应用停在 login.live.com 之类，再等 24 秒也不会变成 rewards 页，立即返回
    if (st && LOGIN_URL_RE.test(st.url)) return "login";
    if (st && st.ready && isRewardsUrl(st.url)) return true;
    try {
      await page.waitForTimeout(1500);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 锁定并等待「应用主窗口」可用（启动期竞态专用，2026-11-07 真机实测）。
 *
 * 端口就绪比主窗口渲染早十几秒，这段时间 CDP 里只有预创建的 about:blank
 * 窗口池，页面对象还会被反复销毁重建。旧写法锁死一个 page 对象等 24s，
 * 等不到就判「页面已失效」→ 重启应用 → 又撞上同一段启动期，
 * 连续 3 次必然整轮失败（真机 dryRun 87.8s 后返回「桌面应用未就绪」）。
 *
 * 所以这里每轮都**重新枚举页面**，直到拿到真正的主窗口；全程不重启应用。
 * @returns {Promise<{ page: object, login: boolean } | null>}
 */
async function waitForMainWindow(browser, onLog = () => {}, timeoutMs = 45000, graceMs = 18000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  /**
   * 「恢复页宽限」：应用刚启动时，recovery.html 是先渲染的静态壳，
   * dashboard 还要 4~6 秒才加载出来（真机 2026-11-20 实测：6 秒后 dashboard 已在列表中，
   * 但 recovery 页仍残留在 CDP 页面列表里）。原逻辑一看到 recovery 就判 crashed，
   * 导致「应用其实没坏、只是被抢跑」被误杀 → 重启 → 又抢跑 → 反复，整轮永远跑不起来。
   * 现在第一次看到 recovery 只记时间，给主页面一个宽限窗口；窗口内出现 dashboard 就正常返回。
   */
  let recoverySeenAt = 0;
  const RECOVERY_GRACE_MS = graceMs;
  while (Date.now() < deadline) {
    let page = null;
    try {
      page = await pickMainPage(browser);
      if (page) {
        const st = await page.evaluate(() => ({ ready: document.readyState !== "loading", url: location.href }));
        if (st && LOGIN_URL_RE.test(st.url)) return { page, login: true };
        if (st && st.ready && isRewardsUrl(st.url)) return { page, login: false };
        last = `当前页面 ${String(st && st.url).slice(0, 70)}`;
      } else {
        last = "CDP 里暂无可用页面";
      }
    } catch (e) {
      // 页面在启动期被销毁是正常现象，下一轮重新枚举即可
      last = String((e && e.message) || e).slice(0, 80);
    }

    // 主窗口确实拿不到时，才把「应用自己的恢复页」当稳态崩溃信号。
    // ⚠️ 顺序不能反（2026-11-18 真机实证）：重启后主页面可能已经恢复成
    //    rewards.bing.com/dashboard，但旧的 recovery 页仍残留在 CDP 列表里
    //    （当时 5 个页面同时含 dashboard 与 recovery）。先判 recovery 会把
    //    已经可用的实例误判成「仍崩」而放弃，自愈就白做了。
    //    启动期不会出现恢复页，所以这里也不会把 11-07 修好的竞态改回反复重启。
    let allPages = [];
    try {
      const ctxs = browser.contexts();
      allPages = (ctxs && ctxs.length && ctxs[0].pages()) || [];
    } catch {
      allPages = [];
    }
    if (allPages.some((p) => CRASH_RECOVERY_RE.test(String(p.url())))) {
      // 有恢复页 ≠ 主页面已崩：它可能只是启动期先渲染的壳，dashboard 还在路上。
      // 先记首次发现时间，宽限窗口内继续等；窗口期满仍拿不到主页面才判稳态崩溃。
      if (!recoverySeenAt) {
        recoverySeenAt = Date.now();
        last = "发现恢复页，等待主页面加载";
      } else if (Date.now() - recoverySeenAt >= RECOVERY_GRACE_MS) {
        onLog("检测到 Rewards 应用崩溃恢复页：主页面已崩，需重启实例");
        return { crashed: true };
      }
    } else if (recoverySeenAt && !allPages.some((p) => CRASH_RECOVERY_RE.test(String(p.url())))) {
      // 恢复页消失（应用自己恢复了）：重置宽限，交给后续轮次继续等 dashboard。
      recoverySeenAt = 0;
    }
    await sleep(1200);
  }
  onLog(`等待应用主窗口超时: ${last}`);
  return null;
}

/**
 * 判定桌面应用是否已登录，并给出**可直接写进通知**的具体信息。
 *
 * 判据（任一成立即判未登录）：
 *   1. 主窗口停在微软登录域；
 *   2. 页面既没有「积分 / 赚取奖励」这类已登录特征，又出现「登录 / Sign in」字样。
 * detail 里带当前 URL 与页面开头，出问题时用户不用自己开应用去找原因。
 */
async function detectSignIn(page) {
  const snap = await page
    .evaluate(() => ({
      url: location.href,
      text: (document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160),
    }))
    .catch(() => ({ url: page.url(), text: "" }));
  const detail = `当前页面 ${String(snap.url).slice(0, 100)}${snap.text ? ` ｜ 内容: ${snap.text.slice(0, 90)}` : ""}`;
  if (LOGIN_URL_RE.test(snap.url)) return { signedIn: false, detail };
  // 已登录特征要用「只有登录后才有的词」：今日积分 / 积分明细 / 赚取奖励 / 兑换。
  // ⚠️ 不能用泛化的「积分」——登录引导页的「登录以开始赚取积分」里也有这两个字，
  //    会把它判成已登录（2026-11-02 实测踩到）。
  const looksSignedIn = /赚取奖励|今日积分|积分明细|兑换奖励/.test(snap.text);
  if (!looksSignedIn && /登录|sign\s*in/i.test(snap.text)) return { signedIn: false, detail };
  return { signedIn: true, detail };
}

/** 发现当前账户下所有 punchcard id（应用刚重启时常有首次导航被 abort，多试几次） */
async function discoverQuests(page) {
  let lastErr = null;
  let navigated = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // 超时给短一点：快速失败 + 间隔重试，比一次等 60 秒更有效。
      // waitUntil 用 commit：应用刚重启时它自己的首次导航还在跑，等 domcontentloaded
      // 会被那次导航打断 → net::ERR_ABORTED（2026-11-02 踩，重试 3 次仍失败）。
      await page.goto(EARN_URL, { waitUntil: "commit", timeout: 30000 });
      navigated = true;
      await page.waitForTimeout(9000);
      const ids = await page.evaluate(() => {
        const set = new Set();
        document.querySelectorAll('a[href*="/earn/quest/"]').forEach((a) => {
          const m = (a.getAttribute("href") || "").match(/\/earn\/quest\/([A-Za-z0-9_]+)/);
          if (m) set.add(m[1]);
        });
        return [...set];
      });
      if (ids.length) return ids;
      lastErr = new Error("/earn 页面没有发现任何 punchcard");
    } catch (e) {
      lastErr = e;
    }
    // 间隔递增：应用重启后的首次导航失败往往要 10s 以上才恢复，
    // 固定 5s 连试 3 次等于白跑（实测）。
    if (attempt < 3) await page.waitForTimeout(attempt * 5000);
  }
  logger.warn(`发现 punchcard 失败: ${String((lastErr && lastErr.message) || lastErr).slice(0, 100)}`);
  // navigated=false 表示导航压根没成功（应用未就绪）→ 调用方该重试而不是判「今天没任务」
  return navigated ? [] : null;
}

/**
 * 进度文本的多语言兜底：中文「2/5 个任务」、英文「2 of 5 tasks」「2/5 tasks」。
 * 只认带进度语义词的写法，避免把 HTML 里任意 "1/3" 误当成任务进度。
 */
const PROGRESS_RE =
  /(?:^|[^0-9])(\d{1,2})\s*(?:\/|of)\s*(\d{1,2})\s*(?:个任务|项任务|tasks?|missions?)/i;

/**
 * 解析单个 punchcard：返回进度与任务项。
 *
 * ⚠️ 解析不出进度时**绝不能把 done 写成 0**：复查时前后都是 0 → gained 永远 0，
 *    于是每个点过的任务都被当成「24 小时冷却期」拉黑一整天（2026-11-07 打桩测试发现）。
 *    兜底用任务项的 isCompleted 计数，并带 progressKnown=false 让上层换判据。
 */
async function readQuest(page, questId) {
  const url = `https://rewards.bing.com/earn/quest/${questId}`;
  const raw = await fetchText(page, url);
  const text = decodePayload(raw);
  // 中文页面的精确写法优先（实测稳定），其余交给多语言正则
  const prog = text.match(/>(\d)\/(\d{1,2}) 个任务</) || text.match(PROGRESS_RE);
  const items = [...text.matchAll(ITEM_PATTERN)].map((m) => ({
    aria: m[1],
    href: decodeURIComponent(m[2]),
    completed: m[3] === "true",
    locked: m[4] === "true",
  }));
  const completedItems = items.filter((i) => i.completed).length;
  return {
    questId,
    url,
    done: prog ? Number(prog[1]) : completedItems,
    total: prog ? Number(prog[2]) : Math.max(items.length, completedItems),
    items,
    progressKnown: Boolean(prog),
  };
}

/** 从 URL 里取 Rewards 的活动归因码（form=ML2Yxx），后用它定位卡片 */
function formOf(href) {
  const m = String(href || "").match(/[?&]form=([A-Za-z0-9]+)/);
  return m ? m[1] : "";
}

/**
 * punchcard 的「最后领取阶段」= 兑换页里的领奖项。
 *
 * 真机连续三天（2026-11-07 / 11-08 / 11-12）实证：`ML2Y3S`
 * 「领取你的 Super Duolingo 奖励」指向 `rewards.bing.com/redeem/sku/...`，
 * 自动点击只打开兑换页、进度永远不涨，随后被当成「24 小时冷却期」当天拉黑，
 * 于是每天白跑一分钟、次日照旧重试。这一步需要在兑换页人工确认，
 * 自动化做不了 → **直接跳过并在汇总里说清楚**，不点击、不进冷却名单。
 *
 * 判据用 URL 而不是中文文案（活动会换语言 / 换措辞，兑换路径不变）。
 */
// ⚠️ 末尾不要再写 \/ —— 会和 selfcheck 的 stripJsComments 行注释规则撞车（\// 被当成注释起点）
const MANUAL_CLAIM_RE = /rewards\.bing\.com\/redeem\/sku/i;
function needsManualClaim(href) {
  return MANUAL_CLAIM_RE.test(String(href || ""));
}

/**
 * 对指定 punchcard 的可做项逐个「真实点击」。
 * 返回 { done, total, clicked: [...] }
 */
async function executeQuest(page, quest, opts = {}) {
  const {
    maxItems = 10,
    onLog = () => {},
    skipForms = new Set(),
    renderWaitMs = RENDER_WAIT_MS,
    onlyForm = null,
    // v2 远程可调参数（已由 desktop-runtime 钳制，这里再给一份内置默认兜底）
    minRenderChars = 300,
    cardMaxWaitMs = 40000,
    dwellMs = 2500,
    dwellRounds = 3,
  } = opts;
  // skipForms：今天已点过但没到账的项（冷却期任务），本轮不再浪费时间去点
  // onlyForm：外层已经选定了具体某一项，内层必须照着做，不能自己挑 --
  //   否则「外层判断可做 A、内层实际做了 B」会让人对着日志查不出问题。
  const todo = quest.items.filter(
    (i) =>
      !i.completed &&
      !i.locked &&
      // 兑换类「最后领取」必须人工确认：这里也要挡住，防止别的调用路径误点
      !needsManualClaim(i.href) &&
      !skipForms.has(formOf(i.href)) &&
      (!onlyForm || formOf(i.href) === onlyForm)
  );
  if (!todo.length) return { done: 0, total: quest.total, clicked: [] };

  const clicked = [];
  // 连续渲染失败计数：应用跑久了会进入「详情页只渲染外壳」的坏状态，
  // 重载救不回来但重启应用可以。连续 2 次就返回 renderBroken，
  // 交给上层直接放弃该项（原来写了抛 RENDER_BROKEN 的分支却从没抛过，是死代码）。
  let renderFails = 0;
  for (const item of todo.slice(0, maxItems)) {
    const form = formOf(item.href);
    if (!form) {
      onLog(`跳过（无法识别归因码）: ${item.aria}`);
      continue;
    }
    try {
      // 每项都从 /earn 重新进入（2026-11-01 实测）：连续 goto 不同 punchcard 详情页时，
      // 第二个开始经常水合失败（body 只剩导航，重载也救不回来）；绕一次 /earn 再进就正常。
      await page.goto(EARN_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
      await page.waitForTimeout(2500);
      await page.goto(quest.url, { waitUntil: "domcontentloaded", timeout: 90000 });
      // 必须提到前台：WebView2 在后台会节流渲染，固定等 18s 也可能一张卡片都没出
      await page.bringToFront().catch(() => {});
      await page.waitForTimeout(renderWaitMs);

      /**
       * 偶发「只渲染外壳」：body 只有导航+页脚（约 208 字符），主体为空，
       * 且 `?_rsc=` 请求根本没发出去 —— 表现为卡片永远不出现。
       * 实测重载/重启应用后可恢复，所以这里重试两次，别一次失败就判死。
       */
      const bodyLen = () => page.evaluate(() => (document.body.innerText || "").length).catch(() => 0);
      if ((await bodyLen()) < minRenderChars) {
        let ok = false;
        for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
          onLog(`页面主体未渲染，重载第 ${attempt} 次`);
          await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => {});
          await page.waitForTimeout(renderWaitMs);
          ok = (await bodyLen()) >= minRenderChars;
        }
        if (!ok) {
          onLog(`跳过（页面渲染失败，非卡片问题）: ${item.aria}`);
          renderFails += 1;
          continue;
        }
      }
      await page.evaluate(() => window.scrollTo(0, 200));

      // 视口过小 = 窗口被压成一条：卡片全在视口外，click 必然 10s 超时。
      // 先恢复窗口尺寸，恢复不了就跳过 —— 别把「窗口问题」误判成「选择器问题」。
      const vh0 = await page.evaluate(() => window.innerHeight).catch(() => 0);
      if (vh0 < 300) {
        onLog(`窗口视口过小(${vh0}px)，恢复窗口尺寸`);
        if (!(await ensureViewport(page))) {
          onLog(`跳过（窗口不可用，视口 ${vh0}px）: ${item.aria}`);
          continue;
        }
        onLog(`窗口已恢复，视口 ${await page.evaluate(() => window.innerHeight).catch(() => 0)}px`);
      }

      // 轮询等卡片出现（最多 ~40s），期间轻微滚动触发懒加载。
      // ⚠️ 不要加 `:visible`（2026-11-01 实测）：加了之后会选中另一个同名节点，
      // 点击"成功"但应用毫无反应、也不计入；不加则命中真正的卡片。
      // 元素"看不见"的真实原因通常是窗口被压成一条（视口 40px），交给上面的
      // ensureViewport 解决，而不是靠选择器过滤。
      const card = page.locator(`a[href*="${form}"]`).first();
      const cardRounds = Math.max(1, Math.ceil(cardMaxWaitMs / 2000));
      let ready = false;
      for (let i = 0; i < cardRounds; i++) {
        if (await card.count().catch(() => 0)) { ready = true; break; }
        await page.evaluate((y) => window.scrollTo(0, y), i % 2 ? 0 : 320).catch(() => {});
        await page.waitForTimeout(2000);
      }
      if (!ready) {
        onLog(`跳过（卡片未渲染）: ${item.aria}`);
        continue;
      }

      // ⚠️ 必须是 click：它会走 Tauri 的 <a target=_blank> 拦截路径，
      // 落地 URL 不带 dmreload=1；换成 goto/invoke 则一切正常但永不计分。
      const beforeUrls = new Set(page.context().pages().map((p) => p.url()));
      const beforeUrl = page.url();
      await card.click({ timeout: 10000 });
      onLog(`已点击: ${item.aria}`);

      /**
       * 找落地页必须比较「URL 集合」，不能比较页面对象（2026-11-01 修）。
       *
       * 应用有个预创建的 about:blank 窗口池，点击任务时**复用它**：
       *   about:blank → cn.bing.com/?form=ML2Y3O...
       * 页面对象始终是同一个、总数也不变，只有 URL 变了。
       * 之前用 `!beforePages.has(p)` 判新增，永远匹配不到 → 既不等待也不滚动 →
       * 落到「点了但不到账」。
       *
       * 另外 redirect 类任务会先落在 rewards.bing.com/redirect 再跳，所以不能按域名过滤。
       */
      let popup = null;
      for (let i = 0; i < 15 && !popup; i++) {
        await page.waitForTimeout(1000);
        popup = page.context().pages().find(
          (p) => p !== page && !beforeUrls.has(p.url()) && !p.url().includes("localhost")
        ) || null;
      }
      if (!popup && page.url() !== beforeUrl) popup = page; // 同窗口内导航

      // 等 redirect 中继跳完（URL 会再变一次）
      if (popup) {
        for (let i = 0; i < 6; i++) {
          if (!/rewards\.bing\.com\/redirect/i.test(popup.url())) break;
          await popup.waitForTimeout(1500);
        }
      }
      if (popup) {
        await popup.waitForLoadState("load", { timeout: 40000 }).catch(() => {});
        const landed = popup.url();
        // 落地 URL 一定要打出来：`dmreload=1` 是「不计分」的唯一可观测信号，
        // 不打日志就只能看到「点了但没到账」，排查时无从下手。
        const dirty = /[?&]dmreload=1/.test(landed);
        onLog(`落地${dirty ? "(含 dmreload，多半不计)" : ""}: ${decodeURIComponent(landed).slice(0, 110)}`);
        await popup.bringToFront().catch(() => {});
        for (let i = 0; i < dwellRounds; i++) {
          await popup.mouse.wheel(0, 300).catch(() => {});
          await popup.waitForTimeout(dwellMs);
        }
        /**
         * ⚠️ 只能关「新开的窗口」。popup === page 说明是**主窗口自己导航过去**的
         * （兑换类任务 rewards.bing.com/redeem/sku/... 就是这样），关掉它等于把主窗口杀了，
         * 紧接着的 waitForTimeout 会抛 Target page closed，整项被判失败（2026-11-04 踩）。
         */
        if (popup !== page) await popup.close().catch(() => {});
      }
      await page.waitForTimeout(VERIFY_WAIT_MS).catch(() => {});
      clicked.push({ aria: item.aria, form });
    } catch (e) {
      onLog(`失败: ${item.aria} — ${String(e.message || e).slice(0, 100)}`);
    }
  }

  // 复查：完成的项会从 payload 消失
  let after = quest;
  try {
    after = await readQuest(page, quest.questId);
  } catch {}
  // gained 才是真正到账的项数（点到了 ≠ 计入了）。
  // 用「完成后数 - 点击前数」算，别用 clicked.length 充数 —— 那会把没到账的也算成得分。
  const byProgress = Math.max(0, (after.done || 0) - (quest.done || 0));
  // 多语言 / 无进度文本时 done 是兜底值，前后相减不可靠；
  // 「可做项少了几个」不依赖任何文案，是这种情况下更稳的到账判据。
  const todoBefore = quest.items.filter((i) => !i.completed).length;
  const todoAfter = (after.items || []).filter((i) => !i.completed).length;
  const byItems = Math.max(0, todoBefore - todoAfter);
  const gained =
    quest.progressKnown === false || after.progressKnown === false ? byItems : byProgress;
  // 点了但整体没涨 → 这些项大概率在冷却期（或该任务不重复计），交给上层当天拉黑
  const failedForms = gained === 0 && clicked.length > 0 ? clicked.map((c) => c.form) : [];
  return {
    done: after.done,
    total: after.total,
    gained,
    clicked,
    renderFails,
    renderBroken: renderFails >= 2,
    failedForms,
  };
}

/**
 * 任务入口（供 tasks.js 调用）。
 *
 * @param {object} ctx 账户上下文（含 config / state）
 * @param {{ onLog?: Function, dryRun?: boolean }} opts
 * @returns {Promise<{ status: string, done?: number, total?: number, points?: number, reason?: string }>}
 */
/**
 * 任务入口（供插件 / runner 调用）。
 *
 * ## 为什么「一次性完成」要靠反复重启
 *
 * 实测结论（2026-11-01 / 11-02）：同一个应用实例里连续进入第二个 punchcard 详情页时，
 * RSC 水合必失败 —— 页面只剩导航和页脚（body 约 208 字符），`?_rsc=` 请求根本不发，
 * 重载两次也救不回来，只有重启应用才恢复。
 *
 * 所以这里的做法是：**每做完一项就重启一次应用**，用重启换「每个详情页都是干净的首次访问」。
 * 单项成本 = 重启 2s + 就绪几秒 + 渲染 18s + 点击复查，约 40~60 秒；一天通常 1~3 项，
 * 一轮几分钟做完，比「一轮只做 1 项、靠多次调度铺开」更符合「一次性完成」的要求。
 *
 * ## 与本项目登录态的关系
 *
 * 完全无关 —— 用的是 Rewards 桌面应用自己的会话。因此未登录也照跑（runner 里已放行）。
 *
 * @param {object} ctx 账户上下文（含 config / state）
 * @param {{ onLog?: Function, dryRun?: boolean, maxItems?: number, rules?: object }} opts
 * @returns {Promise<{ status: string, done?: number, total?: number, points?: number,
 *   gained?: number, clicked?: number, reason?: string, quests?: Array, todo?: number }>}
 */
async function runDesktopApp(ctx, opts = {}) {
  const {
    onLog = (m) => logger.info(m),
    dryRun = false,
    maxItems = MAX_ITEMS_PER_RUN,
    rules = null,
  } = opts;
  // 规则可远程热更新（见 src/plugin-rules.js）：解析 + 钳制统一走 desktop-runtime，
  // 熔断侧读的是同一份结果，避免「规则改了 A 处、B 处还在用旧默认值」。
  const eff = desktopRuntime.effectiveRuntime(rules);
  const {
    renderWaitMs,
    restartMaxTimes,
    startTimeoutMs,
    minRenderChars,
    cardMaxWaitMs,
    dwellMs,
    dwellRounds,
    recoveryGraceMs,
  } = eff;
  // 同一项最多给几次机会（默认 1 次重启 → 2 次机会）
  const maxAttemptsPerItem = restartMaxTimes + 1;
  const cfg = ctx && ctx.config ? ctx.config.get() : {};
  const tasksCfg = (cfg && cfg.tasks) || {};
  if (!tasksCfg.desktopApp) return { status: "skip", disabled: true };
  // 发布闸门（2026-11-18 已解除，保留作紧急回滚）：闸门关时即使老用户配置里
  // desktopApp 还是 true 也必须挡住，否则「界面灰了但任务照跑」。
  if (!require("./feature-gates").desktopAppGate().allowed) {
    return { status: "skip", reason: "功能暂缓上线", delayed: true };
  }

  const info = await detect();
  if (!info.installed) {
    return { status: "skip", reason: "未安装微软 Rewards 桌面应用", notInstalled: true };
  }

  const budget = Math.max(1, maxItems);
  const skipForms = loadSkipToday(); // 今日冷却期任务
  const giveUp = new Set(); // 本轮试过两次仍失败的项，防止死循环
  const attempts = new Map(); // form → 本轮尝试次数
  const renderFailRounds = new Map(); // form → 累计「页面只渲染外壳」的次数
  const acc = { gained: 0, clicked: 0, done: 0, total: 0, todo: 0, manual: 0 };
  let handled = 0; // 本轮已处理的项数（含「点了没到账」），用于日志编号
  let manualLogged = false; // 「需人工领取」提示只打一次，别每轮刷屏
  let restarts = 0; // 已重启次数（0 = 复用现有实例，还没重启过）
  let navFails = 0; // 连续「应用未就绪」次数
  let pageFails = 0; // 连续「页面连上就死」次数（重启竞态），别无限重连
  let crashRestarts = 0; // 因「崩溃恢复页」重启的次数（上限 1：反复崩就放弃，别一直杀用户的应用）
  let aborted = false;   // 本轮是否「异常中断」（非正常做完）。2026-11-20 真机踩：
                          // 点了第 1 项后应用崩溃恢复页，break 出来时 scan 已有值 →
                          // 落到 done 分支、账本被消耗、熔断也不计失败。异常 break 必须报 retry。
  let scan = null; // 最后一次扫描快照（dryRun / 异常时回传）

  // 安全上限：宁可少做几项，也不能因为某项一直失败而无限重启
  const maxIterations = budget * 3 + 3;

  for (let iter = 0; iter < maxIterations && acc.gained < budget; iter++) {
    // 第二次及以后都先重启：应用一坏全坏，只有重启能拿到干净实例
    if (restarts > 0) {
      await stop().catch(() => {});
      // ⚠️ 旧实例的 WebView2 子进程会短暂残留调试端口：ensureStarted 只看端口是否通，
      //    会把「正在退出」的实例当成可用连上去，页面随即被销毁（2026-11-07 真机）。
      //    先等端口真正消失，再交给 ensureStarted 拉起干净实例。
      for (let i = 0; i < 12; i++) {
        if (!(await isPortReady())) break;
        await sleep(500);
      }
      await sleep(800);
    }

    const boot = await ensureStarted({ allowRestart: true, startTimeoutMs });
    if (!boot.ok) {
      if (restarts === 0) return { status: "retry", reason: boot.reason || "无法启动桌面应用" };
      onLog(`重启后应用仍未就绪，结束本轮：${boot.reason || "未知原因"}`);
      aborted = true;
      break;
    }
    if (boot.restarted) onLog("已重启桌面应用以开启调试端口");

    let browser = null;
    try {
      browser = await chromium.connectOverCDP(CDP_BASE, { timeout: 20000 });
    } catch (e) {
      if (restarts === 0) {
        return { status: "retry", reason: `无法接管桌面应用: ${String(e.message || e).slice(0, 80)}` };
      }
      onLog(`重启后无法接管，结束本轮: ${String(e.message || e).slice(0, 60)}`);
      aborted = true;
      break;
    }

    try {
      // ⚠️ 应用刚启动时主窗口还没渲染出来，CDP 里只有会被反复销毁的 about:blank。
      //    waitForMainWindow 会重新枚举页面直到主窗口出现；拿不到也**不要重启应用**，
      //    否则把刚起来的实例杀掉，又撞一遍启动期竞态（2026-11-07 真机连败 3 次）。
      const acquired = await waitForMainWindow(browser, onLog, 45000, recoveryGraceMs);
      if (acquired && acquired.crashed) {
        // 稳态崩溃（主页面崩了、端口还开着）：重启一次往往就好。
        // 重启后仍停在恢复页说明应用/WebView2 本身坏了，别再无限重启 ——
        // 那会反复杀掉用户正开着的应用。结束本轮，交给熔断按 retry 计数。
        crashRestarts++;
        if (crashRestarts > 1) {
          onLog("Rewards 应用重启后仍停在崩溃恢复页，结束本轮");
          aborted = true;
          break;
        }
        restarts++;
        continue;
      }
      if (!acquired) {
        pageFails++;
        if (pageFails >= 3) {
          onLog("桌面应用连续 3 次拿不到主窗口，结束本轮");
          aborted = true;
          break;
        }
        onLog("尚未拿到主窗口，重新连接 CDP（不重启应用）");
        await sleep(1500);
        continue;
      }
      const { page, login } = acquired;
      if (login) {
        // 桌面应用自己没登录 —— 本模块无能为力，直接跳过并带上可读原因，
        // 绝不因此影响本项目其它任务（它们用的是本项目浏览器，与这里无关）。
        const det = await detectSignIn(page);
        return {
          status: "skip",
          notLoggedIn: true,
          reason: "Rewards 桌面应用未登录",
          detail: det.detail,
        };
      }
      pageFails = 0;

      const questIds = await discoverQuests(page);
      if (questIds === null) {
        // null = 导航压根没成功（应用未就绪），不是「今天没任务」。
        // 把这两种情况混在一起，整轮会静默返回 done:0（2026-11-02 踩）。
        navFails++;
        if (navFails >= 2) {
          onLog("桌面应用连续未就绪，结束本轮");
          aborted = true;
          break;
        }
        onLog("桌面应用未就绪，重启后重试");
        restarts++;
        continue;
      }
      navFails = 0;
      onLog(`发现 ${questIds.length} 个 punchcard`);
      if (!questIds.length) {
        // 导航成功却一个 punchcard 都没有：先排除「未登录」（登录引导页也长这样）
        const det = await detectSignIn(page);
        if (!det.signedIn) {
          return {
            status: "skip",
            notLoggedIn: true,
            reason: "Rewards 桌面应用未登录",
            detail: det.detail,
          };
        }
        break;
      }

      const all = [];
      for (const id of questIds) {
        try {
          all.push(await readQuest(page, id));
        } catch (e) {
          onLog(`读取失败 ${id}: ${String(e.message || e).slice(0, 60)}`);
        }
      }
      scan = all;

      const isTodo = (i) => {
        const f = formOf(i.href);
        // 兑换类「最后领取」不计入可做项：点了永远不到账，交给人工
        return !i.completed && !i.locked && !needsManualClaim(i.href) &&
          !skipForms.has(f) && !giveUp.has(f);
      };
      // 每轮覆盖（不是累加）：done/total 是「当前总进度」，累加会虚高
      acc.done = all.reduce((n, q) => n + (q.done || 0), 0);
      acc.total = all.reduce((n, q) => n + (q.total || 0), 0);
      acc.todo = all.reduce((n, q) => n + q.items.filter(isTodo).length, 0);
      acc.manual = all.reduce(
        (n, q) => n + q.items.filter((i) => !i.completed && needsManualClaim(i.href)).length,
        0
      );
      if (acc.manual > 0 && !manualLogged) {
        manualLogged = true;
        onLog(`跳过 ${acc.manual} 项「最后领取」兑换任务：需人工在应用里领取，自动点击不计分`);
      }

      if (dryRun) {
        return { status: "skip", reason: "扫描模式", quests: all, todo: acc.todo, manual: acc.manual };
      }

      // 选一项来做：按 quest 顺序，各取第一个可做项
      let target = null;
      for (const quest of all) {
        const item = quest.items.find(isTodo);
        if (item) {
          target = { quest, item };
          break;
        }
      }
      if (!target) break; // 没有可做项了

      const form = formOf(target.item.href);
      // 不写「x/y」进度：y（剩余可做数）每轮都会重算，跳过一项后会出现 [2/1] 这种怪显示。
      // 编号也不能用 gained：点了没到账时 gained 不涨，下一项会又显示「第 1 项」（真机 11-07）。
      handled++;
      onLog(`第 ${handled} 项: ${target.item.aria || form}`);

      const r = await executeQuest(page, target.quest, {
        onLog,
        maxItems: 1,
        skipForms,
        renderWaitMs,
        onlyForm: form,
        minRenderChars,
        cardMaxWaitMs,
        dwellMs,
        dwellRounds,
      });

      if (r.gained > 0) {
        acc.gained += r.gained;
        acc.clicked += (r.clicked || []).length;
        restarts++; // 下一项需要干净实例
        continue;
      }

      // 连续「页面只渲染外壳」：不是选择器问题，是应用进了坏状态。
      // 跨轮累计（单项 executeQuest 一次只做一项，renderBroken 单轮内通常到不了 2），
      // 到 2 次就放弃该项，别再花两分钟重启一次。
      const rf = (renderFailRounds.get(form) || 0) + (r.renderFails || 0);
      if (r.renderFails || r.renderBroken) renderFailRounds.set(form, rf);
      if (r.renderBroken || rf >= 2) {
        giveUp.add(form);
        onLog(`页面连续 ${rf} 次渲染失败，本轮放弃: ${target.item.aria || form}`);
        restarts++;
        continue;
      }

      if (r.clicked && r.clicked.length > 0) {
        // 点了但没到账（24h 冷却类任务）→ 记入今日跳过，换下一项继续
        acc.clicked += r.clicked.length;
        const forms = r.failedForms && r.failedForms.length ? r.failedForms : [form];
        addSkipToday(forms);
        forms.forEach((f) => skipForms.add(f));
        onLog(`记入今日跳过: ${forms.join(", ")}`);
        restarts++;
        continue;
      }

      // 压根没点成（渲染失败 / 卡片不存在）：重启后允许再试一次，两次都败就放弃该项
      const n = (attempts.get(form) || 0) + 1;
      attempts.set(form, n);
      if (n >= maxAttemptsPerItem) {
        giveUp.add(form);
        onLog(`该项尝试 ${n} 次仍未点成，本轮放弃: ${target.item.aria || form}`);
      } else {
        onLog(`该项未点成，重启后重试: ${target.item.aria || form}`);
      }
      restarts++;
    } catch (e) {
      /**
       * 单轮异常不该让整轮归零：应用重启、页面销毁这类问题是过程性的，
       * 重启一次往往就好了。这里记日志后继续，靠 maxIterations 兜底。
       * （2026-11-04：Target page closed 直接把整轮打崩，什么都拿不到）
       */
      pageFails++;
      onLog(`本轮异常: ${String((e && e.message) || e).slice(0, 100)}`);
      if (pageFails >= 3) {
        onLog("连续异常 3 次，结束本轮");
        aborted = true;
        break;
      }
      restarts++;
    } finally {
      await browser.close().catch(() => {});
    }
  }

  // 整轮从未拿到有效扫描快照（scan === null）= 应用根本没跑起来：崩溃恢复页、
  // 主窗口拿不到、导航失败都属此类。必须报 retry，不能落到下面的 done 分支 ——
  // 否则 ① 汇总会误报「今天没有可做的桌面任务」；② 熔断把 done 当成功，
  // 对这种故障永远不触发（2026-11-18 用户 0.16.1 真机日志实证：干等 141s 后整轮失败）。
  // dryRun 成功扫描时已在循环内提前返回「扫描模式」，走到这里同样是没跑起来。
  // aborted：本轮是异常中断（崩溃恢复页 / 重启失败 / 连不上 / 连续未就绪 / 连续异常），
  // 哪怕扫描已成功、点了部分项，也不能报 done —— 否则账本被消耗、熔断不计失败。
  // dryRun / 从未拿到扫描快照同理（见上）。
  if (dryRun || scan === null || aborted) {
    return { status: "retry", reason: "桌面应用未就绪", quests: scan || [], todo: acc.todo, manual: acc.manual };
  }

  // 每项 10 分是这类 punchcard 的固定值（weekly 70 分 = 7 项 × 10）。
  // 计分只用 gained（复查到的实际增量），不用 clicked —— 点了不到账的情况真实存在。
  const base = {
    status: "done",
    done: acc.done,
    total: acc.total,
    points: acc.gained * 10,
    gained: acc.gained,
    clicked: acc.clicked,
    manual: acc.manual,
  };
  if (acc.gained === 0 && acc.clicked === 0) {
    return { ...base, reason: "今天没有可做的桌面任务" };
  }
  if (acc.gained === 0) {
    return { ...base, reason: "已点击但未到账（多在 24 小时冷却期）" };
  }
  return base;
}

module.exports = {
  // 常量（selfcheck 断言用）
  CDP_PORT,
  CDP_BASE,
  BROWSER_ARG,
  MAX_ITEMS_PER_RUN,
  PACKAGE_NAME,
  EXE_NAME,
  // 探测与生命周期
  detect,
  resolveExePath,
  isPortReady,
  ensureStarted,
  tryPackageLaunch,
  describeSpawnError,
  stop,
  ensureViewport,
  // 扫描与执行
  discoverQuests,
  readQuest,
  executeQuest,
  runDesktopApp,
  // 登录态（便于单独验证判定逻辑）
  detectSignIn,
  waitPageReady,
  waitForMainWindow,
  pickMainPage,
  // 内部工具的导出（便于单独验证解析逻辑）
  decodePayload,
  formOf,
  needsManualClaim,
};
