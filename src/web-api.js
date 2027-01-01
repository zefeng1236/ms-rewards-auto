/**
 * Web 版业务分发层（Docker / 无桌面场景）
 *
 * 与 electron-main.js 的 registerIpc() 一一对应：同一批业务模块，
 * 同一批方法名（刻意与 src-renderer/src/types/electron.d.ts 的 ElectronApi
 * 完全同名），这样前端那份 React 界面不用改一行就能同时跑在两端。
 *
 * 两版的差异只在「外壳」：
 *   Electron：ipcMain.handle  ←→  webContents.send
 *   Web     ：POST /api/rpc   ←→  SSE /api/events
 * 因此在 Electron 里依赖对话框 / 托盘 / nativeImage 的几处做了 Web 化：
 *   - pickImage / saveTextFile / downloadWallpaper → 交给浏览器（见前端 web.ts）
 *   - sampleLuminance → 交由前端 canvas 采样（同源图片不会污染画布）
 *   - backgroundSrc  → 返回 HTTP 地址而非 file://，否则浏览器加载不了
 *   - launch / closeChoice → 无桌面语义，保留读写但不注册登录项
 *
 * 纯 Node，不依赖 Electron。
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const accounts = require("./account");
const globalConfig = require("./global-config");
const appearance = require("./appearance");
const launch = require("./launch");
const setup = require("./setup");
const vault = require("./vault");
const wipe = require("./wipe");
const browser = require("./browser");
const fpBrowser = require("./fingerprint-browser");
const appUpdate = require("./app-update");
const passkey = require("./passkey");
const { displayVersion } = require("./version");
const logger = require("./logger");
const notify = require("./notify");
const uapi = require("./uapi");
const wallpapers = require("./wallpapers");
const hitokoto = require("./hitokoto");
const limit = require("./wallpaper-limit");
const core = require("./app-core");
const clusterService = require("./cluster-service");
const clusterSend = require("./cluster-send");
const clusterHub = require("./cluster-hub");
const tasks = require("./tasks");
const logExport = require("./log-export");

/** 壁纸本地缓存目录（与 electron-main 保持一致：storage/cache） */
const BG_CACHE_DIR = path.join(path.dirname(appearance.FILE), "cache");
/** Web 上传的背景图目录（storage/uploads） */
const UPLOAD_DIR = path.join(path.dirname(appearance.FILE), "uploads");

/* ============================== 工具 ============================== */

/** 下载图片（跟随重定向），支持流式进度推送。destFile 为 null 时只探测不落盘 */
async function downloadImage(url, destFile, opts = {}) {
  const { maxBytes = 60 * 1024 * 1024, headOnly = false, onProgress } = opts;
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20000) });
  const ct = res.headers.get("content-type") || "";
  const isImage = /^image\//.test(ct);
  if (!res.ok) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: `HTTP ${res.status}` };
  if (!isImage) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: `返回类型不是图片（${ct || "未知"}）` };
  if (headOnly) {
    try { res.body.cancel(); } catch {}
    return { ok: true, status: res.status, contentType: ct, finalUrl: res.url };
  }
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
      const pct = Math.round((loaded / total) * 100);
      if (pct !== lastReport) {
        lastReport = pct;
        onProgress({ loaded, total, pct });
      }
    }
  }
  const buf = Buffer.concat(chunks);
  if (buf.length > maxBytes) return { ok: false, status: res.status, contentType: ct, finalUrl: res.url, error: "图片过大" };
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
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
      return wallpapers.unsplashRandom(key, cfg.bgCategory);
    }
    case "pexels": {
      const key = (process.env.PEXELS_API_KEY || cfg.bgPexelsKey || "").trim();
      return wallpapers.pexelsRandom(key, cfg.bgCategory);
    }
    default:
      return appearance.backgroundSrc();
  }
}

/** file:// 或本地绝对路径 → 本地文件系统路径；已是 http(s)/data 时返回空 */
function localPathFromSrc(src) {
  const s = String(src || "");
  if (/^https?:/i.test(s) || /^data:/i.test(s)) return "";
  if (/^file:/i.test(s)) {
    try { return require("url").fileURLToPath(s); } catch { return ""; }
  }
  return s;
}

/**
 * 当前背景应显示的图片地址（Web 版）。
 * 随机图源先缓存到本地（保证各处看到同一张），再返回可被浏览器加载的 HTTP 地址。
 * emitFn 可选：传入时下载过程会推送 bg-progress 事件给 SSE。
 * clientIp 可选：壁纸请求按来源 IP 限流（每 IP 每分钟最多 60 次，见 ./wallpaper-limit）。
 */
async function bgSrc(opts = {}, emitFn, clientIp = "") {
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
  if (/^data:/i.test(url)) return url;

  // 远程图源：缓存到本地固定一份
  if (/^https?:/i.test(url)) {
    const key = crypto.createHash("md5").update(`${cfg.bgType}|${cfg.bgCategory}|${url}`).digest("hex").slice(0, 16);
    const cacheName = `bg-${key}.img`;
    const cacheFile = path.join(BG_CACHE_DIR, cacheName);
    if (fresh || !fs.existsSync(cacheFile)) {
      // 每 IP 每分钟最多 60 次。只有真的要向第三方发起请求时才占配额，
      // 命中本地缓存的常规渲染不受影响；超限时跳过下载、继续用旧缓存。
      const allowed = limit.take(clientIp);
      if (!allowed) {
        logger.warn(`壁纸请求已达每分钟上限（${limit.MAX_PER_MIN} 次），本次换图延后`);
      }
      try {
        if (allowed) {
          fs.mkdirSync(BG_CACHE_DIR, { recursive: true });
          const r = await downloadImage(url, cacheFile, {
            onProgress: emitFn ? (info) => emitFn("bg-progress", info) : undefined,
          });
          if (!r.ok) logger.warn(`壁纸缓存失败: ${r.error || "未知错误"}`);
        }
      } catch (e) {
        logger.warn(`壁纸缓存失败: ${e.message}`);
      } finally {
        if (emitFn) emitFn("bg-progress", { done: true });
      }
    }
    if (fs.existsSync(cacheFile)) return `/api/bg/cache?f=${encodeURIComponent(cacheName)}`;
    return url; // 缓存失败：直接把远程地址交给浏览器（可能受 CORS / 防盗链限制）
  }

  // 本地文件 / 上传文件：交给 /api/bg/local 流式返回
  const p = localPathFromSrc(url);
  if (!p) return "";
  return `/api/bg/local?p=${encodeURIComponent(p)}`;
}

/* ============================== 分发层 ============================== */

/**
 * @param {object} deps
 * @param {(type:string, payload:any)=>void} deps.emit  事件出口（SSE 广播）
 */
function createApi({ emit }) {
  let fingerprintInstallController = null;
  let webManualBusy = false;
  const pushAccounts = () => core.pushAccounts();
  const pushChromiumStatus = () => core.pushChromiumStatus();

  /* ---- 把 app-core 与 logger 的事件转到 SSE ---- */
  core.on("running", (v) => emit("running", v));
  core.on("accounts", (list) => emit("accounts", list));
  core.on("account-status", (v) => emit("account-status", v));
  core.on("chromium-status", (v) => emit("chromium-status", v));
  logger.onLog((line) => emit("log", line));
  logger.onEntry((entry) => {
    if (entry && entry.accountId != null) emit("account-log", entry);
  });

  /** 周期性推送账户数据：运行中每 3 秒、空闲时每 9 秒（与桌面版一致） */
  let timer = null;
  let tick = 0;
  function startAutoPush() {
    if (timer) return;
    timer = setInterval(() => {
      tick++;
      if (core.isRunning() || tick % 3 === 0) pushAccounts();
    }, 3000);
    timer.unref?.();
  }

  /** 事件订阅者可直接调用的方法表 */
  const methods = {
    /* ---------------------------- 账户 ---------------------------- */
    listAccounts() {
      try { return accounts.describeAll(); } catch (e) { logger.error(`读取账户列表失败: ${e.message}`); return []; }
    },
    createAccount(name) {
      try {
        const meta = accounts.create(name);
        logger.info(`已创建账户「${meta.name}」`);
        pushAccounts();
        return meta;
      } catch (e) {
        logger.error(`创建账户失败: ${e.message}`);
        return { error: e.message };
      }
    },
    removeAccount(id) {
      if (core.isRunning() || webManualBusy) return false;
      const acc = accounts.get(id);
      if (!acc) return false;
      logger.clearAccountHistory(id);
      accounts.remove(id);
      pushAccounts();
      return true;
    },
    clearAccountData(id) {
      if (core.isRunning()) return { ok: false, error: "任务运行中，暂时不能清除账号数据" };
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
    },
    renameAccount(id, name) {
      accounts.rename(id, name);
      pushAccounts();
      return true;
    },
    setAccountEnabled(id, enabled) {
      accounts.setEnabled(id, enabled);
      pushAccounts();
      return true;
    },

    /* ---------------------------- 配置 ---------------------------- */
    getConfig(id) {
      const acc = accounts.get(id);
      if (!acc) throw new Error("账户不存在");
      return accounts.context(id).config.get();
    },
    setConfig(id, patch) {
      const acc = accounts.get(id);
      if (!acc) throw new Error("账户不存在");
      const r = accounts.context(id).config.set(patch);
      pushAccounts();
      return r;
    },
    getOverrides(id) {
      const acc = accounts.get(id);
      if (!acc) throw new Error("账户不存在");
      return accounts.context(id).config.getOverrides();
    },
    setUseGlobal(id, v) {
      const acc = accounts.get(id);
      if (!acc) throw new Error("账户不存在");
      const r = accounts.context(id).config.setUseGlobal(v);
      logger.info(`账户「${acc.name}」已切换为${v ? "遵循全局设置" : "独立设置"}`);
      pushAccounts();
      return r;
    },
    getGlobalConfig() {
      return globalConfig.get();
    },
    setGlobalConfig(patch) {
      const r = globalConfig.set(patch);
      if (patch && patch.logging) logger.cleanupHistory(r.logging?.retentionDays || 7);
      pushAccounts();
      // 集群配置变了要立刻重启编排，否则改了端口/角色/间隔不生效（用户会以为没保存）
      if (patch && patch.cluster) {
        try {
          startCluster();
        } catch (e) {
          logger.warn(`集群配置重启失败：${e.message}`);
        }
      }
      return r;
    },

    /* --------------------------- 仪表盘 --------------------------- */
    overview() {
      try { return accounts.overview(); } catch (e) {
        logger.error(`读取概览数据失败: ${e.message}`);
        return { accounts: [], stats: {} };
      }
    },

    /* ---------------------------- 外观 ---------------------------- */
    getAppearance() {
      return appearance.get();
    },
    setAppearance(patch) {
      const next = appearance.set(patch || {});
      emit("appearance", next);
      return { ok: true, appearance: next, restartNeeded: false };
    },
    async getBgSrc(opts, ctx) {
      try {
        // ctx.ip 由 server.js 按请求来源注入，用于壁纸限流（每 IP 每分钟 60 次）
        const src = await bgSrc(opts, emit, (ctx && ctx.ip) || "");
        // luma 由前端 canvas 采样（同源图片不污染画布），服务端不重复解码
        return { src, luma: null };
      } catch (e) {
        logger.warn(`背景图解析失败: ${e.message}`);
        return { src: "", luma: null };
      }
    },
    /** 保存前端上传的背景图，返回落盘绝对路径（由前端写入 bgFile） */
    saveUploadedImage(name, base64) {
      const buf = Buffer.from(String(base64 || ""), "base64");
      if (!buf.length) return { ok: false, error: "空文件" };
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const safe = String(name || "bg").replace(/[^\w.\-]/g, "_").slice(-40) || "bg";
      const file = path.join(UPLOAD_DIR, `${Date.now()}-${safe}`);
      fs.writeFileSync(file, buf);
      logger.info(`背景图已上传: ${safe}（${(buf.length / 1024).toFixed(0)}KB）`);
      const next = appearance.set({ bgType: "file", bgFile: file });
      emit("appearance", next);
      return { ok: true, path: file, appearance: next };
    },
    async testBgUrl(url) {
      try {
        const r = await downloadImage(url, null, { maxBytes: 2 * 1024 * 1024, headOnly: true });
        return { ok: r.ok, status: r.status, contentType: r.contentType, finalUrl: r.finalUrl, error: r.error };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },

    /* --------------------------- 启动托盘 --------------------------- */
    getLaunch() {
      return launch.get();
    },
    setLaunch(patch) {
      // 无桌面环境：只持久化偏好，不注册系统登录项
      return launch.set(patch || {});
    },
    closeChoice() {
      return { ok: true, note: "Web 版无窗口关闭语义，已忽略" };
    },

    /* --------------------------- 首次向导 --------------------------- */
    getSetup() {
      return setup.get();
    },
    setSetup(patch) {
      const p = patch || {};
      const next = setup.set(p);
      // 向导里的液态玻璃选择要立刻落到外观，界面才看得到效果
      if (p.liquidGlass !== undefined) {
        const ap = appearance.set({ glass: next.liquidGlass });
        emit("appearance", ap);
      }
      return next;
    },

    /* ---------------------------- 保险库 ---------------------------- */
    getVaultStatus() {
      const st = vault.status();
      // Web 语义：会话还在才叫「已解锁」—— 保险库密钥是进程级的，
      // 但每个浏览器仍要各自登录一次，否则刷新页面就等于免密进入。
      return { ...st, unlocked: st.configured ? hasSession() : st.unlocked };
    },
    vaultLock() {
      vault.lock();
      pushAccounts();
      return vault.status();
    },
    vaultChangePassword(cur, next, hint) {
      return vault.changePassword(cur, next, hint);
    },
    vaultRecoveryKey() {
      return vault.getRecoveryKey();
    },
    // Passkey 管理（设置页展示与删除；注册走 REST /api/passkey/register，需会话）
    passkeyStatus() {
      return passkey.status();
    },
    passkeyRemove(id) {
      return passkey.removeCredential(id);
    },
    // 忘记密码：用恢复密钥重置密码（无需原密码）
    vaultResetPasswordWithRecovery(key, next, hint) {
      const r = vault.resetPasswordWithRecovery(key, next, hint);
      if (r.ok) {
        vaultMigrate.migrateAll();
        pushAccounts();
      }
      return r;
    },
    // 忘记密码且密钥也丢失：清空账号数据（含保险库），保留个性化设置
    wipeAccountData() {
      const r = wipe.wipeAccountData();
      if (r.ok) pushAccounts();
      return r;
    },

    /* ---------------------------- 通知 ---------------------------- */
    /** 每日一言：界面取这一天的一句（与推送共用同一份按天缓存） */
    async getHitokoto() {
      try {
        // 句子类型来自外观设置（接口 c 参数，0.14.14 从 notice 迁到 appearance）；
        // 空数组 = 不限类型。⚠️ 不能读 notice —— 那个字段已搬走，
        // 读它会永远拿到 undefined → 静默退化成「不限类型」，用户改了没反应。
        return await hitokoto.get({ types: appearance.get()?.hitokotoTypes });
      } catch {
        return null;
      }
    },
    async testPush(notice) {
      try {
        return await notify.testPush(notice || {}, "界面");
      } catch (e) {
        logger.error(`推送测试失败: ${e.message}`);
        return { ok: false, error: e.message };
      }
    },

    /* ---------------------------- 任务 ---------------------------- */
    async login(id) {
      const r = await core.loginInteractive(id);
      if (r && !r.ok && /x server|display|cannot open/i.test(r.error || "")) {
        r.error += "；服务器无图形环境时请先启动 noVNC：docker compose -f docker/docker-compose.yml --profile login up -d，再打开 http://<服务器IP>:6080 完成MS授权";
      }
      return r;
    },
    run(id, opts) { return core.runOne(id, opts); },
    runAll(opts) { return core.runAllEnabled(opts || {}); },
    runSelected(ids) { return core.runSelected(ids); },
    sync(id) { return core.syncAccount(id); },
    stop() { return core.stopAll(); },
    stopAccount(id) { return core.stopAccount(id); },
    isRunning() { return core.isRunning(); },
    getRunStatus() { return core.runStatusSnapshot(); },

    /* --------------------------- 日志环境 --------------------------- */
    getLogs() {
      try {
        const file = logger.getLogFile();
        const content = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
        return content.split("\n").filter(Boolean).slice(-500).map((line) => logger.sanitizeText(line));
      } catch {
        return [];
      }
    },
    getAccountLogs(id) {
      try { return logger.getAccountLogs(id); } catch { return []; }
    },
    getAccountLogDays(id) {
      try {
        const retentionDays = globalConfig.get()?.logging?.retentionDays || 7;
        return logger.listAccountLogDays(id, retentionDays);
      } catch { return []; }
    },
    getAccountLogHistory(id, day) {
      try {
        const retentionDays = globalConfig.get()?.logging?.retentionDays || 7;
        return logger.getAccountHistory(id, day, retentionDays);
      } catch { return []; }
    },
    /** 「报告问题」：Docker 版没有原生保存对话框，返回 base64 由浏览器下载 */
    getLogAvailableDays() {
      try { return logExport.availableDays(path.dirname(logger.getLogFile())); } catch { return []; }
    },
    exportLogs(opts) {
      try {
        const o = opts && typeof opts === "object" ? opts : {};
        const preset = logExport.RANGE_PRESETS.includes(o.preset) ? o.preset : "today";
        const cleanDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
        const safeOpts = { preset, from: cleanDay(o.from), to: cleanDay(o.to), redact: o.redact === true };
        const nowMs = Date.now();
        const built = logExport.buildLogZip({
          logDir: path.dirname(logger.getLogFile()),
          version: require("../package.json").version,
          opts: safeOpts,
          nowMs,
        });
        return {
          ok: true,
          base64: built.buffer.toString("base64"),
          fileName: logExport.exportFileName(built.sha256, nowMs),
          bytes: built.bytes,
          sha256: built.sha256,
          files: built.files,
          lines: built.lines,
        };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
      }
    },
    async claimNow(id) {
      const vg = core.vaultGuard();
      if (vg) return { ok: false, gained: 0, message: vg.error || "保险库未解锁", error: vg.error };
      if (core.isRunning() || webManualBusy) return { ok: false, gained: 0, message: "已有任务或手动操作正在运行，请稍候", error: "已有任务或手动操作正在运行" };
      if (!accounts.get(id)) return { ok: false, gained: 0, message: "账户不存在", error: "账户不存在" };
      webManualBusy = true;
      try {
        return await tasks.taskClaimNow(accounts.context(id));
      } finally {
        webManualBusy = false;
      }
    },

    /** 手动执行一次桌面应用专属任务（仅限手动模式，每账号每天 1 次）；Web/Docker 无外部应用，会返回未安装 */
    async desktopRunManual(id) {
      const vg = core.vaultGuard();
      if (vg) return { ok: false, ran: false, message: vg.error || "保险库未解锁", error: vg.error };
      if (core.isRunning() || webManualBusy) return { ok: false, ran: false, message: "已有任务或手动操作正在运行，请稍候", error: "已有任务或手动操作正在运行" };
      const acc = accounts.get(id);
      if (!acc) return { ok: false, ran: false, message: "账户不存在", error: "账户不存在" };
      webManualBusy = true;
      try {
        // Web/Docker 版同样不经 runAccountGuarded，独立入口要自己绑定账号日志上下文
        return await logger.withContext(id, acc.name, () => require("./runner").runDesktopManual(accounts.context(id)));
      } finally {
        webManualBusy = false;
      }
    },

    /* ------------------------ 日历 / 签到勋章 ------------------------ */
    /**
     * 某账户的日历快照：月视图 + 连续签到 + 勋章计数 + 汇总。
     * 前端日历翻月只传 year/month，主进程按需读 history.json。
     */
    getHistory(id, year, month) {
      try {
        return accounts.context(id).history.snapshot(year, month);
      } catch {
        // 账户不存在或文件损坏时给一个空壳，界面照常渲染而不是白屏
        return { month: { year: year || 0, month: month || 0, days: [], perfect: false, doneDays: 0 }, streak: 0, badges: {}, stats: null, years: [], today: "" };
      }
    },
    chromiumStatus() {
      return { ready: browser.isChromiumReady(), executable: browser.chromiumExecutablePath() };
    },
    installBrowser() {
      // 容器内 Chromium 由镜像 apt 安装（MS_REWARDS_CHROMIUM_FALLBACK 指过去），
      // 且 npm ci --ignore-scripts 跳过了 playwright 自带的浏览器下载，所以这里
      // 没有「下载 Chromium」这回事，直接回 already-ready。
      return { ok: browser.isChromiumReady(), method: "preinstalled", executable: browser.chromiumExecutablePath() };
    },
    async fingerprintStatus() {
      return fpBrowser.status();
    },
    async installFingerprint(opts) {
      if (fingerprintInstallController) return { ok: false, error: "环境拟真浏览器正在下载，请稍候" };
      fingerprintInstallController = new AbortController();
      try {
        const r = await fpBrowser.install({
          force: !!(opts && opts.force),
          // 与桌面端一致：镜像源由全局配置决定
          mirror: globalConfig.get()?.browser?.fingerprint?.mirror,
          signal: fingerprintInstallController.signal,
          // 进度必须转发到 SSE：侧边栏徽章靠 install-progress 显示下载百分比与速度，
          // 不转发的话 Web 端下载 130MB 期间界面毫无反馈（桌面版见 electron-main.js）
          onProgress: (p) => emit("install-progress", p),
        });
        emit("fingerprint-status", await fpBrowser.status());
        return r;
      } finally {
        fingerprintInstallController = null;
      }
    },
    cancelFingerprintInstall() {
      if (!fingerprintInstallController) return { ok: false, error: "当前没有正在下载的环境拟真浏览器" };
      fingerprintInstallController.abort();
      return { ok: true };
    },
    async uninstallFingerprint() {
      const r = fpBrowser.uninstall();
      emit("fingerprint-status", await fpBrowser.status());
      return r;
    },
    // 「检查更新」只查询不下载（0.9.4.18 修：此前按钮直连 install(force) 会重下 181MB）
    checkFingerprintUpdate() {
      return fpBrowser.checkUpdate();
    },
    // 应用本身更新检查：查询 GitHub Releases 最新正式版（自动走 gh-proxy 加速）。
    //
    // 供应链（2026-10-11）：这里也会验 Ed25519 签名（app-update.js 内部做的），
    // Docker 版不下载安装包，但**签名状态要透给界面** —— 用户在 Web 界面
    // 点「查看更新」时应当看得出这个包是不是我们签发过的。
    async checkAppUpdate() {
      return appUpdate.checkAppUpdate(displayVersion());
    },
    // 指定版本的更新日志（Docker 版也能看「当前版本改了什么」）
    releaseNotes(version) {
      return appUpdate.fetchReleaseNotes(String(version || displayVersion()));
    },

    // —— 安全审计 / 策略（2026-10-11 安全中心）——
    // 与 electron-main.js 的 registerIpc() 一一对应，同名方法，
    // 这样界面那份 React 不用改一行就能同时跑在两端。
    securityAuditRecent(limit) {
      try {
        return { ok: true, entries: require("./security-audit").readRecent(Number(limit) || 200) };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    securityAuditClear() {
      try {
        require("./security-audit").clear();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    securityPolicy() {
      try {
        return { ok: true, policy: require("./security-policy").get() };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    securitySetPolicy(next) {
      try {
        return { ok: true, policy: require("./security-policy").set(next) };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    // 运行时版本号（与窗口标题同源；渲染层那份是编译期常量，会分叉）
    getRuntimeVersion() {
      return {
        version: displayVersion(),
        base: String(require("../package.json").version),
        buildNumber: String(require("../package.json").buildNumber ?? ""),
        electron: "",
      };
    },

    // —— 跨客户端汇总（2026-10-11）——
    // 与 electron-main.js 的 cluster:* 通道一一对应；Docker 版没有独立监听端口，
    // 收上报走 server.js 上的 /api/cluster/report（复用主服务端口）。
    async clusterState() {
      try {
        const clusterCfg = (globalConfig.get() || {}).cluster || {};
        const listenPort = Number(process.env.MS_REWARDS_PORT || process.env.PORT) || 25560;
        return {
          ok: true,
          state: clusterService.getState(),
          // Docker 版没有独立端口，收上报挂载在主服务端口上；仅 role=hub 时视为启用接收
          http: { running: clusterCfg.role === "hub", port: listenPort, via: "server" },
          identity: clusterHub.getIdentity(),
          config: clusterCfg,
        };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    async clusterReportNow() {
      try {
        return await clusterService.reportNow({ manual: true });
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    async clusterPushNow() {
      try {
        return await clusterService.pushNow();
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    async clusterTest() {
      try {
        return await clusterSend.testSend();
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    // 配置改完立即重启编排（先停后起，幂等）
    async clusterRestart() {
      try {
        startCluster();
        const s = clusterService.getState();
        return { ok: true, role: s.role, listenPort: Number(process.env.PORT) || 25560 };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },
    clusterClear() {
      try {
        clusterHub.clearAll();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    },

    /* --------------------------- Web 专属 --------------------------- */
    /** 登出：只销毁本浏览器会话，保险库保持解锁，后台任务不受影响 */
    logout() {
      return { ok: true, note: "会话已销毁，保险库仍保持解锁，后台任务不受影响" };
    },
  };

  /** 方法名白名单：防止前端拼错方法名时静默成功 */
  const KNOWN = new Set(Object.keys(methods));
  /** 需要请求上下文（目前只用来源 IP 做壁纸限流）的方法 */
  const CTX_METHODS = new Set(["getBgSrc"]);

  /**
   * @param {string} m 方法名
   * @param {any[]} a 参数数组
   * @param {{ip?: string}} [ctx] 请求上下文，由 server.js 按 HTTP 请求注入
   */
  async function dispatch(m, a, ctx) {
    if (!KNOWN.has(m)) throw new Error(`未知方法: ${m}`);
    const args = Array.isArray(a) ? a : [];
    // IP 显式传参而不是模块级变量：并发 RPC 时后者会被别的请求覆盖，限流就串了
    if (CTX_METHODS.has(m)) return methods[m](...args, ctx);
    return methods[m](...args);
  }

  /**
   * 启动/重启跨客户端汇总编排（Docker 版）。
   *
   * 与 electron-main.js 的 startClusterWork() 对应，差别只在 HTTP 层：
   * 桌面版没有服务端，要自己在主进程开端口；Docker 版直接复用 server.js
   * 已有的 /api/cluster/report 路由，所以这里只做「注入发送器 + 启动编排」。
   *
   * 幂等：clusterService.start() 内部先 stopTimers 再按新配置起，改完配置重调即可。
   */
  function startCluster() {
    clusterService.configure({
      sendReport: (report) => clusterSend.sendReport(report),
    });
    const s = clusterService.start();
    if (s.role === "client" && !String((globalConfig.get() || {}).cluster?.reportUrl || "").trim()) {
      logger.warn("[上报] 客户端模式已启用，但未填汇总机地址 —— 请在设置里补上");
    }
    return s;
  }

  return { dispatch, methods, KNOWN, startAutoPush, pushAccounts, pushChromiumStatus, bgSrc, startCluster };
}

module.exports = { createApi, BG_CACHE_DIR, UPLOAD_DIR, downloadImage };
