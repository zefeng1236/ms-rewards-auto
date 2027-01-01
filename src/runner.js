const accounts = require("./account");
const auth = require("./auth");
const browser = require("./browser");
const logger = require("./logger");
const notify = require("./notify");
const rewards = require("./rewards");
const riskSignals = require("./risk-signals");
const humanize = require("./humanize");
const sp = require("./storage-path");
const nextActivities = require("./rewards-activities");
const desktopCircuit = require("./desktop-circuit");
const desktopRuntime = require("./desktop-runtime");
// 桌面任务自动运行时间段（2026-12-14）：定时/空闲自动路径共用
const desktopWindow = require("./desktop-window");
const codeMark = require("./code-mark");
// 桌面任务收尾：只关本轮 open_in_app 拉起的新浏览器窗口
const desktopBrowserCleanup = require("./desktop-browser-cleanup");
const tasks = require("./tasks");
const plugins = require("./plugins");
const pluginRules = require("./plugin-rules");
const cancel = require("./cancel");
const goals = require("./goals");
const { STATUS } = require("./history");

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * 区域拦截推送：告知当前 IP + 国家/地区、取消说明与下次执行时间。
 * 推送失败只 warn —— 绝不能反过来影响拦截本身。
 *
 * 版式（2026-10-03 用户指定，逐条对应）：
 *   ⚠️ 检测到非中国大陆区域（由 bing 判定），本次任务已取消执行
 *   当前 IP：43.198.88.83    ● Hong Kong/HK(香港/中国香港)
 *   下次执行时间：10-03 13:49
 *
 * 三条硬要求，改版式时别丢：
 *   ① 首行带 ⚠️ 警示符（拦截是中止类通知，要一眼看出事态）
 *   ② IP 与归属地之间：红色点 ● + 4 个空格，**不套括号**
 *      （原来是「当前 IP：x（geo）」，用户要求去掉前后括号）
 *   ③ 归属地本身保留 Hong Kong/HK(香港/中国香港) 这种「英文/代码(中文)」格式
 */
async function pushRegionBlocked(ctx, env) {
  try {
    const next = nextRunTime(ctx);
    const nextText = next
      ? `${pad2(next.getMonth() + 1)}-${pad2(next.getDate())} ${pad2(next.getHours())}:${pad2(next.getMinutes())}`
      : "未启用自动调度（或未登录），请处理后手动运行";
    const ip = env.ip || "未知";
    // geo 已自带国旗（ip-lookup.geoLabel），直接整段使用
    const geo = env.geo || env.ipcc || "未知";
    //
    // 版式（2026-10-09 用户改版）：IP / 归属地 / 运营商**各占一行**，
    // 每行靠图标表达语义，**不带列表圆点**（圆点会和图标挤在一起）。
    // 早先是「当前 IP：x    🔴 geo    🏢 isp」挤在一行，窄屏读起来很费劲。
    //
    // 关于颜色：钉钉 markdown 与企微纯文本都**不支持文字颜色**，
    // 只有企微 markdown 支持 <font color>（见 notify-markdown.weworkBody）。
    // 所以这里用 🟥 红色方块给 IP 行做视觉标记 —— 任何渠道都能看到。
    const lines = [
      `⚠️ ${env.reason || "检测到非中国大陆区域，本次任务已取消执行"}`,
      `🟥 当前 IP：${ip}`,
      geo,
      // 运营商拿不到就整行省略 —— 显示「未知」没有意义，还会让人以为是异常
      ...(env.isp ? [`🏢 ${env.isp}`] : []),
      `🕐 下次执行时间：${nextText}`,
    ];
    await notify.sendText(ctx, "MS积分任务-区域拦截", lines.join("\n"));
  } catch (e) {
    logger.warn(`区域拦截推送失败: ${e.message}`);
  }
}

/** [min,max] 之间的随机整数（含端点） */
function randomBetween(min, max) {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  if (hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/**
 * 运行单个账号（含日志上下文、取消作用域、异常归一化），不抛出。
 *
 * 抽出来给手动批处理与自动守护共用，保证两条路径行为一致：
 *  - 进入时设置取消作用域与日志归属，退出时清理；
 *  - 单账号中止（e.all===false）只让该账号失败，批处理继续；
 *  - 全局中止（e.all）向上传播，由调用方决定停止整个批次。
 *
 * @returns {Promise<{result?:object, aborted?:boolean, abortAll?:boolean, error?:string}>}
 */
/**
 * 把当天结局写进 history.json —— 日历与勋章的唯一写入口。
 *
 * 挂在这一层而不是 runOnce 末尾，是为了覆盖 runOnce 的**所有**出口：
 * IP 非大陆、明确未登录这些中途 return 的分支同样要记一笔，
 * 否则日历上那天是空白，看起来像「没用过」而不是「失败了」。
 *
 * @param {object} ctx 账户上下文（含 history）
 * @param {object|null} result runOnce 的返回值
 * @param {"ok"|"error"|"aborted"} kind 出口类型
 */
function recordDay(ctx, result, kind) {
  try {
    if (!ctx || !ctx.history || typeof ctx.history.record !== "function") return;

    const cfg = ctx.config.get();
    const ev = ctx.state.evaluateDayDone(cfg);
    const total = ev.enabled.length;
    const done = total - ev.pending.length;

    let status;
    if (kind === "error") status = STATUS.ERROR;
    else if (kind === "aborted") status = done > 0 ? STATUS.PARTIAL : STATUS.IDLE;
    else if (!result || result.ok === false) status = STATUS.ERROR;
    else if (ev.done) status = STATUS.DONE;
    else if (done > 0) status = STATUS.PARTIAL;
    else status = STATUS.IDLE;

    // 积分以服务器权威值为准，拿不到才回落本地估算
    const st = ctx.state.get();
    const serverPts = Number(st.todayPointsServer) || 0;
    const points = serverPts > 0 ? serverPts : Number(st.todayPoints) || 0;

    const r = ctx.history.record(undefined, { status, done, total, points });
    if (r && r.awarded && r.awarded.length) {
      logger.success(`🏅 账户「${ctx.name}」获得勋章：${r.awarded.join("、")}`);
    }
  } catch (e) {
    // 历史只是附加价值，绝不能因为它写失败就影响任务本身
    logger.warn(`写入每日历史失败（不影响任务）: ${e.message}`);
  }
}

async function runAccountGuarded(ctx, opts) {
  cancel.setActiveScope(ctx.id);
  cancel.clearScope(ctx.id);
  logger.setContext(ctx.id, ctx.name);
  try {
    const result = await runOnce(ctx, opts);
    recordDay(ctx, result, "ok");
    return { result };
  } catch (e) {
    if (e && e.isAbort) {
      recordDay(ctx, null, "aborted");
      if (e.all) return { aborted: true, abortAll: true, error: "已手动停止" };
      return { aborted: true, error: "此账号任务已被手动停止" };
    }
    logger.error(`账户「${ctx.name}」运行出错: ${e.message}`);
    recordDay(ctx, null, "error");
    return { error: e.message };
  } finally {
    logger.clearContext();
    cancel.setActiveScope(null);
  }
}

/**
 * 执行「桌面应用专属任务」。
 *
 * 与本项目登录态**完全无关**：它驱动的是微软 Rewards 桌面应用自己的会话，
 * 不读本项目的 cookie / access token。所以未登录时也要照跑（见 runOnce 的未登录分支）。
 *
 * 走插件（desktop-app-tasks）：代码稳定，行为参数来自规则文件，每天可从 GitHub 热更新。
 * 单条任务失败不能拖垮整轮，这里兜住异常并返回可读原因。
 *
 * @param {object} ctx 账户上下文
 * @param {{ forceDesktop?: boolean }} [opts] forceDesktop=true 绕过门禁/冷却（空闲触发器
 *        自动跑、或用户点系统通知授权跑时用）；此时不再判空闲，直接执行。
 * @returns {Promise<object>} 结果对象（status / gained / points / reason / notInstalled …）
 */
async function runDesktopTask(ctx, opts = {}) {
  // 桌面任务有三个独立入口（空闲触发 / 通知授权 / 手动按钮）都不经过 runAccountGuarded，
  // 不自己绑定账号上下文的话，插件日志只会落 app.log，账户详情页按 id 取日志拿到空数组。
  // withContext 结束时恢复外层上下文：任务链里调用时 runAccountGuarded 已经设过账号。
  return logger.withContext(ctx && ctx.id, ctx && ctx.name, () => runDesktopTaskInner(ctx, opts));
}

/** runDesktopTask 执行体；账号上下文由上方 wrapper 绑定并在结束时恢复 */
async function runDesktopTaskInner(ctx, opts = {}) {
  try {
    const plugin = plugins.get("desktop-app-tasks");
    if (!plugin) return { status: "retry", reason: "插件 desktop-app-tasks 不可用" };
    const { rules } = await pluginRules.ensureRules(plugin, { log: (m) => logger.info(m) });

    // 触发方式（2026-11-19 用户定三模式，「默认先通知」）：
    //   notify ——（默认）不自动跑，空闲时由主进程发系统通知，用户点通知授权（forceDesktop）才跑；
    //   auto   —— 键鼠空闲 ≥ idleMinutes 才自动跑；
    //   manual —— 仅限手动：自动路径（定时/空闲）一律不跑，只有账户详情「执行桌面任务」
    //             按钮（runDesktopManual，按账号每天 1 次）才执行。
    // 驱动每做一项就重启一次应用、必然弹窗抢焦点，所以只在用户不在时跑（manual 则只在用户主动点时跑）。
    const cfg = ctx && ctx.config ? ctx.config.get() : {};
    const dt = (cfg && cfg.desktopTask) || {};
    // 显式 auto/manual 原样保留；缺失或非法值回落 notify —— 与 config.js DEFAULTS 默认值一致
    const mode = dt.mode === "auto" || dt.mode === "manual" ? dt.mode : "notify";
    const idleMinutes = desktopRuntime.normalizeIdleMinutes(dt.idleMinutes);

    if (!opts.forceDesktop) {
      // 自动运行时间段（2026-12-14）：段外定时任务轮也不跑桌面任务。
      // deferred 让熔断不把它算作失效（与 manual / notify 的 modeSkip 同款）。
      const win = desktopWindow.desktopWindowAllows(dt.activeWindow, new Date());
      if (!win.allowed) {
        return {
          status: "skip",
          deferred: true,
          modeSkip: "运行时间段",
          reason: `不在自动运行时间段（${win.reason}），桌面任务暂不执行`,
        };
      }
      // 共享冷却：空闲触发器与账户定时都可能进来，防止同一台机器短时间双跑。
      if (desktopRuntime.desktopInCooldown(Date.now())) {
        return { status: "skip", deferred: true, reason: "桌面任务近期已执行（冷却中），稍后再试" };
      }
      // 仅限手动模式（2026-11-19 用户定）：定时/空闲自动路径一律不跑。
      // modeSkip = 模式性跳过，汇总文案与「用户在用电脑」的延后区分开；
      // deferred 让熔断不把它算作失效（模式限制不是脚本失效）。
      if (mode === "manual") {
        return {
          status: "skip",
          deferred: true,
          modeSkip: "仅限手动",
          reason: "仅限手动模式：请点「执行桌面任务」按钮手动运行（每天 1 次）",
        };
      }
      if (mode === "notify") {
        return {
          status: "skip",
          deferred: true,
          modeSkip: "通知授权",
          reason: "通知授权模式：空闲时发系统通知，点通知后才执行",
        };
      }
      const idle = desktopRuntime.readUserIdleMinutes();
      if (desktopRuntime.shouldDeferForIdle(idle, idleMinutes)) {
        return {
          status: "skip",
          deferred: true,
          reason: `用户正在使用电脑（空闲 ${Math.floor(idle)} 分钟 < ${idleMinutes} 分钟），桌面任务延后到空闲时自动执行`,
        };
      }
    }

    // 任务前先记一份浏览器窗口基线：收尾只关「本轮新拉起」的进程主窗口，
    // 绝不碰用户原有窗口/标签页（见 desktop-browser-cleanup.js 安全边界）。
    const browserBaseline = await desktopBrowserCleanup.snapshot().catch(() => []);
    let result;
    try {
      result = await plugin.module.run(ctx, rules, { onLog: (m) => logger.info(m) });
    } finally {
      // 无论成功 / 失败 / 取消都要收尾，别让 open_in_app 拉起的浏览器窗口残留
      try {
        const closed = await desktopBrowserCleanup.closeNew(browserBaseline);
        if (closed.length) {
          // 措辞按事实说：PID 差集只能证明「任务期间新增」，不能证明一定是 open_in_app 拉起的
          // （2026-12-14 实测边界：用户在任务期间自己新开浏览器进程也会进差集）。
          // 失败轮同样会走到这里（try/finally 清理），别让玩家误以为任务跑完了。
          logger.info(`桌面任务收尾：已按 PID 差集关闭本轮期间新增的浏览器窗口（PID ${closed.join(",")}）`);
        }
      } catch (e) {
        logger.warn(`桌面任务收尾关闭浏览器窗口失败（不影响任务结果）: ${String((e && e.message) || e).slice(0, 80)}`);
      }
    }

    // 只有「真跑通」才记 30 分钟共享冷却并 stop() 结束 Rewards 进程。
    // ⚠️ 2026-12-18 真机日志实证：EPERM 启动失败时插件返回 {status:"retry"}，
    //    旧写法用 !disabled && !delayed 的负黑名单把它当成真跑过 →
    //    ① 写冷却，下一轮提示「近期已执行（冷却中）」，失败被当成完成；
    //    ② stop() 反过来把用户原本开着的桌面应用关掉。
    //    与 runDesktopManual 的当日额度账本共用 desktopRunSucceeded 正白名单口径。
    if (desktopRunSucceeded(result)) {
      desktopRuntime.markDesktopRun(Date.now());
      try {
        const desktopApp = require("./desktop-app");
        await desktopApp.stop();
      } catch (e) {
        logger.warn(`桌面任务结束后关闭 Rewards 应用失败（不影响结果）: ${String((e && e.message) || e).slice(0, 80)}`);
      }
    } else if (result && (result.status === "retry" || result.status === "error")) {
      logger.info(`桌面任务未跑通（${result.status}），不记运行冷却、不结束用户原有 Rewards 应用实例`);
    }
    return result;
  } catch (e) {
    // 2026-11-29：这里原来静默 return，用户看到 toast「spawn EPERM」但导出日志里
    // 一条记录都没有，无法判案。错误必须落日志（含账号上下文，wrapper 已绑定）。
    const msg = String((e && e.message) || e).slice(0, 120);
    logger.error(`桌面任务执行异常: ${msg}`);
    return { status: "error", error: msg };
  }
}

/**
 * 「仅限手动」模式的手动执行入口（2026-11-19 用户定：每天手动执行 1 次）。
 *
 * 与空闲触发（auto/notify）共用 runDesktopTask(forceDesktop) —— 手动点按钮就是要跑，
 * 不再判空闲、不看触发模式；但**按账号按天账本**限每天 1 次（state.lastDesktopManualDate）：
 * 驱动每做一项就重启一次 Rewards 应用，反复手点既打扰又有账号风险（用户要求每天一次）。
 *
 * 账本只在「真跑了」之后写（跟 markDesktopRun 同一收口条件）：
 * 未安装 / 未登录 / 闸门延后 / 模式跳过都不消耗当日额度 —— 否则用户装好应用后
 * 今天反而不能再手动跑一次。另共享 30 分钟冷却：刚被自动/通知跑过就别立刻再驱动。
 *
 * @param {object} ctx 账户上下文
 * @returns {Promise<{ok:boolean, ran:boolean, message:string, error?:string, todayUsed?:boolean}>}
 *   ran=true 表示真驱动了应用；todayUsed=true 表示当日额度已用过、本次未执行
 */
async function runDesktopManual(ctx) {
  // 手动按钮是独立入口（不经 runIds / runAccountGuarded），同样要绑定账号上下文；
  // 内部还会调 runDesktopTask，两层 withContext 嵌套时各自恢复外层，互不干扰。
  return logger.withContext(ctx && ctx.id, ctx && ctx.name, () => runDesktopManualInner(ctx));
}

/** runDesktopManual 执行体；账号上下文由上方 wrapper 绑定并在结束时恢复 */
async function runDesktopManualInner(ctx) {
  try {
    const state = ctx.state;
    const todayNum = Number(state.getDateNum());
    if (Number(state.get().lastDesktopManualDate || 0) === todayNum) {
      return { ok: true, ran: false, todayUsed: true, message: "今天已手动执行过桌面任务（每天 1 次），明天再来" };
    }
    if (desktopRuntime.desktopInCooldown(Date.now())) {
      return { ok: true, ran: false, message: "桌面任务近期已执行（冷却中），稍后再试" };
    }
    const result = await runDesktopTask(ctx, { forceDesktop: true });
    // 只有真跑了才消耗当日额度。
    // ⚠️ 2026-11-20 真机抓到的 bug：原来用「排除已知跳过字段」的负黑名单，
    // 但 desktop-app.js 连续未就绪返回的是 {status:"retry", reason:"桌面应用未就绪"}，
    // 没有 notInstalled 等标记 → 被误判成真跑了、白白消耗当日额度。
    // 改成正白名单：只有插件明说 status:"done" 才算真跑，其余（retry/skip/error/
    // 未安装/未登录/冷却/仅限手动…）一律不记账。新增跳过态也不会再漏。
    const ran = desktopRunSucceeded(result);
    if (ran) {
      state.get().lastDesktopManualDate = todayNum;
      state.save();
    }
    return {
      ok: !(result && (result.status === "error" || result.status === "retry")),
      ran,
      message: formatDesktopLine(result),
      ...(result && result.error ? { error: result.error } : {}),
    };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 120);
    logger.error(`手动执行桌面任务异常: ${msg}`);
    return { ok: false, ran: false, message: `执行失败：${msg}`, error: msg };
  }
}

/**
 * 把桌面任务结果转成汇总行文案（正常流程与「未登录」分支共用，保证说法一致）。
 *
 * 必须把「未启用 / 未安装 / 应用没起来 / 点了没到账 / 完成 N 项」分开说，
 * 合并成一句「未运行」会让用户以为程序漏跑了。
 */
/**
 * 「这一轮桌面任务真的跑通了吗」—— 全局唯一判据（正白名单）。
 *
 * 插件失败/跳过态会不断新增（retry / skip / error / notInstalled / notLoggedIn /
 * 冷却 / 模式跳过…），负黑名单「排除已知跳过字段」必然漏判：
 * 2026-11-20 在 runDesktopManual 修过一次（当日额度被白消耗），
 * 2026-12-18 又在 runDesktopTaskInner 的冷却写入上踩到同一个坑。
 * 只有插件明说 status:"done" 才算真跑，其余一律不记冷却 / 不消耗额度 / 不 stop。
 */
function desktopRunSucceeded(r) {
  return !!(r && r.status === "done");
}

function formatDesktopLine(r) {
  if (!r) return "未运行";
  // 闸门关闭（紧急回滚时）才可能出现：老配置里 desktopApp 可能还是 true。
  // 不能报「未启用」（那是用户的选择）或「未运行」（像故障），要说清功能没开放。
  if (r.delayed) return "暂缓上线";
  if (r.disabled) return "未启用";
  // 模式性跳过（手动/通知授权）与「用户在用电脑」的延后必须分开说，
  // 否则 manual 模式每轮汇总都显示「延后(用户在使用电脑…)」，像程序坏了。
  if (r.manualDaily) return "今日已手动执行过（每天 1 次）";
  if (r.modeSkip) return `未运行(${r.modeSkip}模式，自动路径不触发)`;
  if (r.deferred) return "延后(用户在使用电脑，空闲时自动跑)";
  if (r.notInstalled) return "跳过(未安装 Rewards 应用)";
  // 桌面应用自己没登录：与本项目登录态无关，跳过即可，不要当成项目故障
  if (r.notLoggedIn) return `跳过(Rewards 桌面应用未登录)`;
  if (r.status === "retry") return `未完成(${r.reason || "应用未就绪"})`;
  if (r.status === "error") return `失败(${r.error || "未知错误"})`;
  // 兑换类「最后领取」阶段自动化不计分，必须明确提示需人工去应用里领取，
  // 否则用户只会看到「今日无可做项」，以为程序漏跑了（2026-11-12 用户定）。
  const manualTail = r.manual > 0 ? ` ｜ ${r.manual} 项需人工领取` : "";
  if (r.gained > 0) return `完成 ${r.gained} 项 +${r.points || 0} 分${manualTail}`;
  // 点到了但没到账：必须如实说，不能算成「完成」
  if (r.clicked > 0) return `已点击 ${r.clicked} 项但未到账${manualTail}`;
  return (r.reason || "今日无可做项") + manualTail;
}

/**
 * 取出「该写进通知的具体错误内容」。
 *
 * 用户要求：桌面任务跳过/出错时，通知里要能直接看到原因，
 * 而不是只有一句「未运行」逼他自己去开应用排查。
 */
function desktopDetailOf(r) {
  if (!r) return "";
  // detail 是「比摘要更具体的现场信息」（页面 URL / 页面内容）
  if (r.detail) return String(r.detail).slice(0, 200);
  if (r.status === "error") return String(r.error || "未知错误").slice(0, 200);
  // retry 的原因已经写进摘要括号里，再列一遍只是噪音
  return "";
}

/**
 * 运行单个账户的全部任务
 * @param {object} ctx 账户上下文
 * @param {{interactive?: boolean}} [opts]
 */
async function runOnce(ctxRaw, opts = {}) {
  const interactive = !!opts.interactive;
  // 「立即一次性完成全部」模式：忽略单次执行数量限制（limits.read/promos），
  // 一轮把当天的任务全部做完。
  // 用派生 ctx 而不是直接改 accounts.context() 返回的对象 —— 那个对象可能被复用，
  // 原地写 force 会让之后的定时运行也被"解锁限制"，等于开关关不掉。
  const ctx = opts.force === true ? { ...ctxRaw, force: true } : ctxRaw;
  if (opts.force === true) logger.info("已进入「一次性完成」模式：本轮忽略单次执行数量限制");
  const cfg = ctx.config.get();
  const state = ctx.state;
  const result = { account: { id: ctx.id, name: ctx.name }, tasks: {}, ok: true, reason: "" };

  logger.setTag(`[${ctx.name}]`);
  logger.info(`===== 开始运行账户「${ctx.name}」 =====`);
  // 代码改动标识：同版本号内改过核心逻辑时，靠这行区分跑的是哪份代码（见 code-mark.js）
  logger.info(`代码标识: ${codeMark.CODE_MARK}`);
  // 跨天先清零每日累计字段，否则昨天的 signPoint/readPoint/promosPoint 会继续累加
  if (state.resetIfNewDay()) {
    logger.info("检测到新的一天，已重置每日积分累计");
  }
  state.get().lastRunDate = state.getDateNum();
  state.save();

  // 拟人化静默时段与当天去重（按账号独立账本，仅在显式开启时生效）
  if (!opts.force && cfg.humanize && cfg.humanize.enabled === true) {
    const qWait = humanize.quietWaitMs(cfg.humanize.quietHours, Date.now());
    if (qWait > 0) {
      result.ok = true;
      result.skipped = true;
      result.reason = `处于静默时段，约 ${Math.ceil(qWait / 60000)} 分钟后恢复`;
      logger.info(`账户「${ctx.name}」${result.reason}`);
      return result;
    }
    if (
      cfg.humanize.skipWhenCompletedToday !== false &&
      humanize.shouldSkipRunToday({ dir: sp.resolve("humanize"), accountId: ctx.id, enabled: true })
    ) {
      result.ok = true;
      result.skipped = true;
      result.reason = "拟人化策略：今日已完成过任务，跳过重复运行";
      logger.info(`账户「${ctx.name}」${result.reason}`);
      return result;
    }
  }

  // 1. 区域检查
  const env = await rewards.mainlandCheck(ctx);
  if (!env.ok) {
    result.ok = false;
    result.reason = env.reason || "IP 非中国大陆，任务已停止";
    state.get().lastResult = result.reason;
    state.save();
    logger.error(result.reason);
    // 拦截也推送：IP / 归属地 / 取消说明 / 下次执行时间（推送失败只 warn，不影响拦截）
    await pushRegionBlocked(ctx, env);
    return result;
  }

  // 2. 获取 access token（签入/阅读/App 签到需要）。
  // ⚠️ 条件必须含 appCheckIn：只开 App 签到、关掉签入/阅读时，漏了它就拿不到 token，
  // 签到会永远 skip(unauthorized)（2026-11-29 核对任务链时发现）。
  let token = null;
  if (cfg.tasks.sign || cfg.tasks.read || cfg.tasks.appCheckIn) {
    token = await auth.ensureAccessToken(ctx, interactive);
  }
  cancel.throwIfAborted();

  // 3. 同步浏览器 Cookie（活动/搜索依赖，顺带刷新登录态）
  // null = 没能判定（同步失败，沿用旧行为继续跑）；true/false = 明确判定
  let loggedIn = null;
  try {
    const sync = await browser.syncCookies(ctx);
    loggedIn = !!sync.loggedIn;
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.warn(`Cookie 同步失败: ${e.message}`);
  }
  cancel.throwIfAborted();

  // 明确判定为「未登录」时直接收工：后面的签入/阅读/活动/搜索全部依赖登录态，
  // 硬跑只会把「未授权」的空结果写回状态，还会在未登录的帮助页上点一堆无效入口
  // （既拿不到分，又白搭一轮时间，日志里也全是误导性的"已点击领取入口"）。
  if (loggedIn === false) {
    result.ok = false;
    result.reason = "未登录，已跳过本轮任务";
    state.get().lastResult = "未登录：请先在账户里点「授权登录」";
    state.save();
    logger.warn(`账户「${ctx.name}」未检测到登录态，跳过本轮全部任务（请先点「授权登录」）`);
    return result;
  }

  // 3.5 风控信号（2026-11-17）：微软会在 dashboard/earn 下发机器人评分与
  // userWarnings。命中明确警告时整轮暂停 —— 继续自动化只会加重降权。
  // 判据保守：解析失败、未知警告、只有高分值都一律放行，绝不误伤账号。
  try {
    const snap = await rewards.getRewardsInfo(ctx);
    const verdict = riskSignals.shouldPauseAccount(snap && snap.risk);
    if (verdict.pause) {
      result.ok = false;
      result.reason = verdict.reason;
      state.get().lastResult = verdict.reason;
      state.save();
      logger.warn(`账户「${ctx.name}」${verdict.reason}`);
      // 推送失败只 warn，不能反过来影响暂停本身
      await notify.sendText(ctx, "⚠️ 账号风控提醒", verdict.reason).catch(() => {});
      return result;
    }
    const implicitVerdict = riskSignals.evaluateAccountRisk(snap && snap.risk, {
      pauseOnImplicit: !(cfg.humanize && cfg.humanize.pauseOnImplicitRisk === false),
    });
    if (implicitVerdict.pause) {
      result.ok = false;
      result.reason = implicitVerdict.reason;
      state.get().lastResult = implicitVerdict.reason;
      state.save();
      logger.warn(`账户「${ctx.name}」${implicitVerdict.reason}`);
      await notify.sendText(ctx, "⚠️ 账号隐性风控提醒", implicitVerdict.reason).catch(() => {});
      return result;
    }
    if (snap && snap.risk && snap.risk.observed) {
      logger.info(`风控观测: 警告=${snap.risk.warnings.join(",") || "无"} | 机器人评分=${snap.risk.botScore ?? "未知"}`);
    }
  } catch (e) {
    logger.warn(`风控信号检查失败（已放行）: ${String((e && e.message) || e).slice(0, 100)}`);
  }
  cancel.throwIfAborted();

  // 3.6 新版 Rewards 活动盘点（2026-11-17 真机抓包后的数据层）。
  // 默认**只读**：拉一次 /api/getuserinfo，列出 punchcard / 连胜保护 / 视觉搜索等待办，
  // 不向账号发任何 POST。写操作会真实动积分，必须显式传 runNextActivities:true。
  try {
    if (opts.runNextActivities === undefined && cfg.activities && cfg.activities.autoExecute === true) {
      opts = { ...opts, runNextActivities: true };
    }
    const nr = await nextActivities.runActivities(ctx, { dryRun: opts.runNextActivities !== true });
    if (nr.ok && nr.implicitLimited) {
      const impV = riskSignals.evaluateAccountRisk(
        { warnings: nr.warnings || [], botScore: nr.botScore, implicitLimited: nr.implicitLimited },
        { pauseOnImplicit: !(cfg.humanize && cfg.humanize.pauseOnImplicitRisk === false) }
      );
      if (impV.pause) {
        result.ok = false;
        result.reason = impV.reason;
        state.get().lastResult = impV.reason;
        state.save();
        logger.warn(`账户「${ctx.name}」${impV.reason}`);
        await notify.sendText(ctx, "⚠️ 账号隐性风控提醒", impV.reason).catch(() => {});
        return result;
      }
    }
    if (nr.ok) {
      logger.info(
        `活动盘点(${nr.dryRun ? "只读" : "执行"}): 待办 ${nr.pending.length} 项 [${nextActivities.summarizePending(nr.pending)}]` +
        ` | punchcard ${nr.punchCardCount} 个 | 连胜保护 ${nr.streakProtection && nr.streakProtection.on ? "已开启" : "未开启"}`
      );
      if (!nr.dryRun) {
        const okCount = nr.executed.filter((e) => e.ok).length;
        // ⚠️ HTTP 2xx 只代表「请求被接受」，不等于计分。真机 11-17 实证：
        //    POST 200 但积分与 punchcard 都没变。必须按服务器复核结果说话，且不重试。
        logger.info(
          `活动执行: 上报 ${okCount}/${nr.executed.length} 项（HTTP 2xx），` +
          `服务器${nr.confirmed ? "已确认计分" : "未确认计分（已按冷却停止重试）"}，` +
          `复核可用积分=${(nr.after && nr.after.availablePoints) ?? "未知"}`
        );
      }
    } else {
      logger.warn(`活动盘点不可用: ${nr.reason}`);
    }
  } catch (e) {
    logger.warn(`活动盘点失败（不影响主流程）: ${String((e && e.message) || e).slice(0, 100)}`);
  }
  cancel.throwIfAborted();

  // 每个任务完成后增量保存今日合计，避免在搜索长等待中被中断时数据全丢。
  // ⚠️ 必须定义在 App 签到之前：签到是任务链第一步，结束后立刻调用本函数；
  // 用 const 定义在后面会命中 TDZ（Cannot access 'persistSummary' before initialization），
  // 2026-11-29 19:59 真机日志已实证。
  const persistSummary = (extra) => {
    const g = state.get();
    const sp = Number.isFinite(g.signPoint) ? g.signPoint : 0;
    const rp = Number.isFinite(g.readPoint) ? g.readPoint : 0;
    const dp = Number.isFinite(g.dailyPoint) ? g.dailyPoint : 0;
    const pp = Number.isFinite(g.promosPoint) ? g.promosPoint : 0;
    const srp = Number.isFinite(g.searchPoint) ? g.searchPoint : 0;
    // 服务器权威值可用时不要用本地累加覆盖（promosPoint/dailyPoint 是累计值，会虚高）
    const server = Number.isFinite(g.todayPointsServer) ? g.todayPointsServer : 0;
    g.todayPoints = server > 0 ? server : Math.max(0, sp) + rp + dp + pp + srp;
    if (extra) Object.assign(g, extra);
    state.save();
  };

  // 4. 顺序执行任务（签入/阅读依赖 access token，无 token 则跳过并提示授权）
  /**
   * 每天首次运行：检查一次「可领取」是否达到阈值（2026-11-04 用户定的默认规则）。
   *
   * 与下面的定时领取**互相独立**：不看 shouldRunClaim 的天数节流，
   * 只看「今天这个时机查过没有」+「可领取是否 ≥ threshold（默认 300）」。
   * 放在任务链最前面：趁早把攒够的积分领掉，后面任务出错也不影响这一步。
   */
  // App 每日签到 = 任务链第一步（2026-11-29 用户定「手机签到改成第一步」）。
  // 累积「使用必应 APP 签到 / 连续签到到必应用 7 天」升级活动；开关 tasks.appCheckIn。
  // 硬前置保留在它之前：区域拦截 / 取 token / 登录态判定 / 风控暂停 ——
  // 签到是写请求，不能绕过这四道保护抢跑。
  const rAppCheckIn = token ? await tasks.taskAppCheckIn(ctx, token) : { status: "skip", gained: 0, unauthorized: true };
  result.tasks.appCheckIn = rAppCheckIn;
  persistSummary();
  cancel.throwIfAborted();

  if (cfg.tasks.claim) {
    try {
      const rStart = await tasks.taskClaimByThreshold(ctx, { trigger: "start" });
      if (rStart && rStart.status !== "skip") {
        logger.info(`🎁 首次运行检查：${rStart.reason || `+${rStart.gained || 0} 分`}`);
      }
    } catch (e) {
      logger.warn(`首次运行阈值检查失败: ${String((e && e.message) || e).slice(0, 100)}`);
    }
    cancel.throwIfAborted();
  }

  // Cookie 同步后尝试拉取一次总积分与今日合计（即使后续任务被中断也能显示余额）
  try {
    const info0 = await rewards.getRewardsInfo(ctx);
    if (info0 && info0.ok) {
      const g = state.get();
      if (info0.balance > 0) g.lastBalance = info0.balance;
      if (Number.isFinite(info0.todayTotal)) g.todayPointsServer = info0.todayTotal;
      // 无条件写入搜索进度（国区 m.max 为 0，用 >0 判断会导致永不更新）
      if (info0.pc) g.pc = { progress: info0.pc.progress, max: info0.pc.max };
      if (info0.m) g.m = { progress: info0.m.progress, max: info0.m.max };
      state.save();
    }
  } catch {}

  const rSign = token ? await tasks.taskSign(ctx, token) : { status: "skip", point: -1, unauthorized: true };
  result.tasks.sign = rSign;
  persistSummary();
  cancel.throwIfAborted();
  // 签到任务执行成功后清理浏览器缓存（保留登录 Cookie）；跳过/失败时不清。
  // best-effort：失败仅告警，不影响后续任务
  if (token && rSign && rSign.status === "done") await browser.clearBrowserCache(ctx);
  const rRead = token ? await tasks.taskRead(ctx, token) : { status: "skip", point: 0, unauthorized: true };
  result.tasks.read = rRead;
  persistSummary();
  cancel.throwIfAborted();
  // 每日活动（dashboard dailySet），默认关闭，由 tasks.daily 控制
  const rDaily = cfg.tasks.daily ? await tasks.taskDaily(ctx) : { status: "skip", disabled: true };
  result.tasks.daily = rDaily;
  persistSummary();
  cancel.throwIfAborted();
  const rPromos = await tasks.taskPromos(ctx);
  result.tasks.promos = rPromos;
  persistSummary();
  cancel.throwIfAborted();
  // 定期收取积分：默认关闭（tasks.claim），开启后每周自动点一次「领取」（内部 7 天节流）
  const rClaim = cfg.tasks.claim ? await tasks.taskClaimRewards(ctx) : { status: "skip", disabled: true };
  result.tasks.claim = rClaim;
  persistSummary();
  cancel.throwIfAborted();
  // 桌面应用专属任务（2026-10-31）：
  // 这类活动标着「必须在本应用内完成」，用本项目自带浏览器去做一律不计分
  // （程序化导航会被 Bing 附加 dmreload=1，服务端判定为非用户访问）。
  // 所以它独立于其它任务，走外部进程驱动（src/desktop-app.js）。
  let rDesktopApp;
  // 发布闸门（2026-11-18 已解除，保留作紧急回滚）：闸门关时直接 skip，连外部程序都不启动。
  // 注意这里判的是「闸门」而不是「用户开关」：老配置里 desktopApp 可能还是 true，
  // 光看开关会照跑，而界面上这个入口已经是灰的。
  if (cfg.tasks.desktopApp && require("./feature-gates").desktopAppGate().allowed) {
    rDesktopApp = await runDesktopTask(ctx);
  } else if (cfg.tasks.desktopApp) {
    rDesktopApp = { status: "skip", reason: "功能暂缓上线", delayed: true };
  } else {
    rDesktopApp = { status: "skip", disabled: true };
  }
  result.tasks.desktopApp = rDesktopApp;
  // 熔断（2026-11-18）：连续多次跑不通就自动关掉执行开关，避免每轮白跑、
  // 反复重启用户开着的 Rewards 应用。推送失败不能反过来影响熔断本身。
  try {
    // 熔断阈值也走同一份远程规则：ensureRules 刚写过当天缓存，这里同步读、不再联网。
    let circuitOpts = {};
    try {
      const dp = plugins.get("desktop-app-tasks");
      if (dp) circuitOpts = desktopRuntime.circuitOptions(pluginRules.getEffectiveRules(dp));
    } catch { /* 插件不可用时回退内置默认 3 次 */ }
    const cb = desktopCircuit.record(ctx, rDesktopApp, circuitOpts);
    if (cb.tripped && !cb.already) {
      const msg =
        `桌面专属任务连续 ${cb.consecutive} 次未跑通（最近原因：${cb.lastReason}），` +
        `已自动关闭该任务开关。修复后请到「任务全局设置」里重新打开。`;
      logger.warn(`账户「${ctx.name}」${msg}`);
      await notify.sendText(ctx, "⚠️ 桌面专属任务已自动停用", msg).catch(() => {});
    }
  } catch (e) {
    logger.warn(`桌面任务熔断检查失败（已放行）: ${String((e && e.message) || e).slice(0, 100)}`);
  }
  persistSummary();
  cancel.throwIfAborted();
  const rSearch = await tasks.taskSearch(ctx);
  result.tasks.search = rSearch;

  // 5. 获取最新积分并汇总
  let balance = state.get().lastBalance || 0;
  let serverToday = 0; // 服务器返回的今日已得积分（权威值）
  try {
    const info = await rewards.getRewardsInfo(ctx);
    if (info && info.ok) {
      if (info.balance > 0) balance = info.balance;
      if (Number.isFinite(info.todayTotal) && info.todayTotal > 0) serverToday = info.todayTotal;
    }
  } catch {}

  const signPoint = state.get().signPoint;
  const readPoint = state.get().readPoint;
  const dailyPoint = state.get().dailyPoint || 0;
  const promosPoint = state.get().promosPoint;
  // 今日合计：服务器权威值绝对优先。
  // promosPoint/dailyPoint 记录的是「已完成活动累计总分」，不等于当日增量，
  // 因此本地累加只能在拿不到服务器值时兜底，不可与服务器值取 max。
  const searchPoint = state.get().searchPoint || 0;
  const localTotal = Math.max(0, signPoint) + readPoint + dailyPoint + promosPoint + searchPoint;
  const todayTotal = serverToday > 0 ? serverToday : localTotal;

  const lines = [];

  // 签入：以「今日是否已完成」为准，不要只看分数。
  // retry（跑了但被接口挡住）必须与「未运行」区分开，否则用户看到「未运行」
  // 会以为程序根本没执行，而实际上失败原因就写在任务返回的 reason 里。
  //
  // ⚠️ 「已签入」后**不要再断言"无额外奖励"**（2026-10-09 用户纠正）：
  // 微软的每日签到奖励分是**变值**（随机/递增档位），signPoint 只在
  // 本次接口调用当场返回了 `activity.p` 时才拿得到真值；以下两条路径拿不到：
  //   ① taskSign 走 skip 分支（今天已签过 / 开关关闭）—— 沿用上一次的值；
  //   ② 跨天重置把 signPoint 归 -1，被 tasks.js 修正成 0（"知道已签、不知分多少"）。
  // 此时写"无额外奖励"等于凭空断言一个没查到的结论，用户看到会以为签到不给分。
  // 正确做法：拿不到分就只说"已签入"，不修饰。
  const signDone = state.isTaskDoneToday("sign");
  lines.push(
    `📅 签入: ${
      signDone
        ? signPoint > 0
          ? `已签入 +${signPoint} 分`
          : "已签入"
        : rSign.unauthorized
        ? "跳过(未授权)"
        : rSign.status === "retry"
        ? `未完成(${rSign.reason || "接口异常"})`
        : rSign.status === "error"
        ? `失败(${rSign.error || "未知错误"})`
        : "未运行"
    }`
  );

  // App 签到与总连续天数（2026-11-29 用户反馈补）：
  // 让「连续签到 / 连续搜索到底涨没涨」在每日汇总里直接可见，不再只能去微软页面猜。
  const ciPoint = Number(state.get().appCheckInPoint) || 0;
  lines.push(
    `📱 App 签到: ${
      rAppCheckIn.disabled
        ? "未启用"
        : rAppCheckIn.unauthorized
        ? "跳过(未授权)"
        : rAppCheckIn.status === "done"
        ? `已签到 +${ciPoint} 分`
        : rAppCheckIn.doneToday
        ? "今日已签到"
        : rAppCheckIn.status === "error"
        ? `失败(${rAppCheckIn.error || "未知错误"})`
        : "未运行"
    }`
  );
  const streakDays = Number(state.get().streakDays) || 0;
  if (streakDays > 0) lines.push(`🔥 连续天数: ${streakDays} 天（微软总 streak）`);

  // 阅读：按需求改成显示篇数而不是分数
  const ra = state.get().readArticles || {};
  const raDone = Number(ra.done) || 0;
  const raTotal = Number(ra.total) || 0;
  const readDone = state.isTaskDoneToday("read");
  lines.push(
    `📖 阅读: ${
      rRead.keepAlive
        ? `当月无需执行阅读任务 · 每日保活 ${Number(rRead.keepAliveDone) || 0}/${Number(rRead.keepAliveTarget) || 0} 篇`
        : readDone || raDone > 0
        ? raTotal > 0
          ? `${raDone}/${raTotal} 篇`
          : `${raDone} 篇`
        : rRead.unauthorized
        ? "跳过(未授权)"
        : rRead.status === "retry"
        ? `未完成(${rRead.reason || "接口异常"})`
        : rRead.status === "error"
        ? `失败(${rRead.error || "未知错误"})`
        : "未运行"
    }`
  );

  // 每日活动：同样区分「今天没有这组活动」与「没跑」（旧逻辑把两者都写成"未运行"）
  if (cfg.tasks.daily) {
    const dailyDone = state.isTaskDoneToday("daily");
    let dailyText;
    if (dailyDone) {
      // dailyPoint 为 0 只说明"已做但本次没拿到分数明细"，不追加" +N 分"
      dailyText = dailyPoint > 0 ? `已完成 +${dailyPoint} 分` : "已完成（今日无额外积分）";
    } else if (rDaily.status === "error") {
      dailyText = `失败(${rDaily.error || "未知错误"})`;
    } else {
      dailyText = "未运行";
    }
    lines.push(`📆 每日活动: ${dailyText}`);
  }

  // 积分活动：必须区分「今天本来就没有活动」与「今天还没跑」。
  //
  // ⚠️ 旧逻辑只看 promosPoint>0，否则一律写"未运行" —— 逻辑错误（2026-10-09 用户指出）：
  // taskPromos 在 earn 页当天**确实一条活动都没有**时会走 `totalNewTasks < 1` 分支，
  // 返回 {status:"done", points:0} 并 setTaskDone。这是「已完成，今天无此任务」，
  // 跟「未运行」是两回事：写"未运行"会让用户以为程序漏跑了、去排查故障，
  // 而实际上今天压根就没活动可做。
  //
  // 判据（按可信度从高到低）：
  //   开关关 → 未启用（不是"未运行"）
  //   status=done/skip+已完成标记 → 今日无此任务（earnMax=0）或已得分
  //   status=partial → 做了 N 分，还剩 M 个（留给下轮，不是未运行）
  //   status=error/retry → 如实报错
  //   其余（真没跑）→ 未运行
  const promosDone = state.isTaskDoneToday("promos");
  let promosText;
  if (!cfg.tasks.promos) {
    promosText = "未启用";
  } else if (promosPoint > 0) {
    // partial 时把剩余数量也说清楚，否则用户看到"已完成"却下一轮又跑一遍会以为有 bug
    promosText =
      rPromos.status === "partial" && rPromos.pending > 0
        ? `${promosPoint} 分(累计)，还剩 ${rPromos.pending} 个`
        : `${promosPoint} 分(累计)`;
  } else if (promosDone || rPromos.status === "done" || rPromos.status === "skip") {
    promosText = "今日无此任务";
  } else if (rPromos.status === "partial") {
    promosText = rPromos.pending > 0 ? `还剩 ${rPromos.pending} 个` : "已完成";
  } else if (rPromos.status === "error") {
    promosText = `失败(${rPromos.error || "未知错误"})`;
  } else if (rPromos.status === "retry") {
    promosText = `未完成(${rPromos.reason || "接口异常"})`;
  } else {
    promosText = "未运行";
  }
  lines.push(`🧩 积分活动: ${promosText}`);

  // 桌面专属任务：必须把「未启用 / 未安装 / 应用没起来 / 今天没有 / 完成了 N 项」
  // 这五种情况分开说。合并成一句「未运行」会让用户以为程序漏跑。
  //
  // 闸门关闭（紧急回滚）期间整行都不输出 —— 这条汇总会推送到群/邮件，
  // 多一行「暂缓上线」等于每轮都在解释一个用户根本没有的功能。
  if (cfg.tasks.desktopApp && !(rDesktopApp && rDesktopApp.delayed)) {
    lines.push(`🖥️ 桌面专属: ${formatDesktopLine(rDesktopApp)}`);
    // 未登录 / 出错时把具体内容一并写进汇总（汇总会被推送出去），
    // 用户看通知就能判断「要不要去 Rewards 应用里点一下登录」，不用自己复现。
    const dDetail = desktopDetailOf(rDesktopApp);
    if (dDetail) lines.push(`   ↳ ${dDetail}`);
  }

  // 搜索：显示「已完成多少、还剩多少」，而不是只说「已完成」
  const sp2 = (rSearch && rSearch.progress) || tasks.searchProgressSnapshot(state);
  const searchDone = state.isTaskDoneToday("search");
  let searchText;
  if (rSearch && rSearch.keepAlive) {
    // 2026-11-24：本月额度已耗尽，如实写「当月无需执行搜索任务」，
    // 同时把每日保活次数带上，别让用户以为整月零行为。
    searchText = `当月无需执行搜索任务 · 每日保活 ${Number(rSearch.keepAliveDone) || 0}/${Number(rSearch.keepAliveTarget) || 0} 次`;
  } else if (sp2 && sp2.total > 0) {
    const detail =
      sp2.m.max > 0
        ? `PC ${sp2.pc.progress}/${sp2.pc.max}，移动 ${sp2.m.progress}/${sp2.m.max}`
        : `PC ${sp2.pc.progress}/${sp2.pc.max}`;
    searchText =
      sp2.left > 0
        ? `${sp2.done}/${sp2.total} 分，还剩 ${sp2.left} 分（${detail}）`
        : `已完成 ${sp2.done}/${sp2.total} 分（${detail}）`;
  } else if (searchDone) {
    searchText = "已完成";
  } else if (rSearch.status === "restricted") {
    searchText = "已中断(收入受限)";
  } else if (rSearch.status === "error") {
    searchText = `失败(${rSearch.error || "未知错误"})`;
  } else {
    searchText = `${rSearch.status}(${rSearch.searched || 0}次)`;
  }
  lines.push(`🔍 搜索: ${searchText}`);

  lines.push(`📊 今日合计: ${todayTotal} 分${serverToday > 0 ? "" : "(本地估算)"}`);
  if (balance > 0) lines.push(`💰 总积分: ${balance} 分`);

  // 积分目标：放在末尾，逐条显示还差多少 / 已达成
  try {
    const goalLines = goals.formatLines(cfg.goals, { today: todayTotal, balance });
    if (goalLines.length) lines.push(...goalLines);
  } catch (e) {
    logger.warn(`积分目标计算失败: ${e.message}`);
  }

  const summaryText = [`用户名：${ctx.name}`, ...lines].join("\n");
  state.get().lastResult = summaryText;
  state.get().todayPoints = todayTotal;
  if (serverToday > 0) state.get().todayPointsServer = serverToday;
  if (balance > 0) state.get().lastBalance = balance;
  state.save();

  // 判断今日是否已收工（手动运行跑完也应标记，避免自动循环重复空跑）
  const dayEval = state.evaluateDayDone(cfg);
  result.dayDone = dayEval.done;
  result.pending = dayEval.pending;
  if (dayEval.done) {
    try {
      humanize.markRunSucceeded({ dir: sp.resolve("humanize"), accountId: ctx.id });
    } catch {}
    if (state.markDayComplete()) {
      logger.success(`账户「${ctx.name}」今日全部任务已完成，自动循环将在明日恢复`);
      /**
       * 当天收工：最后再查一次「可领取」（2026-11-04 默认规则）。
       * 与「首次运行」那次是同一套逻辑、不同时机标记；一天各一次，
       * 且**独立于定时节流**（不看 lastClaimDate）。
       * 只在真正收工（markDayComplete 首次返回真）时做，避免每轮都开一次浏览器。
       */
      if (cfg.tasks.claim) {
        try {
          const rFinish = await tasks.taskClaimByThreshold(ctx, { trigger: "finish" });
          if (rFinish && rFinish.status !== "skip") {
            logger.info(`🎁 收工检查：${rFinish.reason || `+${rFinish.gained || 0} 分`}`);
          }
        } catch (e) {
          logger.warn(`收工阈值检查失败: ${String((e && e.message) || e).slice(0, 100)}`);
        }
      }
    }
  } else if (dayEval.pending.length) {
    logger.info(`账户「${ctx.name}」尚未完成：${dayEval.pending.join("、")}`);
  }

  logger.success(`===== 账户「${ctx.name}」运行结束 =====\n${summaryText}`);
  await notify.sendSummary(ctx, summaryText);
  return result;
}

/**
 * 串行运行一批账户（账号间不并发），一个账号跑完后随机等待 20–60 秒再跑下一个。
 *
 * 等待期间该账号不算「正在工作」，主进程可把后续账号标记为 waiting（排队）。
 * 单账号被单独停止时不影响批次；全局停止或等待期间被停止则结束整个批次。
 *
 * @param {string[]} ids 要运行的账户 id（按给定顺序）
 * @param {object} [opts]
 * @param {boolean} [opts.interactive]
 * @param {number} [opts.minGap=20] 账号间最小间隔（秒）
 * @param {number} [opts.maxGap=60] 账号间最大间隔（秒）
 * @param {(id:string,name:string,phase:"start"|"end"|"waiting",info?:object)=>void} [opts.onPhase]
 *        start: 某账号开始执行；end: 某账号结束（info.ok/info.reason/info.result）；
 *        waiting: 进入账号间随机等待（info.seconds）。
 * @returns {Promise<Array>} 每个账号一个结果对象（{account, ok, reason, ...}）
 */
async function runBatch(ids, opts = {}) {
  // 重置全局中止标志：避免绕过 app-core 直接调用 runBatch/runAll 时沿用上一轮残留的 Abort 状态
  cancel.reset();
  const minGap = Number.isFinite(opts.minGap) ? opts.minGap : 20;
  const maxGap = Number.isFinite(opts.maxGap) ? opts.maxGap : 60;
  const emit = typeof opts.onPhase === "function" ? opts.onPhase : () => {};
  const results = [];

  // 规整出仍存在的账户，缺 id/已删除的直接跳过
  const queue = [];
  for (const id of ids || []) {
    const acc = accounts.get(id);
    if (acc) queue.push(acc);
  }
  if (queue.length === 0) {
    logger.warn("没有可运行的账户，请先选择账户。");
    return results;
  }

  for (let i = 0; i < queue.length; i++) {
    const acc = queue[i];

    // 排队等待期间用户单独停止了该账号：轮到时直接跳过，不执行
    if (typeof opts.shouldSkip === "function" && opts.shouldSkip(acc.id)) {
      logger.info(`账户「${acc.name}」已被取消排队，跳过。`);
      results.push({ account: { id: acc.id, name: acc.name }, ok: false, reason: "已取消" });
      emit(acc.id, acc.name, "end", { ok: false, reason: "已取消", skipped: true });
      continue;
    }

    let ctx;
    try {
      ctx = accounts.context(acc.id);
    } catch (e) {
      logger.warn(`账户「${acc.name}」上下文缺失，已跳过: ${e.message}`);
      results.push({ account: { id: acc.id, name: acc.name }, ok: false, reason: "账户缺失" });
      continue;
    }

    emit(acc.id, acc.name, "start");
    // force 必须原样下传：手动「立即完成」的链路是
    //   account:run / app:runAll → app-core.runIds → runner.runBatch → runAccountGuarded → runOnce。
    // 这里少传一层，runOnce 就收不到 force，整轮会退回「单次执行数量」分批模式
    // （2026-11-27 真机日志：点「立即完成」后只读了 3 篇、只搜了 6 次，日志里没有
    //  「已进入一次性完成模式」）。按钮与二次确认弹窗承诺的是「忽略分批、一轮做完」。
    const r = await runAccountGuarded(ctx, {
      interactive: opts.interactive,
      force: opts.force === true,
    });
    if (r.result) {
      results.push(r.result);
      emit(acc.id, acc.name, "end", {
        ok: r.result.ok !== false,
        reason: r.result.reason || "",
        result: r.result,
        aborted: false,
        abortAll: false,
      });
    } else {
      results.push({ account: { id: acc.id, name: acc.name }, ok: false, reason: r.error || "运行失败" });
      emit(acc.id, acc.name, "end", {
        ok: false,
        reason: r.error || "运行失败",
        aborted: !!r.aborted,
        abortAll: !!r.abortAll,
        error: r.error || "",
      });
    }

    // 全局停止：不再执行剩余账号
    if (r.abortAll) {
      logger.warn("已手动停止全部任务，剩余账户不再执行。");
      for (const rest of queue.slice(i + 1)) {
        results.push({ account: { id: rest.id, name: rest.name }, ok: false, reason: "已取消" });
        emit(rest.id, rest.name, "end", { ok: false, reason: "已取消", aborted: true, abortAll: true, skipped: true });
      }
      break;
    }

    // 最后一个账号跑完不再等待；maxGap<=0（runAll 兼容路径）也不等待
    if (i === queue.length - 1 || maxGap <= 0) continue;

    const waitSec = randomBetween(minGap, maxGap);
    emit(acc.id, acc.name, "waiting", { seconds: waitSec });
    logger.info(`账户「${acc.name}」已完成，随机等待 ${waitSec} 秒后再运行下一个账户…`);
    cancel.setActiveScope(null);
    try {
      // 账号间等待不受单账号中止影响，只响应全局停止
      await cancel.sleep(waitSec * 1000);
    } catch (e) {
      if (e && e.isAbort) {
        logger.warn("等待期间收到停止指令，剩余账户不再执行。");
        for (const rest of queue.slice(i + 1)) {
          results.push({ account: { id: rest.id, name: rest.name }, ok: false, reason: "已取消" });
          emit(rest.id, rest.name, "end", { ok: false, reason: "已取消", aborted: true, abortAll: true, skipped: true });
        }
        break;
      }
    }
  }
  return results;
}

/**
 * 依次运行所有启用账户（无间隔，供旧调用/守护外的场景使用）
 */
async function runAll(opts = {}) {
  const enabled = accounts.list().filter((a) => a.enabled);
  if (enabled.length === 0) {
    logger.warn("没有已启用的账户，请在 GUI 中添加账户。");
    return [];
  }
  return runBatch(enabled.map((a) => a.id), { ...opts, minGap: 0, maxGap: 0 });
}

/* ================= 调度 ================= */

/** "HH:mm" -> 当天零点起的分钟数，非法返回 null */
function hhmmToMinutes(s) {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** 分钟数 -> "HH:mm" */
function minutesToHHmm(total) {
  const t = ((total % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`;
}

/** 规范化 schedule 配置，兼容只有 enable/time 的老配置 */
function normalizeSchedule(cfg) {
  const raw = (cfg && cfg.schedule) || {};
  const mode = ["interval", "windows", "daily"].includes(raw.mode) ? raw.mode : "interval";
  let interval = Number(raw.intervalMinutes);
  if (!Number.isFinite(interval) || interval < 5) interval = 45;
  if (interval > 720) interval = 720;
  let windows = Array.isArray(raw.windows) ? raw.windows : [];
  windows = windows
    .map((w) => ({ start: hhmmToMinutes(w && w.start), end: hhmmToMinutes(w && w.end) }))
    .filter((w) => w.start !== null && w.end !== null);
  if (!windows.length) windows = [{ start: 9 * 60, end: 23 * 60 }];
  let maxRounds = Number(raw.maxRounds);
  if (!Number.isFinite(maxRounds) || maxRounds < 0) maxRounds = 0;
  // 随机启动延迟（秒）：老配置没有这两个字段时回落 20–300（20 秒 ~ 5 分钟）
  let delayMin = Number(raw.randomDelayMin);
  if (!Number.isFinite(delayMin) || delayMin < 0) delayMin = 20;
  delayMin = Math.min(delayMin, 3600);
  let delayMax = Number(raw.randomDelayMax);
  if (!Number.isFinite(delayMax) || delayMax < 0) delayMax = 300;
  // 上下限倒置时收敛到同一值，绝不能把 max 写死回 300 导致 max < min
  if (delayMax < delayMin) delayMax = delayMin;
  delayMax = Math.min(Math.max(delayMax, delayMin), 3600);
  // 每天最早开始时刻（HH:mm）：「不早于该时刻才自动运行」，三种模式统一生效。
  // 老配置缺字段回落 09:00（上午 9 点）；非法值同样回 09:00。
  const rawStart = hhmmToMinutes(raw.startTime);
  const startTime = rawStart !== null ? raw.startTime : "09:00";
  return {
    enable: raw.enable !== false,
    mode,
    intervalMinutes: interval,
    stopWhenDone: raw.stopWhenDone !== false,
    maxRounds,
    time: hhmmToMinutes(raw.time) !== null ? raw.time : "08:00",
    windows,
    randomDelay: raw.randomDelay !== false,
    randomDelayMin: delayMin,
    randomDelayMax: delayMax,
    startTime,
  };
}

/**
 * 为一次「定时触发」抽取随机启动延迟
 *
 * 固定间隔/固定时刻启动本身就是一个很明显的特征，所以在真正开跑前先随机
 * 等一段时间（默认 20 秒 ~ 5 分钟），把启动时刻打散。手动运行不走这里。
 *
 * @param {object} cfg 该账户的有效配置
 * @param {() => number} [rng] 随机源（自检用）
 * @returns {{seconds:number, ms:number}} 关闭时返回 {seconds:0, ms:0}
 */
function pickStartDelay(cfg, rng) {
  const sc = normalizeSchedule(cfg);
  if (!sc.randomDelay) return { seconds: 0, ms: 0 };
  const seconds = randomBetween(sc.randomDelayMin, sc.randomDelayMax, rng);
  return { seconds, ms: seconds * 1000 };
}

/**
 * 当前时刻是否落在任一时间段内（支持 22:00-02:00 这类跨零点写法）
 * @returns {object|null} 命中的时间段
 */
function inAnyWindow(windows, nowMin) {
  for (const w of windows) {
    if (w.start <= w.end) {
      if (nowMin >= w.start && nowMin <= w.end) return w;
    } else {
      // 跨零点：22:00-02:00 等价于 [22:00,24:00) ∪ [00:00,02:00]
      if (nowMin >= w.start || nowMin <= w.end) return w;
    }
  }
  return null;
}

/**
 * 决定某账户此刻是否应该自动运行
 * @param {object} ctx 账户上下文
 * @param {Date} [now]
 * @returns {{run: boolean, reason: string}}
 */
function shouldRunNow(ctx, now = new Date()) {
  const cfg = ctx.config.get();
  const sc = normalizeSchedule(cfg);
  const state = ctx.state;
  if (!sc.enable) return { run: false, reason: "未启用自动运行" };

  // 从未登录过的账户不纳入自动调度：没有登录态时跑一轮纯属空转（任务全判未授权，
  // 还会在未登录页面上点无效入口）。刚添加的账号默认就是这个状态，
  // 等它授权登录一次（有认证 Cookie 或 refreshToken）后自然进入循环。
  const st0 = state.get();
  if (!browser.hasAuthCookies(st0.cookies || []) && !st0.refreshToken) {
    return { run: false, reason: "账户尚未登录，跳过自动运行" };
  }

  // 跨天先清账，否则昨天的「今日已完成」标记会一直挡着
  state.resetIfNewDay();

  // 拟人化静默时段与按账号今日完成去重（显式开启时生效）
  if (cfg.humanize && cfg.humanize.enabled === true) {
    const qWait = humanize.quietWaitMs(cfg.humanize.quietHours, now.getTime());
    if (qWait > 0) {
      return { run: false, reason: `当前处于静默时段，约 ${Math.ceil(qWait / 60000)} 分钟后恢复` };
    }
    if (
      cfg.humanize.skipWhenCompletedToday !== false &&
      humanize.shouldSkipRunToday({ dir: sp.resolve("humanize"), accountId: ctx.id, nowMs: now.getTime(), enabled: true })
    ) {
      return { run: false, reason: "拟人化策略：今日已完成过任务，跳过重复运行" };
    }
  }

  const nowMin = now.getHours() * 60 + now.getMinutes();

  // 每天开始时刻门禁：不早于 schedule.startTime（默认 09:00）不启动。
  // 三种模式统一生效；daily 模式另受 time 精确触发时刻约束，二者取更晚者自然成立。
  const startAt = hhmmToMinutes(sc.startTime);
  if (startAt !== null && nowMin < startAt) {
    return { run: false, reason: `未到每天开始时刻 ${sc.startTime}` };
  }

  // daily 模式：到达固定时刻与开始时刻两者中较晚的一刻后，每天只跑一次
  if (sc.mode === "daily") {
    const target = hhmmToMinutes(sc.time);
    if (target === null) return { run: false, reason: "定时时间格式非法" };
    if (nowMin < Math.max(target, startAt)) return { run: false, reason: "未到定时时刻" };
    if (state.getAutoRounds() > 0) return { run: false, reason: "今日已触发过" };
    return { run: true, reason: `每日定时 ${sc.time}` };
  }

  // interval / windows：当天任务全部完成即退出循环
  if (sc.stopWhenDone && state.isDayComplete()) {
    return { run: false, reason: "今日任务已全部完成" };
  }
  if (sc.maxRounds > 0 && state.getAutoRounds() >= sc.maxRounds) {
    return { run: false, reason: `已达今日轮数上限 ${sc.maxRounds}` };
  }
  if (sc.mode === "windows" && !inAnyWindow(sc.windows, nowMin)) {
    return { run: false, reason: "当前不在设定时间段内" };
  }

  // 间隔检查：距上次自动运行不足 intervalMinutes 则继续等
  const last = Number(state.get().lastAutoRunAt) || 0;
  const elapsedMin = last > 0 ? (now.getTime() - last) / 60000 : Infinity;
  if (elapsedMin < sc.intervalMinutes) {
    const wait = Math.ceil(sc.intervalMinutes - elapsedMin);
    return { run: false, reason: `距上次运行 ${Math.floor(elapsedMin)} 分钟，还需等 ${wait} 分钟` };
  }
  return { run: true, reason: sc.mode === "windows" ? "时间段内循环触发" : "间隔循环触发" };
}

/**
 * 计算指定账户下次自动运行的预计时间
 * @returns {Date|null}
 */
function nextRunTime(ctx, now = new Date()) {
  const sc = normalizeSchedule(ctx.config.get());
  if (!sc.enable) return null;
  // 未登录的账户没有可预期的运行时间（自动调度会跳过它）
  const st0 = ctx.state.get();
  if (!browser.hasAuthCookies(st0.cookies || []) && !st0.refreshToken) return null;

  if (sc.mode === "daily") {
    const target = Math.max(hhmmToMinutes(sc.time), hhmmToMinutes(sc.startTime));
    const next = new Date(now);
    next.setHours(Math.floor(target / 60), target % 60, 0, 0);
    if (next <= now || ctx.state.getAutoRounds() > 0) next.setDate(next.getDate() + 1);
    return next;
  }

  const dayFinished = (sc.stopWhenDone && ctx.state.isDayComplete()) ||
    (sc.maxRounds > 0 && ctx.state.getAutoRounds() >= sc.maxRounds);
  const last = Number(ctx.state.get().lastAutoRunAt) || 0;
  let candidate = last > 0 ? new Date(last + sc.intervalMinutes * 60000) : new Date(now);
  if (candidate < now) candidate = new Date(now);
  if (dayFinished) {
    candidate = new Date(now);
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(0, 0, 0, 0);
  }

  const startAt = hhmmToMinutes(sc.startTime);
  const todayStart = new Date(candidate);
  todayStart.setHours(Math.floor(startAt / 60), startAt % 60, 0, 0);
  if (candidate < todayStart) candidate = todayStart;
  if (sc.mode !== "windows") return candidate;

  // 按本地日历日逐段寻找交集；跨零点段的凌晨部分受 startTime 门禁限制。
  for (let day = 0; day < 3; day++) {
    const probeDay = new Date(candidate);
    probeDay.setDate(probeDay.getDate() + day);
    probeDay.setHours(0, 0, 0, 0);
    let earliest = null;
    for (const w of sc.windows) {
      const starts = w.start <= w.end ? [w.start] : [0, w.start];
      for (const windowStart of starts) {
        const end = w.start <= w.end ? w.end : windowStart === 0 ? w.end : 1439;
        const minute = Math.max(startAt, windowStart);
        if (minute > end) continue;
        const first = new Date(probeDay);
        first.setMinutes(minute);
        const lastMinute = new Date(probeDay);
        lastMinute.setMinutes(end);
        const due = candidate > first ? candidate : first;
        if (due <= lastMinute && (!earliest || due < earliest)) earliest = due;
      }
    }
    if (earliest) return earliest;
  }
  return null;
}

/**
 * 启动自动运行守护（多账户，每 30 秒巡检一次）
 *
 * 与旧实现的区别：不再是「每天某个时刻跑一次就完」，而是按间隔反复跑，
 * 直到当天所有启用的任务都完成后标记收工、退出本日循环。
 *
 * @param {{onRunStart?: Function, onRunEnd?: Function}} [opts]
 * @returns {() => void} 停止函数
 */
function startDaemon(opts = {}) {
  let busy = false;
  logger.info("自动运行守护已启动（每 30 秒巡检，按各账户调度设置触发）");

  const tick = async () => {
    if (busy) return; // 上一轮还没跑完，跳过本次巡检
    // 用户正在手动运行/授权时不要插队（isBusy 由主进程注入）
    if (typeof opts.isBusy === "function" && opts.isBusy()) return;
    busy = true;
    try {
      const now = new Date();
      // 先判定本轮要跑哪些账号（判定不产生副作用之外的 IO），再串行执行，
      // 账号之间随机等待 20–60 秒，绝不并发。
      const due = [];
      for (const acc of accounts.list()) {
        if (!acc.enabled) continue;
        let ctx;
        try {
          ctx = accounts.context(acc.id);
        } catch {
          continue;
        }
        let decision;
        try {
          decision = shouldRunNow(ctx, now);
        } catch (e) {
          logger.warn(`账户「${acc.name}」调度判断出错: ${e.message}`);
          continue;
        }
        if (decision.run) due.push({ acc, ctx, reason: decision.reason });
      }

      for (let i = 0; i < due.length; i++) {
        const { acc, ctx, reason } = due[i];

        // 随机启动延迟：不在固定时刻精确开跑，弱化「定时器」特征。
        // 每个账户按自己的调度设置各等一次；等待期间可被「停止任务」立即打断。
        const delay = pickStartDelay(ctx.config.get());
        if (delay.seconds > 0) {
          cancel.setActiveScope(null);
          const scheduledAt = new Date();
          logger.info(
            `账户「${acc.name}」命中随机启动延迟 ${delay.seconds} 秒（计划于 ${scheduledAt.toISOString()} 起算），规避固定时刻特征…`
          );
          try {
            await cancel.sleep(delay.ms);
          } catch (e) {
            if (e && e.isAbort) break; // 全局停止：结束本轮巡检
          }
          const startedAt = new Date();
          logger.info(
            `账户「${acc.name}」延迟结束，实际开始执行（${startedAt.toISOString()}，实际等了 ${Math.round((startedAt - scheduledAt) / 1000)} 秒）`
          );
          // 延迟窗口最长达 5 分钟，期间用户可能已经手动开跑，别再插一脚
          if (typeof opts.isBusy === "function" && opts.isBusy()) {
            logger.info("检测到手动任务已在运行，本轮定时触发跳过。");
            break;
          }
        }

        const round = ctx.state.bumpAutoRound();
        logger.info(`账户「${acc.name}」自动运行第 ${round} 轮（${reason}）`);
        // 上一轮若被手动停止，中止标志还留着，不重置会导致本轮立刻抛 AbortError
        cancel.reset();
        if (typeof opts.onRunStart === "function") opts.onRunStart(acc);
        const gr = await runAccountGuarded(ctx, { interactive: false });
        try {
          if (gr.abortAll) {
            logger.warn(`账户「${acc.name}」自动运行被手动停止`);
          } else if (gr.aborted) {
            logger.warn(`账户「${acc.name}」自动运行被单独停止`);
          } else if (gr.error) {
            // runAccountGuarded 内部已记录错误，这里只负责调度层收尾
          } else {
            // 跑完立刻判断今日是否已收工
            const cfg = ctx.config.get();
            const sc = normalizeSchedule(cfg);
            const ev = ctx.state.evaluateDayDone(cfg);
            if (ev.done) {
              if (sc.stopWhenDone && ctx.state.markDayComplete()) {
                logger.success(`账户「${acc.name}」今日全部任务已完成（共 ${round} 轮），本日自动运行结束`);
              }
            } else {
              logger.info(
                `账户「${acc.name}」仍有未完成任务：${ev.pending.join("、")}，约 ${sc.intervalMinutes} 分钟后重试`
              );
            }
          }
        } finally {
          if (typeof opts.onRunEnd === "function") opts.onRunEnd(acc, gr);
        }

        // 全局停止：不再执行本轮剩余账号
        if (gr.abortAll) break;

        // 后面还有账号要跑：随机等待 20–60 秒，不并发
        if (i < due.length - 1) {
          const waitSec = randomBetween(20, 60);
          logger.info(`账户「${acc.name}」已完成，随机等待 ${waitSec} 秒后再运行下一个账户…`);
          cancel.setActiveScope(null);
          try {
            await cancel.sleep(waitSec * 1000);
          } catch (e) {
            if (e && e.isAbort) break; // 全局停止：结束本轮巡检
          }
        }
      }
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, 30 * 1000);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  runOnce,
  // 桌面任务单独导出：主进程空闲触发器（auto / 通知授权）用 forceDesktop 直调
  runDesktopTask,
  // 仅限手动模式的手动执行（按账号每天 1 次），账户详情「执行桌面任务」按钮走它
  runDesktopManual,
  // 汇总文案（单独导出便于验证通知里到底写了什么）
  formatDesktopLine,
  desktopRunSucceeded,
  desktopDetailOf,
  runAll,
  runBatch,
  runAccountGuarded,
  startDaemon,
  nextRunTime,
  shouldRunNow,
  normalizeSchedule,
  pickStartDelay,
  randomBetween,
  hhmmToMinutes,
  minutesToHHmm,
  inAnyWindow,
};
