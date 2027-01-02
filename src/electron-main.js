const { app, BrowserWindow, ipcMain, shell, Menu, Tray, dialog, nativeImage, screen, Notification, powerMonitor, powerSaveBlocker } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL, fileURLToPath } = require("url");
// 注：此处曾 import { spawn } 用于 PowerShell 提权启动安装包，
// 2026-10-08 已改回 shell.openPath（见 openInstaller 的注释），故不再需要。

// ⚠️ 必须在 require 任何业务模块之前确定存储目录。
// 打包后安装目录（Program Files）没有写权限，数据必须落在 userData 下；
// account/config/global-config/state 都在 require 时就读这个环境变量算路径。
if (!process.env.MS_REWARDS_STORAGE_DIR && app.isPackaged) {
  process.env.MS_REWARDS_STORAGE_DIR = path.join(app.getPath("userData"), "storage");
}

const accounts = require("./account");
const globalConfig = require("./global-config");
const browser = require("./browser");
const auth = require("./auth");
const runner = require("./runner");
const rewards = require("./rewards");
const logger = require("./logger");
const notify = require("./notify");
const hitokoto = require("./hitokoto");
const holiday = require("./holiday");
const bgLimit = require("./wallpaper-limit");
const cancel = require("./cancel");
const { buildTrayMenuTemplate, trayToolTip } = require("./tray-menu");
const powerSave = require("./power-save");
const ensureDeps = require("./ensure-deps");
const fpBrowser = require("./fingerprint-browser");
const windowsHello = require("./windows-hello");
const desktopApp = require("./desktop-app");
const desktopRuntime = require("./desktop-runtime");
const desktopIdle = require("./desktop-idle");
// 自动运行时间段闸门（2026-12-14）：段外连闲置检测都不启动
const desktopWindow = require("./desktop-window");
const codeMark = require("./code-mark");
const toastActivation = require("./toast-activation");
const desktopNotifyGuard = require("./desktop-notify-guard");
const desktopPresence = require("./desktop-presence");
const desktopToast = require("./desktop-toast");
const appUpdate = require("./app-update");
const updateDownloadState = require("./update-download-state");
const appearance = require("./appearance");
const uapi = require("./uapi");
const wallpapers = require("./wallpapers");
const launch = require("./launch");
const { classifyOutcome } = require("./outcome");
const setup = require("./setup");
const sp = require("./storage-path");
const vault = require("./vault");
const tasks = require("./tasks");
const logExport = require("./log-export");
const { displayVersion } = require("./version");
const vaultMigrate = require("./vault/migrate");
const wipe = require("./wipe");
const clusterService = require("./cluster-service");
const clusterSend = require("./cluster-send");
const clusterHttp = require("./cluster-http");
const clusterHub = require("./cluster-hub");

const ROOT = path.join(__dirname, "..");
const IS_SMOKE = process.argv.includes("--smoke");
const DEV_SERVER = "http://localhost:5173/";
let mainWindow = null;
let running = false;
let manualOpBusy = 0;       // 手动领取/桌面手动任务重入锁（不占用主 running 标志，避免「停止任务」误伤无关项，但互斥启动）
let fingerprintInstallBusy = false; // 环境拟真浏览器安装独立运行态（与账户任务 running 解耦）
/**
 * 是否正在跑**账户任务**（区别于 running）。
 *
 * 为什么要单独一个标志（2026-10-06 用户反馈「不执行任务的时候应该都可以叫闲时」）：
 * `running` 是个泛化忙标志 —— 账户任务、授权登录、状态同步、浏览器下载
 * **全都置它**。而指纹内核的「闲时切换」只该被**账户任务**挡住：
 * 登录/同步/下载时候旧内核根本没人用，没理由继续等。
 * 之前用 `isIdle: !running`，于是「正在下载内核」时 running=true → 判忙 →
 * 下完也不切，一直卡在「等待空闲」，用户看到的就是进度条停在 99% 不动。
 */
let taskRunning = false;
let daemonStop = null;
/** 桌面任务空闲触发器停止函数（2026-11-19，auto/notify 两方案） */
let desktopIdleStop = null;
/**
 * 最近一次发出「待授权」桌面任务通知的时间戳（2026-11-21）。
 * 用途见 toast-activation.shouldAuthorizeFromSecondInstance：Windows 点通知走 COM 激活，
 * 新进程带 `-Embedding` 会被 Chromium 直接致命退出（exit 9），那之后就没法感知点击；
 * 于是只要这条通知还在有效期内，用户把应用唤回前台就当作「授权执行」。
 */
let desktopNotifyPendingAt = 0;
/**
 * 「无响应弹窗」限流状态（2026-11-22 用户定）。
 * 持久化到 storage/desktop-notify-guard.json —— 不落盘的话重启一次软件就能
 * 绕过「2 小时停止弹窗」。状态机本身不碰磁盘 / 不读时钟（见 desktop-notify-guard.js）。
 */
const DESKTOP_NOTIFY_GUARD_FILE = "desktop-notify-guard.json";
function loadDesktopNotifyGuard() {
  try {
    return JSON.parse(fs.readFileSync(sp.resolve(DESKTOP_NOTIFY_GUARD_FILE), "utf8"));
  } catch {
    return {};
  }
}
const desktopNotifyGuardState = desktopNotifyGuard.createDesktopNotifyGuard(loadDesktopNotifyGuard());
function saveDesktopNotifyGuard() {
  try {
    fs.writeFileSync(
      sp.resolve(DESKTOP_NOTIFY_GUARD_FILE),
      JSON.stringify(desktopNotifyGuardState.snapshot(), null, 2),
      "utf8"
    );
  } catch (e) {
    logger.warn(`保存桌面通知限流状态失败: ${String((e && e.message) || e).slice(0, 80)}`);
  }
}
let tray = null;
/** 托盘「退出」时置位，允许窗口真正关闭（否则会被 close 拦截到托盘） */
let forceQuit = false;
/** 后台工作（守护/自动推送/Chromium 安装）是否已启动，避免重复启动 */
let backgroundStarted = false;

/* ---------------- 阻止计算机休眠（2026-12-03） ---------------- */
/** 电源守卫控制器；懒创建，避免 app ready 之前碰 powerMonitor */
let sleepGuard = null;
/** 是否检测到电池（笔记本）：只查一次，探测失败按「没有电池」处理 */
let hasBatteryCache = null;

function getSleepGuard() {
  if (!sleepGuard) {
    sleepGuard = powerSave.createPowerSaveController({
      powerSaveBlocker,
      powerMonitor,
      logger,
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
    });
  }
  return sleepGuard;
}

/** 配置变化或 AC/电池切换时重算是否阻止休眠 */
function syncSleepGuard(cfg) {
  return getSleepGuard().sync(cfg || launch.get());
}

// 单实例锁：避免「开机自启已在托盘驻留 + 又双击图标」时出现多进程
// （否则会有多个托盘图标、多个守护进程重复跑任务）。--smoke 冒烟测试豁免，
// 以免被机器上残留的实例干扰导致直接退出。
if (!IS_SMOKE) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on("second-instance", (_event, argv) => {
      // 第二实例尝试启动：把已在托盘驻留的主窗口唤到前台
      forceQuit = false;
      activateApp(false);
      /**
       * 用户点了通知 / 双击图标把应用唤回来 → 若有待授权的桌面任务通知，视为「授权执行」。
       *
       * 为什么不能只认 toast 的 click 回调（2026-11-21 真机实证）：
       * Windows 点击通知走 COM 激活，把 exe 以 `-Embedding` 拉起；而 Chromium 对未知
       * 单横线开关**直接致命退出（exit 9）**，新进程连 JS 都跑不到 → 转发链路根本走不到。
       * 所以退一步用「待授权时间窗」判定，见 toast-activation.js。
       */
      if (
        toastActivation.shouldAuthorizeFromSecondInstance(
          argv,
          desktopNotifyPendingAt,
          Date.now()
        )
      ) {
        logger.info("检测到用户唤回应用（桌面任务待授权），按用户授权执行");
        desktopNotifyPendingAt = 0;
        void executeDesktopIdleRun(true);
      }
    });
  }
}

/**
 * 判断一个 URL 是否属于「本应用自己的页面」。
 *
 * 供 will-navigate 拦截用：同源放行、外部拦下。
 * 生产态是 file:// 加载 gui-react/index.html，开发态是 vite dev server（localhost:5173）。
 * 两者之外的任何地址都算「外部」。
 *
 * ⚠️ 为什么必须用 `pathToFileURL` 而不是字符串拼前缀判断 file:// URL：
 *   `file:///C:/app/x.html` 里路径分隔符是 `/`，而 Windows 实际路径是 `\`；
 *   直接 prefixOf 会把 `file:///C:/app/other/` 这种**同目录下的别的文件**
 *   判成同源而放行。
 *
 * @param {string} url
 * @returns {boolean}
 */
function isAppOrigin(url) {
  const raw = String(url || "");
  if (!raw) return false;
  // 开发态：vite dev server（含 HMR 重载）
  if (raw.startsWith(DEV_SERVER)) return true;
  try {
    if (raw.startsWith("file://")) {
      const u = new URL(raw);
      const p = fs.realpathSync(fileURLToPath(u));
      const idx = fs.realpathSync(path.join(__dirname, "..", "gui-react", "index.html"));
      // 同目录下的 index.html 及其数据文件才算自家
      return p === idx || p.startsWith(path.dirname(idx) + path.sep);
    }
  } catch {
    // 文件不存在等解析失败 → 按「不是自家」处理，走拦截分支（保守）
    return false;
  }
  return false;
}

/**
 * 校验渲染层传来的文件路径确实落在**更新目录**内。
 *
 * ⚠️ 背景（2026-10-11 安全中心）：
 *   `app:runUpdateInstaller` 会用 `shell.openPath(p)` 打开文件，而 p 来自渲染层。
 *   只判 `fs.existsSync` 的话，界面上任何能影响该参数的地方都能让本体
 *   执行磁盘上的任意 exe/脚本 —— 这是典型的「界面指挥本体执行任意文件」。
 *
 * 为什么以「更新目录」为准而不是 storage 根：
 *   更新包按用户要求落在**软件安装目录下的 updates/**（不可写时才回落 AppData），
 *   它本来就不在 storage 里 —— 详见 app-update.js resolveUpdateDir 的注释。
 *
 * @param {string} p 渲染层传来的路径
 * @param {string} what 出错时用于提示的称呼
 * @returns {{error?: string}} 通过时是空对象
 */
function assertInsideUpdateDir(p, what) {
  const dir = appUpdate.resolveUpdateDir(app.getPath("userData")).dir;
  const abs = path.resolve(String(p || ""));
  if (!sp.isInside(dir, abs)) {
    return { error: `${what}路径不在更新目录内，已拒绝打开` };
  }
  // 再看一眼扩展名：更新目录里只应该出现安装包与它的 blockmap
  const ext = path.extname(abs).toLowerCase();
  if (![".exe", ".blockmap"].includes(ext)) {
    return { error: `${what}类型异常（${ext || "无扩展名"}），已拒绝` };
  }
  return {};
}

/** 探测 Vite dev server 是否已就绪（短超时，避免拖慢启动） */
function devServerReady() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    try {
      const req = require("http").get(DEV_SERVER, (res) => {
        res.resume();
        done(res.statusCode < 500);
      });
      req.setTimeout(800, () => {
        req.destroy();
        done(false);
      });
      req.on("error", () => done(false));
    } catch {
      done(false);
    }
  });
}

/**
 * 选择渲染进程入口：
 *   打包后     -> gui-react/index.html
 *   开发且 Vite 在跑 -> dev server（热更新）
 *   开发但 Vite 没跑 -> 回落到已构建产物，避免 ERR_CONNECTION_REFUSED 白屏
 */
async function loadRenderer() {
  const prod = path.join(__dirname, "..", "gui-react", "index.html");
  const legacy = path.join(__dirname, "..", "gui", "index.html");

  if (app.isPackaged) {
    mainWindow.loadFile(prod);
    return;
  }

  if (await devServerReady()) {
    mainWindow.loadURL(DEV_SERVER);
    return;
  }

  // dev server 没起，优先用构建产物，其次退回旧版原生界面
  if (fs.existsSync(prod)) {
    logger.warn(
      "Vite dev server 未运行，已加载构建产物 gui-react/；改 src-renderer/ 后需 npm run build:web 才生效（或 npm run dev 同时启动两者）"
    );
    mainWindow.loadFile(prod);
  } else if (fs.existsSync(legacy)) {
    logger.warn("Vite dev server 未运行，且 gui-react/ 不存在，已回退到旧版原生界面");
    mainWindow.loadFile(legacy);
  } else {
    logger.error("既没有 Vite dev server，也没有可用的构建产物");
    mainWindow.loadFile(prod);
  }
}

/**
 * 下载图片（跟随 302 重定向），支持流式进度推送。
 * destFile 为 null 时只探测不落盘；否则写入该路径。返回状态/类型/大小。
 *
 * onProgress 回调在能取到 Content-Length 时周期性触发 { loaded, total, pct }，
 * 用于渲染端「正在切换壁纸，已下载 xx%」气泡；取不到总长度时不回调。
 */
async function downloadImage(url, destFile, opts = {}) {
  const { maxBytes = 60 * 1024 * 1024, headOnly = false, onProgress } = opts;
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20000) });
  const ct = res.headers.get("content-type") || "";
  const isImage = /^image\//.test(ct);
  if (!res.ok) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: `HTTP ${res.status}` };
  if (!isImage) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: `返回类型不是图片（${ct || "未知"}）` };
  if (headOnly) { res.body.cancel(); return { ok: true, status: res.status, contentType: ct, finalUrl: res.url }; }

  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (onProgress && total > 0) {
      // 每 5% 或每 50KB 至少报一次，避免高频回调卡渲染进程
      const pct = Math.round((loaded / total) * 100);
      if (pct !== lastReport) {
        lastReport = pct;
        onProgress({ loaded, total, pct });
      }
    }
  }
  const buf = Buffer.concat(chunks);
  if (buf.length > maxBytes) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: "图片过大" };
  fs.writeFileSync(destFile, buf);
  return { ok: true, status: res.status, contentType: ct, finalUrl: res.url, bytes: buf.length };
}

/** 当前背景下应请求的原始远程/本地地址（不含缓存逻辑） */
async function rawBackgroundSrc(cfg) {
  switch (cfg.bgType) {
    case "bing":
      return uapi.resolveBingDailyUrl();
    case "upx8":
      return wallpapers.upx8Url(cfg.bgCategory);
    case "qy98":
      return wallpapers.qy98Url(cfg.bgCategory);
    case "unsplash": {
      const key = (process.env.UNSPLASH_ACCESS_KEY || cfg.bgUnsplashKey || "").trim();
      return wallpapers.unsplashRandom(key, cfg.bgCategory); // 无 key / 失败时抛错，由 IPC 兜底为 ""
    }
    case "pexels": {
      const key = (process.env.PEXELS_API_KEY || cfg.bgPexelsKey || "").trim();
      return wallpapers.pexelsRandom(key, cfg.bgCategory);
    }
    default:
      return appearance.backgroundSrc();
  }
}

/** 壁纸本地缓存目录（storage/cache），用于固定「当前这一张」 */
const BG_CACHE_DIR = path.join(path.dirname(appearance.FILE), "cache");

/**
 * 当前背景应显示的图片地址。
 *
 * 随机图源（upx8/qy98/unsplash）每次请求都会返回不同的图，若直接把接口地址
 * 丢给渲染端，背景层、缩略图、预览弹窗会各自请求一次，看到的是三张不同的图。
 * 所以远程图源一律先下载到本地缓存，再返回稳定的 file:// 地址；
 * 只有明确要求 fresh（换一张 / 自动轮换到期）时才重新下载。
 */
async function backgroundSrc(opts = {}) {
  const { fresh = false, auth = false } = opts || {};
  const cfg0 = appearance.get();
  // auth=true：登录页/向导背景解析（与主界面 bgType 无关）——
  //   authBg=flow 返回空地址（渲染端播 Canvas 流场动画）；
  //   authBg=bing 临时按 bing 类型解析必应每日一图（复用下方缓存链路）。
  const cfg = auth
    ? { ...cfg0, bgType: cfg0.authBg === "bing" ? "bing" : "none" }
    : cfg0;
  const url = await rawBackgroundSrc(cfg);
  if (!url) return "";
  // 本地文件 / data: 本身就是稳定的，原样返回
  if (!/^https?:/i.test(url)) return url;

  const key = crypto
    .createHash("md5")
    .update(`${cfg.bgType}|${cfg.bgCategory}|${url}`)
    .digest("hex")
    .slice(0, 16);
  const cacheFile = path.join(BG_CACHE_DIR, `bg-${key}.img`);

  if (!fresh && fs.existsSync(cacheFile)) return pathToFileURL(cacheFile).href;

  // 每 IP 每分钟最多 60 次（桌面端算作单一本机来源）。
  // 只有「真的要打第三方接口」这一步才消耗配额 —— 命中缓存不算请求。
  // 超限时回落到上一张缓存图，而不是让背景突然空掉。
  if (!bgLimit.takeLocal()) {
    logger.warn(`壁纸请求已达每分钟上限（${bgLimit.MAX_PER_MIN} 次），本轮换图延后`);
    if (fs.existsSync(cacheFile)) return pathToFileURL(cacheFile).href;
    return "";
  }

  // 推送壁纸下载进度给渲染端，用于「正在切换壁纸，已下载 xx%」气泡
  const onProgress = (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("bg-progress", info);
    }
  };

  try {
    fs.mkdirSync(BG_CACHE_DIR, { recursive: true });
    const r = await downloadImage(url, cacheFile, { onProgress });
    if (r.ok) return pathToFileURL(cacheFile).href;
    logger.warn(`壁纸缓存失败: ${r.error || "未知错误"}`);
  } catch (e) {
    logger.warn(`壁纸缓存失败: ${e.message}`);
  } finally {
    // 无论成功失败都通知渲染端结束气泡
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("bg-progress", { done: true });
    }
  }

  // 下载失败但有旧缓存就继续用旧的，避免整块背景突然消失
  if (fs.existsSync(cacheFile)) return pathToFileURL(cacheFile).href;
  return url;
}

/**
 * 用主进程 nativeImage 采样壁纸平均亮度（0 全黑 – 1 全白）。
 *
 * 放在主进程而不是渲染端 canvas，是因为 canvas 对跨域图片与本地 file://
 * 会被污染（getImageData 抛 SecurityError），而主进程拿到的要么是已下载到
 * 本地的缓存文件、要么是能直接 fetch 的远程地址，不存在跨域限制。
 * 远程地址会额外发一次请求取字节（已加 15s 超时），失败仅返回 null，
 * 不影响背景显示。
 */
async function sampleLuminance(src) {
  try {
    const s = String(src || "");
    let img;
    if (/^https?:/i.test(s)) {
      const res = await fetch(s, { redirect: "follow", signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
    } else if (/^data:/i.test(s)) {
      img = nativeImage.createFromDataURL(s);
    } else {
      img = nativeImage.createFromPath(s.replace(/^file:\/\//i, ""));
    }
    if (img.isEmpty()) return null;
    // 缩到 32px 再取像素，开销可忽略
    const bmp = img.resize({ width: 32 }).toBitmap();
    // Windows 下 toBitmap() 返回 BGRA，macOS/Linux 通常为 RGBA，
    // 加权亮度对 R/B 权重不同，必须按平台取对通道，否则采样会偏。
    const isWin = process.platform === "win32";
    let total = 0;
    let n = 0;
    for (let i = 0; i < bmp.length; i += 4) {
      const r = isWin ? bmp[i + 2] : bmp[i];
      const g = bmp[i + 1];
      const b = isWin ? bmp[i] : bmp[i + 2];
      total += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      n += 1;
    }
    return n ? total / n / 255 : null;
  } catch {
    return null;
  }
}

/** 向渲染进程广播运行状态，用于切换「停止任务」按钮显隐 */
function setRunning(v) {
  running = v;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("running", v);
  }
  // 托盘菜单随运行态重建（taskRunning 由调用方先赋好值，见 runIds）
  refreshTrayMenu();
  // 运行状态变化时立即推一次数据，让卡片及时反映最新结果
  pushAccounts();
}

/* ============ 每账号运行态（转圈 / 排队 / 橙感叹号 / 红错误） ============ */

/**
 * 账号 id -> { status, reason, at }
 * status: "running" 正在工作 | "waiting" 排队等待 | "warning" 需要注意 | "error" 发生错误
 * 空闲账号不在 Map 中（前端不显示任何标记）。
 */
const runStatus = new Map();
let fingerprintInstallController = null;
/** 后台静默下载控制器（与上面的区别：写 stagingDir，不动 installDir） */
let fingerprintStagedController = null;
/** 后台静默下载进行中的 Promise（供手动接管时等待旧任务真正收尾） */
let fingerprintStagedPromise = null;
/** 用户主动取消或卸载后暂停后台自动重拉，直至下次手动点击下载 */
let fingerprintBgPausedByUser = false;
/** 闲时替换轮询定时器（fpContext=0 且无任务运行时把 staging 切换为活动） */
let fingerprintCommitTimer = null;
/** 内置下载更新安装包时的取消控制器（同一时刻只允许一个下载任务） */
let updateDownloadController = null;
/** 下载快照：弹窗关闭/重开后可恢复同一会话，主进程是唯一真源 */
let updateDownloadSnapshot = updateDownloadState.createUpdateDownloadState();

/**
 * 更新包的**签名可信哈希**缓存（2026-10-11 供应链）。
 *
 * 形状：`{ [assetName]: { sha256, version, at } }`
 *
 * ⚠️ 为什么要在主进程缓存、而不是让界面把 expectedSha256 传回来：
 *   下载入口 `app:downloadUpdate` 的参数完全来自渲染层。若哈希从界面传入，
 *   那么「控制界面」等价于「控制安装什么」—— 供应链签名就白做了。
 *   主进程自己验签、自己缓存，界面只负责发起动作。
 *
 * ⚠️ 缓存里没有对应资产 ⇒ 拒绝下载（fail-closed）。
 *   宁可「先点一次检查更新再下载」也不能「无签名直接放行」：
 *   正常流程本就是 check → 弹窗 → 下载，不存在被迫跳过的场景。
 */
const signedUpdateHashes = new Map();
/** 缓存有效期：超过就不认了（避免拿到签名后放很久才用） */
const SIGNED_HASH_TTL_MS = 6 * 60 * 60 * 1000;

/** 记下一个通过验签的资产哈希 */
function rememberSignedHash(info) {
  try {
    if (!info || !info.signatureVerified || !info.assetName || !info.expectedSha256) return;
    signedUpdateHashes.set(info.assetName, {
      sha256: String(info.expectedSha256),
      version: String(info.latestVersion || ""),
      at: Date.now(),
    });
  } catch (e) {
    logger.warn(`记录签名哈希失败：${e && e.message ? e.message : e}`);
  }
}

/**
 * 取某个资产的可信哈希；没有或过期返回空串。
 * @param {string} assetName
 * @returns {string}
 */
function takeSignedHash(assetName) {
  const name = String(assetName || "");
  const hit = signedUpdateHashes.get(name);
  if (!hit) return "";
  if (Date.now() - hit.at > SIGNED_HASH_TTL_MS) {
    signedUpdateHashes.delete(name);
    return "";
  }
  return hit.sha256;
}
/** 批次运行中、用户在排队阶段就要求「停止此账号」的 id 集合（轮到时直接跳过） */
const batchSkip = new Set();

/** 设置/清除某账号运行态并广播；status 传 "idle" 表示清除（不显示标记） */
function setAccountStatus(id, status, reason) {
  const key = String(id);
  if (status === "idle" || !status) {
    runStatus.delete(key);
  } else {
    runStatus.set(key, { status, reason: reason || "", at: Date.now() });
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("account-status", {
      id: key,
      status: status === "idle" || !status ? "idle" : status,
      reason: reason || "",
    });
  }
}

/**
 * 终态判定实现在 outcome.js（与 app-core 共用，避免两份实现漂移）。
 * 这里保留同名函数调用，调用方无须改动。
 */

/** 把 runner 的 end 信息落到账号状态上 */
function applyOutcome(id, info) {
  const verdict = classifyOutcome(info);
  setAccountStatus(id, verdict ? verdict.status : "idle", verdict ? verdict.reason : "");
}

/**
 * 串行运行一批账号（账号间随机 20–60 秒），统一维护每账号状态。
 * 调用方需自行做 running 全局锁判断。
 */
async function runIds(ids, interactive, opts = {}) {
  const valid = [];
  for (const rawId of ids || []) {
    const id = String(rawId);
    if (accounts.get(id)) valid.push(id);
  }
  if (valid.length === 0) return { ok: false, error: "请先选择要运行的账户" };

  cancel.reset();
  batchSkip.clear();
  // 预置：第一个立即工作，其余排队（轮到时 start 回调改为 working）
  valid.forEach((id, i) => setAccountStatus(id, i === 0 ? "running" : "waiting"));
  // ⚠️ 先置 taskRunning 再 setRunning：后者会刷新托盘菜单，顺序反了菜单会显示「空闲」
  taskRunning = true;
  setRunning(true);
  try {
    const results = await runner.runBatch(valid, {
      interactive,
      minGap: 20,
      maxGap: 60,
      // force：「立即一次性完成全部任务」忽略单次数量限制（limits.read/promos）
      force: opts.force === true,
      shouldSkip: (id) => batchSkip.has(String(id)),
      onPhase: (id, _name, phase, info) => {
        if (phase === "start") {
          batchSkip.delete(String(id));
          setAccountStatus(id, "running");
        } else if (phase === "end") {
          applyOutcome(id, info || {});
        }
        // phase === "waiting" 时其余账号保持 waiting，无需处理
      },
    });
    return { ok: true, results };
  } catch (e) {
    if (e && e.isAbort) {
      logger.warn("任务已被手动停止");
      return { ok: false, aborted: true, error: "任务已停止" };
    }
    logger.error(`运行失败: ${e.message}`);
    return { ok: false, error: e.message };
  } finally {
    // 兜底：批次结束后仍停留在 running/waiting 的账号复位（正常不会走到）
    for (const id of valid) {
      const s = runStatus.get(id);
      if (s && (s.status === "running" || s.status === "waiting")) setAccountStatus(id, "idle");
    }
    taskRunning = false;
    setRunning(false);
  }
}

/**
 * 主动把最新账户数据推给渲染进程
 *
 * 之前卡片只在用户点按钮后才刷新（renderer 主动 listAccounts），
 * 任务在后台跑时界面完全不动，看起来像「不自动刷新」。
 */
function pushAccounts() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("accounts", accounts.describeAll());
  } catch (e) {
    logger.warn(`推送账户数据失败: ${e.message}`);
  }
}

/** 推送 Chromium 就绪状态，让侧边栏徽标在安装完成后自动刷新 */
function pushChromiumStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("chromium-status", {
      ready: browser.isChromiumReady(),
      executable: browser.chromiumExecutablePath(),
    });
  } catch (e) {
    logger.warn(`推送 Chromium 状态失败: ${e.message}`);
  }
}

/** 推送环境拟真浏览器状态（可选组件，未安装时 ready=false） */
function pushFingerprintStatus(opts) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // status() 现在是 async（镜像下拉要带实测延迟）；状态推送本来就是通知性质，失败忽略
  Promise.resolve(fpBrowser.status())
    .then((s) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        // ⚠️ 必须带上 downloading —— 首次运行时主进程会**后台自动开始下载**
        // （startBackgroundWork 里的那段），此时界面若还显示「立即下载」，
        // 用户一点就被"正在下载，请稍候"拒绝，finally 又把 busy 置false，
        // 表现为进度条闪一下就消失、且看不到任何进度。
        // 界面靠这个标志把按钮切成「取消下载」并持续显示进度。
        try {
          // ⚠️ 必须带上 downloading —— 后台下载（staging 或主路径）期间
          // 界面若还显示「立即下载」，用户一点就被"正在下载，请稍候"拒绝。
          // downloading = 任一 fp 下载控制器非空。
          mainWindow.webContents.send("fingerprint-status", {
            ...s,
            downloading: !!(fingerprintInstallController || fingerprintStagedController),
          });
        } catch {}
      }
    })
    .catch((e) => logger.warn(`推送环境拟真浏览器状态失败: ${e.message}`));
  // 顺手检查后台下载/闲时替换（每次推送都重评估，幂等）；
  // 在中止旧任务/收尾等中间态传 skipBgCheck 防止同步重入拉起第二个后台下载。
  if (!(opts && opts.skipBgCheck)) {
    maybeStartBackgroundFingerprint();
  }
}

/** 启动周期性推送：任务运行中 3 秒一次，空闲时 10 秒一次 */
let pushTimer = null;
let pushTick = 0;
function startAutoPush() {
  if (pushTimer) clearInterval(pushTimer);
  pushTick = 0;
  pushTimer = setInterval(() => {
    pushTick++;
    // 运行中每 3 秒推；空闲时每 9 秒推一次（降低无谓 IO）
    if (running || pushTick % 3 === 0) pushAccounts();
  }, 3000);
}

function stopAutoPush() {
  if (pushTimer) clearInterval(pushTimer);
  pushTimer = null;
}

function createWindow(show = true) {
  // 尽量一次展示完整账户表和更多内容；小屏不超出工作区，仍可手动缩小。
  const { width: workWidth, height: workHeight } = screen.getPrimaryDisplay().workAreaSize;
  const opts = {
    width: Math.min(1440, workWidth),
    height: Math.min(900, workHeight),
    minWidth: Math.min(940, workWidth),
    minHeight: Math.min(600, workHeight),
    title: `MS Rewards 自动任务 v${displayVersion()}`,
    backgroundColor: "#11141a",
    show,
    webPreferences: {
      preload: path.join(__dirname, "electron-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // 渲染进程沙箱。与上面的 app.enableSandbox() 是一回事的两个开关
      // （进程级 + 窗口级），都写上：不依赖任何一方的默认值。
      sandbox: true,
      // 界面渲染的是本地资源与远程只读内容，不需要加载自己子资源的能力
      // （禁掉能挡掉一部分 `<iframe>`/`<script>` 被注入后的本地探测）
      webSecurity: true,
    },
  };
  // 显式给窗口/任务栏图标（signAndEditExecutable:false 时不能指望 exe 内嵌图标）
  const winIcon = loadAppIcon();
  if (winIcon) opts.icon = winIcon;

  mainWindow = new BrowserWindow(opts);

  // 标题栏带版本号，由主进程统一管；页面自己的 <title> 不再覆盖窗口标题
  mainWindow.on("page-title-updated", (e) => e.preventDefault());

  // 去掉 File/Edit/View/Window/Help 默认菜单栏
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAutoHideMenuBar(true);

  // 关闭窗口：按「关闭行为」分派——exit 放行真正退出；tray 隐藏驻留托盘；
  // ask 拦截后让前端弹选项卡（记住选择 / 退出到托盘 / 完全退出）。
  // forceQuit 置位（托盘「退出」或选项卡「完全退出」）时放行，允许真正关闭。
  mainWindow.on("close", (e) => {
    if (forceQuit) return;
    const action = launch.get().closeAction;
    if (action === "exit") return;
    e.preventDefault();
    if (action === "tray") {
      mainWindow.hide();
      return;
    }
    // 渲染层还没起来时收不到询问事件，先当驻留处理，避免启动瞬间点 × 直接丢进程
    if (mainWindow.webContents.isLoading()) {
      mainWindow.hide();
      return;
    }
    mainWindow.webContents.send("app:close-prompt");
  });

  // 开发模式优先走 Vite dev server（热更新），未运行时自动回落到构建产物
  void loadRenderer();
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  // 外链用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  /**
   * 拦截主窗口的**原地导航**（2026-10-11 补）。
   *
   * ⚠️ 为什么必须拦：上面那个 setWindowOpenHandler 只管「开新窗口」，
   *   也就是 `target="_blank"` / `window.open()`。而**不带 target 的普通跳转**
   *   （`<a href="https://...">`、`<a href="evil.com">`、location.href=…）
   *   走的是 will-navigate，事件不 preventDefault 就会**把主窗口本身换成那个页面**。
   *
   *   换掉了会怎样？preload 注入的 contextBridge 不会因为换页面而失效 ——
   *   那个页面里的脚本照样能调 `window.api` 的 197 个方法（读账户配置、
   *   改设置、触发任务、让本体执行更新安装包）。等于把整套能力交给外部站点。
   *
   *   当前实际触发面很窄（链接都有 target="_blank"，release-notes 的 href
   *   只放行 http/https 且标记了 noreferrer），所以这不是「正在被利用的洞」，
   *   而是**纵深防御**：以后任何一处新增的不带 target 的链接都会变成真实漏洞，
   *   而且现场几乎不可能有人联想到这条链路。
   *
   * 同源导航放行 —— dev 模式的 HMR 重载、窗口自身的 file:// 页面都在同源内。
   */
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isAppOrigin(url)) return; // 自己家，放行
    event.preventDefault();
    // 外部地址交给系统浏览器；非 http(s)（file: / data: / 自定义协议）直接丢弃
    if (/^https?:/i.test(url)) {
      logger.info(`拦截主窗口原地导航，改用系统浏览器打开: ${url}`);
      try {
        require("./security-audit").log("nav.blocked", { url: String(url).slice(0, 300) });
      } catch {}
      try {
        shell.openExternal(url);
      } catch { /* 系统没关联浏览器时静默失败即可，不打扰用户 */ }
    } else {
      logger.warn(`拦截主窗口导航到非 http(s) 地址: ${url}`);
      try {
        require("./security-audit").log("nav.blocked", { url: String(url).slice(0, 300), scheme: "non-http" });
      } catch {}
    }
  });

  // 同样处理 iframe 里的导航：子框架往外部走时不必拦，
  // 但**顶层框架被换掉**是最要命的 —— will-navigate 已覆盖，这里只记一笔便于排查。
  mainWindow.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame && !isAppOrigin(details.url)) {
      logger.warn(`主框架被导航到外部地址（应已被 will-navigate 拦下）: ${details.url}`);
    }
  });

  // 打开 GUI 后按规则决定是否弹更新提示（见 maybePromptUpdate 注释）
  mainWindow.webContents.on("did-finish-load", () => {
    maybePromptUpdate();
  });

  // 冒烟测试模式：加载完成后等待 init() 异步渲染，再探查关键 DOM
  if (IS_SMOKE) {
    mainWindow.webContents.on("did-finish-load", () => {
      console.log("GUI_LOADED_OK");
      // 2.5s 等待 refreshOverview / switchView 渲染完成
      setTimeout(async () => {
        try {
          const probe = await mainWindow.webContents.executeJavaScript(`(async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const r = {};
            // 仪表盘表格行数（有账户时 >0）
            const tbody = document.querySelector("#d-tbody");
            r.dRows = tbody ? tbody.children.length : -1;
            // 当前激活导航
            const act = document.querySelector(".nav-item.active");
            r.activeNav = act ? act.dataset.view : null;
            // 切到全局设置：表单工厂应注入完整表单
            document.querySelector('.nav-item[data-view="settings"]').click();
            await sleep(400);
            r.globalForm = !!document.querySelector("#g-search-api");
            r.gViewVisible = !document.getElementById("view-settings").hidden;
            // 切到账户详情：下拉、状态条、use-global 开关就位
            document.querySelector('.nav-item[data-view="account"]').click();
            await sleep(600);
            const sel = document.getElementById("acc-select");
            r.accOptions = sel ? sel.options.length : 0;
            r.ugSwitch = !!document.getElementById("use-global");
            r.ugChecked = (() => { const el = document.getElementById("use-global"); return el ? el.checked : null; })();
            r.aViewVisible = !document.getElementById("view-account").hidden;
            // 模拟关闭「遵循全局设置」：独立设置表单应注入并显示
            const ug = document.getElementById("use-global");
            if (ug) {
              ug.checked = false;
              ug.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(700);
              r.aFormShown = !document.getElementById("acc-settings").hidden;
              r.aFormInjected = !!document.querySelector("#a-search-api");
              // 恢复为遵循全局，避免污染真实配置
              ug.checked = true;
              ug.dispatchEvent(new Event("change", { bubbles: true }));
              await sleep(300);
              r.restored = document.getElementById("acc-settings").hidden === true;
            }
            // 切回仪表盘收尾
            document.querySelector('.nav-item[data-view="dashboard"]').click();
            await sleep(200);

            // ===== 次要功能探查（不写真实数据）=====

            // 表格搜索框存在 + 输入后过滤（不验证行数变化，只验证不报错）
            const search = document.getElementById("acc-search");
            r.searchBox = !!search;
            if (search) {
              search.value = "__nomatch__";
              search.dispatchEvent(new Event("input", { bubbles: true }));
              await sleep(50);
              r.searchFiltered = document.querySelectorAll("#d-tbody tr").length;
              search.value = "";
              search.dispatchEvent(new Event("input", { bubbles: true }));
              await sleep(50);
            }

            // 顶部按钮全在
            r.btnRefresh = !!document.getElementById("btn-refresh");
            r.btnRunAll = !!document.getElementById("btn-run-all");
            r.btnStop = !!document.getElementById("btn-stop");

            // 日志面板：开关 + resizer + console 容器
            r.logResizer = !!document.getElementById("log-resizer");
            r.logConsole = !!document.querySelector(".log-console");
            r.btnToggleLog = !!document.getElementById("btn-toggle-log");
            r.btnClearLog = !!document.getElementById("btn-clear-log");
            // 点一下开关日志，验证显隐切换不报错 + collapsed class 翻转
            const tl = document.getElementById("btn-toggle-log");
            if (tl) {
              const consoleEl = document.querySelector(".log-console");
              const beforeCollapsed = consoleEl ? consoleEl.classList.contains("collapsed") : null;
              tl.click();
              await sleep(100);
              const afterCollapsed = consoleEl ? consoleEl.classList.contains("collapsed") : null;
              r.logToggled = beforeCollapsed !== afterCollapsed;
              // 再点回去恢复初始状态
              tl.click();
              await sleep(50);
            }

            // 自动缩放：--fs-base 已设
            r.fsBase = getComputedStyle(document.documentElement).getPropertyValue("--fs-base").trim();

            // 新增账号 modal：点按钮 → askText 弹 modal → 点取消（不创建）
            const btnAdd = document.getElementById("btn-add");
            if (btnAdd) {
              btnAdd.click();
              await sleep(250);
              r.addModalShown = !document.getElementById("modal-mask").hidden;
              r.addModalTitle = document.getElementById("modal-title").textContent;
              r.addModalInputVisible = !document.getElementById("modal-input").hidden;
              // 点取消关闭
              document.getElementById("modal-cancel").click();
              await sleep(150);
              r.addModalClosed = document.getElementById("modal-mask").hidden;
            }

            // 账户详情页按钮全在
            document.querySelector('.nav-item[data-view="account"]').click();
            await sleep(200);
            r.btnLogin = !!document.getElementById("btn-login");
            r.btnSync = !!document.getElementById("btn-sync");
            r.btnRun = !!document.getElementById("btn-run");
            r.btnDelete = !!document.getElementById("btn-delete");

            return r;
          })()`);

          console.log("SMOKE_PROBE " + JSON.stringify(probe));
          const bad = !probe.activeNav || probe.dRows < 0 || !probe.globalForm
            || !probe.gViewVisible || probe.accOptions < 0 || !probe.ugSwitch
            || probe.ugChecked === null || !probe.aViewVisible
            || probe.aFormShown !== true || probe.aFormInjected !== true
            || probe.restored !== true
            || !probe.searchBox || probe.searchFiltered === undefined
            || !probe.btnRefresh || !probe.btnRunAll || !probe.btnStop
            || !probe.logResizer || !probe.logConsole || !probe.btnToggleLog
            || !probe.btnClearLog || !probe.logToggled || !probe.fsBase
            || !probe.addModalShown || probe.addModalTitle !== "新增账号"
            || !probe.addModalInputVisible || !probe.addModalClosed
            || !probe.btnLogin || !probe.btnSync || !probe.btnRun || !probe.btnDelete;
          app.exit(bad ? 2 : 0);
        } catch (e) {
          console.error("SMOKE_PROBE_FAIL " + e.message);
          app.exit(3);
        }
      }, 2500);
    });
    mainWindow.webContents.on("did-fail-load", (_e, code, desc) => {
      console.error(`GUI_LOAD_FAIL ${code} ${desc}`);
      app.exit(1);
    });
    mainWindow.webContents.on("render-process-gone", (_e, details) => {
      console.error("RENDER_PROCESS_GONE " + JSON.stringify(details));
      app.exit(1);
    });
    mainWindow.webContents.on("console-message", (_e, level, message) => {
      if (level >= 2) {
        console.error(`RENDER_CONSOLE_${level}: ${message}`);
        app.exit(1);
      }
    });
  }
}

/**
 * 确保主窗口存在（已存在则直接返回，避免重复创建）。
 * @param {boolean} show 创建时是否立即显示（驻留托盘场景传 false）
 */
function ensureWindow(show = true) {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  createWindow(show);
  return mainWindow;
}

/** 把已隐藏/最小化的窗口恢复到前台 */
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * 桌面任务空闲触发（2026-11-19 用户要求「别打断工作」，两种方案）。
 *
 * 桌面任务驱动的是 Rewards 应用自己的会话、与本项目账户登录态无关，本质是「机器级」，
 * 所以这里取**第一个开启 desktopApp 的启用账户**作代表：用它的 desktopTask 配置
 * （mode/idleMinutes），跑一次即可（同一台机器多个账户开着也只跑一次，避免重复弹窗）。
 *
 * @returns {{enabled:boolean, mode?:string, idleMinutes?:number, accountId?:string}}
 */
function desktopIdleConfig() {
  let list = [];
  try {
    list = accounts.list().filter((a) => a.enabled);
  } catch {
    return { enabled: false };
  }
  for (const a of list) {
    try {
      const cfg = accounts.context(a.id).config.get();
      if (cfg && cfg.tasks && cfg.tasks.desktopApp) {
        const dt = cfg.desktopTask || {};
        return {
          enabled: true,
          // 三模式原样透传（manual 由触发器直接不动作）；非法值回落默认 notify
          mode: dt.mode === "auto" || dt.mode === "manual" ? dt.mode : "notify",
          idleMinutes: desktopRuntime.normalizeIdleMinutes(dt.idleMinutes),
          // 1 小时内多次无响应弹窗 → 自动运行（默认关闭；旧配置缺字段回落 false）
          missAutoRun: dt.missAutoRun === true,
          // 自动运行时间段（默认关 = 不限制），闸门在巡检定时器最前端
          activeWindow: dt.activeWindow,
          accountId: a.id,
        };
      }
    } catch {
      /* 单账户读配置失败不影响其它账户 */
    }
  }
  return { enabled: false };
}

/**
 * 真正执行一次桌面任务（空闲自动 / 通知授权共用）。
 * forceDesktop 绕过门禁与冷却；runDesktopTask 跑完会 stop() 结束 Rewards 进程。
 */
async function executeDesktopIdleRun(authorized) {
  if (running) return; // 有任务在跑，不插队
  desktopNotifyPendingAt = 0; // 授权已兑现，待授权窗口随任务一起失效
  // 用户点通知 / 唤回应用完成授权 → 中断「连续无响应」计数（auto 自动跑不算响应）
  if (authorized) {
    desktopNotifyGuardState.noteResponded(Date.now());
    saveDesktopNotifyGuard();
  }
  const info = desktopIdleConfig();
  if (!info.enabled || !info.accountId) return;
  // 通知可能在段内发出、段外才被点开授权；段外一律不跑（账户详情手动按钮不受此限）
  const win = desktopWindow.desktopWindowAllows(info.activeWindow, new Date());
  if (!win.allowed) {
    logger.info(`桌面任务未执行（${win.reason}）`);
    return;
  }
  let ctx;
  try {
    ctx = accounts.context(info.accountId);
  } catch {
    return;
  }
  setRunning(true);
  try {
    // 空闲触发 / 通知授权是独立入口，不经 runAccountGuarded；绑定账号上下文后
    // 触发与结果日志才会进账号运行日志（withContext 结束时恢复原来的全局上下文）。
    await logger.withContext(ctx.id, ctx.name, async () => {
      logger.info(`桌面任务空闲触发（${authorized ? "通知授权" : "自动"}，账户「${ctx.name}」）`);
      const r = await runner.runDesktopTask(ctx, { forceDesktop: true });
      const line = runner.formatDesktopLine(r);
      logger.info(`桌面任务空闲触发结果: ${line}`);
      // 执行完给用户一条系统通知（进程已被 runDesktopTask 结束），不用开软件就能看到结果
      try {
        if (Notification.isSupported()) {
          const n = new Notification({ title: "桌面任务已执行", body: `${line}（Rewards 应用已关闭）`, silent: false });
          n.on("click", () => showWindow());
          n.show();
        }
      } catch {
        /* 通知失败不影响结果 */
      }
    });
  } catch (e) {
    logger.warn(`桌面任务空闲触发失败: ${String((e && e.message) || e).slice(0, 100)}`);
  } finally {
    setRunning(false);
  }
}

/**
 * notify 方案：空闲达标时发系统通知，点击 → 打开软件并授权执行。
 * 2026-11-22 起前置两道抑制（只在「准备弹窗」时判一次，探针约 5 秒，不做常驻轮询）：
 *   ① 用户场景：前台全屏且 CPU 或 GPU 任一过高、GPU 视频引擎持续工作（在看视频）、
 *      系统勿扰 / 全屏放映 / 专注助手 → 跳过弹窗（见 desktop-presence.js）；
 *   ② 无响应限流：当日 1 小时内连续超过 3 次无人理 → 2 小时停止弹窗；
 *      开了「1小时内多次未响应弹窗自动运行」则触发时改为自动执行一次（仍不弹窗）。
 */
async function sendDesktopIdleNotification() {
  // 探针要跑约 5 秒，这期间可能已有账户任务开跑：别白跑探针，也别白消耗限流状态
  if (running) return;
  try {
    const snap = await desktopPresence.readPresence();
    const pv = desktopPresence.evaluatePresence(snap);
    if (pv.suppress) {
      logger.info(`桌面任务通知已跳过（${pv.reason}）：${pv.detail}`);
      return;
    }
    // 动态壁纸 / 后台播放器的持续解码不算「用户在看视频」，明确记一条便于真机排查
    if (pv.reason === "background-video") logger.info(`桌面任务：${pv.detail}（按正常流程弹窗）`);
    const decision = desktopNotifyGuardState.decide(Date.now(), desktopIdleConfig().missAutoRun === true);
    saveDesktopNotifyGuard();
    if (decision.action === "auto-run") {
      logger.info("桌面任务：1 小时内多次通知无响应（已开启自动运行）→ 本次不弹窗，直接自动执行");
      void executeDesktopIdleRun(false);
      return;
    }
    if (decision.action === "suppress") {
      logger.info(`桌面任务：1 小时内多次通知无响应 → 2 小时内停止弹窗（${decision.reason}）`);
      return;
    }
    // 2026-11-24：优先发「带 launch 的原生 Toast」。点击后 Windows 用 msrewards://
    // 协议把应用拉起并传参，能同时解决「没反应」和「没打开软件」（见 desktop-toast.js）。
    // Electron 的 Notification 只作为原生 Toast 发不出去时的兜底。
    const toastOk = await desktopToast.showAuthorizationToast();
    if (toastOk) {
      desktopNotifyPendingAt = Date.now();
      desktopNotifyGuardState.noteShown(Date.now());
      saveDesktopNotifyGuard();
      logger.info("桌面任务空闲达标（notify 模式），已发送原生通知（协议激活）等待授权");
      return;
    }
    logger.warn("原生 Toast 发送失败，回落 Electron 通知（点击可能无效，可手动打开软件授权）");
    if (!Notification.isSupported()) {
      logger.warn("系统不支持通知，notify 方案退化为自动执行");
      void executeDesktopIdleRun(false);
      return;
    }
    const n = new Notification({
      title: "Rewards 桌面任务待执行",
      // 文案同时给两条路：点通知（系统能送到就跑）／直接打开软件（Windows 走 COM 激活时
      // 会把新进程以 exit 9 杀掉，点通知可能毫无反应，见 toast-activation.js）
      body: "检测到您已离开电脑。点这条通知或直接打开软件即可授权执行桌面专属任务（执行完会自动关闭 Rewards 应用）。",
      silent: false,
    });
    n.on("click", () => {
      showWindow();
      desktopNotifyPendingAt = 0;
      void executeDesktopIdleRun(true);
    });
    n.show();
    // 记下「待授权」时间：Windows 走 COM 激活会杀掉新进程（exit 9），click 回调多数
    // 场合收不到，用户的「授权」只能靠「唤回应用」这个动作来判定（见 second-instance）。
    desktopNotifyPendingAt = Date.now();
    desktopNotifyGuardState.noteShown(Date.now());
    saveDesktopNotifyGuard();
    logger.info("桌面任务空闲达标（notify 模式），已发送系统通知等待授权");
  } catch (e) {
    logger.warn(`发送桌面任务通知失败: ${String((e && e.message) || e).slice(0, 80)}`);
  }
}

/** 启动空闲触发器（幂等：先停后起）。仅桌面版；随 startBackgroundWork 启动。 */
function startDesktopIdleWatcher() {
  if (desktopIdleStop) {
    desktopIdleStop();
    desktopIdleStop = null;
  }
  /**
   * Windows 通知需要 AppUserModelID 才能正常显示/点击。
   *
   * ⚠️ 仅在打包版设置（2026-11-21 真机踩到）：源码模式（app.isPackaged=false）调用后，
   * Electron 会在「开始菜单\程序」下自动创建 **Electron.lnk**，其 AppUserModelID
   * 就是 com.hermlt.msrewards。之后即便装了正式版，Windows 点击通知也会优先匹配
   * 这个用户级 Electron.lnk → 拉起 dev 的 electron.exe（显示 Electron 默认欢迎页），
   * 真正的应用收不到 click 回调。开发模式的通知本就不用于最终验收，故跳过设置。
   */
  try {
    if (process.platform === "win32" && app.isPackaged) {
      app.setAppUserModelId("com.hermlt.msrewards");
    }
  } catch {
    /* 忽略 */
  }
  const watcher = desktopIdle.createDesktopIdleWatcher({
    readIdle: () => desktopRuntime.readUserIdleMinutes(),
    getConfig: () => desktopIdleConfig(),
    isBusy: () => running,
  });
  const timer = setInterval(() => {
    /**
     * ⚠️ 自动运行时间段闸门必须放在这里，不能放进 watcher.tick()：
     *    段外连「通知限流结算」「readUserIdleMinutes()（会拉起 query.exe）」
     *    「notify 场景探针」都不该启动（2026-12-14 用户要求）。
     */
    const win = desktopWindow.desktopWindowAllows(desktopIdleConfig().activeWindow, new Date());
    if (!win.allowed) return;
    // 通知挂了 30 分钟还没人理 → 结算成一次「无响应」（只在状态变化时写盘）
    try {
      if (desktopNotifyGuardState.settle(Date.now())) saveDesktopNotifyGuard();
    } catch {
      /* 限流状态异常不该拖垮空闲触发器 */
    }
    let d;
    try {
      d = watcher.tick();
    } catch (e) {
      logger.warn(`桌面空闲触发巡检出错: ${String((e && e.message) || e).slice(0, 80)}`);
      return;
    }
    if (!d || d.action === "none") return;
    if (d.action === "notify") void sendDesktopIdleNotification();
    else if (d.action === "run") void executeDesktopIdleRun(false);
  }, 30 * 1000);
  if (timer.unref) timer.unref();
  desktopIdleStop = () => clearInterval(timer);
  logger.info("桌面任务空闲触发器已启动（auto=空闲自动跑 / notify=空闲发通知授权跑）");
}

/**
 * 启动后台工作：自动运行守护、卡片周期推送、Chromium 缺失时后台安装。
 * 只在首次激活时执行一次（backgroundStarted 守卫），避免重复启动定时器。
 */
function startBackgroundWork() {
  if (backgroundStarted) return;

  // 保险库锁着时不要启动自动任务：登录态解不出来，跑了也是白跑，
  // 反而可能把「未登录」的结果写回去。这里刻意不置 backgroundStarted，
  // 解锁后由 vault:unlock / vault:setup 再次调用本函数补启动。
  if (vault.isConfigured() && !vault.isUnlocked()) {
    logger.warn("保险库未解锁，自动任务守护暂不启动");
    return;
  }

  backgroundStarted = true;
  // 代码改动标识：GUI 与调度两条启动路径都在日志里留一行（见 code-mark.js）
  logger.info(`代码标识: ${codeMark.CODE_MARK}`);

  // 启动自动运行守护（按各账户 schedule 模式循环触发）
  daemonStop = runner.startDaemon({
    isBusy: () => running,
    onRunStart: (acc) => {
      if (acc) setAccountStatus(acc.id, "running");
      setRunning(true);
    },
    onRunEnd: (acc, gr) => {
      if (acc) {
        const info = gr && gr.result
          ? { ok: gr.result.ok !== false, result: gr.result, reason: gr.result.reason || "", aborted: false }
          : { ok: false, aborted: !!(gr && gr.aborted), abortAll: !!(gr && gr.abortAll), error: (gr && gr.error) || "运行失败" };
        applyOutcome(acc.id, info);
      }
      setRunning(false);
    },
  });

  // 启动账户数据周期推送（卡片自动刷新，无需手动点按钮）
  if (!IS_SMOKE) startAutoPush();

  // 桌面任务空闲触发器（auto / notify 两方案，2026-11-19）。仅桌面版；
  // 是否真的触发由 desktopIdleConfig 逐次巡检判定（未开启 desktopApp 时不动作）。
  if (!IS_SMOKE) startDesktopIdleWatcher();

  /**
   * 冷启动的通知激活（2026-11-21，2026-11-24 加协议）：应用本来没在跑时，用户点通知
   * 会直接把应用起来并带 `-Embedding` / `-ToastActivated` / `msrewards://desktop-authorize`。
   * 这种情况下没有「第二实例」可转发，必须自己执行，否则用户点了通知只会看到主界面、任务不动。
   * 延迟 3 秒：等保险库/账户上下文就绪（executeDesktopIdleRun 内部读不到账户会直接返回）。
   */
  if (!IS_SMOKE && (toastActivation.isProtocolActivationArgv(process.argv) || toastActivation.isToastActivationArgv(process.argv))) {
    logger.info("检测到通知激活（冷启动），按用户授权执行桌面任务");
    setTimeout(() => void executeDesktopIdleRun(true), 3000);
  }

  // 启动时自动检测 Chromium，未就绪则后台安装（不阻塞 UI）
  if (!IS_SMOKE && !browser.isChromiumReady()) {
    logger.info("检测到 Chromium 未安装，后台开始自动安装…");
    ensureDeps.onProgress((p) => {
      try { mainWindow?.webContents?.send("install-progress", p); } catch {}
    });
    ensureDeps.ensureChromium(browser)
      .then((r) => {
        logger.info(`后台 Chromium 安装结果: method=${r.method}, ready=${r.ready}`);
        // 安装完推送一次 Chromium 状态 + 账户数据，让侧边栏徽标刷新
        pushChromiumStatus();
        pushAccounts();
      })
      .catch((e) => logger.error(`后台 Chromium 安装失败: ${e.message}`));
  }

  // 首次运行 / 内核升级 → 后台静默下载指纹浏览器（默认已启用；不阻塞 UI）
  //
  // 0.14 起：所有后台下载统一走 staging 路径（installStaged → commitStagedInstall）。
  // - 首次启动：installedVersion=null，下载完 commitStagedInstall 立即执行（条件全满足）
// - 已装旧版本（pinned 升级）：下载写 staging，**不动 installDir**，等闲时再切
// 用户主动点的「立即下载 / 重新下载」走另一条 IPC 路径（fingerprintInstallController），
// 行为不变；这里的入口只在 app 启动 / staged 缺失时被触发。
  // 0.14.6：先清掉 0.14.4 及更早留下的旧内核（fp150）目录。
  // 必须在后台下载判定**之前** —— 否则根目录里躺着的 150 会被当成「已装但版本不符」，
  // 既触发一次重下，又白占 ~500MB 磁盘。清理完再判定，状态才干净。
  try {
    fpBrowser.migrateAwayLegacyEngine();
  } catch (e) {
    logger.warn(`旧内核残留清理失败（不影响使用）: ${e.message}`);
  }

  maybeStartBackgroundFingerprint();

  // 跨客户端汇总（role=hub 开接收服务，role=client 定时上报）
  startClusterWork();
}

/**
 * 启动/重启跨客户端汇总。
 *
 * 【为什么单独抽一个函数】设置页改了 role/端口/间隔之后要能**立即生效**，
 * 所以要能从 IPC 再调一次。重复调用必须是幂等的（先停后起）。
 *
 * 汇总机模式下要开 HTTP 监听 —— 如果用户没配密钥，**照样启动监听但会拒收所有上报**
 * （见 cluster-service.handleReport）。这样用户能在界面上看到「服务在跑但缺密钥」，
 * 比"端口都没开"更容易定位问题。
 */
async function startClusterWork() {
  const cfg = (globalConfig.get() || {}).cluster || {};
  const role = String(cfg.role || "off");

  // 注入发送器：两条路（复用 webhook / 企业内部应用机器人）在 cluster-send 里分派
  clusterService.configure({
    sendReport: (report) => clusterSend.sendReport(report),
  });

  if (role === "hub") {
    const r = await clusterHttp.start(cfg.listenPort || 3210);
    if (!r.ok) {
      logger.warn(`[汇总] 接收服务未能启动：${r.error}（可能是端口被占用，换个端口试试）`);
    }
  } else {
    // 从 hub 切成 client/off 时要把旧监听关掉，否则端口一直占着
    clusterHttp.stop();
  }

  const s = clusterService.start();
  if (s.role === "client" && !String(cfg.reportUrl || "").trim()) {
    logger.warn("[上报] 客户端模式已启用，但未填汇总机地址 —— 请在设置里补上");
  }
  return { ok: true, role: s.role, listenPort: role === "hub" ? clusterHttp.port() : 0 };
}

/**
 * 按需触发后台下载/闲时替换。
 *
 * 触发条件：
 *   1. 指纹功能开启
 *   2. 平台支持 + 未被镜像预装
 *   3. installedVersion !== PINNED_VERSION（新装或升级）
 *   4. 当前没有任何 fp 下载控制器（不与用户主动下载冲突）
 *   5. staging 里也还没有 pinned（避免装完一次又立刻重装）
 *
 * 启动成功后：开闲时 commit 轮询定时器；下载完成时主动尝试一次 commit。
 */
function maybeStartBackgroundFingerprint() {
  if (IS_SMOKE) return Promise.resolve();
  const cfg = globalConfig.get()?.browser?.fingerprint;
  if (!cfg || !cfg.enable) return Promise.resolve();
  if (!fpBrowser.isSupported || !fpBrowser.isSupported()) return Promise.resolve();
  if (fpBrowser.preinstalledDir && fpBrowser.preinstalledDir()) return Promise.resolve();
  // 手动安装占位或用户主动取消/卸载期间，禁止重入拉起后台下载
  if (fingerprintInstallBusy || fingerprintBgPausedByUser) return Promise.resolve();
  if (fingerprintInstallController || fingerprintStagedController) return Promise.resolve();
  // 已 pinned → 什么都不做
  try {
    if (fpBrowser.installedVersion && fpBrowser.installedVersion() === fpBrowser.PINNED_VERSION) return Promise.resolve();
  } catch {}
  // staging 里已经有 pinned → 直接走 commit，不重新下载
  try {
    if (fpBrowser.stagedVersion && fpBrowser.stagedVersion() === fpBrowser.PINNED_VERSION) {
      ensureFingerprintCommitTimer();
      tryCommitFingerprintStaged();
      return Promise.resolve();
    }
  } catch {}

  logger.info(`检测到指纹内核与钉死版本不一致（已装 ${fpBrowser.installedVersion?.() || "无"} / 钉死 ${fpBrowser.PINNED_VERSION}），后台开始静默下载…`);
  const stagedCtrl = new AbortController();
  fingerprintStagedController = stagedCtrl;
  const stagedPromise = fpBrowser
    .installStaged({
      mirror: globalConfig.get()?.browser?.fingerprint?.mirror,
      signal: stagedCtrl.signal,
      onProgress: (p) => {
        try { mainWindow?.webContents?.send("install-progress", p); } catch {}
      },
    })
    .then((r) => {
      if (!r.ok) {
        logger.warn(`后台指纹浏览器下载未完成: ok=${r.ok}, canceled=${r.canceled}, error=${r.error || ""}`);
        return;
      }
      logger.info(`后台指纹内核新版 ${r.version} 解压就绪，等待闲时切换`);
      // 下载完成 → 立刻尝试一次切换。
      // ⚠️ 只有**没切换成功**才建定时器兜底：以前无论成败都建，于是已经切完了
      // 定时器还在，每 30 秒刷一条「staging 没有新版本」的无用日志。
      if (!tryCommitFingerprintStaged()) ensureFingerprintCommitTimer();
    })
    .catch((e) => logger.error(`后台指纹浏览器下载失败: ${e && e.message ? e.message : e}`))
    .finally(() => {
      // 仅当全局指针仍指向本次实例时才清空，防止旧任务晚结束把新任务句柄清成孤儿
      if (fingerprintStagedController === stagedCtrl) {
        fingerprintStagedController = null;
      }
      if (fingerprintStagedPromise === stagedPromise) {
        fingerprintStagedPromise = null;
      }
      pushFingerprintStatus({ skipBgCheck: true });
    });
  fingerprintStagedPromise = stagedPromise;
  return stagedPromise;
}

/** 本地日期（YYYY-MM-DD）。不用 toISOString —— 那是 UTC，凌晨会算成前一天。 */
function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 打开 GUI 时按规则决定是否弹更新提示（0.14.5）。
 *
 * 三条规则（用户 2026-10-06 明确）：
 *   ① 静默下载已下完（有 readyFile）→ 下次打开 GUI 弹更新日志，可直接装；
 *   ② 没开静默下载 → 当天**第一次**打开 GUI 时查一次，有新版本就弹；
 *   ③ 用户点叉 → 当天不再弹（记 lastPromptDate），且记下 dismissedVersion，
 *      避免同一个版本天天来烦人。
 *
 * ⚠️ 弹窗只是**通知**，不自动下载、不自动安装（静默下载开关才管下载）。
 *
 * @param {boolean} [force] 忽略「当天已弹过」的检查（手动点「检查更新」时用）
 */
async function maybePromptUpdate(force) {
  if (IS_SMOKE) return;
  try {
    const cfg = globalConfig.get() || {};
    const up = cfg.update || {};
    const today = todayStr();

    // 版本号优先从文件名反解：readyVersion 只是文案用的，缺失时不能因此重下 100MB
    const readyVersion = String(up.readyVersion || appUpdate.versionFromSetupFile(up.readyFile) || "");

    // ⚠️ 必须先比版本（2026-10-07 修）：
    //   覆盖安装新版后，config 里的 readyFile 仍指向**旧版本**的安装包
    //   （实测：已装 0.14.9，readyFile 却还是 MS-Rewards-Auto-Setup-0.14.8.1.exe）。
    //   旧逻辑只判「文件存在且校验通过」⇒ 每次启动都弹「新版本 0.14.8.1 已就绪」，
    //   而当前已经是更新的版本 —— 用户看着比自己版本还低的提示，怀疑装错了。
    //
    //   待装包的版本 **≤ 当前版本** 就说明它已经过期（本次是被覆盖安装取代了），
    //   直接清标记、不弹窗，顺手把文件删掉。
    const cur = displayVersion();
    if (readyVersion && appUpdate.compareVersion(readyVersion, cur) <= 0) {
      const stale = up.readyFile;
      logger.info(`待装包版本 ${readyVersion} 不高于当前版本 ${cur}，判为过期，清标记并删除`);
      try {
        globalConfig.set({ update: { ...up, readyFile: "", readyVersion: "" } });
      } catch {}
      try {
        appUpdate.cleanupOldSetups(path.dirname(stale), "", 0);
      } catch {
        /* 删不掉也不影响，只是不再弹窗 */
      }
    } else if (up.readyFile) {
      // ① 静默下载已完成 → 待装包优先，直接提示安装
      //
      // ⚠️ 判定只看 `readyFile`，**不要**要求 readyVersion 同时非空（2026-10-07 修）：
      //   两个条件曾经是「与」，而 readyVersion 依赖渲染层传 version 进来，
      //   一旦漏传就恒为空 ⇒ 明明有 107MB 的安装包躺在 updates/ 里，
      //   每次启动都判「没下好」并重下一遍（用户实测 16:06/16:11/16:12 连下三次）。
      //   版本号只是弹窗文案用的，缺了可以从文件名反解，犯不着因此重下 100MB。
      if (up.readyFile) {
        const v = await appUpdate.verifyUpdateFile({
          path: up.readyFile,
          bytes: up.readyBytes,
          sha256: up.readySha256,
        });
        // 下完到点安装可能隔好几天，文件可能已被清理/损坏 —— 校验不过就当没有
        if (v.ok) {
          pushUpdatePrompt({ mode: "ready", version: readyVersion, file: up.readyFile });
          return;
        }
        logger.warn(`待装更新包已失效（${v.reason}），清除待装标记`);
        try {
          globalConfig.set({ update: { ...up, readyFile: "", readyVersion: "" } });
        } catch {}
      }
    }

    // ③ 当天已经弹过 → 不再弹（除非 force）
    if (!force && up.lastPromptDate === today) return;
    // 这个版本用户已经点叉忽略了 → 不再弹
    const r = await appUpdate.checkAppUpdate(displayVersion());
    if (!r || !r.ok || !r.updateAvailable) return;
    if (!force && up.dismissedVersion === r.latestVersion) return;

    pushUpdatePrompt({ mode: "available", version: r.latestVersion, notes: r.releaseNotes || "" });
  } catch (e) {
    // 检查更新失败不能影响启动：静默吞掉
    logger.warn(`更新提示检查失败: ${e && e.message ? e.message : e}`);
  }
}

/** 把更新提示推给渲染层 */
function pushUpdatePrompt(payload) {
  try {
    mainWindow?.webContents?.send("update-prompt", payload);
  } catch {
    /* 窗口已销毁时忽略 */
  }
}

/**
 * 单次尝试：把 staging 切换到活动安装。
 *
 * 满足条件（staged ready、fpContext=0、没在跑账户任务）就执行；否则只记一行日志。
 * 成功 → 顺手取消 commit 定时器；失败 → 让定时器继续兜底。
 *
 * @returns {boolean} 是否已切换/已清扫成功（调用方据此决定要不要再建定时器）
 */
function tryCommitFingerprintStaged() {
  if (typeof fpBrowser.commitStagedInstall !== "function") return false;
  // ⚠️ 用 taskRunning 而不是 running：登录/同步/下载不算忙，只有账户任务才算
  const r = fpBrowser.commitStagedInstall({ isIdle: !taskRunning });
  if (r && r.ok) {
    if (r.swapped) logger.info(`指纹内核已闲时切换为 ${fpBrowser.PINNED_VERSION}`);
    if (r.cleaned) logger.info(`staging 已清理（已是钉死版本）`);
    if (fingerprintCommitTimer) {
      clearInterval(fingerprintCommitTimer);
      fingerprintCommitTimer = null;
    }
    pushFingerprintStatus();
    return true;
  }
  if (r && r.reason) {
    // 静默 → 定时器下轮再来；只记 warn 一次免得刷屏
    if (!tryCommitFingerprintStaged._lastReason || tryCommitFingerprintStaged._lastReason !== r.reason) {
      logger.info(`指纹内核闲时切换未触发: ${r.reason}`);
      tryCommitFingerprintStaged._lastReason = r.reason;
    }
  }
  return false;
}

/**
 * 启动闲时 commit 轮询定时器（30 秒一次）。
 *
 * 已存在则不重复启动。下载完成时由 maybeStartBackgroundFingerprint 主动
 * 调一次 tryCommitFingerprintStaged → 立刻切换；切不上才轮到定时器每 30s 兜底。
 */
function ensureFingerprintCommitTimer() {
  if (fingerprintCommitTimer) return;
  fingerprintCommitTimer = setInterval(() => {
    tryCommitFingerprintStaged();
  }, 30 * 1000);
}

/**
 * 激活应用：建窗 + 显示（除非要求隐藏）+ 启动后台工作。
 * @param {boolean} startHidden 是否以隐藏方式启动（驻留托盘场景）
 */
function activateApp(startHidden) {
  ensureWindow(!startHidden);
  if (!startHidden) showWindow();
  startBackgroundWork();
}

/**
 * 刷新托盘右键菜单与悬停提示。
 *
 * 菜单按当前 `taskRunning` 每次重建（不再是静态模板）：状态行、开始/停止互斥、
 * tooltip 一起切换。只由 `createTray` 与 `setRunning` 调用 —— 任务开始/结束必经
 * setRunning，所以不需要右键事件补刷（各平台 right-click 与自动弹菜单时序不一致）。
 *
 * ⚠️ runIds 里必须先赋 taskRunning 再调 setRunning，否则这里读到旧值。
 */
function refreshTrayMenu() {
  if (!tray || (typeof tray.isDestroyed === "function" && tray.isDestroyed())) return;
  tray.setToolTip(trayToolTip(taskRunning));
  tray.setContextMenu(
    Menu.buildFromTemplate(
      buildTrayMenuTemplate({
        taskRunning,
        actions: {
          showWindow: () => activateApp(false),
          startTasks: () => trayStartTasks(),
          stopTasks: () => trayStopTasks(),
          quit: () => { forceQuit = true; app.quit(); },
        },
      })
    )
  );
}

/** 托盘/窗口图标路径候选：打包后取 resources 下经 extraResources 释放的 ico，
 *  开发时回落项目 build/icon.ico。返回第一个存在且非空的图标。 */
function loadAppIcon() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "icon.ico")]
    : [path.join(ROOT, "build", "icon.ico")];
  for (const p of candidates) {
    try {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) return img;
    } catch {
      /* 试下一个 */
    }
  }
  return undefined;
}

/** 创建系统托盘（带图标与菜单）。图标缺失时跳过，返回 null */
function createTray() {
  if (tray) return tray;
  const icon = loadAppIcon();
  if (!icon) {
    logger.warn("托盘图标缺失，跳过托盘创建");
    return null;
  }
  tray = new Tray(icon);
  // 菜单与提示按当前运行态生成（首次进入通常是空闲）
  refreshTrayMenu();
  // 左键点击：窗口可见则收起到托盘，否则唤出（与多数桌面软件一致）
  tray.on("click", () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      activateApp(false);
    }
  });
  return tray;
}

/* ---------------- IPC ---------------- */

/**
 * 保险库闸门。
 *
 * 已启用加密但未解锁时，任何「要动登录态」的操作都必须挡住：
 * 解不出 Cookie 就跑任务，只会被判定为未登录，甚至把空结果写回去冲掉会话。
 * @returns {{ok:false,error:string}|null} null 表示放行
 */
function vaultGuard() {
  if (!vault.isConfigured()) return null;
  if (vault.isUnlocked()) return null;
  return { ok: false, error: "保险库已锁定，请先解锁后再执行该操作" };
}

/**
 * 运行全部已启用账号：IPC `app:runAll` 与托盘「开始任务」共用同一入口，
 * 避免两处各写一遍闸门 / 去重 / 账号过滤逻辑导致漂移。
 * opts.force = true 时忽略「单次执行数量」限制，一轮把当天任务全部做完。
 */
async function startAllTasks(opts = {}) {
  const vg = vaultGuard();
  if (vg) return vg;
  if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
  const ids = accounts.list().filter((a) => a.enabled).map((a) => a.id);
  if (ids.length === 0) return { ok: false, error: "没有已启用的账户" };
  return runIds(ids, true, opts || {});
}

/** 停止当前任务：IPC `app:stop` 与托盘「停止任务」共用 */
function stopTasks() {
  if (!running) return { ok: false, error: "当前没有正在运行的任务" };
  if (!taskRunning && fingerprintInstallController) {
    logger.warn("收到停止指令，正在取消环境拟真浏览器下载...");
    try { fingerprintInstallController.abort(); } catch {}
    return { ok: true };
  }
  logger.warn("收到停止指令，正在中断当前任务...");
  cancel.abort();
  return { ok: true };
}

/** 托盘「开始任务」：不弹窗打断用户，失败只记日志（tooltip 会给运行反馈） */
function trayStartTasks() {
  Promise.resolve()
    .then(() => startAllTasks())
    .then((r) => {
      if (r && !r.ok) logger.warn(`托盘「开始任务」未启动：${r.error}`);
    })
    .catch((e) => logger.warn(`托盘「开始任务」异常：${e && e.message}`));
}

/** 托盘「停止任务」 */
function trayStopTasks() {
  const r = stopTasks();
  if (r && !r.ok) logger.warn(`托盘「停止任务」未执行：${r.error}`);
}

function registerIpc() {
  ipcMain.handle("accounts:list", () => {
    try {
      return accounts.describeAll();
    } catch (e) {
      logger.error(`读取账户列表失败: ${e.message}`);
      return [];
    }
  });

  ipcMain.handle("accounts:create", (_e, name) => {
    try {
      const meta = accounts.create(name);
      logger.info(`已创建账户「${meta.name}」`);
      return meta;
    } catch (e) {
      logger.error(`创建账户失败: ${e.message}`);
      return { error: e.message };
    }
  });
  ipcMain.handle("accounts:remove", (_e, id) => {
    logger.clearAccountHistory(id);
    accounts.remove(id);
    return true;
  });
  ipcMain.handle("account:clearData", (_e, id) => {
    if (running) return { ok: false, error: "任务运行中，暂时不能清除账号数据" };
    const acc = accounts.get(id);
    if (!acc) return { ok: false, error: "账户不存在" };
    try {
      logger.clearAccountHistory(id);
      accounts.clearData(id);
      logger.info(`账户「${acc.name}」的用户数据已清除`);
      pushAccounts();
      return { ok: true };
    } catch (e) {
      logger.error(`清除账户「${acc.name}」数据失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle("accounts:rename", (_e, id, name) => {
    accounts.rename(id, name);
    return true;
  });
  ipcMain.handle("accounts:setEnabled", (_e, id, enabled) => {
    accounts.setEnabled(id, enabled);
    return true;
  });

  ipcMain.handle("account:getConfig", (_e, id) => accounts.context(id).config.get());
  ipcMain.handle("account:setConfig", (_e, id, patch) => accounts.context(id).config.set(patch));
  ipcMain.handle("account:getOverrides", (_e, id) => accounts.context(id).config.getOverrides());
  ipcMain.handle("account:setUseGlobal", (_e, id, v) => {
    const acc = accounts.get(id);
    const r = accounts.context(id).config.setUseGlobal(v);
    logger.info(`账户「${acc ? acc.name : id}」已切换为${v ? "遵循全局设置" : "独立设置"}`);
    pushAccounts();
    return r;
  });

  // ---- 全局设置 ----
  ipcMain.handle("global:getConfig", () => globalConfig.get());
  ipcMain.handle("global:setConfig", (_e, patch) => {
    const r = globalConfig.set(patch);
    if (patch && patch.logging) logger.cleanupHistory(r.logging?.retentionDays || 7);
    // 全局值变了，遵循全局的账户其有效配置随之改变，立刻推一次让界面同步
    pushAccounts();
    // 集群配置改了要立即重启编排（角色/端口/间隔）——先停后起，幂等。
    // 不等它：用户改完端口以为生效，实际监听的还是旧端口（最难查的那类"没保存"）。
    if (patch && patch.cluster) {
      startClusterWork().catch((e) => logger.warn(`集群配置重启失败：${e.message}`));
    }
    return r;
  });

  // ---- 窗口标题栏（一言显示在此处时） ----
  // 用户把一言位置设为「标题栏」时，渲染进程把当前这句话报上来，我们把它
  // 拼进原生窗口标题（任务栏 / Alt+Tab 也看得到）。传空串 = 恢复原标题。
  // 注意：原生标题栏文字由系统绘制，过长会被系统截断，所以这里只做拼接、
  // 不做超长省略——截断规则交给 Windows，避免和窗口控件挤在一起。
  ipcMain.handle("window:setSubtitle", (_e, text) => {
    const base = `MS Rewards 自动任务 v${displayVersion()}`;
    const sub = typeof text === "string" ? text.trim() : "";
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(sub ? `${base} · ${sub}` : base);
    }
    return true;
  });

  // ---- 仪表盘聚合 ----
  ipcMain.handle("app:overview", () => {
    try {
      return accounts.overview();
    } catch (e) {
      logger.error(`读取概览数据失败: ${e.message}`);
      return { accounts: [], stats: {} };
    }
  });

  /**
   * 微软 Rewards 桌面应用探测（勾选「桌面应用专属任务」前先问一次）。
   *
   * 只读探测：不启动、不重启应用，UI 可以随手调用。
   * 探测本身要跑 PowerShell 查 Appx 包，约 1~2 秒，所以只在用户操作时触发，不做轮询。
   */
  /**
   * 功能发布闸门状态（2026-11-04 引入；桌面任务 2026-11-18 已解除）。
   *
   * 闸门关闭时界面据此把入口置灰并标「测试中 · 延迟上线」。
   * ⚠️ 渲染层不许自己写死这个常量 —— 主进程才是真源，
   *    否则「界面灰了但主进程照跑」这种不一致永远查不出来。
   */
  ipcMain.handle("app:featureGates", () => {
    const g = require("./feature-gates");
    const d = g.desktopAppGate();
    return {
      desktopApp: { allowed: d.allowed, note: d.note },
    };
  });

  ipcMain.handle("desktop:detect", async () => {
    // 发布闸门（紧急回滚时）：探测也一并不做 ——
    // 否则界面明明灰着，却在背后跑一次 PowerShell，纯属浪费且容易误导排查。
    const gate = require("./feature-gates").desktopAppGate();
    if (!gate.allowed) {
      return { installed: false, running: false, portReady: false, delayed: true, note: gate.note };
    }
    try {
      const info = await desktopApp.detect();
      return {
        installed: !!info.installed,
        running: !!info.running,
        portReady: !!info.portReady,
      };
    } catch (e) {
      // 探测失败按「未安装」处理：让用户看到引导弹窗，比静默开一个跑不起来的开关好
      return { installed: false, running: false, portReady: false, error: String((e && e.message) || e) };
    }
  });

  /**
   * 打开 Microsoft Store 的安装页。
   *
   * ⚠️ URL 写死在主进程、渲染层不传参 —— 否则这个 IPC 就成了「用系统浏览器打开任意网址」的跳板。
   */
  const DESKTOP_APP_STORE_URL = "https://apps.microsoft.com/detail/9mw3cmw8jksd?hl=zh-CN&gl=CN";
  ipcMain.handle("desktop:openStore", async () => {
    try {
      await shell.openExternal(DESKTOP_APP_STORE_URL);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // 日历与签到勋章：某账户某月的每日状态、连续签到天数、勋章获得次数
  ipcMain.handle("history:get", (_e, id, year, month) => {
    try {
      return accounts.context(id).history.snapshot(year, month);
    } catch (e) {
      logger.error(`读取账户历史失败: ${e.message}`);
      // 返回空壳而不是抛错：日历区块照常渲染，只是没有格子数据
      return {
        month: { year: year || 0, month: month || 0, days: [], perfect: false, doneDays: 0 },
        streak: 0,
        badges: {},
        stats: null,
        years: [],
        today: "",
      };
    }
  });


  ipcMain.handle("account:login", async (_e, id) => {
    const vg = vaultGuard();
    if (vg) return vg;
    if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
    const acc = accounts.get(id);
    if (!acc) return { ok: false, error: "账户不存在" };
    setRunning(true);
    // 授权登录的日志同样归属到该账号（详情页「运行日志」可见）
    logger.setContext(id, acc.name);
    // 登录是独立入口（不走 runIds 的批处理），进入前必须清一次中止标志：
    // 上一轮任务/刷新被「停止」后 globalAborted 与 activeScope 会残留，
    // 不清的话 loginInteractive 首次循环检查就误判成「登录已被手动停止」，
    // 用户只点过一次停止，之后每次点授权登录都会被秒断（2026-10-04 用户反馈）。
    cancel.reset();
    logger.info(`开始为「${acc.name}」授权登录（弹出独立干净浏览器）...`);
    try {
      const { code, loggedIn } = await browser.loginInteractive(accounts.context(id));
      if (code) {
        const token = await auth.exchangeCode(accounts.context(id), code);
        return {
          ok: !!token,
          loggedIn,
          message: token
            ? loggedIn
              ? "授权成功，登录状态已同步"
              : "授权成功，但未捕获到 bing 认证 Cookie，可点「⟳ 刷新状态」重试"
            : "授权码换取 token 失败",
        };
      }
      return { ok: false, loggedIn, message: "未捕获授权码" };
    } catch (e) {
      // 中止必须与真实错误分开：混在一起会被当成「登录失败」，
      // 用户看到的是莫名其妙的中止提示而不是自己刚点的停止。
      if (e && e.isAbort) {
        logger.warn("登录已被手动停止");
        return { ok: false, aborted: true, error: "登录已被手动停止" };
      }
      logger.error(`登录失败: ${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      logger.clearContext();
      setRunning(false);
      // 复位中止标志，否则下一次登录/刷新一进去就会被 throwIfAborted 打断。
      cancel.reset();
    }
  });

  // 手动刷新登录状态（重新读取浏览器 Cookie）
  ipcMain.handle("account:sync", async (_e, id) => {
    const vg = vaultGuard();
    if (vg) return vg;
    if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
    const acc = accounts.get(id);
    if (!acc) return { ok: false, error: "账户不存在" };
    setRunning(true);
    setAccountStatus(id, "running");
    // 同 account:login：刷新也是独立入口，进入前清掉上一轮残留的中止标志，
    // 否则用户停止过一次后，之后每次点刷新都会被判成「已被手动停止」。
    cancel.reset();
    // 设置账号日志上下文：刷新过程的日志归属到该账号，
    // 详情页「运行日志」才会显示（环形缓冲 + account-log 实时推送）
    logger.setContext(id, acc.name);
    logger.info(`正在刷新「${acc.name}」的登录状态...`);
    try {
      const ctx = accounts.context(id);
      const r = await browser.syncCookies(ctx);
      // 登录态正常时顺便拉取一次积分余额与今日合计，刷新卡片数据
      if (r.loggedIn) {
        try {
          // 跨天先清零昨日累计，避免旧数据混入今日合计
          if (ctx.state.resetIfNewDay()) {
            logger.info("检测到新的一天，已重置每日积分累计");
          }
          const info = await rewards.getRewardsInfo(ctx);
          if (info && info.ok) {
            const st = ctx.state.get();
            if (Number.isFinite(info.balance) && info.balance >= 0) st.lastBalance = info.balance;
            if (Number.isFinite(info.todayTotal)) {
              st.todayPointsServer = info.todayTotal;
              st.todayPoints = info.todayTotal;
            }
            // 搜索进度：无条件写入（国区 m.max 为 0，用 >0 判断会导致永不更新）
            if (info.pc) st.pc = { progress: info.pc.progress, max: info.pc.max };
            if (info.m) st.m = { progress: info.m.progress, max: info.m.max };
            // describe() 只在 lastRunDate === 今天 时才采信服务器值，
            // 这里同步成功即视为今日已有数据，否则刚拉到的值会被忽略
            st.lastRunDate = ctx.state.getDateNum();
            ctx.state.save();
            logger.success(
              `积分已刷新：总积分 ${info.balance}，今日已得 ${info.todayTotal}，PC搜索 ${info.pc ? info.pc.progress : "-"}/${info.pc ? info.pc.max : "-"}`
            );
          } else {
            logger.warn("积分信息获取失败，卡片数据未更新");
          }

          // 顺便刷新阅读进度（需要 access token，失败不影响主流程）
          try {
            const token = await auth.ensureAccessToken(ctx, false);
            if (token) {
              const rp = await rewards.getReadPro(ctx, token);
              if (rp && rp.ok) {
                const st2 = ctx.state.get();
                st2.readPoint = rp.progress;
                st2.readArticles = { done: rp.articlesDone, total: rp.articlesTotal };
                ctx.state.save();
                logger.success(`阅读进度已刷新：${rp.articlesDone}/${rp.articlesTotal} 篇（${rp.progress}/${rp.max} 分）`);
              }
            }
          } catch (e) {
            logger.warn(`刷新阅读进度失败: ${e.message}`);
          }
        } catch (e) {
          logger.warn(`刷新积分余额失败: ${e.message}`);
        }
      }
      setAccountStatus(id, r.loggedIn ? "idle" : "warning", r.loggedIn ? "" : "未检测到登录态");
      return {
        ok: true,
        loggedIn: r.loggedIn,
        message: r.loggedIn ? "登录状态已同步：已登录" : "未检测到登录态，请点「授权登录」重新登录",
      };
    } catch (e) {
      // 中止与真实错误分开：用户点停止后看到的是「刷新状态失败: 任务已被手动停止」，
      // 但这不该把账号状态标成 error（那是故障态，用户会以为登录坏了）。
      if (e && e.isAbort) {
        logger.warn("刷新状态已被手动停止");
        return { ok: false, aborted: true, error: "刷新已被手动停止" };
      }
      logger.error(`刷新状态失败: ${e.message}`);
      setAccountStatus(id, "error", e.message || "刷新状态失败");
      return { ok: false, error: e.message };
    } finally {
      const s = runStatus.get(String(id));
      if (s && s.status === "running") setAccountStatus(id, "idle");
      logger.clearContext();
      setRunning(false);
      cancel.reset();
    }
  });

  // 运行单个账号（走统一的串行/状态编排，单账号无账号间等待）
  // opts.force = true 时忽略「单次执行数量」限制，一轮把当天任务全部做完
  ipcMain.handle("account:run", async (_e, id, opts) => {
    const vg = vaultGuard();
    if (vg) return vg;
    if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
    const acc = accounts.get(id);
    if (!acc) return { ok: false, error: "账户不存在" };
    const r = await runIds([id], true, opts || {});
    const single = (r.results || [])[0];
    if (r.ok && single) return { ok: single.ok !== false, result: single, aborted: single.reason === "已手动停止" || single.reason === "此账号任务已被手动停止" };
    return r;
  });

  // 运行全部已启用账号（串行 + 随机 20–60 秒）；托盘「开始任务」共用 startAllTasks
  // opts.force = true 时忽略「单次执行数量」限制，一轮把当天任务全部做完
  ipcMain.handle("app:runAll", async (_e, opts) => startAllTasks(opts));

  // 运行选中的账号（复选框批量；串行 + 随机 20–60 秒）
  ipcMain.handle("app:runSelected", async (_e, ids) => {
    const vg = vaultGuard();
    if (vg) return vg;
    if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
    if (!Array.isArray(ids) || ids.length === 0) return { ok: false, error: "请先勾选要运行的账户" };
    return runIds(ids, true);
  });

  // 停止当前任务（全部）；托盘「停止任务」共用 stopTasks
  ipcMain.handle("app:stop", () => stopTasks());

  // 只停止单个账号：正在执行则中断该账号作用域；仍在排队则标记轮到时跳过
  ipcMain.handle("account:stop", (_e, id) => {
    const key = String(id);
    const acc = accounts.get(key);
    if (!acc) return { ok: false, error: "账户不存在" };
    const st = runStatus.get(key);
    if (!st) return { ok: false, error: "该账号当前没有在执行的任务" };
    if (st.status === "running") {
      cancel.abortScope(key);
      logger.warn(`正在停止账户「${acc.name}」的任务…`);
    } else if (st.status === "waiting") {
      batchSkip.add(key);
      setAccountStatus(key, "idle");
      logger.info(`账户「${acc.name}」已从排队中移除。`);
    } else {
      return { ok: false, error: "该账号当前没有在执行的任务" };
    }
    return { ok: true };
  });

  ipcMain.handle("app:isRunning", () => running);

  // 每账号运行态（渲染端打开界面时拉一次做初始化）
  ipcMain.handle("app:getRunStatus", () => {
    const out = {};
    for (const [id, s] of runStatus.entries()) out[id] = s;
    return out;
  });

  // 取某账号的最近日志（详情页只显示该账号）
  ipcMain.handle("app:getAccountLogs", (_e, id) => {
    try {
      return logger.getAccountLogs(id);
    } catch {
      return [];
    }
  });

  ipcMain.handle("app:getAccountLogDays", (_e, id) => {
    try {
      const retentionDays = globalConfig.get()?.logging?.retentionDays || 7;
      return logger.listAccountLogDays(id, retentionDays);
    } catch {
      return [];
    }
  });

  ipcMain.handle("app:getAccountLogHistory", (_e, id, day) => {
    try {
      const retentionDays = globalConfig.get()?.logging?.retentionDays || 7;
      return logger.getAccountHistory(id, day, retentionDays);
    } catch {
      return [];
    }
  });

  /**
   * 「报告问题」：列出所有存在日志的日期。
   * 自定义日期选择器据此把没有日志的日期置灰（用户指定行为）。
   */
  ipcMain.handle("app:getLogAvailableDays", () => {
    try {
      return logExport.availableDays(path.dirname(logger.getLogFile()));
    } catch (e) {
      logger.warn(`读取可用日志日期失败: ${e.message}`);
      return [];
    }
  });

  /**
   * 「报告问题」：按时间段导出日志到 zip。
   *
   * 流程：先在内存里生成 zip → 算出 SHA256（文件名要带哈希）→ 弹原生保存对话框
   * 让用户选位置 → 写盘。顺序不能反：先弹框再算就不知道默认文件名该写什么。
   *
   * ⚠️ 参数在主进程再校验一次，别信渲染层传进来的任意字符串（preset 白名单、
   *    from/to 正则收口），避免拼出奇怪的时间范围把整个 app.log 全导出去。
   */
  ipcMain.handle("app:exportLogs", async (_e, opts) => {
    try {
      const o = opts && typeof opts === "object" ? opts : {};
      const preset = logExport.RANGE_PRESETS.includes(o.preset) ? o.preset : "today";
      const cleanDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
      const safeOpts = {
        preset,
        from: cleanDay(o.from),
        to: cleanDay(o.to),
        redact: o.redact === true, // 默认不脱敏（用户指定）
      };
      const nowMs = Date.now();
      const built = logExport.buildLogZip({
        logDir: path.dirname(logger.getLogFile()),
        version: require("../package.json").version,
        opts: safeOpts,
        nowMs,
      });
      const fileName = logExport.exportFileName(built.sha256, nowMs);
      const r0 = await dialog.showSaveDialog(mainWindow, {
        title: "导出日志（报告问题）",
        defaultPath: path.join(app.getPath("downloads") || app.getPath("home"), fileName),
        filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }, { name: "所有文件", extensions: ["*"] }],
      });
      if (r0.canceled || !r0.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(r0.filePath, built.buffer);
      logger.info(`日志已导出：${r0.filePath}（${built.bytes} 字节，${built.lines} 行，脱敏=${safeOpts.redact}）`);
      return {
        ok: true,
        path: r0.filePath,
        bytes: built.bytes,
        sha256: built.sha256,
        files: built.files,
        lines: built.lines,
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
    }
  });

  /**
   * 账户详情页「立即检查并领取」：手动触发，不受开关/节流/阈值/时间戳影响。
   * 与 account:run 分开：那个会跑全部任务，这里只做领取这一件事，几秒就能给结果。
   */
  ipcMain.handle("account:claimNow", async (_e, id) => {
    const vg = vaultGuard();
    if (vg) return { ok: false, gained: 0, message: vg.error || "保险库未解锁", error: vg.error };
    if (running || taskRunning || manualOpBusy || fingerprintInstallBusy) {
      return { ok: false, gained: 0, message: "已有任务或手动操作正在运行，请稍候", error: "已有任务或手动操作正在运行" };
    }
    const acc = accounts.get(id);
    if (!acc) return { ok: false, gained: 0, message: "账户不存在", error: "账户不存在" };
    manualOpBusy++;
    try {
      return await tasks.taskClaimNow(accounts.context(id));
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160);
      logger.warn(`手动领取失败: ${msg}`);
      return { ok: false, gained: 0, message: `领取失败：${msg}`, error: msg };
    } finally {
      manualOpBusy--;
    }
  });

  // 手动执行桌面任务（2026-11-19 用户定「仅限手动」模式）：每账号每天 1 次。
  // 走 runner.runDesktopManual（内部 forceDesktop 直调 + 按账号按天账本），
  // 结果直接透传给账户详情按钮弹 toast。
  ipcMain.handle("account:desktopRunManual", async (_e, id) => {
    const vg = vaultGuard();
    if (vg) return { ok: false, ran: false, message: vg.error || "保险库未解锁", error: vg.error };
    if (running || taskRunning || manualOpBusy || fingerprintInstallBusy) {
      return { ok: false, ran: false, message: "已有任务或手动操作正在运行，请稍候", error: "已有任务或手动操作正在运行" };
    }
    const acc = accounts.get(id);
    if (!acc) return { ok: false, ran: false, message: "账户不存在", error: "账户不存在" };
    manualOpBusy++;
    try {
      // 手动按钮同样是独立入口：绑定账号上下文，执行期日志才进详情页运行日志
      return await logger.withContext(id, acc.name, () => runner.runDesktopManual(accounts.context(id)));
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 160);
      logger.warn(`手动执行桌面任务失败: ${msg}`);
      return { ok: false, ran: false, message: `执行失败：${msg}`, error: msg };
    } finally {
      manualOpBusy--;
    }
  });

  ipcMain.handle("app:getLogs", () => {
    try {
      const file = logger.getLogFile();
      const content = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
      return content.split("\n").filter(Boolean).slice(-500).map((line) => logger.sanitizeText(line));
    } catch {
      return [];
    }
  });

  ipcMain.handle("app:chromiumStatus", () => ({
    ready: browser.isChromiumReady(),
    executable: browser.chromiumExecutablePath(),
  }));

  // ---- 环境拟真浏览器（可选增强，见 src/fingerprint-browser.js）----
  ipcMain.handle("app:fingerprintStatus", () => fpBrowser.status());
  ipcMain.handle("app:installFingerprint", async (_e, opts) => {
    if (fingerprintInstallBusy) return { ok: false, error: "环境拟真浏览器正在安装中" };
    if (manualOpBusy) return { ok: false, error: "手动任务正在运行，请稍候再安装" };
    fingerprintInstallBusy = true;
    try {
      return await runInstallFingerprintImpl(opts);
    } finally {
      fingerprintInstallBusy = false;
    }
  });
  async function runInstallFingerprintImpl(opts) {
    // 用户主动发起下载：解除此前取消/卸载导致的后台暂停标记
    fingerprintBgPausedByUser = false;
    // ⚠️ 手动优先于后台：后台静默下载必须**先中止并等其退出**再往下走。
    //
    // 2027-01-02 实修：此前中止置空后直接调 pushFingerprintStatus()，
    // 同步重入 maybeStartBackgroundFingerprint() 在手动 controller 尚未创建时
    // 又拉起了第 2 个后台下载，导致两个 aria2-next 同时拉 210.8MB。
    if (fingerprintStagedController) {
      logger.info("用户手动下载环境拟真浏览器：先中止后台静默下载（避免共用分片互相踩踏）");
      const prevStagedPromise = fingerprintStagedPromise;
      try {
        fingerprintStagedController.abort();
      } catch {}
      fingerprintStagedController = null;
      pushFingerprintStatus({ skipBgCheck: true });
      if (prevStagedPromise) {
        await Promise.race([
          prevStagedPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      }
    }
    // 手动触发时若正在跑账户任务 → 按用户要求「终止任务后立即安装」。
    // 只终止**任务**（taskRunning），登录/同步这类不必打断。
    if (taskRunning) {
      logger.warn("手动安装环境拟真浏览器：先终止正在执行的账户任务");
      cancel.abort();
      // 轮询确认账户任务真正退出（最长 5 秒），避免固定 800ms 未退出就替换内核触发 EBUSY
      const waitDeadline = Date.now() + 5000;
      while (taskRunning && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (taskRunning) {
        logger.warn("账户任务在 5 秒内未完全退出，中止本次内核安装以免占用冲突");
        return { ok: false, error: "正在等待账户任务退出，请稍后再试" };
      }
    }
    if (fingerprintInstallController) return { ok: false, error: "环境拟真浏览器正在下载，请稍候" };
    fingerprintInstallController = new AbortController();
    setRunning(true);
    try {
      const result = await fpBrowser.install({
        force: !!(opts && opts.force),
        // 镜像源由全局配置决定（设置页可改），IPC 层不单独传，避免两处口径不一致
        mirror: globalConfig.get()?.browser?.fingerprint?.mirror,
        signal: fingerprintInstallController.signal,
        onProgress: (p) => {
          try {
            mainWindow?.webContents?.send("install-progress", p);
          } catch {}
        },
      });
      pushFingerprintStatus();
      return result;
    } catch (e) {
      const canceled = !!(e && e.canceled);
      if (!canceled) logger.error(`环境拟真浏览器安装失败: ${e.message}`);
      return { ok: false, canceled, error: canceled ? "下载已取消" : e.message };
    } finally {
      fingerprintInstallController = null;
      // ⚠️ 状态推送必须放在 controller 置空**之后**：pushFingerprintStatus 会把
      // `downloading: !!fingerprintInstallController` 带给界面，提前推等于告诉
      // 界面「还在下载」，而实际上这一次已经结束 —— 界面会把按钮卡在「取消下载」
      // 直到下一次周期推送（最长 10 秒）才恢复。
      pushFingerprintStatus();
      setRunning(false);
    }
  }

  ipcMain.handle("app:cancelFingerprintInstall", () => {
    if (!fingerprintInstallController && !fingerprintStagedController) {
      return { ok: false, error: "当前没有正在下载的环境拟真浏览器" };
    }
    fingerprintBgPausedByUser = true;
    try { if (fingerprintInstallController) fingerprintInstallController.abort(); } catch {}
    try { if (fingerprintStagedController) fingerprintStagedController.abort(); } catch {}
    return { ok: true };
  });

  // 卸载内核。payload.engine 可指定卸哪个（兼容历史参数）。
  // 不传则卸当前内核 —— 保持旧调用点（设置页「删除」按钮）行为不变。
  ipcMain.handle("app:uninstallFingerprint", (_e, payload) => {
    fingerprintBgPausedByUser = true;
    try { if (fingerprintStagedController) fingerprintStagedController.abort(); } catch {}
    const r = fpBrowser.uninstall({
      engine: (payload && payload.engine) || undefined,
    });
    pushFingerprintStatus({ skipBgCheck: true });
    return r;
  });

  // 切换内核（2026-10-06）。落盘配置 + 在「只保留单个内核」模式下卸载旧的。
  //
  // ⚠️ 顺序很重要：先 setEngine 让 fpBrowser 内部状态跟着变，再 set() 落盘。
  // 反过来的话，若 set() 抛错（比如磁盘只读）fpBrowser 已经切了而配置没跟上，
  // 两者不一致且再也没人纠正。
  ipcMain.handle("app:setFingerprintEngine", async (_e, key) => {
    const next = fpBrowser.normalizeEngine(key);
    const e = fpBrowser.ENGINES[next];
    if (!e.available) {
      return {
        ok: false,
        error: `${e.label} 当前不可选：${e.unavailableReason || "上游存在问题"}`,
      };
    }
    // 镜像内置（Docker）：预装内核不可切换也不可删
    if (fpBrowser.preinstalledDir()) {
      return { ok: false, error: "容器内由镜像内置预装，无法切换内核（如需更替请重建镜像）" };
    }
    const cfg = globalConfig.get() || {};
    const fpCfg = (cfg.browser && cfg.browser.fingerprint) || {};
    // singleEngineOnly 默认 true（`!== false`：旧配置没这字段时也算开）
    const singleOnly = fpCfg.singleEngineOnly !== false;
    const r = fpBrowser.switchEngine(next, { singleOnly });
    if (!r.ok) {
      // 切换本身没成功（Docker 等）→ 不落盘，保持配置与实际一致
      return { ok: false, error: r.reason || "切换失败" };
    }
    globalConfig.set({
      browser: {
        ...(cfg.browser || {}),
        fingerprint: { ...fpCfg, engine: next },
      },
    });
    // 目标内核可能还没装（用户从没用过）→ 立刻开下，用户不用再点一次
    if (!fpBrowser.installedVersionFor(next)) {
      logger.info(`已切换到 ${e.label}，开始下载该内核`);
      // 后台静默下载（走 staging，闲时切换）—— 不阻塞 IPC 返回
      maybeStartBackgroundFingerprint().catch((e2) =>
        logger.warn(`切换后自动下载 ${e.label} 失败: ${e2.message}`)
      );
    } else {
      logger.info(`已切换到 ${e.label}`);
    }
    pushFingerprintStatus();
    return { ok: true, engine: next, removed: r.removed || [] };
  });

  // 「检查更新」只查询不下载（0.9.4.18 修：此前按钮直连 install(force) 会重下 181MB）
  ipcMain.handle("app:checkFingerprintUpdate", () => fpBrowser.checkUpdate());

  // 应用本身更新检查：查询 GitHub Releases 最新正式版（自动走 gh-proxy 加速），只查不下载。
  ipcMain.handle("app:checkAppUpdate", async () => {
    const r = await appUpdate.checkAppUpdate(displayVersion());
    // 供应链（2026-10-11）：验签通过的结果存进主进程缓存，供下载环节取用。
    // 界面拿到的只是展示用的 sha256/签名状态，**下载时不采信界面传的哈希**。
    rememberSignedHash(r);
    return r;
  });

  // 运行时版本号（与窗口标题同源，读 package.json）。
  // 渲染层 version.ts 是编译期常量，改了不重新 build:web 就会与标题栏分叉。
  ipcMain.handle("app:getRuntimeVersion", () => ({
    version: displayVersion(),
    base: String(require("../package.json").version),
    buildNumber: String(require("../package.json").buildNumber ?? ""),
    electron: process.versions.electron,
    // ⚠️ 渲染层**拿不到 process**（nodeIntegration 关闭，process 未注入），
    //   所以「运行平台」以前在设置页恒为「未知」（2026-10-07 用户实测）。
    //   平台必须由主进程下发 —— 与版本号同一个道理，都是运行时真值。
    platform: process.platform,
  }));

  // 取**指定版本**的更新日志（设置页「当前版本更新日志」按钮）
  ipcMain.handle("app:releaseNotes", (_e, version) =>
    appUpdate.fetchReleaseNotes(String(version || displayVersion()))
  );

  // 用户关掉更新提示：记「当天已弹」+「这个版本已忽略」，当天不再来烦
  ipcMain.handle("app:dismissUpdatePrompt", (_e, version) => {
    const cfg = globalConfig.get() || {};
    const up = cfg.update || {};
    globalConfig.set({
      update: {
        ...up,
        lastPromptDate: todayStr(),
        dismissedVersion: String(version || up.dismissedVersion || ""),
      },
    });
    return { ok: true };
  });

  // 手动点「检查更新」：忽略「当天已弹过」，强制查一次
  ipcMain.handle("app:checkUpdateNow", async () => {
    await maybePromptUpdate(true);
    return appUpdate.checkAppUpdate(displayVersion());
  });

  // —— 安全审计（2026-10-11 安全中心第二层）——
  // 界面「安全中心」面板用这四个通道。纯 Node 实现，两端共用同一个模块。
  ipcMain.handle("security:auditRecent", (_e, limit) => {
    try {
      const audit = require("./security-audit");
      const list = audit.readRecent(Number(limit) || 200);
      return { ok: true, entries: list };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  ipcMain.handle("security:auditClear", () => {
    try {
      require("./security-audit").clear();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  ipcMain.handle("security:policy", () => {
    try {
      return { ok: true, policy: require("./security-policy").get() };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  ipcMain.handle("security:setPolicy", (_e, next) => {
    try {
      return { ok: true, policy: require("./security-policy").set(next) };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // ---- 跨客户端汇总（2026-10-11）----
  // 界面「跨客户端汇总」面板用这几个通道：看状态、手动生成报告、
  // 客户端手动上报一次、测试发送通道、改完配置立即重启编排。
  ipcMain.handle("cluster:getState", () => {
    try {
      const st = clusterService.getState();
      return {
        ok: true,
        state: st,
        http: { running: clusterHttp.isRunning(), port: clusterHttp.port() },
        identity: clusterHub.getIdentity(),
        config: (globalConfig.get() || {}).cluster || {},
      };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 手动生成并发一份汇总报告（汇总机；仪表盘「立即生成报告」按钮）
  ipcMain.handle("cluster:reportNow", async () => {
    try {
      return await clusterService.reportNow({ manual: true });
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 客户端手动上报一次（不等下个周期，改完配置立刻验通不通）
  ipcMain.handle("cluster:pushNow", async () => {
    try {
      return await clusterService.pushNow();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 测发送通道：notice 路真发一条测试消息，app 路只验 token/会话 ID（不打扰群）
  ipcMain.handle("cluster:test", async () => {
    try {
      return await clusterSend.testSend();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 配置改完立即生效（先停后起，幂等）：改端口/角色/间隔都要走这条
  ipcMain.handle("cluster:restart", async () => {
    try {
      return await startClusterWork();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 清空汇总表（换环境 / 排查脏数据时用）
  ipcMain.handle("cluster:clear", () => {
    try {
      clusterHub.clearAll();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // ---- 应用更新：内置下载（不跳浏览器）----
  // 下载安装包到系统「下载」目录，进度经 update-download-progress 推给渲染端。
  // 弹窗关闭不会停止下载；getUpdateDownloadState 让重开/重试接管同一会话。
  ipcMain.handle("app:getUpdateDownloadState", () => ({
    ok: true,
    ...updateDownloadSnapshot,
    active: !!updateDownloadController,
  }));
  ipcMain.handle("app:downloadUpdate", async (_e, payload) => {
    const { url, assetName } = payload || {};
    if (!url) return { ok: false, error: "缺少下载地址" };
    if (updateDownloadController) {
      return { ok: false, inProgress: true, progress: updateDownloadSnapshot.progress, error: "已有更新正在下载，请稍候" };
    }

    // 落盘目录：优先**软件安装目录下的 updates/**，写不进去（需提权）则回落 AppData。
    // 用户要求默认放软件根目录，并确认「要提权就放 appdata」（2026-10-06）。
    const { dir: updateDir, fallback } = appUpdate.resolveUpdateDir(app.getPath("userData"));
    const safeName = String(assetName || "MS-Rewards-Auto-Setup.exe")
      .replace(/[\\/:*?"<>|]/g, "_");
    const destFile = path.join(updateDir || app.getPath("downloads"), safeName);

    // 供应链（2026-10-11）：**没有通过验签的哈希就不给下**。
    // 这个哈希来自主进程自己验签后的缓存（见 rememberSignedHash），
    // 不接受界面传值 —— 否则「控制界面」= 「控制装什么」，签名就白做了。
    const trustedSha = takeSignedHash(assetName);
    if (!trustedSha) {
      const msg = "这个更新包没有通过签名校验，已拒绝下载。请先「检查更新」再下载。";
      logger.warn(`${msg}（asset=${safeName}）`);
      try {
        require("./security-audit").denied("downloadUpdate", assetName, msg, "ipc:app:downloadUpdate");
      } catch {}
      return { ok: false, error: msg };
    }
    if (fallback) {
      logger.info(`更新包目录回落到用户数据目录（安装目录不可写）: ${updateDir}`);
    }

    updateDownloadController = new AbortController();
    updateDownloadSnapshot = updateDownloadState.reduceUpdateDownloadState(updateDownloadSnapshot, { type: "start" });
    try {
      // 下载引擎来自全局设置；缺省就是 aria2-next + 8 连接（用户 2026-12-02 定）。
      // trustedSha 只作为传输层 checksum 交给 aria2，来源可信仍由上面的验签负责。
      const dlCfg = (globalConfig.get() || {}).downloader || {};
      const r = await appUpdate.downloadUpdate({
        url,
        destFile,
        engine: dlCfg.engine || "aria2",
        connections: Number(dlCfg.aria2Connections) || 8,
        expectedSha256: trustedSha,
        preferredMirror: globalConfig.get()?.browser?.fingerprint?.mirror,
        signal: updateDownloadController.signal,
        onProgress: (p) => {
          updateDownloadSnapshot = updateDownloadState.reduceUpdateDownloadState(updateDownloadSnapshot, { type: "progress", progress: p });
          try {
            mainWindow?.webContents?.send("update-download-progress", p);
          } catch {
            /* 窗口已销毁时忽略 */
          }
        },
      });
      updateDownloadSnapshot = updateDownloadState.reduceUpdateDownloadState(updateDownloadSnapshot, { type: "finish", result: r });
      if (r.ok) {
        logger.info(`更新安装包已下载：${destFile}（${r.bytes} 字节）`);
        // 记录待装包信息（路径 + 版本 + 大小 + 哈希），供「点安装」时复核。
        // ⚠️ version 从调用参数取：downloadUpdate 只负责搬字节，不知道版本号。
        // ⚠️ readySha256 用**验签得到可信的那个**，不是本次下载重算的值。
        //    重算值只能证明「没下坏」，证明不了「来源可信」；
        //    两者相等说明传输无损，不相等说明中途被换过 —— 后者直接废掉这个包。
        if (r.sha256 && r.sha256 !== trustedSha) {
          const msg = `下载内容与签名承诺的哈希不一致（期望 ${trustedSha.slice(0, 12)}…，实得 ${r.sha256.slice(0, 12)}…），已作废`;
          logger.error(msg);
          try {
            require("./security-audit").denied("downloadUpdate.verify", destFile, msg, "download");
          } catch {}
          try {
            fs.rmSync(destFile, { force: true });
          } catch {}
          const failed = { ok: false, error: msg };
          updateDownloadSnapshot = updateDownloadState.reduceUpdateDownloadState(updateDownloadSnapshot, { type: "finish", result: failed });
          return failed;
        }
        try {
          const cfg = globalConfig.get() || {};
          const prev = cfg.update || {};
          const readyVersion = String((payload && payload.version) || prev.readyVersion || "");
          globalConfig.set({
            update: {
              ...prev,
              readyFile: r.path || destFile,
              readyVersion,
              readyBytes: r.bytes || 0,
              readySha256: trustedSha || r.sha256 || "",
            },
          });
        } catch (e) {
          logger.warn(`记录待装更新包信息失败: ${e.message}`);
        }
        // 顺手清理旧安装包，只留刚下的这个
        try {
          const { removed } = appUpdate.cleanupOldSetups(updateDir, r.path || destFile, 1);
          if (removed.length) logger.info(`已清理旧安装包 ${removed.length} 个`);
        } catch {}
      }
      return r;
    } catch (e) {
      const failed = { ok: false, error: String((e && e.message) || e).slice(0, 240) };
      updateDownloadSnapshot = updateDownloadState.reduceUpdateDownloadState(updateDownloadSnapshot, { type: "finish", result: failed });
      return failed;
    } finally {
      updateDownloadController = null;
    }
  });

  // ---- 安装已下载的更新包 ----

  /**
   * 打开安装包（**普通权限**，不代为提权）。
   *
   * 2026-10-08 用户决定：回到最原始的做法 —— 软件只用普通权限把安装包打开，
   * UAC 由**安装包自己**去弹、用户手点确认，一路点到「下一步 / 安装 / 完成」。
   * 也就是和用户自己去文件夹双击安装包完全一样。
   *
   * ⚠️ 不要再包 PowerShell 的 `Start-Process -Verb RunAs`（2026-10-07~08 实测）：
   *   那条路在实机上**连续三次都没能拉起安装包** ——
   *   ① 带 `/S` 时：提权进程秒退、安装根本没发生，界面零反馈；
   *   ② 去掉 `/S` 时：仍打不开安装包（PowerShell 已 exit 0，日志无 stderr）。
   *   两次都只能靠猜，**代为提权这条链路在真机上不可靠**。
   *   shell.openPath 走系统的 ShellExecute，安装包 manifest 里声明了
   *   `requestedExecutionLevel level="requireAdministrator"`，UAC 照常弹，
   *   权限与「用户手动双击」完全一致 —— 这条路本来就稳，没出过问题。
   *
   * 顺带的收益：不再需要讨论 /S 静默、不再需要 customInstall 里那段自动拉起，
   * 安装过程所见即所得（进度、文件列表、错误框都在，出错能直接看到卡在哪）。
   *
   * ⚠️ 只在**用户主动点安装**时调用。后台静默下载阶段绝不打开安装包。
   */
  function openInstaller(exePath) {
    const p = String(exePath || "");
    // openPath 成功返回空字符串，失败返回错误说明文本（不是抛异常）
    return shell.openPath(p);
  }

  // 用户流程（2026-10-08 回归最原始形态）：点安装 → 软件打开安装包（普通权限）
  // → 安装包自己弹 UAC → 用户手点完成 → 本进程退出。
  // 步骤：① 校验文件确实存在 ② 校验完整性 ③ 普通权限打开安装包 ④ 本进程退出。
  //
  // ⚠️ 为什么这里**不**自己提权：代为提权（PowerShell RunAs）在实机上打不开安装包，
  //   且失败时静默无声；交给安装包自己弹 UAC，行为与用户手动双击完全一致。
  ipcMain.handle("app:installUpdate", async (_e, payload) => {
    const cfg = globalConfig.get() || {};
    const info = cfg.update || {};
    const file = String((payload && payload.file) || info.readyFile || "");
    const v = await appUpdate.verifyUpdateFile({
      path: file,
      bytes: info.readyBytes,
      sha256: info.readySha256,
    });
    if (!v.ok) {
      logger.warn(`更新包校验未通过: ${v.reason}`);
      return { ok: false, error: v.reason };
    }
    logger.info(`更新包校验通过（${v.bytes} 字节），打开安装包…`);
    // 退出前先把待装标记清掉，避免下次启动又弹已装过的版本
    try {
      globalConfig.set({ update: { ...info, readyFile: "", readyVersion: "" } });
    } catch {}
    // 打开失败会返回错误说明（空字符串 = 成功），必须判空否则失败会被当成成功
    let openErr = "";
    try {
      openErr = openInstaller(v.path) || "";
    } catch (e) {
      openErr = e && e.message ? e.message : String(e);
    }
    if (openErr) {
      logger.error(`打开安装包失败: ${openErr}`);
      // 标记清不掉就补回去，否则下次启动不会再提示，文件却还在
      try {
        globalConfig.set({ update: { ...info } });
      } catch {}
      return { ok: false, error: `打开安装包失败：${openErr}` };
    }
    logger.info("已打开安装包（UAC 由安装包自身弹出，请确认后手点完成安装）");
    // 让安装包先起来再退自己：立刻 quit 可能把刚打开的安装包一起带走
    setTimeout(() => {
      try {
        app.quit();
      } catch {
        /* 忽略 */
      }
    }, 1200);
    return { ok: true };
  });

  ipcMain.handle("app:cancelUpdateDownload", () => {
    if (!updateDownloadController) return { ok: false, error: "当前没有正在下载的更新" };
    updateDownloadController.abort();
    return { ok: true };
  });

  // 打开已下载的安装包（2026-10-08 回归原始形态：**普通权限**打开，
  // UAC 由安装包自己弹、用户手点完成；先退出本体，避免自己占着文件）
  //
  // ⚠️ 2026-10-11 安全中心：路径必须**归属校验**，不能只判文件存在。
  //   filePath 来自渲染层（前端可控），原来的 `fs.existsSync(p)` 形同虚设 ——
  //   传任何一个磁盘上存在的 exe/脚本路径，软件就会用 shell.openPath 把它跑起来。
  //   这是「界面能指挥本体执行任意文件」。现在要求它落在更新目录内。
  ipcMain.handle("app:runUpdateInstaller", async (_e, filePath) => {
    const p = String(filePath || "");
    if (!p || !fs.existsSync(p)) return { ok: false, error: "安装包不存在" };
    const own = assertInsideUpdateDir(p, "安装包");
    if (own.error) {
      logger.warn(`拒绝打开越界的安装包路径: ${p}（${own.error}）`);
      try {
        require("./security-audit").denied("runUpdateInstaller", p, own.error, "ipc:app:runUpdateInstaller");
      } catch {}
      return { ok: false, error: own.error };
    }
    let openErr = "";
    try {
      openErr = openInstaller(p) || "";
    } catch (e) {
      openErr = e && e.message ? e.message : String(e);
    }
    if (openErr) {
      logger.error(`打开安装包失败: ${openErr}`);
      return { ok: false, error: `打开安装包失败：${openErr}` };
    }
    logger.info("已打开安装包（UAC 由安装包自身弹出，请确认后手点完成安装）");
    // 稍等片刻让安装器进程接管，再退出本体，避免退出时把安装器一起带崩
    setTimeout(() => {
      forceQuit = true;
      app.quit();
    }, 1200);
    return { ok: true };
  });

  // 打开安装包所在文件夹并选中该文件
  ipcMain.handle("app:revealUpdateFile", (_e, filePath) => {
    const p = String(filePath || "");
    if (!p || !fs.existsSync(p)) return { ok: false, error: "安装包不存在" };
    const own = assertInsideUpdateDir(p, "更新文件");
    if (own.error) {
      logger.warn(`拒绝定位越界的更新文件: ${p}（${own.error}）`);
      return { ok: false, error: own.error };
    }
    shell.showItemInFolder(p);
    return { ok: true };
  });

  // ---- 外观个性化 ----
  ipcMain.handle("appearance:get", () => appearance.get());

  // 当前背景图地址（bing 类型内部按天解析并缓存）。返回 { src, luma }，
  // luma 为壁纸平均亮度（0–1），渲染端 autoTheme 据此模拟两套主题色合成后的
  // 文字对比度，自动选深/浅主题保证文字可读。
  ipcMain.handle("appearance:bg-src", async (_e, opts) => {
    try {
      // opts: { fresh } —— 换一张/轮换到期时强制重新拉取随机图
      const src = await backgroundSrc(opts);
      let luma = null;
      if (src) {
        try {
          luma = await sampleLuminance(src);
        } catch {
          luma = null;
        }
      }
      return { src, luma };
    } catch (e) {
      logger.warn(`背景图解析失败: ${e.message}`);
      return { src: "", luma: null };
    }
  });

  // 选择本地图片：弹原生文件框，选中后直接设为背景
  ipcMain.handle("appearance:pickImage", async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: "选择背景图片",
      properties: ["openFile"],
      filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp", "bmp", "gif", "avif"] }],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const next = appearance.set({ bgType: "file", bgFile: r.filePaths[0] });
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("appearance", next);
    return { ok: true, appearance: next };
  });

  // 测试自定义图片地址：跟随重定向，返回最终状态与类型
  ipcMain.handle("appearance:testUrl", async (_e, url) => {
    try {
      const r = await downloadImage(url, null, { maxBytes: 2 * 1024 * 1024, headOnly: true });
      return { ok: r.ok, status: r.status, contentType: r.contentType, finalUrl: r.finalUrl, error: r.error };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 下载当前壁纸到本地（弹保存位置对话框）
  ipcMain.handle("appearance:downloadWallpaper", async (_e, url) => {
    if (!url) return { ok: false, error: "当前没有可下载的背景" };
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    const r0 = await dialog.showSaveDialog(mainWindow, {
      title: "保存壁纸",
      defaultPath: path.join(app.getPath("downloads") || app.getPath("home"), `wallpaper-${stamp}.jpg`),
      filters: [
        { name: "JPEG 图片", extensions: ["jpg", "jpeg"] },
        { name: "PNG 图片", extensions: ["png"] },
        { name: "WebP 图片", extensions: ["webp"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (r0.canceled || !r0.filePath) return { ok: false, canceled: true };
    try {
      // 远端图源已被缓存成本地文件（见 backgroundSrc），此时直接复制即可。
      // 安全边界：仅允许壁纸缓存目录、当前用户已选背景文件或内置默认壁纸。
      if (/^file:/i.test(url)) {
        const srcPath = path.resolve(fileURLToPath(url));
        const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
        const allowedFiles = [
          appearance.get()?.bgFile,
          process.resourcesPath ? path.join(process.resourcesPath, "default-wallpaper.jpg") : "",
          path.join(ROOT, "build", "default-wallpaper.jpg"),
        ].filter(Boolean).map(norm);
        const inCache = sp.isInside(sp.resolve("cache"), srcPath);
        if (!inCache && !allowedFiles.includes(norm(srcPath))) {
          return { ok: false, error: "不允许复制非壁纸来源的本地文件" };
        }
        if (!fs.existsSync(srcPath)) return { ok: false, error: "缓存文件已丢失，请重新加载壁纸" };
        fs.copyFileSync(srcPath, r0.filePath);
        return { ok: true, path: r0.filePath, bytes: fs.statSync(srcPath).size };
      }
      const r = await downloadImage(url, r0.filePath);
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` };
      return { ok: true, path: r0.filePath, bytes: r.bytes };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 把一段文本（如恢复密钥）存成 txt：弹出保存位置对话框，由用户决定存哪
  ipcMain.handle("app:saveTextFile", async (_e, text, defaultName) => {
    if (typeof text !== "string" || !text) return { ok: false, error: "没有可保存的内容" };
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    const rawName = typeof defaultName === "string" && defaultName ? defaultName : `recovery-key-${stamp}`;
    const safeBase = path.basename(rawName).replace(/[\\/:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
    const name = safeBase || `recovery-key-${stamp}`;
    const r0 = await dialog.showSaveDialog(mainWindow, {
      title: "保存为 txt 文件",
      defaultPath: path.join(app.getPath("downloads") || app.getPath("home"), `${name}.txt`),
      filters: [
        { name: "文本文件", extensions: ["txt"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (r0.canceled || !r0.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r0.filePath, text, "utf-8");
      return { ok: true, path: r0.filePath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("appearance:set", (_e, patch) => {
    // 切背景源后旧的 bing 缓存仍可复用（同一天），不必清
    const next = appearance.set(patch || {});
    // 所有外观项（预设/主题色/深浅模式/透明度/氛围光/背景图）都是 CSS 层
    // 的变化，直接把最新外观推给渲染进程让它重画，热切换无需重启。
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("appearance", next);
    }
    return { ok: true, appearance: next, restartNeeded: false };
  });

  // ---- 启动与托盘 ----
  ipcMain.handle("launch:get", () => launch.get());

  ipcMain.handle("launch:set", (_e, patch) => {
    const next = launch.set(patch || {});
    // 立即把设置同步到系统登录项（注册/取消开机自启）
    launch.syncLoginItems(app, next);
    // 「阻止休眠」是系统级副作用，开关一改立刻启停 powerSaveBlocker
    syncSleepGuard(next);
    return next;
  });

  // 是否有电池（笔记本）：决定 UI 要不要显示「仅在插电时生效」。
  // 查 Win32_Battery 要起一次 PowerShell，结果缓存；探测失败按 false 处理，不误显示选项。
  ipcMain.handle("app:hasBattery", async () => {
    if (hasBatteryCache === null) {
      try {
        hasBatteryCache = await powerSave.detectHasBattery();
      } catch {
        hasBatteryCache = false;
      }
    }
    return hasBatteryCache;
  });

  // ---- 关闭主窗口的「每次询问」选项卡 ----
  // choice: tray=隐藏到托盘 / exit=真正退出；remember=true 时把该选择存为默认关闭行为
  ipcMain.handle("app:close-choice", (_e, choice, remember) => {
    const v = choice === "exit" ? "exit" : "tray";
    if (remember === true) launch.set({ closeAction: v });
    if (v === "exit") {
      forceQuit = true;
      app.quit();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
    return { ok: true };
  });

  // ---- 首次启动向导 ----
  ipcMain.handle("setup:get", () => setup.get());

  ipcMain.handle("setup:set", (_e, patch) => {
    const p = patch || {};
    const next = setup.set(p);
    // 向导里的初始选择要立刻落到对应子系统，而不是只记下来：
    // 液态玻璃写进外观（并推给渲染端重画），开机自启/隐藏到托盘同步到系统登录项。
    if (p.liquidGlass !== undefined) {
      const ap = appearance.set({ glass: next.liquidGlass });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("appearance", ap);
      }
    }
    if (p.autoLaunch !== undefined || p.launchToTray !== undefined) {
      launch.syncLoginItems(app, launch.set({
        autoLaunch: next.autoLaunch,
        launchToTray: next.launchToTray,
      }));
    }
    // 向导里的「阻止休眠 / 仅在插电时生效」也要立刻落到 launch.json 与电源守卫，
    // 否则用户在引导页选了，进主界面之前不会真正生效。
    if (p.preventSleep !== undefined || p.preventSleepOnlyOnAc !== undefined) {
      syncSleepGuard(launch.set({
        preventSleep: next.preventSleep,
        preventSleepOnlyOnAc: next.preventSleepOnlyOnAc,
      }));
    }
    return next;
  });

  // ---- 保险库：登录态加密存储 ----
  // 未配置保险库时整体不启用加密（保持旧版明文行为），
  // 一旦配置，登录态只以密文落盘，且未解锁前一律禁止读写会话。
  ipcMain.handle("vault:status", () => vault.status());

  /**
   * 「下次启动需要输入密码」是一次性的：本轮已经要求过输入，解锁成功即刻复位。
   *
   * 用户 2026-11-04 明确要求这个行为。语义上也说得通 —— 它表示「这一轮启动要验身份」，
   * 验完就该恢复日常免密，否则每次开机都要输，等于把免密能力永久关掉了。
   */
  function consumeRequirePasswordOnStart() {
    if (globalConfig.get()?.security?.requirePasswordOnStart !== true) return;
    try {
      globalConfig.set({ security: { requirePasswordOnStart: false } });
      logger.info("「下次启动需要输入密码」已生效并自动关闭，下次启动恢复系统钥匙串免密");
    } catch (e) {
      logger.warn(`关闭「下次启动需要输入密码」失败: ${e.message}`);
    }
  }

  ipcMain.handle("vault:setup", (_e, password, hint) => {
    const r = vault.setup(password, hint);
    if (r.ok) {
      // 建库后立刻把存量明文登录态搬进保险库，并清掉遗留的明文 profile
      vaultMigrate.migrateAll();
      startBackgroundWork();
      pushAccounts();
    }
    return r;
  });

  ipcMain.handle("vault:unlock", (_e, password) => {
    const r = vault.unlock(password);
    if (r.ok) {
      // 「下次启动需密码」是一次性要求：这次已经验过了，立刻复位
      consumeRequirePasswordOnStart();
      // 上次锁着没能迁移的数据，这次补上
      vaultMigrate.migrateAll();
      startBackgroundWork();
      pushAccounts();
    }
    return r;
  });

  ipcMain.handle("vault:unlockRecovery", (_e, key) => {
    const r = vault.unlockWithRecovery(key);
    if (r.ok) {
      consumeRequirePasswordOnStart();
      vaultMigrate.migrateAll();
      startBackgroundWork();
      pushAccounts();
    }
    return r;
  });

  ipcMain.handle("vault:lock", () => {
    vault.lock();
    pushAccounts();
    return vault.status();
  });

  /**
   * Windows Hello（PIN / 指纹 / 面容）是否可用。
   * 结果在 windows-hello 模块内缓存，界面可以放心反复调用。
   */
  ipcMain.handle("vault:helloStatus", async () => {
    const st = await windowsHello.isAvailable();
    return {
      supported: windowsHello.IS_WIN,
      available: st.available,
      reason: st.reason || "",
      // 用户是否真的选了用它解锁（配置项），界面据此决定要不要显示按钮
      enabled: globalConfig.get()?.security?.unlockWithWindowsHello === true,
    };
  });

  /**
   * 用 Windows Hello 验证后解锁保险库。
   *
   * 安全模型：Hello 只给「验证通过 / 取消」，拿不到 PIN 本身，所以它是**授权门** ——
   * 通过后再从系统钥匙串（DPAPI）取真正的 VK。详见 src/windows-hello.js 顶部说明。
   */
  ipcMain.handle("vault:helloUnlock", async () => {
    const st = await windowsHello.isAvailable();
    if (!st.available) return { ok: false, error: st.reason || "Windows Hello 不可用" };
    // 系统验证窗由 CredentialUIBroker 托管，是**另一个进程的顶层窗口**，默认排在应用窗之后。
    // 实测（2026-11-04）：应用窗 (584,252) 880x600 与 PIN 窗 (796,338) 456x476 确实重叠，
    // 而 Z 序是 0=应用窗、1=PIN 窗 —— 也就是说用户看到的是被压住的窗口。
    //
    // ⚠️ 不能用 setAlwaysOnTop(true)：那会让**我们的**窗口跑到系统窗之上（实测 Z 序 0=electron），
    //    更糟。也不能只 blur：实测 blur 过头会让验证窗根本弹不出来（对照组拿不到任何结果）。
    // 正确做法是：确保本窗不置顶 + 保持前台，然后由 windows-hello 里的辅助脚本
    // 轮询找到 CredentialUIBroker 窗口并 SetForegroundWindow 提上来（实测 RAISE_OK=True）。
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    try {
      win?.setAlwaysOnTop(false);
    } catch {}
    let v;
    try {
      v = await windowsHello.verify("验证身份以解锁 MS Rewards 自动化工具");
    } finally {
      // 验证结束把焦点还给主窗，否则用户点完 PIN 回来发现应用点不动
      try {
        win?.focus();
      } catch {}
    }
    if (!v.ok) return { ok: false, error: v.reason || "验证未通过" };

    // 免密凭据可能已失效（.vaultkey 是别的 Windows 用户 / 别的机器写下的 DPAPI 密文，
    // 2026-11-04 实测到一例：decryptString 直接抛错，文件躺在那里但永远解不开）。
    //   · 当前已解锁 → 内存里就有 VK，顺手重建凭据，直接算成功
    //   · 当前没解锁 → 只能让用户先用密码解开一次
    if (!vault.unlockWithKeychain()) {
      if (vault.isUnlocked() && vault.refreshKeychain().ok) {
        logger.ok("Windows Hello 验证通过，并已重建系统免密凭据");
        return { ok: true };
      }
      return {
        ok: false,
        error:
          "验证已通过，但本机没有可用的免密凭据。请先用密码解锁一次（或到 设置 → 安全 里重新打开一次 Windows Hello 开关来重建），之后就能用 PIN 解锁了",
      };
    }
    consumeRequirePasswordOnStart();
    vaultMigrate.migrateAll();
    startBackgroundWork();
    pushAccounts();
    return { ok: true };
  });

  /** 用当前会话的 VK 重建系统免密凭据（设置页开启 Windows Hello 时调用） */
  ipcMain.handle("vault:refreshKeychain", () => vault.refreshKeychain());

  /**
   * 主动丢弃系统免密凭据（关闭 Windows Hello 解锁时调用）。
   *
   * ⚠️ 只有这一个入口会删凭据。lock() 不删 —— 否则「密码解锁 → 立即锁定 → PIN 解锁」
   * 这条最自然的操作序列会直接断掉（2026-11-04 用户实测踩到）。
   */
  ipcMain.handle("vault:discardKeychain", () => {
    const r = vault.discardKeychain();
    return { ok: r, error: r ? "" : "清除免密凭据失败" };
  });

  ipcMain.handle("vault:changePassword", (_e, cur, next, hint) =>
    vault.changePassword(cur, next, hint)
  );

  /** 取恢复密钥：仅限已解锁时，避免成为绕过密码的后门（内部会轮换一把新的） */
  ipcMain.handle("vault:recoveryKey", () => vault.getRecoveryKey());

  /**
   * 忘记密码时的退路之一：有恢复密钥 → 直接重置密码（无需原密码）。
   * 重置成功后主密钥不变，已加密的账户数据无需重写。
   */
  ipcMain.handle("vault:resetPasswordWithRecovery", (_e, key, next, hint) => {
    const r = vault.resetPasswordWithRecovery(key, next, hint);
    if (r.ok) {
      // 重置后保险库处于解锁态，补一次迁移并恢复后台工作
      vaultMigrate.migrateAll();
      startBackgroundWork();
      pushAccounts();
    }
    return r;
  });

  /**
   * 忘记密码时的退路之二：密钥也没了 → 清空账号数据回到可用状态。
   * 会连保险库一起删除（密码与密钥都丢了，它已经解不开），但保留个性化设置。
   */
  ipcMain.handle("app:wipeAccountData", () => {
    if (running) return { ok: false, error: "任务运行中，请先停止任务再清空数据" };
    const r = wipe.wipeAccountData();
    if (r.ok) {
      pushAccounts();
      // 保险库已删除 → 让渲染端重新拉一次状态（锁屏自然消失）
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("vault-status", vault.status());
      }
    }
    return r;
  });

  // ---- 每日一言（界面取当天那一句，与推送共用同一份按天缓存）----
  ipcMain.handle("hitokoto:get", async () => {
    try {
      // 句子类型来自外观设置（接口 c 参数，0.14.14 从 notice 迁到 appearance）；
      // 空数组 = 不限类型。
      // ⚠️ 推送侧用同一份类型（见 src/notify.js 的 quoteLine），
      // 所以这里不能读 notice —— 那个字段已经搬走了。
      return await hitokoto.get({ types: appearance.get()?.hitokotoTypes });
    } catch {
      return null;
    }
  });

  // ---- 推送测试 ----
  ipcMain.handle("notify:test", async (_e, notice) => {
    try {
      return await notify.testPush(notice || {}, "界面");
    } catch (e) {
      logger.error(`推送测试失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("app:installBrowser", async () => {
    if (running) return { ok: false, error: "已有任务正在运行，请稍候" };
    setRunning(true);
    // 把安装进度实时推到渲染进程
    ensureDeps.onProgress((p) => {
      try { mainWindow?.webContents?.send("install-progress", p); } catch {}
    });
    try {
      const result = await ensureDeps.ensureChromium(browser);
      logger.info(`Chromium 安装完成: method=${result.method}, ready=${result.ready}`);
      pushChromiumStatus();
      return { ok: result.ready, method: result.method, error: result.error };
    } catch (e) {
      logger.error(`Chromium 安装失败: ${e.message}`);
      pushChromiumStatus();
      return { ok: false, error: e.message };
    } finally {
      setRunning(false);
    }
  });
}

/* ---------------- 生命周期 ---------------- */
app.whenReady().then(() => {
  // 渲染进程沙箱（2026-10-11 显式声明）。
  //
  // Electron 25 起渲染进程默认就是沙箱态，靠默认值能工作，但**默认值是隐式的**：
  // 后人改 webPreferences 时顺手写个 `sandbox: false` 就会整个关掉，且没有任何迹象。
  // 显式声明 + 守卫锁死（selfcheck 里有对应断言），让「关掉沙箱」变成一次显式动作。
  //
  // ⚠️ 必须在第一个 BrowserWindow 创建之前调用，否则对已创建的窗口无效。
  //    这里是 whenReady 的第一行，比 registerIpc()（会创建窗口）更早。
  try {
    app.enableSandbox();
  } catch (e) {
    // 理论上不会失败；真失败也要继续启动，不能因为沙箱开不起来就不让用户用软件
    console.error("enableSandbox 失败：", e && e.message ? e.message : e);
  }

  /**
   * 强制深色（2026-12-19 用户定「移除浅色模式，给所有用户强制深色」）。
   *
   * 渲染层早就恒定返回 dark（hooks/useTheme.ts），但**原生外壳**仍跟随 Windows：
   * 系统浅色模式时窗口标题栏、系统菜单、原生控件都是白的，夹在深色界面里非常突。
   * nativeTheme.themeSource 是 Electron 唯一的原生侧开关：
   *   - Windows 10/11 的标题栏随之变深（immersive dark mode）；
   *   - 渲染进程的 prefers-color-scheme 变 dark，Astryx 的 light-dark() 令牌
   *     与原生滚动条/数字箭头一起落到深色分支。
   * 必须在第一个 BrowserWindow 创建前设置（enableSandbox 之后、registerIpc 之前）。
   */
  try {
    require("electron").nativeTheme.themeSource = "dark";
  } catch (e) {
    console.warn("nativeTheme 设置失败：", e && e.message ? e.message : e);
  }

  /**
   * 空闲时间改由 powerMonitor 提供（2026-11-21 真机实证的修复）。
   *
   * 原实现 spawn `query.exe user` 解析「空闲时间」列，但本机该列**恒为「无」**：
   * GetLastInputInfo 实测系统已空闲 442781ms（≈7.4 分钟），query 仍报「无」= 0，
   * 导致 notify / auto 模式永不达标、任务延后门禁永远生效——空闲触发功能整体失效。
   * powerMonitor.getSystemIdleTime() 返回秒（底层同一份 GetLastInputInfo），可靠。
   * 必须放在 whenReady 内：该 API 在 app ready 之前不可用。
   */
  try {
    desktopRuntime.setIdleReader(() => Math.floor(powerMonitor.getSystemIdleTime() / 60));
  } catch (e) {
    console.warn("powerMonitor 空闲时间注入失败，回落 query.exe：", e && e.message ? e.message : e);
  }

  /**
   * 注册用户级 URL 协议 msrewards://（2026-11-24，修「点通知没反应」）。
   * 原生 Toast 用 activationType="protocol"，点击后靠这个协议把应用拉起来；
   * 不注册的话 Windows 找不到激活目标，点击仍然是「没反应、也不打开软件」。
   * ⚠️ 只在打包版注册：源码模式会把 dev 的 electron.exe 写进 HKCU，
   * 正式版点击通知会被 dev 进程劫持（同 2026-11-21 的 Electron.lnk 坑）。
   */
  try {
    const pr = desktopToast.ensureProtocol({
      platform: process.platform,
      isPackaged: app.isPackaged,
      exePath: process.execPath,
    });
    if (!pr.skipped) logger.info(`URL 协议注册${pr.ok ? "成功" : "失败"}：msrewards:// (${pr.reason || "ok"})`);
  } catch (e) {
    logger.warn(`URL 协议注册异常: ${String((e && e.message) || e).slice(0, 80)}`);
  }

  // 彻底移除 File/Edit/View/Window/Help 菜单栏。
  // setMenuBarVisibility(false) 只是隐藏，Alt 键仍能唤出；
  // 把应用菜单整个置空才是真的没有。
  Menu.setApplicationMenu(null);

  registerIpc();

  // 预热法定节假日数据（今年 + 明年，后台拉取，不阻塞启动）
  holiday.warmup();

  // 保险库自动解锁：先试系统钥匙串（日常免密），再试环境变量（Docker 场景）。
  // 都失败就保持锁定，等用户在界面输密码后再启动自动任务。
  //
  // 「下次启动需要输入密码」（2026-11-04）：开了就整段跳过 —— 不读钥匙串、
  // 也不读环境变量，界面按 unlocked=false 落到锁屏，用户必须手输。
  // ⚠️ 只对桌面版生效：Docker/Web 版（src/server.js）走的是无人值守自动任务，
  //    若跟着一起跳过解锁，容器重启后任务会一直停摆。
  if (globalConfig.get()?.security?.requirePasswordOnStart === true) {
    logger.info("已开启「下次启动需要输入密码」，跳过系统钥匙串自动解锁（等待手动输入）");
  } else {
    vault.tryAutoUnlock();
    if (vault.isUnlocked()) vaultMigrate.migrateAll();
  }

  const launchCfg = launch.get();
  // 确保系统登录项与保存的设置一致（例如被其它方式改过注册表）
  launch.syncLoginItems(app, launchCfg);
  // 启动时按已保存设置恢复「阻止休眠」（重启 / 覆盖安装后不丢状态）
  syncSleepGuard(launchCfg);
  // 预热电池探测：向导第 5 页打开时不用等 PowerShell 返回
  void powerSave.detectHasBattery().then((v) => {
    if (hasBatteryCache === null) hasBatteryCache = v;
  }).catch(() => {});

  // 全局日志实时推送到渲染进程（外部全局日志面板）
  logger.onLog((line) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("log", line);
    }
  });

  // 结构化日志（携带 accountId）推给渲染进程，详情页按账号过滤显示各自日志
  logger.onEntry((entry) => {
    if (mainWindow && !mainWindow.isDestroyed() && entry.accountId != null) {
      mainWindow.webContents.send("account-log", entry);
    }
  });

  // 托盘：常驻，提供「显示主窗口 / 退出」入口；配合关闭到托盘实现驻留
  createTray();

  // 判断本次启动来源：是否由系统登录项触发
  const loginInfo = app.getLoginItemSettings();
  const launchedAtLogin = loginInfo.wasOpenedAtLogin;
  // 以下任一为真则本次以隐藏方式启动（驻留托盘）：
  //   1) 由登录项触发且配置了「开机后驻留托盘」
  //   2) 系统判定为「以隐藏方式启动」（macOS openAsHidden）
  //   3) 启动参数带 --hidden（Windows 下 openAsHidden 不生效时的兜底）
  const startedHidden =
    (launchedAtLogin && launchCfg.launchToTray) ||
    loginInfo.wasOpenedAsHidden ||
    process.argv.includes("--hidden");

  if (launchedAtLogin && launchCfg.launchDelay > 0) {
    // 随系统启动：延迟 launchDelay 秒再激活，错峰避免抢开机资源
    logger.info(`随系统启动：延迟 ${launchCfg.launchDelay}s 后激活（驻留托盘=${launchCfg.launchToTray}）`);
    setTimeout(() => activateApp(startedHidden), launchCfg.launchDelay * 1000);
  } else {
    activateApp(startedHidden);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) activateApp(false);
  });
});

app.on("window-all-closed", () => {
  if (daemonStop) { daemonStop(); daemonStop = null; }
  if (desktopIdleStop) { desktopIdleStop(); desktopIdleStop = null; }
  stopAutoPush();
  app.quit();
});
