const logger = require("./logger");
const { httpRequest } = require("./http");
const rewards = require("./rewards");
// Next.js RSC 数据层：领取结果改以服务器余额为准（P0），并提供 Server Action 实验通道（P1）
const rewardsNext = require("./rewards-next");
const notify = require("./notify");
const cancel = require("./cancel");
const browser = require("./browser");
const { randomUUID, randomUUIDHex, randInt, randArr, getRandomSubstring, getDateSlash, getDayEn, isJSON } = require("./utils");
const { resolveTaskCount, normalizeLimits } = require("./task-limit");
const querySources = require("./query-sources");
const humanize = require("./humanize");
const dailyQuota = require("./daily-quota");
const accountSafety = require("./account-safety");

// 使用可被「停止任务」中断的 sleep（中止时立即抛出 AbortError）
const sleep = cancel.sleep;

// PC 搜索每日上限兜底值。2026-08 改版后国区实际为 15（服务器返回 pointsCounters.pc.max），
// 仅在服务器未返回上限时使用此值，避免写死导致搜索永远跑不完。
const DEFAULT_PC_SEARCH_MAX = 15;

function getRegion() {
  return "cn";
}

/* ============ 搜索词 ============ */
const HOT_APIS = [
  { name: "hot.baiwumm.com", url: "https://hot.baiwumm.com/api/", hot: ["weibo", "douyin", "baidu", "toutiao", "thepaper", "qq", "netease", "zhihu"] },
  { name: "hot.cnxiaobai.com", url: "https://cnxiaobai.com/DailyHotApi/", hot: ["weibo", "douyin", "baidu", "toutiao", "thepaper", "qq-news", "netease-news", "zhihu"] },
  { name: "hot.nntool.cc", url: "https://hotapi.nntool.cc/", hot: ["weibo", "douyin", "baidu", "toutiao", "thepaper", "qq-news", "netease-news", "zhihu"] },
];

// 多源降级词池（2026-11-17）：旧实现只盯一个热榜接口，接口一挂就反复用
// 同一批固定词；且缓存是模块级单列表，多账户会互相污染词序。
// 现在按「首选源 → 其余源 → 本地词库」降级，归一化去重后轮转取词。
const queryCache = querySources.createCache();

async function getQueryWord(ctx) {
  const mode = ctx.config.get().search.api || "offline";
  if (mode !== "offline") {
    const preferred = HOT_APIS.find((i) => i.name === mode) || HOT_APIS[0];
    const ordered = [preferred, ...HOT_APIS.filter((i) => i !== preferred)];
    for (const api of ordered) {
      // 已有可用词池就不再打下一个源，避免每搜一次都发一轮网络请求
      if (querySources.hasPool(queryCache)) break;
      const hotName = randArr(api.hot)[0];
      try {
        const { text } = await httpRequest({ url: api.url + hotName, ctx });
        if (isJSON(text)) {
          const res = JSON.parse(text);
          if (res.code === 200) {
            const added = querySources.addSource(queryCache, (res.data || []).map((i) => i.title));
            if (added > 0) {
              logger.info(`搜索词源 ${api.name}/${hotName}：新增 ${added} 条`);
              break;
            }
          }
        }
      } catch (e) {
        logger.warn(`搜索词源 ${api.name} 获取失败: ${e.message}`);
      }
    }
    if (querySources.hasPool(queryCache)) return querySources.nextQuery(queryCache);
    logger.warn("搜索词接口均不可用，已使用本地词库兜底");
  }
  return querySources.nextQuery(queryCache);
}

/* ============ 签入 ============ */
async function taskSign(ctx, token) {
  const state = ctx.state;
  if (!ctx.config.get().tasks.sign || state.isTaskDoneToday("sign")) {
    // signPoint 初值是 -1（"从未签入"的哨兵值）。
    // 今日已签入却仍是 -1 时必须修正为 0，否则汇总里 `signPoint >= 0`
    // 判定失败，会把已经签好的账号显示成「未运行」。
    // 出现这种情况是因为跨天重置把 signPoint 归为 -1，
    // 而当天的签入走的是本分支直接 return，没有回写过分数。
    if (state.isTaskDoneToday("sign") && !(state.get().signPoint >= 0)) {
      state.get().signPoint = 0;
      state.save();
    }
    return { status: "skip", point: state.get().signPoint, doneToday: state.isTaskDoneToday("sign") };
  }
  // 本地已有今日签入记录但状态未写
  if (state.get().signPoint >= 0) {
    state.setTaskDone("sign", state.getDateNum());
    const msg = `📅签入任务已完成！\n${state.get().signPoint > 0 ? `✨今日签入奖励：${state.get().signPoint}` : "🍵今日已签入，无法二次签入"}`;
    logger.info(msg);
    await notify.sendText(ctx, "MS积分任务-签入", msg);
    return { status: "done", point: state.get().signPoint };
  }
  try {
    const region = getRegion();
    const result = await httpRequest({
      method: "POST",
      url: "https://prod.rewardsplatform.microsoft.com/dapi/me/activities",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "user-agent": rewards.UA_MOBILE,
        authorization: `Bearer ${token}`,
        "x-rewards-appid": "SAAndroid/31.4.2110003555",
        "x-rewards-ismobile": "true",
        "x-rewards-country": region,
        "x-rewards-partnerid": "startapp",
        "x-rewards-flights": "rwgobig",
      },
      data: JSON.stringify({
        amount: 1,
        attributes: {},
        id: randomUUID(),
        type: 103,
        country: region,
        risk_context: {},
        channel: "SAAndroid",
      }),
      ctx,
    });
    if (isJSON(result.text)) {
      const res = JSON.parse(result.text);
      const point = res.response?.activity?.p;
      // 奖励分必须兜负数：接口对「已签过/无效」会返回 p=-1 这类负数标记，
      // `point || 0` 拦不住（-1 是真值），会把哨兵值写进 signPoint，
      // 仪表盘随即显示「已完成 · -1 分」。-1 只允许作为「从未签入」的初值存在。
      state.get().signPoint = Math.max(0, point || 0);
      state.setTaskDone("sign", state.getDateNum());
      const msg = `📅签入任务已完成！\n${point > 0 ? `✨今日签入奖励：${point}` : "🍵今日已签入，无法二次签入"}`;
      logger.success(msg);
      await notify.sendText(ctx, "MS积分任务-签入", msg);
      return { status: "done", point: point || 0 };
    }
    logger.warn("签入接口返回异常，稍后重试");
    // reason 必带：界面徽标与汇总行都靠它说明「是哪一项、为什么」，
    // 空 reason 会退化成笼统的「部分任务未完成」，用户看不出缺什么。
    return { status: "retry", reason: "签入接口返回异常" };
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.error(`签入任务出错！${e.message}`);
    return { status: "error", error: e.message };
  }
}

/* ============ App 每日签到（2026-11-29 用户反馈补） ============ */
/**
 * 「使用必应 APP 签到 / 连续签到到必应用 7 天」升级活动的每日提交。
 *
 * 载荷与渠道组合参照 MRS助手 26.11.23.1 的 DailyCheckIn（type=103 / SAIOS / startapp），
 * 该组合在其用户侧实证可累积签到 streak；本项目此前只做 PC 签入，从未提交 App 签到，
 * 微软侧签到卡（Gamification_Sapphire_DailyCheckIn）progress 恒停在上次手动签到。
 *
 * 先只读判「今天是否已签」，已签不重复 POST；未签才提交一次，按响应余额差判计分。
 * HTTP 200 但余额不变 = 今日已签过（服务端幂等），不算失败。
 */
async function taskAppCheckIn(ctx, token) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  if (!cfg.tasks.appCheckIn) return { status: "skip", disabled: true };
  if (!token) return { status: "skip", unauthorized: true };
  // 「今日已签」主判据 = 本地按天账本。2026-11-29 真机实证：签到卡
  // Gamification_Sapphire_DailyCheckIn 的 progress / last_updated **不随 type=103 提交更新**
  // （签到成功 +5 分、streak +1 后仍恒 0 / 0001-01-01），拿它判重会每天重复 POST。
  // 服务器卡 last_updated 只作辅助判据（见下方 pro.checkedInToday）。
  if (Number(state.get().lastAppCheckInDate || 0) === Number(state.getDateNum())) {
    logger.log("📱", "App 签到：本地账本显示今日已提交，不重复请求");
    return { status: "skip", doneToday: true, gained: 0, streakDays: Number(state.get().streakDays) || 0 };
  }
  try {
    const pro = await rewards.getCheckInPro(ctx, token);
    if (pro.ok) {
      state.get().streakDays = pro.streakDays;
      state.get().appCheckInProgress = pro.checkInProgress;
      state.save();
    }
    if (pro.ok && pro.checkedInToday) {
      logger.log("📱", "App 签到：服务器显示今日已签到，不重复提交");
      return { status: "skip", doneToday: true, gained: 0, streakDays: pro.streakDays };
    }
    const region = getRegion();
    const res = await httpRequest({
      method: "POST",
      url: "https://prod.rewardsplatform.microsoft.com/dapi/me/activities",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        accept: "*/*",
        "user-agent": rewards.UA_IOS_SAPPHIRE,
        authorization: `Bearer ${token}`,
        "x-rewards-appid": rewards.IOS_APP_ID,
        "x-rewards-partnerid": "startapp",
        "x-rewards-country": region,
        "x-rewards-language": "zh-CN",
        "x-rewards-flights": "rwgobig",
        "x-rewards-ismobile": "true",
      },
      data: JSON.stringify({
        risk_context: {},
        type: 103,
        channel: "SAIOS",
        attributes: {},
        id: randomUUID(),
        amount: 1,
        country: region,
      }),
      ctx,
    });
    let after = pro.balance;
    try {
      const j = JSON.parse(res.text || "{}");
      after = Math.max(0, Number(j.response && j.response.balance) || 0);
    } catch {}
    const gained = pro.ok && after > pro.balance ? after - pro.balance : 0;
    state.get().lastAppCheckInDate = state.getDateNum();
    state.get().appCheckInPoint = gained;
    state.save();
    if (gained > 0) {
      // 签到成功后重读一次：streak 以服务器为准（POST 响应里没有 streak 字段）。
      // 真机实测若不重读，状态/汇总里落的是签到前的旧天数（服务器已 2、本地还写 1）。
      const fresh = await rewards.getCheckInPro(ctx, token);
      if (fresh.ok) {
        state.get().streakDays = fresh.streakDays;
        state.get().appCheckInProgress = fresh.checkInProgress;
        state.save();
        pro.streakDays = fresh.streakDays;
      }
      const msg = `📱App 签到完成！+${gained} 分（连续天数 ${pro.streakDays}）`;
      logger.success(msg);
      await notify.sendText(ctx, "MS积分任务-App签到", msg);
      return { status: "done", gained, streakDays: pro.streakDays };
    }
    logger.log("📱", "App 签到已提交，余额未变化（今日已签到或当日无加分档位）");
    return { status: "skip", doneToday: true, gained: 0, streakDays: pro.streakDays };
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.error(`App 签到任务出错！${e.message}`);
    return { status: "error", error: e.message };
  }
}

/* ============ 阅读 ============ */
async function taskRead(ctx, token) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  if (!cfg.tasks.read || state.isTaskDoneToday("read")) {
    const ra = state.get().readArticles || {};
    return {
      status: "skip",
      point: state.get().readPoint,
      articles: Number(ra.done) || 0,
      articlesTotal: Number(ra.total) || 0,
      doneToday: state.isTaskDoneToday("read"),
    };
  }
  try {
    const readPro = await rewards.getReadPro(ctx, token);
    if (!readPro || !readPro.ok) {
      logger.warn("阅读进度获取失败，稍后重试");
      // 同上：retry 必须带 reason，否则界面上只剩「需要注意」
      return { status: "retry", reason: "阅读进度接口获取失败" };
    }
    // 2026-11-24：每天要读几篇完全以服务器额度为准。
    // 旧代码 `max || 30` 把服务器明确的 0 写成 30；「进度已满就强制 cur=0/max=30」
    // 更会在月度计划拿满后反过来重跑 10 篇。现在这两种情况都直接收工。
    if (readPro.capped || readPro.max <= 0) {
      // 2026-11-24 用户定：本月额度耗尽也要维持每日随机 10~20 次阅读（保活，不计分）。
      // 汇总里仍如实注明「当月无需执行计分阅读任务」，但账号行为不能整月归零。
      logger.log("📖", "服务器返回今日阅读额度为 0（月度计划可能已拿满），转入每日保活");
      return await runKeepAliveRead(ctx, token);
    }
    const cur = readPro.progress;
    const max = readPro.max;
    const readsNeeded = readPro.articlesLeft;
    const articlesTotal = readPro.articlesTotal;
    let articlesDone = readPro.articlesDone;
    if (readPro.compressed) logger.log("📖", `服务器压缩了今日阅读额度：${max} 分（共 ${articlesTotal} 篇）`);
    if (readsNeeded <= 0) {
      logger.log("📖", "服务器显示今日阅读已满额，补齐本地完成标记");
      state.setTaskDone("read", state.getDateNum());
      state.get().readArticles = { done: articlesTotal, total: articlesTotal };
      state.save();
      return { status: "skip", point: cur, articles: articlesTotal, articlesTotal, doneToday: true, reason: "今日阅读已满额" };
    }

    const region = getRegion();
    // 单次数量限制：把剩余篇数摊到多轮里读，随机开关打开时还会小幅波动
    const limits = normalizeLimits(cfg.limits);
    // 一次性完成模式（首页红色按钮）：base=0 即不限制、并关掉随机，
    // 保证这一轮真的把剩余篇数全部读完，而不是只做设定的几篇
    const plan = resolveTaskCount({
      base: ctx.force ? 0 : limits.read,
      total: readsNeeded,
      random: ctx.force ? false : limits.random,
      allowExceed: ctx.force ? false : limits.allowExceed,
    });
    const toRead = plan.count;
    // 写入初始篇数，GUI 卡片可实时显示「已读/总数」
    state.get().readArticles = { done: articlesDone, total: articlesTotal };
    state.save();
    logger.log(
      "📖",
      `需要阅读 ${readsNeeded} 篇文章（当前 ${articlesDone}/${articlesTotal} 篇），本轮计划阅读 ${toRead} 篇${
        plan.applied || plan.cancelled ? `（${plan.note}）` : ""
      }`
    );
    for (let i = 0; i < toRead; i++) {
      cancel.throwIfAborted();
      await httpRequest({
        method: "POST",
        url: "https://prod.rewardsplatform.microsoft.com/dapi/me/activities",
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "user-agent": rewards.UA_MOBILE,
          authorization: `Bearer ${token}`,
          "x-rewards-appid": "SAAndroid/31.4.2110003555",
          "x-rewards-ismobile": "true",
          "x-rewards-country": region,
        },
        data: JSON.stringify({
          amount: 1,
          country: region,
          id: randomUUID(),
          type: 101,
          attributes: { offerid: rewards.READ_OFFER_ID },
        }),
        ctx,
      });
      articlesDone = Math.min(articlesTotal, articlesDone + 1);
      logger.log("📖", `正在阅读第 ${i + 1}/${toRead} 篇文章...（累计 ${articlesDone}/${articlesTotal} 篇）`);
      // 每篇后即时落盘，中途被停止也能在界面看到真实进度
      state.get().readArticles = { done: articlesDone, total: articlesTotal };
      state.get().readPoint = Math.min(cur + (i + 1) * rewards.POINTS_PER_ARTICLE, max);
      state.save();
      await sleep(randInt(3000, 7000));
    }
    const finalCur = Math.min(cur + toRead * rewards.POINTS_PER_ARTICLE, max);
    state.get().readPoint = finalCur;
    // 只有把剩余篇数读完才算完成；受单次数量限制时保持「未完成」，
    // 让今日汇总与自动循环如实反映出「还有篇数留待下轮」
    if (toRead >= readsNeeded) {
      state.setTaskDone("read", state.getDateNum());
      state.get().readArticles = { done: articlesTotal, total: articlesTotal };
      state.save();
      const msg = `📖阅读任务已完成！\n✨今日阅读：${articlesTotal}/${articlesTotal} 篇`;
      logger.success(msg);
      await notify.sendText(ctx, "MS积分任务-阅读", msg);
      return { status: "done", point: finalCur, articles: articlesTotal, articlesTotal };
    }
    state.get().readArticles = { done: articlesDone, total: articlesTotal };
    state.save();
    logger.log(
      "📖",
      `本轮已阅读 ${toRead} 篇（累计 ${articlesDone}/${articlesTotal} 篇），剩余 ${readsNeeded - toRead} 篇留待下轮`
    );
    return { status: "partial", point: finalCur, articles: articlesDone, articlesTotal, planned: toRead };
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.error(`阅读任务出错！${e.message}`);
    return { status: "error", error: e.message };
  }
}

/* ============ 活动交卷 ============ */
const NEXT_ACTION = "707e6eb15bdfdd5fba193f0a77e934f7018faf87ce";
const NEXT_ROUTER_TREE =
  "%5B%22%22%2C%7B%22children%22%3A%5B%22(nav)%22%2C%7B%22children%22%3A%5B%22dashboard%22%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C4096%5D%7D%2Cnull%2Cnull%2C4096%5D%7D%2Cnull%2Cnull%2C4096%5D%7D%2Cnull%2C%22refetch%22%2C4112%5D";

function extractJsonArray(cleanHtml, marker, openChar, closeChar) {
  const idx = cleanHtml.indexOf(marker);
  if (idx === -1) return null;
  let start = idx + marker.length;
  while (start < cleanHtml.length && /\s/.test(cleanHtml[start])) start++;
  if (cleanHtml[start] !== openChar) return null;
  let count = 1;
  let end = start + 1;
  while (count > 0 && end < cleanHtml.length) {
    if (cleanHtml[end] === openChar) count++;
    else if (cleanHtml[end] === closeChar) count--;
    end++;
  }
  const arrayStr = cleanHtml.substring(start, end).replace(/\\"/g, '"');
  try {
    return JSON.parse(arrayStr);
  } catch {
    return null;
  }
}

/* ============ 活动上报兜底（quiz / BingTrivia） ============ */

/**
 * 从 HTML 里提取 __RequestVerificationToken。
 *
 * 页面改版后 token 的落点不固定：可能是 <input> 的 value、<meta> 的 content，
 * 也可能是内联 JSON 里的键值，且属性顺序会变。所以逐一尝试多种形态，
 * 而不是死磕单一正则（旧版单正则匹配在改版后经常落空）。
 *
 * @param {string} html 原始 HTML
 * @returns {string} 取不到返回空串
 */
function extractVerificationToken(html) {
  const clean = String(html || "").replace(/\s/g, "");
  const patterns = [
    // <input name="__RequestVerificationToken" … value="xxx">
    /name="__RequestVerificationToken"[^>]*value="([^"]+)"/,
    // 属性顺序反过来
    /value="([^"]+)"[^>]*name="__RequestVerificationToken"/,
    // <meta name="__RequestVerificationToken" content="xxx">
    /name="__RequestVerificationToken"[^>]*content="([^"]+)"/,
    /content="([^"]+)"[^>]*name="__RequestVerificationToken"/,
    // 内联 JSON："__RequestVerificationToken":"xxx"
    /["']?__RequestVerificationToken["']?\s*[:=]\s*["']([^"']+)["']/,
    // 旧版宽松匹配，保留兜底，防老页面形态回归时失效
    /RequestVerificationToken(.*?)value="(.*?)"/,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m && m[1]) return m[1];
  }
  return "";
}

/**
 * 从 rewards.bing.com 首页提取 __RequestVerificationToken。
 * 旧版 `api/reportactivity` 接口需要它，缺失时那条上报直接跳过（不影响主流程）。
 *
 * ⚠️ 取不到 token 不代表出错：真正干活的是 reportActivityFallback 里的
 * quiz 专报（②，无需 token）。所以这里只记 info，不再用 WARN 制造「出错了」
 * 的错觉 —— 早期版本用 WARN，用户每次都看到一条吓人的告警却毫无影响。
 * 2026-11-18 进一步把「未取到…」改成「旧版通道跳过…无需处理」：
 * 0.16.1 真机日志里用户仍把「未取到」读成故障来问，说明文案得自己把结论说清，
 * 不能只靠级别（INFO）和括号里的解释。
 *
 * @returns {Promise<string>} 取不到返回空串
 */
async function fetchRequestToken(ctx) {
  const pages = ["https://rewards.bing.com/", "https://rewards.bing.com/earn"];
  let lastStatus = 0;
  for (const url of pages) {
    try {
      const res = await httpRequest({ url, headers: { referer: "https://rewards.bing.com/" }, ctx });
      lastStatus = res.status;
      if (res.status !== 200 || !res.text) continue;
      const token = extractVerificationToken(res.text);
      if (token) return token;
    } catch (e) {
      if (e && e.isAbort) throw e;
      if (!lastStatus) lastStatus = -1; // 请求异常（超时/DNS 等），用 -1 表示
    }
  }
  logger.info(
    `旧版上报通道跳过（页面未提供 token，HTTP ${lastStatus || "?"}）—— 计分由 Server Action / quiz 专报负责，无需处理`
  );
  return "";
}

/**
 * 活动完成上报的兜底组合。
 *
 * 主路径是 next-action 交卷（见 taskDaily / taskPromos），但对「每日活动」里的
 * 答题类活动（quiz）来说，仅靠访问 destination 未必能让服务端记分。参考脚本
 * （原版.js）在处理活动时额外发两条请求，这里补上：
 *
 *   ① rewards.bing.com/api/reportactivity —— 旧版服务端上报，需 __RequestVerificationToken
 *   ② {bingHost}/msrewards/api/v1/ReportActivity —— quiz 专报（PartnerId=BingTrivia），无需 token
 *
 * 两条都是「尽力而为」：失败只 warn，绝不影响任务的完成判定与积分统计。
 *
 * @param {object} ctx 账户上下文
 * @param {{id: string, hash: string, referer?: string}} item
 */
async function reportActivityFallback(ctx, item) {
  if (!item || !item.id) return;
  const referer = item.referer || "https://rewards.bing.com/";
  const host = await rewards.resolveHost(ctx);

  // ② quiz 专报（最主要的兜底，无需 token）
  try {
    const res = await httpRequest({
      method: "POST",
      url: `https://${host}/msrewards/api/v1/ReportActivity?ajaxreq=1`,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "user-agent": rewards.UA_PC,
        referer,
      },
      data: JSON.stringify({
        ActivitySubType: "quiz",
        ActivityType: "notification",
        OfferId: item.id,
        Channel: "Bing.Com",
        PartnerId: "BingTrivia",
        Timezone: -480,
      }),
      ctx,
    });
    if (res.status === 200) logger.log("📆", `已补发 quiz 上报（${item.id}）`);
    else logger.warn(`quiz 上报返回 HTTP ${res.status}（${item.id}）`);
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.warn(`quiz 上报失败: ${e.message}`);
  }

  // ① 旧版服务端上报（需首次 200 后取到的 token）
  try {
    const token = await fetchRequestToken(ctx);
    if (!token) return;
    await httpRequest({
      method: "POST",
      url: "https://rewards.bing.com/api/reportactivity?X-Requested-With=XMLHttpRequest",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "user-agent": rewards.UA_PC,
        referer,
      },
      // 参考脚本用 URLSearchParams 序列化，这里保持一致（-1 等价于 HTTP 错误占位）
      data: new URLSearchParams({
        id: item.id,
        hash: item.hash || "",
        timeZone: 480,
        activityAmount: 1,
        dbs: 0,
        form: "",
        type: "",
        __RequestVerificationToken: token,
      }).toString(),
      ctx,
    });
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.warn(`api/reportactivity 上报失败: ${e.message}`);
  }
}

/**
 * 访问每日活动的奖励链接（等价于手工「点开标签 → 等页面加载 → 停留几秒 → 关闭」）
 *
 * 改版后 earn/dashboard 页把每条每日活动渲染成带追踪参数的 Bing 搜索链接，
 * 形如：
 *   https://www.bing.com/search?q=…&FORM=tgrew4&filters=sid:"…"
 *     BTEPOKey:"REWARDSQUIZ_DailySet_UrlOffer"
 *     BTDSUOID:"Gamification_DailySet_ZHCN_20260914_Child1"&rnoreward=1
 * 服务端按这些参数记分，因此只需带着登录 Cookie 真正请求一次即可，
 * 无需启动浏览器（与搜索任务一致）。
 *
 * @param {object} ctx 账户上下文
 * @param {string} url 活动的 destination 链接
 */
async function visitDailySetUrl(ctx, url) {
  if (!url) return;
  const host = await rewards.resolveHost(ctx);
  const cookie = ctx.state.buildCookieHeader(host);
  const ua = rewards.UA_PC;
  const r = await httpRequest({
    url,
    headers: {
      "user-agent": ua,
      cookie,
      referer: "https://rewards.bing.com/",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    ctx,
  });
  if (!r || !r.text) {
    logger.warn(`活动链接无响应（HTTP ${r ? r.status : "?"}）`);
  }
  // 与手工操作对齐：加载后停留几秒再「关闭」，给服务端记分留出时间
  await sleep(randInt(3000, 5000));
}

/**
 * 每周领取一次「可领取 / 待领取」积分
 *
 * 背景：rewards 首页有两类需要手动点一下才入账的积分：
 *   1. 「可领取」卡片（可领取 N 分 + 「领取」按钮）
 *   2. 「必应 Star 奖励 / 默认搜索奖励」等卡片，标注「上个月赚取的积分: 待领取」
 * 这些只能靠点击触发（React 服务端组件），没有可直接调用的公开接口，
 * 因此这里用无头浏览器点一次，并做 7 天节流，避免每次运行都点。
 *
 * @returns {Promise<{status:string, claimed?:number, reason?:string}>}
 */
/**
 * 「定期收取积分」的节流判定（2026-10-06 支持两种模式）。
 *
 * 抽成**独立纯函数**而不是内联在 taskClaimRewards 里，三个原因：
 *   1. 可测 —— 内联在 async 函数里就只能靠跑真实浏览器验证，而领取要开无头
 *      Chromium 访问 rewards.bing.com，成本高且不稳定；
 *   2. now 可注入 —— 「今天到点了吗」这类断言如果直接读 new Date()，
 *      任何在非目标时间跑的门禁都会假红（项目铁律：依赖当前时刻的断言必须传固定 now）；
 *   3. 两种模式规则不同（跨天差值 vs 当天时间点），混在一起容易互相污染。
 *
 * @param {object} p
 * @param {string} [p.mode] "interval" | "daily"
 * @param {number} [p.everyDays] interval 模式的间隔天数
 * @param {string} [p.dailyAt] daily 模式的 "HH:MM"（本地时区）
 * @param {number} p.lastDate 上次领取日（YYYYMMDD，0 = 从未领过）
 * @param {number} p.lastAt 上次领取时间戳（毫秒，0 = 从未领过）
 * @param {number} p.todayNum 今天（YYYYMMDD）
 * @param {number} p.now 本次判定时刻（毫秒）。**必须由调用方注入**（Date.now()），
 *   不要在这里读 —— 否则单测与门禁无法固定输入。
 * @returns {{ok: boolean, reason?: string}}
 */
function shouldRunClaim({ mode, everyDays, dailyAt, lastDate, lastAt, todayNum, now }) {
  const st = { lastDate: Number(lastDate || 0), lastAt: Number(lastAt || 0) };

  // —— threshold：只按金额触发，定时节奏一律不跑。
  //    纯函数层也要挡住：taskClaimRewards 虽已提前 return，但自检/调度层可能直接调它。
  if (mode === "threshold") {
    return { ok: false, reason: "已选「遵循下方阈值执行」，跳过定时节奏" };
  }

  // —— daily：每天到点后跑一次，当天已跑过就跳过 ——
  if (mode === "daily") {
    // 解析 "HH:MM" → 当天该点的时间戳。故意**不用 new Date("...T..:..")**：
    // 那种写法按 UTC 解释（ES2015+ 规范），在东八区会整体偏 8 小时。
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(dailyAt || ""));
    if (!m) {
      // 配置里的时间点非法 → 退回 interval 默认行为，不静默停掉整个任务
      return shouldRunClaim({
        mode: "interval",
        everyDays,
        lastDate: st.lastDate,
        lastAt: st.lastAt,
        todayNum,
        now,
      });
    }
    const hh = Math.min(23, Math.max(0, Number(m[1])));
    const mm = Math.min(59, Math.max(0, Number(m[2])));
    const d = new Date(now);
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime();
    if (now < at) {
      const hh2 = String(hh).padStart(2, "0");
      const mm2 = String(mm).padStart(2, "0");
      return { ok: false, reason: `未到每天的领取时间（${hh2}:${mm2}）` };
    }
    // 到点了。日期与时间戳一起判：只比日期的话，改系统时钟会让同一天重复跑。
    if (st.lastDate === Number(todayNum)) {
      return { ok: false, reason: "今天已领取过（每天一次）" };
    }
    if (st.lastAt && st.lastAt > at) {
      return { ok: false, reason: "今天已领取过（每天一次）" };
    }
    return { ok: true };
  }

  // —— interval：每隔 N 天一次（默认 7，与旧行为一致）——
  const p = (n) => {
    const s = String(n);
    return Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  };
  const days = Math.floor((p(todayNum) - p(st.lastDate)) / 86400000);
  // everyDays 做范围收口：配置被写成 0 / -1 / 999 时不至于让任务永不执行。
  // 用 Number() 先判 NaN 再夹紧 —— 写成 `Number(x) || 7` 会让 0 被当成「非法→7」，
  // 表面上没错，但 then 后面文案用同一个变量会与实际执行的天数不一致（这里已经一致，
  // 但曾经踩过「判定用 7、文案用 0」的分叉，所以刻意只算一次）。
  const n = Math.min(30, Math.max(1, Math.floor(Number(everyDays)) || 7));
  if (st.lastDate && days < n) {
    return { ok: false, reason: `距上次领取 ${days} 天（每 ${n} 天一次）` };
  }
  return { ok: true };
}

/**
 * 读取页面上「可领取」的积分数（读不到返回 null）。
 *
 * 用途：领取前后各读一次，只有数字**真的变小**才算领到。
 * 之前是「点完就 claimed++」，点了没生效也会报「已处理 N 个领取入口」，
 * 用户看到的是「每天都在点、积分就是不涨」（2026-11-04 用户报障）。
 */
async function readPendingPoints(page) {
  try {
    return await page.evaluate(() => {
      const t = (document.body.innerText || "").replace(/\s+/g, " ");
      const m = /可领取[^0-9]{0,20}([\d,]{1,9})/.exec(t);
      return m ? Number(m[1].replace(/,/g, "")) : null;
    });
  } catch {
    return null;
  }
}

/* ===== 领取结果回读（2026-12-03 修「713→?」把成功误判成失败） ===== */

const CLAIM_VERIFY_TRIES = 4;
const CLAIM_VERIFY_INTERVAL = 1500;

/**
 * 从页面文本解析「可领取」状态 —— 纯函数，离线回归可直接驱动。
 *
 * 旧实现只有 /可领取…数字/ 一条路：领取成功后卡片变成「已领取 / 暂无可领取的积分」
 * 甚至整块消失，就读成 null → 明明领到了却报「点击后未生效（713→?）」。
 * 现在把三种情况分开：
 *   pending  有数字（含 0）
 *   zero     明确归零 / 成功文案
 *   ?        读不到（页面还在加载、未登录、跳到别的页）—— 绝不冒充成功
 *
 * zero 分 explicit / soft 两档：「领取成功 / 暂无可领取」可以直接定案；
 * 只出现「已领取」这种弱信号要连续两次采样一致才算，避免命中历史文案。
 */
function parseClaimState(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  const m = /可领取[^0-9]{0,20}([\d,]{1,9})/.exec(t);
  if (m) {
    const points = Number(m[1].replace(/,/g, ""));
    return { points, zero: points === 0, confidence: "explicit", state: points === 0 ? "zero" : "pending" };
  }
  if (/(暂无|没有|无)[^，。；!！]{0,10}可领取|领取成功|兑换成功|领取完成|已全部领取|All claimed/i.test(t)) {
    return { points: 0, zero: true, confidence: "explicit", state: "zero" };
  }
  if (/已领取|已兑换|\bClaimed\b/i.test(t)) {
    // 弱信号：可能是「上个月已领取」这类历史文案，不给硬数字，交给
    // resolveClaimOutcome 要求连续两次采样一致才定案
    return { points: null, zero: true, confidence: "soft", state: "zero" };
  }
  return {
    points: null,
    zero: false,
    confidence: null,
    state: /可领取/.test(t) ? "loading" : "unknown",
  };
}

/** 在页面里读一次状态；顺带带出 URL 与正文片段，失败时用于诊断而不是瞎猜。 */
async function readClaimState(page) {
  try {
    const raw = await page.evaluate(() => ({
      text: (document.body.innerText || "").slice(0, 20000),
      url: String(location.href || ""),
    }));
    const text = String((raw && raw.text) || "");
    return {
      ...parseClaimState(text),
      url: String((raw && raw.url) || ""),
      snippet: text.replace(/\s+/g, " ").slice(0, 180),
    };
  } catch (e) {
    return {
      points: null,
      zero: false,
      confidence: null,
      state: "unknown",
      url: "",
      snippet: "",
      error: String((e && e.message) || e).slice(0, 80),
    };
  }
}

/**
 * 读一次「服务器余额真值」—— 领取成败的主判据（2026-12-04 P0）。
 *
 * 主源 = /api/getuserinfo 的 availablePoints（竞品 getCurrentPoints 同源，
 * fetchDashboard 自带 flyout 兜底）；失败再退 earn 页 RSC 的 balance。
 * ⚠️ 绝不拿 DOM 的「可领取 N」当真值：领取成功后那块卡片会变成「已领取」
 *    甚至整块消失，12-03 日志的 713→? 就是这么来的。
 */
async function readServerBalance(ctx) {
  try {
    const d = await rewardsNext.fetchDashboard(ctx);
    const n = Number(d && d.availablePoints);
    if (d && d.ok && Number.isFinite(n) && n > 0) {
      return { points: n, source: "getuserinfo/availablePoints" };
    }
  } catch {}
  try {
    const info = await rewards.getRewardsInfo(ctx);
    const n = Number(info && info.balance);
    if (info && info.ok && Number.isFinite(n) && n > 0) {
      return { points: n, source: "earn/balance" };
    }
  } catch {}
  return { points: null, source: "unavailable" };
}

function serverGain(before, samples) {
  if (!Number.isFinite(before)) return 0;
  const vals = (samples || []).map((s) => s && s.points).filter((n) => Number.isFinite(n));
  return vals.length ? Math.max(0, Math.max(...vals) - before) : 0;
}

function bestServerBalance(samples) {
  const vals = (samples || []).map((s) => s && s.points).filter((n) => Number.isFinite(n));
  return vals.length ? Math.max(...vals) : null;
}

/**
 * 把多次回读样本收敛成领取结论 —— 纯函数。
 * 优先级：服务器余额增长（硬判据） > DOM 状态（降级路径）。
 * 服务器读数可用但没涨时，不许 DOM 冒功。
 */
function resolveClaimOutcome(before, samples, server = null) {
  const sBefore = Number.isFinite(server && server.before) ? Number(server.before) : null;
  const sAfter = Number.isFinite(server && server.after) ? Number(server.after) : null;
  const gain = sBefore != null && sAfter != null ? sAfter - sBefore : null;

  // ① 服务器余额真的涨了 = 领到了。after 仍按「可领取」口径回填，供上层文案使用
  if (gain != null && gain > 0) {
    const after = before != null ? Math.max(0, before - gain) : null;
    return {
      kind: "claimed",
      after,
      delta: before != null && after != null ? before - after : gain,
      verifiedBy: "server",
      reason: `服务器余额 +${gain}`,
    };
  }

  const dom = resolveDomClaimOutcome(before, samples);
  // ② 服务器读数可用却没涨：页面说「已领取」也只能算未核实（接口可能缓存/滞后）
  if (sBefore != null && sAfter != null) {
    if (dom.kind === "claimed") {
      return {
        kind: "unverified",
        after: null,
        delta: null,
        verifiedBy: "server",
        reason: "页面显示已领取，但服务器余额未变化",
      };
    }
    return { ...dom, verifiedBy: "server" };
  }
  // ③ 服务器读数不可用：退回页面回读（12-03 那套降级逻辑）
  return { ...dom, verifiedBy: "dom", reason: `服务器余额不可用，${dom.reason}` };
}

/** DOM 文本回读的收敛（服务器真值不可用时的降级路径）。 */
function resolveDomClaimOutcome(before, samples) {
  const list = Array.isArray(samples) ? samples.filter(Boolean) : [];
  const canClaim = before != null && before > 0;
  let softHits = 0;
  let last = null;
  for (const s of list) {
    last = s;
    if (typeof s.points === "number" && Number.isFinite(s.points)) {
      if (canClaim && s.points < before) {
        return { kind: "claimed", after: s.points, delta: before - s.points, reason: "可领取分数变小" };
      }
      // 数字还没变：可能异步落库，继续等下一轮，别急着判失败
      continue;
    }
    if (s.zero && s.confidence === "explicit" && canClaim) {
      return { kind: "claimed", after: 0, delta: before, reason: "明确归零/成功文案" };
    }
    if (s.zero && s.confidence === "soft" && canClaim) {
      softHits += 1;
      if (softHits >= 2) {
        return { kind: "claimed", after: 0, delta: before, reason: "连续两次成功态" };
      }
    }
  }
  if (!last) return { kind: "unverified", after: null, delta: null, reason: "没有任何回读样本" };
  if (typeof last.points === "number" && Number.isFinite(last.points)) {
    // 连起始分都没读到，就没有「变小」可言，不能凭一个 after 数字下结论
    if (!canClaim) {
      return { kind: "unverified", after: last.points, delta: null, reason: "起始「可领取」分没读到，无法比较" };
    }
    return {
      kind: "stalled",
      after: last.points,
      delta: before != null ? before - last.points : null,
      reason: "可领取分数未变化",
    };
  }
  return {
    kind: "unverified",
    after: null,
    delta: null,
    reason: softHits > 0 ? "只出现一次成功态，未复核" : "回读不到「可领取」数字，也没有成功态",
  };
}

/**
 * 确认按钮的匹配规则 —— 单一真源，主文档 / iframe / 落地页三处共用。
 *
 * ⚠️ 2026-11-06 用户实测日志给出了真实按钮文本：
 *      "2,845\n\n待领取\n\n领取积分"
 *    旧规则 /^(领取|确认|…)/ 要求**以动作词开头**，这个按钮以数字开头 → 匹配不上。
 *    日志表现「出现对话框但没找到确认按钮」，随后兜底去点了页面别处的「兑换」，
 *    积分 2845→2845 纹丝不动。
 * 现在改成「包含动作词 + 排除干扰项」的分级匹配：
 *    strong 明确的领取文案（优先） · weak 通用动作词 · deny 同弹窗里的干扰按钮。
 * 存字符串而不是 RegExp 对象：page.evaluate 的函数体要序列化进浏览器执行，
 * 外部变量只能经参数传递。
 *
 * ⚠️ 2026-12-03 用户日志（713→?）补记：weak 里的「兑换」在 Rewards 里**同时是导航词**。
 *    `findClaimActionInPage` 在检测不到对话框时会把整个 body 当作用域，于是点完「领取」
 *    等 3 秒若弹窗尚未挂上语义标记，就会命中导航栏「兑换」，日志还写「已确认对话框
 *    按钮「兑换」」—— 实际点的是导航，积分自然不动（与 2026-11-06 落地页误点同源）。
 *    现在 weak 只在「真对话框 / iframe 弹窗上下文」放行；整页作用域只认 strong。
 */
const CLAIM_ACTION_RE = {
  strong: "领取积分|立即领取|确认领取|马上领取|去领取|Claim now|Redeem now",
  // 「兑换」「确定」「OK」这类泛词只能出现在对话框里，整页作用域不许点
  weak: "领取|确认|确定|继续|兑换|Claim|Redeem|OK|Yes",
  // 「可领取」用于排除整张卡片（文本形如「可领取 2,845 领取」）
  deny: "关闭|取消|返回|赚取|权益说明|了解更多|稍后|Cancel|Close|No\\b|Back|可领取",
};

/**
 * 在【浏览器页面里】找出最像「确认领取」的按钮并打标记，不点击。
 *
 * 点击必须由外层用 Playwright locator 真实鼠标点击完成 —— Fluent / React 组件
 * 对纯 DOM click 可能不响应，这一条已在领取入口上验证过。
 * 这个函数会被序列化后分别投到主文档、iframe、落地页执行，因此**不能引用任何闭包变量**，
 * 规则只能从参数 re 传入。
 *
 * @returns {{marked:boolean,text:string,hasDialog:boolean,diag:Array}}
 */
function findClaimActionInPage(re) {
  const strong = new RegExp(re.strong, "i");
  const weak = new RegExp(re.weak, "i");
  const deny = new RegExp(re.deny, "i");
  // 「兑换 / 确定 / OK」这类泛词只在真对话框、或 iframe 弹窗上下文（allowWeak）里放行。
  // 整页作用域里它们往往是导航或无关按钮 —— 2026-11-06 与 2026-12-03 两次实测
  // 都是「日志说已确认对话框按钮「兑换」，积分一分没动」。
  const allowWeakInPage = re.allowWeak === true;
  // 同一页可能被多次调用（主文档→落地页），先清掉旧标记，别让 .first() 点到上次的
  document.querySelectorAll("[data-msr-confirm]").forEach((el) => el.removeAttribute("data-msr-confirm"));
  const visible = (el) => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.display !== "none" && s.visibility !== "hidden" && r.width > 1 && r.height > 1;
  };
  const norm = (el) => (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
  // class 选择器大小写不敏感：Fluent 常用小写 modal / dialog；补 popup / drawer 两类弹层
  const dialogs = Array.from(
    document.querySelectorAll(
      "[role='dialog'], [aria-modal='true'], dialog[open], " +
        "[class*='dialog' i], [class*='modal' i], [class*='popup' i], [class*='drawer' i]"
    )
  ).filter(visible);
  const inDialog = dialogs.length > 0;
  // 有对话框就只在对话框里找；没有就把整页当一个作用域（落地页形态）
  const scopes = inDialog ? dialogs : [document.body];
  const weakAllowed = inDialog || allowWeakInPage;
  const diag = [];
  let best = null;
  for (const scope of scopes) {
    const buttons = Array.from(scope.querySelectorAll("button, [role='button'], a[href]")).filter(visible);
    diag.push({
      text: (scope.innerText || "").trim().replace(/\s+/g, " ").slice(0, 80),
      buttons: buttons.map(norm).filter(Boolean).slice(0, 8),
    });
    for (const b of buttons) {
      const t = norm(b);
      if (!t || deny.test(t)) continue;
      // 级别优先（strong 一定压过 weak），同级别里文本越短越像按钮本身
      const level = strong.test(t) ? 0 : weakAllowed && weak.test(t) ? 1 : 99;
      if (level === 99) continue;
      const score = level * 10000 + t.length;
      if (!best || score < best.score) best = { el: b, text: t, score, level };
    }
  }
  if (!best) {
    return { marked: false, text: "", hasDialog: inDialog, inPage: !inDialog, level: null, diag };
  }
  best.el.setAttribute("data-msr-confirm", "1");
  return {
    marked: true,
    text: best.text.slice(0, 20),
    hasDialog: inDialog,
    inPage: !inDialog,
    level: best.level === 0 ? "strong" : "weak",
    diag,
  };
}

/**
 * 领取结果验证（P0 统一出口）：服务器余额为主判据，DOM 文本只作降级与诊断。
 *
 * @param {object|null} page P1 通道可以不带页面；此时只采服务器余额
 * @param {string} channel "ui" | "server-action" —— 写进日志，便于真机 A/B 对照
 */
async function verifyClaimOutcome(page, ctx, before, balanceBefore, channel = "ui") {
  if (page) {
    if (!/rewards\.bing\.com/i.test(page.url())) {
      await page
        .goto("https://rewards.bing.com/dashboard", { waitUntil: "domcontentloaded", timeout: 60000 })
        .catch(() => {});
    } else {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    }
  }
  await sleep(3000);
  const samples = [];
  const balanceSamples = [];
  for (let i = 0; i < CLAIM_VERIFY_TRIES; i++) {
    const s = page
      ? await readClaimState(page)
      : { points: null, zero: false, confidence: null, state: "unknown" };
    samples.push(s);
    // 服务器余额只在首尾两帧读：fetchDashboard 可能要起浏览器通道，别每帧一次
    if (i === 0 || i === CLAIM_VERIFY_TRIES - 1) {
      balanceSamples.push(await readServerBalance(ctx));
    }
    // 服务器确认到账就提前收口；DOM 归零不再提前 break，要等服务器真值
    if (serverGain(balanceBefore && balanceBefore.points, balanceSamples) > 0) break;
    if (i < CLAIM_VERIFY_TRIES - 1) await sleep(CLAIM_VERIFY_INTERVAL);
  }
  const serverAfter = bestServerBalance(balanceSamples);
  const outcome = resolveClaimOutcome(before, samples, {
    before: balanceBefore && balanceBefore.points,
    after: serverAfter,
  });
  const lastSample = samples[samples.length - 1] || {};
  logger.log(
    "🎁",
    `回读验证：${samples.map((s) => (s.points === null ? (s.zero ? "零" : "?") : s.points)).join("/")}` +
      `｜余额=${(balanceBefore && balanceBefore.points) ?? "?"}→${serverAfter ?? "?"}` +
      `｜依据=${outcome.verifiedBy}｜通道=${channel}｜结论=${outcome.kind}` +
      `｜URL=${String(lastSample.url || "").slice(0, 80)}` +
      `｜页面=${String(lastSample.snippet || "").slice(0, 120)}`
  );
  const after = outcome.after;
  const delta = before != null && after != null ? before - after : null;
  if (outcome.kind === "claimed") {
    return { kind: "claimed", before, after, delta, verifiedBy: outcome.verifiedBy, channel, reason: outcome.reason };
  }
  if (outcome.kind === "stalled") {
    return { kind: "stalled", before, after, verifiedBy: outcome.verifiedBy, channel, reason: outcome.reason };
  }
  return {
    kind: "unverified",
    before,
    after: null,
    error: outcome.reason,
    verifiedBy: outcome.verifiedBy,
    channel,
  };
}

/**
 * P1 实验通道：直接调 reportClaimAllPoints（竞品做法），默认关闭。
 *
 * ⚠️ 三条纪律：
 *  ① 单轮只发一次 POST，服务端状态未知时绝不重发（account-safety 同款）；
 *  ② 只有「没发现 action id / HTTP 非 2xx」才回退 UI 点击，避免重复领取；
 *  ③ 成败一律交给 verifyClaimOutcome 用服务器余额复核，acknowledged 只作诊断。
 */
async function claimOnceViaServerAction(ctx, opts, page, before) {
  const balanceBefore = await readServerBalance(ctx);
  logger.log("🎁", `服务器余额基线：${balanceBefore.points ?? "读取失败"}（${balanceBefore.source}｜实验通道）`);
  let discovery;
  try {
    discovery = await rewardsNext.discoverActions(ctx);
  } catch (e) {
    discovery = { ok: false, reason: String((e && e.message) || e).slice(0, 100), actions: {} };
  }
  const actionId = discovery.ok && discovery.actions && discovery.actions.reportClaimAllPoints;
  if (!actionId) {
    logger.warn(
      `🎁 实验通道未发现 reportClaimAllPoints（${discovery.reason || "bundle 未暴露具名 action"}），回退页面点击`
    );
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  const offerId = "experimental:reportClaimAllPoints";
  const nowMs = Date.now();
  const ledger = accountSafety.readLedger(ctx.id);
  if (!ledger.ok) {
    logger.warn(`🎁 活动写入账本不可用（${ledger.reason || "损坏"}），实验通道跳过并回退页面点击`);
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  if (ledger.lastWriteAt > 0 && nowMs - ledger.lastWriteAt < accountSafety.ACCOUNT_COOLDOWN_MS) {
    logger.warn("🎁 账号级写入冷却中（不足 10 分钟），实验通道跳过并回退页面点击");
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  if (accountSafety.isCoolingDown(ledger, offerId, nowMs)) {
    logger.warn("🎁 reportClaimAllPoints 冷却期内，跳过实验通道并回退页面点击");
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  try {
    accountSafety.markWrite(ledger, offerId, nowMs);
  } catch (e) {
    logger.warn(`🎁 写入账本失败（${String((e && e.message) || e).slice(0, 80)}），跳过实验通道并回退页面点击`);
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  const r = await rewardsNext.reportServerAction(ctx, {
    actionId,
    args: [],
    url: `${rewardsNext.REWARDS}/earn`,
    tree: rewardsNext.routerStateTree("earn"),
    dryRun: false,
  });
  accountSafety.auditWrite(ctx.id, { kind: "claimAll", offerId }, r);
  logger.log(
    "🎁",
    `实验通道已上报 reportClaimAllPoints｜HTTP ${r.status}｜ack=${r.acknowledged}｜字节=${r.bodyBytes}`
  );
  if (!r.ok) {
    logger.warn("🎁 实验通道上报未成功，回退页面点击（本次 POST 不重发）");
    return claimOnce(ctx, { ...opts, noExperimental: true });
  }
  return verifyClaimOutcome(page, ctx, before, balanceBefore, "server-action");
}

/**
 * 领取动作本体：打开页面 → 读「可领取」→（可选阈值）→ 精确点击 → 回读验证。
 *
 * 被两个**互相独立**的入口复用，它们只共享「怎么领」，不共享「该不该跑」：
 *   taskClaimRewards      定时节奏（每 N 天 / 每天到点）
 *   taskClaimByThreshold  按金额触发（每天首次运行 / 收工各查一次，满阈值就领）
 *
 * @param {object} ctx
 * @param {{ threshold?: number }} [opts] threshold>0 时，低于该值直接返回 below 不点击
 * @returns {Promise<{kind:"claimed"|"below"|"none"|"stalled"|"error",
 *   before?:number|null, after?:number|null, delta?:number|null, threshold?:number, error?:string}>}
 */
async function claimOnce(ctx, opts = {}) {
  const { threshold = 0 } = opts;
  const state = ctx.state;
  let handle = null;
  try {
    handle = await browser.openContext(ctx, true, { cookies: state.getCookies() });
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    // dashboard 才有「可领取 N 积分」卡片；根路径有时只渲染导航和广告位
    await page.goto("https://rewards.bing.com/dashboard", {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await sleep(5000);

    const before = await readPendingPoints(page);
    logger.info(`🎁 当前可领取：${before == null ? "读取失败" : `${before} 分`}`);

    // 阈值补领：没到阈值就不点（点一次要开浏览器 + 点击 + 回读，成本不低）
    if (threshold > 0 && before != null && before < threshold) {
      return { kind: "below", before, threshold };
    }

    // P1：实验开关默认关；开启时走独立通道，失败才回退 UI 点击。
    // ⚠️ 必须放在读基线之前：实验通道自己会取一次基线，重复读会把「余额增长」吃掉。
    const cfgForClaim = (ctx.config && typeof ctx.config.get === "function" ? ctx.config.get() : {}) || {};
    if (cfgForClaim.claimSchedule && cfgForClaim.claimSchedule.serverAction === true && !opts.noExperimental) {
      return await claimOnceViaServerAction(ctx, opts, page, before);
    }

    // P0：领取前先取服务器余额基线，成败以它的增长为准，不再拿 DOM 文本当真值
    const balanceBefore = await readServerBalance(ctx);
    logger.log("🎁", `服务器余额基线：${balanceBefore.points ?? "读取失败"}（${balanceBefore.source}）`);

    /**
     * 选「领取」按钮必须选**最精确、面积最小**的那个（2026-11-04 修，2026-11-05 补强）。
     *
     * 页面里整张「可领取 / 2,839 / 领取」卡片本身也是 button 或 a，它的 innerText
     * 同样含「领取」。原来用 includes("领取") 会先命中外层容器，点它等于点卡片 ——
     * 什么都不发生，但日志照样打「已点击领取入口」，于是表现为：
     *   每次运行都点了、积分永远不涨、点击后一个 HTTP 请求都没有（用户报障原症状）。
     *
     * ⚠️ 2026-11-05 实测补强：页面改版后可能**根本没有** innerText === "领取" 的按钮
     *   （日志：「找到 1 个领取入口，点击目标『可领取 2,842 领取』（无精确匹配，退回包含匹配）」）。
     *   此时旧逻辑退回包含匹配，只剩 1 个候选 = 整张卡片，面积排序也无从比较 → 又点错。
     *   所以现在多两道：
     *     ① 候选池扩到 div/span（Fluent 自定义按钮常常没有 button 标签也没有 role），
     *        但要求「看起来可点」：cursor:pointer / tabindex / onclick / role。
     *     ② 打分排序，文本越接近「领取」越好、面积越小越好；
     *        文本里带数字或「可领取」字样的整卡明确降权。
     *     ③ 把候选诊断（文本/尺寸/标签）随 pick 带出来并打进日志 ——
     *        旧版 diag 收集了却从不输出，排查时只能靠猜。
     */
    const pick = await page.evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none";
      };
      const txt = (el) => (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
      const clickable = (el) => {
        const tag = el.tagName.toLowerCase();
        if (tag === "button" || (tag === "a" && el.hasAttribute("href"))) return true;
        const role = el.getAttribute("role");
        if (role === "button" || role === "link") return true;
        const s = getComputedStyle(el);
        return s.cursor === "pointer" || el.hasAttribute("tabindex") || el.hasAttribute("onclick");
      };
      const all = Array.from(
        document.querySelectorAll("button, a[href], [role='button'], [role='link'], div, span")
      ).filter((el) => {
        const t = txt(el);
        return visible(el) && clickable(el) && t.includes("领取") && !t.includes("已领取") && t.length <= 40;
      });
      if (!all.length) return { count: 0, diag: [] };

      // 精确匹配：文本就是「领取」（允许前后空白）
      const exact = all.filter((el) => txt(el) === "领取");
      // 次级匹配：文本短且不含数字/「可领取」这些整卡特征
      const near = all.filter((el) => {
        const t = txt(el);
        return /^领取[^\d]{0,6}$/.test(t) && !t.includes("可领取");
      });
      const pool = exact.length ? exact : near.length ? near : all;
      const area = (el) => {
        const r = el.getBoundingClientRect();
        return r.width * r.height;
      };
      // 打分：文本越短越像按钮、面积越小越像按钮、带数字/可领取字样的整卡重罚
      const score = (el) => {
        const t = txt(el);
        let n = t.length * 8 + area(el) / 100;
        if (/\d/.test(t)) n += 2000; // 「可领取 2,842 领取」这类整卡
        if (t.includes("可领取")) n += 2000;
        return n;
      };
      pool.sort((a, b) => score(a) - score(b));
      const target = pool[0];
      target.setAttribute("data-msr-claim", "1");
      const r = target.getBoundingClientRect();
      return {
        count: pool.length,
        text: txt(target).slice(0, 30),
        tag: target.tagName.toLowerCase(),
        exact: exact.length > 0,
        near: near.length > 0,
        rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        // 诊断：所有候选，下次再出问题能直接从日志看出页面结构
        diag: all.slice(0, 8).map((el) => ({
          tag: el.tagName.toLowerCase(),
          t: txt(el).slice(0, 40),
          area: Math.round(area(el)),
        })),
      };
    });

    if (!pick.count) {
      /**
       * 区分「确实没有可领」和「页面根本没加载出领取区域」。
       * 后者最常见的原因就是**没登录**（打开的是登录引导页）。
       */
      const hasClaimArea = await page
        .evaluate(() => /可领取/.test(document.body.innerText || ""))
        .catch(() => false);
      if (!hasClaimArea) {
        return { kind: "error", error: "页面上没有「可领取」区域（可能未登录）", before };
      }
      return { kind: "none", before };
    }
    logger.log(
      "🎁",
      `找到 ${pick.count} 个领取入口，点击目标「${pick.text}」(${pick.tag})` +
        `${pick.exact ? "精确匹配" : pick.near ? "近义匹配" : "（无精确匹配，退回包含匹配）"}`
    );
    // 把候选清单打到日志：以前 diag 收集了却从不输出，出了「点错卡片」只能靠猜
    logger.log("🎁", `候选清单：${JSON.stringify(pick.diag || [])}`);
    // 目标文本里带数字或「可领取」→ 极可能仍是整张卡片，点它大概率白点。
    // 明确告警比静默打一句「已点击领取入口」有用得多。
    if (/\d/.test(pick.text) || pick.text.includes("可领取")) {
      logger.warn(
        `领取目标「${pick.text}」看起来是整张卡片而非按钮，真实点击很可能不生效；` +
          `若本轮积分没涨，请把上面的候选清单发给开发者`
      );
    }

    /**
     * 用真实鼠标点击，而不是 `el.click()`。
     * Fluent / React 组件对纯 DOM click 可能不响应，表现为「点了但没有任何网络请求」。
     * 真点失败再退回 DOM click 兜底。
     */
    let clicked = false;
    try {
      await page.locator('[data-msr-claim="1"]').first().click({ timeout: 10000 });
      clicked = true;
    } catch (e) {
      logger.warn(`真实点击失败，退回 DOM click：${String((e && e.message) || e).slice(0, 80)}`);
      try {
        await page.evaluate(() => document.querySelector('[data-msr-claim="1"]')?.click());
        clicked = true;
      } catch {}
    }
    if (!clicked) return { kind: "error", error: "领取入口无法点击", before };
    logger.log("🎁", "已点击领取入口，等待生效");
    await sleep(3000);

    // 点击后可能出现确认对话框（也可能整页跳转到领取/兑换页）
    //
    // ⚠️ `[data-rac]` 不能当对话框选择器（2026-11-05 实测踩到）：
    //   它是 React Aria 给**所有**组件挂的通用属性，页面上大量普通 div 都带。
    //   旧代码用 `.find()` 取第一个可见节点就当对话框，结果经常取到一个空壳
    //   （日志表现为「出现对话框但没找到确认按钮：」冒号后一片空白），
    //   然后 `confirmResult.clicked=false` 又让下面的落地页兜底被跳过 → 整个确认环节白跑。
    // 现在：① 只认真正的对话框语义标记；② 遍历所有候选、按「含动作词且排除干扰项」分级打分；
    //       ③ 匹配规则统一走 findClaimActionInPage（主文档/iframe/落地页共用一份，不许各写一套）；
    //       ④ 候选与按钮文本写进返回结构供日志排查（diag 收集了却不用是浪费）。
    const confirmResult = await page
      .evaluate(findClaimActionInPage, CLAIM_ACTION_RE)
      .catch((e) => ({
        marked: false, text: "", hasDialog: false, diag: [],
        error: String((e && e.message) || e).slice(0, 80),
      }));

    // 真实鼠标点击：Fluent / React 组件对纯 DOM click 可能不响应
    // （领取入口那条已经踩过，对话框这里旧版仍在用 action.click()）。
    // 真点失败再退回 DOM click 兜底。
    let confirmClicked = false;
    if (confirmResult.marked) {
      try {
        await page.locator('[data-msr-confirm="1"]').first().click({ timeout: 8000 });
        confirmClicked = true;
      } catch {
        try {
          await page.evaluate(() => document.querySelector('[data-msr-confirm="1"]')?.click());
          confirmClicked = true;
        } catch {}
      }
    }
    confirmResult.clicked = confirmClicked;
    // 无条件记录确认环节：旧版只在 hasDialog/marked/error 时打日志，
    // 「没检测到对话框 + 一个按钮都没命中」会整段静默，排查时无从判断确认环节跑没跑。
    // diag 里的按钮清单是定位「误点导航栏兑换」的唯一线索，成功分支也要打出来。
    const actionDiag =
      `｜对话框=${confirmResult.hasDialog ? "是" : "否"}` +
      `｜匹配=${confirmResult.level || "未命中"}` +
      `｜候选=${(confirmResult.diag || []).length}` +
      `｜按钮=${JSON.stringify((confirmResult.diag || []).flatMap((d) => d.buttons).slice(0, 10))}`;
    logger.log(
      "🎁",
      confirmClicked
        ? `已确认对话框按钮「${confirmResult.text}」` +
            `${confirmResult.inPage ? "（页面内，非对话框）" : ""}${actionDiag}`
        : `未找到确认按钮：${confirmResult.error || ""}${actionDiag}`
    );
    // 没发生任何点击时不必空等 3 秒，直接进 iframe / 落地页兜底
    if (confirmClicked || confirmResult.hasDialog || confirmResult.error) await sleep(3000);

    /**
     * 兜底：确认对话框有时嵌在 **iframe** 里（Rewards 的兑换弹窗就是这种）。
     * 主文档里找不到按钮时，遍历同源可访问的 frame 再找一次。
     * 跨域 frame 的 evaluate 会抛错，逐个 catch 掉，不能让一个 frame 拖垮整个流程。
     */
    if (!confirmResult.clicked) {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          // iframe 本身就是弹窗上下文：这里允许 weak 泛词（弹层未必带 dialog 语义标记），
          // 而主文档 / 落地页的整页作用域只允许 strong，避免点到导航栏「兑换」。
          const inFrame = await frame.evaluate(findClaimActionInPage, {
            ...CLAIM_ACTION_RE,
            allowWeak: true,
          });
          if (inFrame.marked) {
            await frame
              .locator('[data-msr-confirm="1"]')
              .first()
              .click({ timeout: 8000 })
              .catch(async () => {
                await frame.evaluate(() => document.querySelector('[data-msr-confirm="1"]')?.click());
              });
            confirmResult.clicked = true; // 让落地页兜底不再重复点
            logger.log("🎁", `已在 iframe 内点击确认按钮「${inFrame.text}」`);
            await sleep(3000);
            break;
          }
        } catch {
          /* 跨域 frame 不可访问，跳过 */
        }
      }
    }

    /**
     * 另一种常见形态：点卡片后**整页跳转**到领取/兑换页，确认按钮在页面上而不是对话框里。
     * 只在「没找到对话框可点按钮」时才试，避免在首页乱点。
     * ⚠️ 旧版条件是 `!confirmResult.clicked && !/dashboard/`：一旦对话框误判
     *    （dialog=true 但 clicked=false）且 URL 还在 dashboard，这段会被整个跳过，
     *    确认环节等于白跑。现在改成：没点到按钮时，URL 已离开 dashboard **或**
     *    确实检测到对话框候选（弹窗在页内、只是没认出按钮）都继续试，
     *    避免既放开条件又在首页无差别乱点。
     */
    const shouldTryLanded =
      !confirmResult.clicked &&
      (!/\/dashboard/i.test(page.url()) || (confirmResult.diag || []).length > 0);
    if (shouldTryLanded) {
      // 规则与主文档同源，但**收紧到 strong**：落地页没有对话框作用域，是在整页找按钮，
      // 若放开 weak 里的「兑换」，会命中导航栏的兑换入口 —— 2026-11-06 实测就是
      // 日志里的「已在落地页点击「兑换」」，点完积分 2845→2845 纹丝不动。
      const landed = await page
        .evaluate(findClaimActionInPage, { ...CLAIM_ACTION_RE, weak: CLAIM_ACTION_RE.strong })
        .catch(() => null);
      if (landed && landed.marked) {
        await page
          .locator('[data-msr-confirm="1"]')
          .first()
          .click({ timeout: 8000 })
          .catch(() => {});
        logger.log("🎁", `已在落地页点击「${landed.text}」`);
        await sleep(3000);
      } else {
        // 别写死「跳转到」：条件已放开，可能仍停在 dashboard（对话框内嵌在页面里）
        logger.log(
          "🎁",
          `未在${/\/dashboard/i.test(page.url()) ? "当前页" : "落地页"}找到可点的确认按钮（${page.url().slice(0, 80)}）`
        );
      }
    }

    /**
     * 验证统一走 verifyClaimOutcome（P0）：服务器余额增长才算领到，
     * DOM 文本只在服务器读数不可用时降级使用；结果带 verifiedBy / channel 便于 A/B。
     */
    return await verifyClaimOutcome(page, ctx, before, balanceBefore, "ui");
  } catch (e) {
    if (e && e.isAbort) throw e;
    return { kind: "error", error: String((e && e.message) || e).slice(0, 160) };
  } finally {
    if (handle) await browser.closeContext(handle).catch(() => {});
  }
}

/**
 * 入口三：**手动立即检查并领取**（2026-11-06 账户详情页按钮）。
 *
 * 与上面两个入口的区别，也是它存在的全部理由：
 *   - 不看 tasks.claim 开关（用户主动点了就是要领，不该被配置挡回去）
 *   - 不看 shouldRunClaim 的节流 / lastClaimFailedDate（「立即」二字）
 *   - 不看 threshold（有多少领多少，不设门槛）
 *   - **不写任何时间戳** —— 不写 lastClaimDate（会污染定时节奏的间隔计算），
 *     也不写 lastClaimFailedDate（会让今天的定时入口误以为已经试过）。
 *
 * @returns {{ok:boolean, gained:number, message:string, error?:string}}
 */
/**
 * 「账户详情页 → 🎁 立即领取」的执行体。
 *
 * ⚠️ 手动入口**不经过 runner**，所以它必须自己做 runner 替它做的两件事：
 *   ① logger.setContext(id, name)：logger 是全局单例，只有 currentAccount 非空时
 *      write() 才会往账号环形缓冲 / 账号历史文件里塞条目。不设的话日志只落 app.log、
 *      没有 [账号名] 标签，账户详情页按 id 取日志拿到空数组（用户实测「没有日志」）。
 *   ② 结果推送：runner 只在整轮任务结束时 notify.sendSummary()，手动领取绕过了它，
 *      不主动推就永远收不到消息（用户实测「也不推送」）。
 *   两者都要在 finally 里收口，异常路径同样有日志、有推送。
 */
async function taskClaimNow(ctx) {
  logger.setContext(ctx.id, ctx.name);
  let result;
  try {
    const r = await claimOnce(ctx, { threshold: 0 });
    if (r.kind === "claimed") {
      logger.success(`🎁 手动领取成功：${r.before} → ${r.after}（+${r.delta} 分）`);
      result = { ok: true, gained: r.delta, message: `已领取 ${r.delta} 分（${r.before} → ${r.after}）` };
    } else if (r.kind === "none") {
      logger.info("🎁 手动检查：当前没有待领取的积分");
      result = { ok: true, gained: 0, message: "当前没有待领取的积分" };
    } else if (r.kind === "unverified") {
      // 回读不到数字 ≠ 点击没生效。领取成功后卡片可能变成「已领取」或整块消失，
      // 页面也可能被重定向到登录页 —— 这时硬报「点击后未生效」是误导（2026-12-03 日志）。
      const reason = `未能核实领取结果（${String(r.error || "回读不到可领取分数")}）`;
      logger.warn(`🎁 ${reason}；请到 Rewards 页面核对积分，本轮不计为成功`);
      result = {
        ok: false,
        gained: 0,
        message: `${reason}，请到 Rewards 页面核对积分`,
        error: reason,
      };
    } else {
      const reason = r.kind === "stalled"
        ? `点击后未生效（${r.before ?? "?"}→${r.after ?? "?"}）`
        : String(r.error || "未知原因").slice(0, 120);
      logger.warn(`🎁 手动领取未成功：${reason}`);
      result = { ok: false, gained: 0, message: `领取未成功：${reason}`, error: reason };
    }
  } catch (e) {
    if (e && e.isAbort) {
      logger.warn("🎁 手动领取已被用户停止");
      result = { ok: false, aborted: true, gained: 0, message: "已手动停止", error: "已手动停止" };
    } else {
      const msg = String((e && e.message) || e).slice(0, 160);
      logger.warn(`🎁 手动领取异常：${msg}`);
      result = { ok: false, gained: 0, message: `领取失败：${msg}`, error: msg };
    }
  }

  // 无论成功 / 无可领 / 失败都推一条：用户是主动点的，需要看到结果。
  // 版式仍交给 notify.sendText → withAccountHeader 统一拼装（本项目唯一拼装点）。
  // 推送失败只记日志，绝不能把已经领到积分的结果改成失败。
  if (!result.aborted) {
    try {
      const body = result.ok
        ? result.message
        : `领取未成功：${result.error || result.message}`;
      await notify.sendText(ctx, "🎁 立即领取结果", body);
    } catch (e) {
      logger.warn(`立即领取结果推送失败（不影响领取）：${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  logger.clearContext();
  return result;
}

/**
 * 入口一：按**定时节奏**领取（原有行为，受 claimSchedule.mode 节流）。
 */
async function taskClaimRewards(ctx) {
  const state = ctx.state;
  if (!ctx.config.get().tasks.claim) {
    return { status: "skip", reason: "未开启定期收取积分" };
  }
  /**
   * 「遵循下方阈值执行(默认)」模式（2026-11-06 用户定）：
   * 这个模式下**只**由 taskClaimByThreshold 在「首次运行 / 收工」按金额触发，
   * 不再跑「每隔 N 天 / 每天定时」这条定时节奏 —— 否则用户选了阈值模式，
   * 后台还是每隔几天照领一次，选项等于没起作用。
   */
  const schedMode = String((ctx.config.get() || {}).claimSchedule?.mode || "");
  if (schedMode === "threshold") {
    return { status: "skip", reason: "已选「遵循下方阈值执行」，跳过定时节奏" };
  }
  const todayNum = Number(state.getDateNum()); // YYYYMMDD

  /**
   * 今天已经试过但没领到 → 本轮不再重试。
   *
   * 为什么不用 lastClaimDate 挡：那是「成功过」的时间戳，一旦在失败时也写进去，
   * 就会把下一次尝试推到 N 天后 —— 正是「每天都开电脑却一直没领到」的成因之一。
   * 失败单独记 lastClaimFailedDate，按天失效，明天自然会再试。
   */
  if (Number(state.get().lastClaimFailedDate || 0) === todayNum) {
    const prev = String(state.get().lastClaimFailReason || "").slice(0, 80);
    return { status: "skip", reason: `今天已尝试领取但未成功${prev ? `（${prev}）` : ""}，明天再试` };
  }

  // 节奏配置（2026-10-06）。⚠️ 用 || 回退到默认值：旧配置文件没有这段，
  // 直接解构会拿到 undefined → everyDays 变 NaN → 节流判定恒为真 → 每次都领。
  const sched = (ctx.config.get() || {}).claimSchedule || {};
  const gate = shouldRunClaim({
    mode: sched.mode,
    everyDays: sched.everyDays,
    dailyAt: sched.dailyAt,
    lastDate: state.get().lastClaimDate,
    lastAt: state.get().lastClaimAt,
    todayNum,
    // now 由调用方注入（这里传真实时刻；单测/门禁直接调 shouldRunClaim 传固定值）
    now: Date.now(),
  });
  if (!gate.ok) {
    return { status: "skip", reason: gate.reason };
  }
  // 记时间戳用同一个 now（判定时刻），不要在保存时重新取 Date.now()：
  // 两次取值可能跨过午夜/跨过时间点，导致「判为该跑」却存进下一天的时间戳。
  const claimNow = Date.now();
  // 日志与提示里的节奏描述要跟随模式（原来写死「每周一次」，daily 模式会说错）
  const claimCadence =
    sched.mode === "daily"
      ? `每天 ${String(sched.dailyAt || "09:00")}`
      : `每 ${Math.min(30, Math.max(1, Math.floor(Number(sched.everyDays) || 7)))} 天`;

  const r = await claimOnce(ctx);

  if (r.kind === "claimed") {
    state.get().lastClaimDate = todayNum;
    state.get().lastClaimAt = claimNow;
    delete state.get().lastClaimFailedDate;
    delete state.get().lastClaimFailReason;
    state.save();
    logger.success(`🎁 领取成功：可领取 ${r.before} → ${r.after}（+${r.delta} 分，${claimCadence}）`);
    return { status: "done", claimed: 1, gained: r.delta };
  }

  if (r.kind === "none") {
    logger.info("🎁 没有可领取的积分（未找到待领取入口）");
    state.get().lastClaimDate = todayNum;
    state.get().lastClaimAt = claimNow;
    state.save();
    return { status: "done", claimed: 0, reason: "无待领取项" };
  }

  // error / stalled：不写 lastClaimDate（否则 N 天内不再试），只记「今天试过但失败」
  const reason =
    r.kind === "stalled"
      ? `点击后未生效（${r.before ?? "?"}→${r.after ?? "?"}）`
      : r.kind === "unverified"
        ? `未能核实领取结果（${String(r.error || "回读失败")}）`
        : String(r.error || "未知原因").slice(0, 100);
  state.get().lastClaimFailedDate = todayNum;
  state.get().lastClaimFailReason = reason;
  state.save();
  const diag = r.kind === "stalled"
    ? "；通常是领取按钮没点中（点到整张卡片）或确认对话框没认出来，请查本轮 🎁 候选清单/对话框日志"
    : r.kind === "unverified"
      ? "；请查本轮 🎁 回读验证行（URL / 页面片段），看是不是回到了登录页或页面还没加载出来"
      : "";
  logger.warn(`🎁 领取未成功：${reason}${diag}。已记录，明天再试。`);
  return { status: "error", error: reason };
}

/**
 * 入口二：**阈值补领**（2026-11-04 用户定的默认规则）。
 *
 * 与定时节奏**完全独立**：不看 lastClaimDate / shouldRunClaim，只看两件事
 *   ① 今天这个时机（start = 每天首次运行 / finish = 当天收工）查过没有；
 *   ② 「可领取」是否 ≥ claimSchedule.threshold（默认 300）。
 *
 * 为什么单独成方法：定时节奏解决「隔多久领一次」，阈值解决「够多了就赶紧领」，
 * 两者的判据不同；混在一个函数里会让节流和时间戳互相污染（旧版就是这么出问题的）。
 *
 * @param {object} ctx
 * @param {{ trigger?: "start"|"finish" }} [opts]
 */
async function taskClaimByThreshold(ctx, opts = {}) {
  const trigger = opts && opts.trigger === "finish" ? "finish" : "start";
  const when = trigger === "finish" ? "收工" : "首次运行";
  const state = ctx.state;
  if (!ctx.config.get().tasks.claim) {
    return { status: "skip", reason: "未开启定期收取积分" };
  }
  const sched = (ctx.config.get() || {}).claimSchedule || {};
  /**
   * 阈值收口。
   *
   * ⚠️ **不能写成 `Number(x) || 0`**：存量配置没有这个字段时 Number(undefined)=NaN，
   * `NaN || 0` 得 0 → 判定为「阈值补领已关闭」，等于给老用户**静默关掉**这个功能，
   * 而界面上又看不到这一项，用户根本无从发现。
   * 只有「显式写 0」才是用户主动关闭。
   */
  const rawThreshold = sched.threshold;
  const threshold = (() => {
    if (rawThreshold === undefined || rawThreshold === null || rawThreshold === "") return 300;
    const n = Number(rawThreshold);
    if (!Number.isFinite(n)) return 300;
    return Math.min(5000, Math.max(0, Math.floor(n)));
  })();
  if (threshold <= 0) {
    return { status: "skip", reason: "阈值补领已关闭（threshold=0）" };
  }
  const todayNum = Number(state.getDateNum());
  const mark = trigger === "start" ? "lastClaimStartCheck" : "lastClaimFinishCheck";
  if (Number(state.get()[mark] || 0) === todayNum) {
    return { status: "skip", reason: `今天已做过「${when}」检查` };
  }
  // 同一时机每天只查一次：**无论结果如何都打标记**，避免一天内反复开浏览器。
  state.get()[mark] = todayNum;
  state.save();

  const r = await claimOnce(ctx, { threshold });

  if (r.kind === "below") {
    logger.info(`🎁 可领取 ${r.before} 分，未达阈值 ${threshold}，「${when}」检查不领`);
    return { status: "done", claimed: 0, reason: `未达阈值（${r.before}/${threshold}）` };
  }
  if (r.kind === "claimed") {
    // 既然真领到了，顺带把定时入口的时间戳也更新，避免下一轮定时再开一次浏览器
    state.get().lastClaimDate = todayNum;
    state.get().lastClaimAt = Date.now();
    delete state.get().lastClaimFailedDate;
    delete state.get().lastClaimFailReason;
    state.save();
    logger.success(`🎁 满 ${threshold} 自动领取（${when}）：${r.before} → ${r.after}（+${r.delta} 分）`);
    return { status: "done", claimed: 1, gained: r.delta, reason: `满阈值领取 +${r.delta}` };
  }
  if (r.kind === "none") {
    logger.info(`🎁 「${when}」检查：没有可领取的积分`);
    return { status: "done", claimed: 0, reason: "无可领取项" };
  }

  // 阈值检查失败**不写 lastClaimFailedDate**：那是定时入口的状态，
  // 让它写会把「定时领取」也一并挡掉，两个入口就又耦合上了。
  const reason = r.kind === "stalled"
    ? `点击后未生效（${r.before ?? "?"}→${r.after ?? "?"}）`
    : r.kind === "unverified"
      ? `未能核实领取结果（${String(r.error || "回读失败")}）`
      : String(r.error || "未知原因").slice(0, 100);
  // 把「点了但没涨分」的原因说清：不是积分没到账，而是点击/确认环节没走通。
  // 下一轮日志里有候选清单和对话框按钮清单，可以直接对照定位。
  const diag = r.kind === "stalled"
    ? "；通常是领取按钮没点中（点到整张卡片）或确认对话框没认出来，请查本轮 🎁 候选清单/对话框日志"
    : r.kind === "unverified"
      ? "；请查本轮 🎁 回读验证行（URL / 页面片段）"
      : "";
  logger.warn(`🎁 阈值补领（${when}）未成功：${reason}${diag}`);
  return { status: "error", error: reason };
}

/**
 * 每日活动（dashboard 页的 dailySet，每日三格）
 *
 * 从原混合活动任务里拆出来的独立任务，由 tasks.daily 开关控制（默认关闭）。
 * 与积分活动（taskPromos，earn 页）分开统计、分开标记完成。
 * 每日活动通常只有固定的 2–3 条，一次做完即可，不做单次数量限流。
 */
async function taskDaily(ctx) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  if (!cfg.tasks.daily || state.isTaskDoneToday("daily")) {
    return { status: "skip", point: state.get().dailyPoint, doneToday: state.isTaskDoneToday("daily") };
  }
  let queue = [];
  let donePoints = 0, maxPoints = 0;
  try {
    const dashHtml = (await httpRequest({ url: "https://rewards.bing.com/dashboard", ctx })).text.replace(/\\"/g, '"');
    const todayStr = getDateSlash();
    const dailySetItems = extractJsonArray(dashHtml, '"dailySetItems":', "[", "]");
    if (dailySetItems) {
      for (const item of dailySetItems) {
        if (item.points === 0 || item.date !== todayStr) continue;
        maxPoints += item.points;
        if (item.isCompleted) {
          donePoints += item.points;
        } else {
          queue.push({
            id: item.offerId,
            hash: item.hash,
            points: item.points,
            // 改版后真正的完成方式是访问这条 destination（Bing 搜索奖励链接），
            // 与用户手工「点开标签→等加载→关闭」等价；POST 交卷仅作兜底
            destination: item.destination,
          });
        }
      }
    }
  } catch (e) {
    logger.error(`每日活动解析出错！${e.message}`);
  }

  state.get().dailyPoint = Math.max(state.get().dailyPoint || 0, donePoints);
  state.save();

  if (queue.length < 1) {
    state.setTaskDone("daily", state.getDateNum());
    const msg = `📆每日活动已完成！\n✨活动积分：${donePoints}/${maxPoints || donePoints}`;
    logger.success(msg);
    await notify.sendText(ctx, "MS积分任务-每日活动", msg);
    return { status: "done", points: donePoints };
  }

  try {
    logger.log("📆", `检测到 ${queue.length} 个未完成每日活动，本轮全部执行`);
    await sleep(500);
    let i = 0;
    for (const item of queue) {
      cancel.throwIfAborted();
      i++;
      logger.log("📆", `正在执行第 ${i}/${queue.length} 个每日活动...`);

      // ① 先按「手工点开标签」真正访问活动链接（服务端按 URL 追踪参数记分）
      if (item.destination) {
        try {
          await visitDailySetUrl(ctx, item.destination);
        } catch (e) {
          if (e && e.isAbort) throw e;
          logger.warn(`访问每日活动链接失败（将继续尝试交卷）: ${e.message}`);
        }
      }

      // ② next-action 交卷兜底（旧结构 / 链接无效时仍可能生效）
      try {
        await httpRequest({
          method: "POST",
          url: "https://rewards.bing.com/dashboard",
          headers: {
            "content-type": "text/plain;charset=UTF-8",
            "next-action": NEXT_ACTION,
            "next-router-state-tree": NEXT_ROUTER_TREE,
            referer: "https://rewards.bing.com/dashboard",
          },
          data: JSON.stringify([item.hash, 11, { offerid: item.id, isPromotional: "$undefined", timezoneOffset: "-480" }]),
          ctx,
        });
      } catch (e) {
        if (e && e.isAbort) throw e;
        logger.warn(`每日活动交卷失败: ${e.message}`);
      }

      // ③ 答题类（quiz）兜底上报：next-action 交卷有时不计分，参考脚本额外发的两条上报
      try {
        await reportActivityFallback(ctx, {
          id: item.id,
          hash: item.hash,
          referer: item.destination || "https://rewards.bing.com/dashboard",
        });
      } catch (e) {
        if (e && e.isAbort) throw e;
        logger.warn(`活动上报兜底失败: ${e.message}`);
      }
      donePoints += item.points;
      state.get().dailyPoint = Math.max(state.get().dailyPoint || 0, donePoints);
      state.save();
      if (i < queue.length) await sleep(randInt(2000, 4000));
    }

    state.setTaskDone("daily", state.getDateNum());
    const msg = `📆每日活动已完成！\n✨活动积分：${donePoints}/${maxPoints || donePoints}`;
    logger.success(msg);
    await notify.sendText(ctx, "MS积分任务-每日活动", msg);
    return { status: "done", points: donePoints };
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.error(`每日活动出错！${e.message}`);
    return { status: "error", error: e.message };
  }
}

/**
 * 积分活动 / 更多活动（earn 页 activityCards）
 *
 * 由 tasks.promos 开关控制。只处理 earn 页的更多活动；dashboard 的每日三格
 * 已拆到 taskDaily。受单次数量限制（limits.promos）时本轮只做一部分、不标记完成。
 */
async function taskPromos(ctx) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  if (!cfg.tasks.promos || state.isTaskDoneToday("promos")) {
    return { status: "skip" };
  }
  let promosArr = [];
  const seenIds = new Set();
  let earnPoints = 0, earnMax = 0;

  try {
    const earnHtml = (await httpRequest({ url: "https://rewards.bing.com/earn", ctx })).text.replace(/\\"/g, '"');
    if (earnHtml.includes('"activityCards":[')) {
      const todayDayEn = getDayEn();
      const taskRegex = /"isCompleted":(true|false).*?"points":(\d+).*?"offerId":"([^"]+)","hash":"([^"]+)"/g;
      let match;
      while ((match = taskRegex.exec(earnHtml)) !== null) {
        const isCompleted = match[1] === "true";
        const points = parseInt(match[2]);
        const offerId = match[3];
        const hash = match[4];
        if (points === 0 || seenIds.has(offerId)) continue;
        if (isCompleted) {
          if (offerId.includes("Evergreen") && !offerId.includes(todayDayEn)) continue;
          const dateMatch = offerId.match(/(20\d{6})/);
          if (dateMatch && dateMatch[1] !== String(state.getDateNum())) continue;
          if (/(w[1-5]|week|month)/i.test(offerId) || /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{2}/i.test(offerId)) continue;
        }
        seenIds.add(offerId);
        earnMax += points;
        if (isCompleted) {
          earnPoints += points;
        } else {
          promosArr.push({ id: offerId, hash, url: "https://rewards.bing.com/earn", points });
        }
      }
    }
  } catch (e) {
    logger.error(`积分活动解析出错！${e.message}`);
  }

  state.get().promosPoint = Math.max(state.get().promosPoint, earnPoints);
  state.save();

  const totalNewTasks = promosArr.length;

  if (totalNewTasks < 1) {
    state.setTaskDone("promos", state.getDateNum());
    const earnReport = earnMax > 0 ? `\n💻积分活动：${earnPoints}/${earnMax}` : "";
    const msg = `🧩积分活动任务已完成！${earnReport}`;
    logger.success(msg);
    await notify.sendText(ctx, "MS积分任务-积分活动", msg);
    return { status: "done", points: earnPoints };
  }

  // 单次数量限制：本轮只做其中一部分，剩下的留到下一轮（随机开关可小幅波动）
  const limits = normalizeLimits(cfg.limits);
  // 一次性完成模式：base=0（不限制）+ 关随机，一轮把检测到的活动全部做完
  const plan = resolveTaskCount({
    base: ctx.force ? 0 : limits.promos,
    total: totalNewTasks,
    random: ctx.force ? false : limits.random,
    allowExceed: ctx.force ? false : limits.allowExceed,
  });
  const queue = promosArr.slice(0, plan.count);
  const runCount = queue.length;

  try {
    logger.log(
      "🧩",
      `检测到 ${totalNewTasks} 个未完成积分活动，本轮计划执行 ${runCount} 个${
        plan.applied || plan.cancelled ? `（${plan.note}）` : ""
      }`
    );
    await sleep(500);

    let i = 0;
    for (const item of queue) {
      cancel.throwIfAborted();
      i++;
      logger.log("💻", `正在执行第 ${i}/${runCount} 个积分活动...`);
      const reqHeaders = {
        "content-type": "text/plain;charset=UTF-8",
        "next-action": NEXT_ACTION,
        referer: item.url,
      };

      // ① next-action 交卷为主（earn 页活动无 destination 链接）
      await httpRequest({
        method: "POST",
        url: item.url,
        headers: reqHeaders,
        data: JSON.stringify([item.hash, 11, { offerid: item.id, isPromotional: "$undefined", timezoneOffset: "-480" }]),
        ctx,
      });

      // ② 答题类（quiz）兜底上报：失败只 warn，不影响本条活动的计分与任务状态
      try {
        await reportActivityFallback(ctx, { id: item.id, hash: item.hash, referer: item.url });
      } catch (e) {
        if (e && e.isAbort) throw e;
        logger.warn(`活动上报兜底失败: ${e.message}`);
      }

      earnPoints += item.points;
      state.get().promosPoint = Math.max(state.get().promosPoint, earnPoints);
      state.save();
      if (i < runCount) await sleep(randInt(2000, 4000));
    }

    const earnReport = earnMax > 0 ? `\n💻积分活动：${earnPoints}/${earnMax}` : "";

    // 只有把剩余活动全做完才算完成；受单次数量限制时保持「未完成」，
    // 让今日汇总与自动循环如实反映出「还有活动留待下轮」
    if (runCount >= totalNewTasks) {
      state.setTaskDone("promos", state.getDateNum());
      const msg = `🧩积分活动任务已完成！${earnReport}`;
      logger.success(msg);
      await notify.sendText(ctx, "MS积分任务-积分活动", msg);
      return { status: "done", points: earnPoints };
    }

    const partialMsg = `🧩本轮已执行 ${runCount}/${totalNewTasks} 个积分活动，剩余 ${
      totalNewTasks - runCount
    } 个留待下轮`;
    logger.log("🧩", partialMsg);
    return { status: "partial", points: earnPoints, pending: totalNewTasks - runCount };
  } catch (e) {
    if (e && e.isAbort) throw e;
    logger.error(`积分活动交卷出错！${e.message}`);
    return { status: "error", error: e.message };
  }
}

/* ============ 搜索 ============ */

/** 从 state 里取搜索进度快照，供汇总输出「完成多少 / 还剩多少」 */
/* ============ 月度额度耗尽后的日常保活（2026-11-24，用户定） ============
 * 服务器明确把当日额度压成 0（必应 Star 月度计划 2,100/2,100 拿满）时，
 * 汇总里应如实写「当月无需执行计分搜索/阅读任务」，但**不能真的零行为**：
 * 用户要求仍维持每日随机 10~20 次搜索与阅读，保持账号日常活跃度。
 *
 * 这两条路径刻意与主循环分开：主循环强耦合服务器进度（progress<max 护栏、
 * 满额 short-circuit、收尾 dashboard 复核），封顶时 max=0 会一次都进不去，
 * 收尾还会把任务误标成「已完成」。保活只发真实请求，不写 pc/m 积分进度、
 * 不做积分复核，也不会触发「收入受限」告警。
 * ====================================================================== */
async function runKeepAliveSearch(ctx) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  const plan = dailyQuota.planKeepAlive(state.get().keepAlive, state.getDateNum(), Math.random);
  const ledger = {
    date: plan.date,
    searchTarget: plan.searchTarget,
    readTarget: plan.readTarget,
    searchDone: plan.searchDone,
    readDone: plan.readDone,
  };
  state.get().keepAlive = ledger;
  state.save();
  if (plan.searchLeft <= 0) {
    state.setTaskDone("search", state.getDateNum());
    state.save();
    return {
      status: "skip", searched: 0, keepAlive: true, capped: true,
      keepAliveDone: ledger.searchDone, keepAliveTarget: ledger.searchTarget,
      reason: "当月无需执行计分搜索任务（今日保活已达目标）",
      progress: searchProgressSnapshot(state),
    };
  }
  const host = await rewards.resolveHost(ctx);
  const total = plan.searchLeft;
  let searched = 0;
  const pcRatio = normalizeLimits(cfg.limits).random
    ? humanize.randomRatio({ min: 0.5, max: 0.75 })
    : 0.6;
  logger.log("🔍", `本月额度已耗尽（当月无需执行计分搜索任务），转入每日保活：今日目标 ${ledger.searchTarget} 次，本轮执行 ${total} 次（不计分）`);
  for (let i = 0; i < total; i++) {
    cancel.throwIfAborted();
    const keyword = await getQueryWord(ctx);
    const pcorm = Math.random() <= pcRatio;
    const dateHyphen = state.getDateHyphen();
    const baseCookie = state.buildCookieHeader(host);
    const rwho = pcorm ? "u=d" : "u=m";
    const cookie = baseCookie ? `${baseCookie}; _Rwho=${rwho}&ts=${dateHyphen}` : `_Rwho=${rwho}&ts=${dateHyphen}`;
    const ua = pcorm ? rewards.UA_PC : rewards.UA_MOBILE;
    const regionMKT = cfg.region.lock ? "&mkt=zh-CN" : "";
    const params = `q=${encodeURIComponent(keyword)}&form=QBLH${regionMKT}`;
    const query = `https://${host}/search?${params}`;
    try {
      const result = await httpRequest({
        url: query,
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "user-agent": ua,
          cookie,
          referer: `https://${host}/?form=QBLH`,
        },
        cookie, // 覆盖自动组装（保留 _Rwho）
        ctx,
      });
      if (result.text) {
        const res = result.text.replace(/\s/g, "");
        const data0 = res.match(/,IG:"([^"]+)"/);
        const guid = data0 ? data0[1] : randomUUIDHex();
        const data = res.match(/class="b_algo(.*?)href="(.*?)"h="ID=(.*?)">(.*?)<\/h2/);
        const ncheader = `https://${host}/rewardsapp/ncheader?ver=88888888&IID=SERP.5047&IG=${guid}&ajaxreq=1`;
        const report = `https://${host}/rewardsapp/reportActivity?IG=${guid}&IID=SERP.5047&${params}&ajaxreq=1`;
        const headers = { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "user-agent": ua, cookie, referer: query };
        await httpRequest({ method: "POST", url: ncheader, headers, data: "wb=1%3bi%3d1%3bv%3d1", ctx });
        await httpRequest({ method: "POST", url: report, headers, data: `url=${encodeURIComponent(query)}&V=web`, ctx });
        if (data) {
          const click = `https://${host}/fd/ls/GLinkPingPost.aspx?IG=${guid}&ID=${data[3]}&url=${data[2]}`;
          await httpRequest({ url: click, headers, timeout: 10000, ctx }).catch(() => {});
        }
      }
      searched++;
      ledger.searchDone++;
      state.save();
      logger.log("🔍", `保活第 ${searched}/${total} 次完成（${pcorm ? "Desktop" : "Mobile"}），今日累计 ${ledger.searchDone}/${ledger.searchTarget} 次（不计分）`);
    } catch (e) {
      if (e && e.isAbort) throw e;
      logger.error(`保活搜索出错！${e.message}`);
    }
    const span = Number(cfg.search.span) || 30;
    await sleep(randInt(Math.max(span - 15, 5), span + 15) * 1000);
  }
  if (ledger.searchDone >= ledger.searchTarget) state.setTaskDone("search", state.getDateNum());
  state.save();
  const reason = `当月无需执行计分搜索任务（额度已耗尽），今日已维持保活 ${ledger.searchDone}/${ledger.searchTarget} 次`;
  logger.log("🔍", reason);
  return {
    status: "done", searched, keepAlive: true, capped: true,
    keepAliveDone: ledger.searchDone, keepAliveTarget: ledger.searchTarget,
    reason, progress: searchProgressSnapshot(state),
  };
}

async function runKeepAliveRead(ctx, token) {
  const state = ctx.state;
  const plan = dailyQuota.planKeepAlive(state.get().keepAlive, state.getDateNum(), Math.random);
  const ledger = {
    date: plan.date,
    searchTarget: plan.searchTarget,
    readTarget: plan.readTarget,
    searchDone: plan.searchDone,
    readDone: plan.readDone,
  };
  state.get().keepAlive = ledger;
  state.save();
  if (plan.readLeft <= 0) {
    state.setTaskDone("read", state.getDateNum());
    state.save();
    return {
      status: "skip", point: 0, articles: ledger.readDone, articlesTotal: ledger.readTarget,
      keepAlive: true, capped: true,
      keepAliveDone: ledger.readDone, keepAliveTarget: ledger.readTarget,
      reason: "当月无需执行计分阅读任务（今日保活已达目标）",
    };
  }
  const total = plan.readLeft;
  const region = getRegion();
  logger.log("📖", `本月额度已耗尽（今日阅读额度为 0），转入每日保活：今日目标 ${ledger.readTarget} 篇，本轮执行 ${total} 篇（不计分）`);
  for (let i = 0; i < total; i++) {
    cancel.throwIfAborted();
    try {
      // 与计分阅读完全相同的上报形态：微软统计的是「完成 N 次阅读行为」，
      // 封顶后拿不到分但行为仍会被记录（借鉴 MRS助手 11-23 的 attempts 改动）。
      await httpRequest({
        method: "POST",
        url: "https://prod.rewardsplatform.microsoft.com/dapi/me/activities",
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "user-agent": rewards.UA_MOBILE,
          authorization: `Bearer ${token}`,
          "x-rewards-appid": "SAAndroid/31.4.2110003555",
          "x-rewards-ismobile": "true",
          "x-rewards-country": region,
        },
        data: JSON.stringify({
          amount: 1,
          country: region,
          id: randomUUID(),
          type: 101,
          attributes: { offerid: rewards.READ_OFFER_ID },
        }),
        ctx,
      });
      ledger.readDone++;
      state.get().readArticles = { done: ledger.readDone, total: ledger.readTarget };
      state.save();
      logger.log("📖", `保活阅读第 ${i + 1}/${total} 篇...（今日累计 ${ledger.readDone}/${ledger.readTarget} 篇，不计分）`);
    } catch (e) {
      if (e && e.isAbort) throw e;
      logger.error(`保活阅读出错！${e.message}`);
    }
    await sleep(randInt(3000, 7000));
  }
  if (ledger.readDone >= ledger.readTarget) state.setTaskDone("read", state.getDateNum());
  state.save();
  const reason = `当月无需执行计分阅读任务（额度已耗尽），今日已维持保活 ${ledger.readDone}/${ledger.readTarget} 篇`;
  logger.log("📖", reason);
  return {
    status: "done", point: 0, articles: ledger.readDone, articlesTotal: ledger.readTarget,
    keepAlive: true, capped: true,
    keepAliveDone: ledger.readDone, keepAliveTarget: ledger.readTarget,
    reason,
  };
}

function searchProgressSnapshot(state) {
  const g = state.get();
  const pc = g.pc || { progress: 0, max: 0 };
  const m = g.m || { progress: 0, max: 0 };
  const done = (Number(pc.progress) || 0) + (Number(m.progress) || 0);
  const total = (Number(pc.max) || 0) + (Number(m.max) || 0);
  return {
    done,
    total,
    left: Math.max(0, total - done),
    pc: { progress: Number(pc.progress) || 0, max: Number(pc.max) || 0 },
    m: { progress: Number(m.progress) || 0, max: Number(m.max) || 0 },
  };
}

async function taskSearch(ctx) {
  const state = ctx.state;
  const cfg = ctx.config.get();
  if (!cfg.tasks.search || state.isTaskDoneToday("search")) {
    return {
      status: "skip",
      searched: 0,
      progress: searchProgressSnapshot(state),
      doneToday: state.isTaskDoneToday("search"),
    };
  }
  const host = await rewards.resolveHost(ctx);
  const search = state.get();

  // 每轮开始都先拉一次服务器真实进度，再决定「还要搜多少」：
  // 用户随时可能在浏览器 Bing / 手机 App 上手动搜索赚分，本地计数只是估算，
  // 拿它当依据会重复搜索或迟迟不标记完成。拉取失败时：
  // 当日首轮（无基准）直接报错收工；续轮沿用本地计数继续（绝不能把好数据冲成 0）。
  const dashboard = await rewards.getRewardsInfo(ctx);
  if (!dashboard || !dashboard.ok) {
    if (search.lastSearchProgress === -1 || !search.pc) {
      return { status: "error", error: "获取搜索进度失败（earn 页解析失败或 Cookie 已失效）" };
    }
    logger.warn("搜索进度拉取失败，本轮沿用本地计数继续（下一轮会重试服务器）");
  } else {
    // 2026-11-24：上限完全以服务器为准，且必须区分「明确 0」与「字段缺失」。
    // 真机日志里同一账号出现过 60 / 30 / 15；必应 Star 月度计划拿满后还会被压到 1/1。
    // 只有解析失败（explicitMax=false）才回落兜底值，明确 0 绝不能当 15 去白搜。
    const pcQ = dailyQuota.normalizeCounter(dashboard.pc, {
      fallbackMax: DEFAULT_PC_SEARCH_MAX,
      pointsPerUnit: dailyQuota.POINTS_PER_SEARCH,
    });
    const mQ = dailyQuota.normalizeCounter(dashboard.m, {
      fallbackMax: 0,
      pointsPerUnit: dailyQuota.POINTS_PER_SEARCH,
    });
    const pcMax = pcQ.max;
    const mMax = mQ.max;
    const pcPro = pcQ.progress;
    const mPro = mQ.progress;
    if (dailyQuota.isQuotaExhausted([pcQ, mQ])) {
      // 2026-11-24 用户定：本月额度耗尽 → 汇总写「当月无需执行计分搜索任务」，
      // 但仍要维持每日随机 10~20 次搜索（保活，不计分），不能整月零行为。
      logger.log("🔍", "服务器返回今日搜索额度为 0（月度计划可能已拿满），转入每日保活");
      return await runKeepAliveSearch(ctx);
    }
    if (pcQ.compressed || mQ.compressed) {
      logger.log("🔍", `服务器压缩了今日搜索额度：PC ${pcMax} / 移动 ${mMax} 分（按压缩后的值执行）`);
    }
    const currentTotal = pcPro + mPro;

    // 连续两轮服务器进度纹丝不动且未满额 → 收入受限/账号异常，中止今日搜索
    if (search.lastSearchProgress !== -1) {
      if (currentTotal === search.lastSearchProgress && currentTotal < pcMax + mMax) {
        search.restrictedTimes++;
      } else {
        search.restrictedTimes = 0;
      }
    }
    search.lastSearchProgress = currentTotal;
    if (search.restrictedTimes >= 2) {
      search.lastSearchProgress = -1;
      search.restrictedTimes = 0;
      state.save();
      const msg = "⚠️积分收入受限或账号异常，已中断今日搜索！";
      logger.error(msg);
      await notify.sendText(ctx, "MS积分任务-搜索", msg);
      return { status: "restricted", progress: searchProgressSnapshot(state) };
    }
    search.pc = { progress: pcPro, max: pcMax };
    search.m = { progress: mPro, max: mMax };
    search.searchPoint = pcPro + mPro;
    state.save();
    // 搜索额度已满（含用户手动搜满的情形）则直接标记完成，避免空转
    if (pcPro >= pcMax && mPro >= mMax) {
      state.setTaskDone("search", state.getDateNum());
      logger.success(`🔍搜索任务已完成！（PC:${pcPro}/${pcMax}${mMax ? ` Mobile:${mPro}/${mMax}` : ""}）`);
      return { status: "skip", searched: 0, progress: searchProgressSnapshot(state) };
    }
    // 拟人化按星期动态搜索比例（默认关；force 模式忽略以保证一轮完成承诺）
    if (!ctx.force && cfg.humanize && cfg.humanize.enabled === true && cfg.humanize.weekdayRatio !== false) {
      const dayRatio = humanize.weekdaySearchRatio(cfg.humanize, Date.now());
      const effectivePcMax = humanize.applyDailySearchRatio(pcMax, dayRatio, dailyQuota.POINTS_PER_SEARCH);
      if (pcPro >= effectivePcMax && mPro >= mMax) {
        state.setTaskDone("search", state.getDateNum());
        logger.log("🔍", `拟人化策略：今日搜索已达星期动态目标（${pcPro}/${effectivePcMax}，比例 ${Math.round(dayRatio * 100)}%），提前收工`);
        return { status: "skip", searched: 0, progress: searchProgressSnapshot(state) };
      }
    }
  }

  // 本轮计划次数：
  //   · 普通轮 = 用户设定（limits.search > 0）或随机节奏 4–7，按「单次执行数量」分批；
  //     允许略多于当日剩余额度，多余次数在下方 while 的满额判定里安全短路（反自动化特征）。
  //   · force（「立即完成」）= 服务器今日剩余次数，一轮做完，不受分批限制。
  //     ⚠️ force 必须优先于用户设定：按钮与二次确认弹窗承诺的是「忽略单次执行数量」，
  //     若还按用户设定的 6 次跑，当天还差 12 次时一轮结束依旧显示「未完成」。
  //   · 循环内仍保留 `progress < max` 的硬护栏，绝不可能无限搜或打爆接口。
  const pcQuota = dailyQuota.normalizeCounter(search.pc, {
    fallbackMax: 0,
    pointsPerUnit: dailyQuota.POINTS_PER_SEARCH,
  });
  const mQuota = dailyQuota.normalizeCounter(search.m, {
    fallbackMax: 0,
    pointsPerUnit: dailyQuota.POINTS_PER_SEARCH,
  });
  const remainingUnits = Math.max(0, pcQuota.unitsRequired) + Math.max(0, mQuota.unitsRequired);
  const setBase = normalizeLimits(cfg.limits).search;
  let limit;
  let source;
  if (ctx.force) {
    limit = remainingUnits;
    source = "force（一轮完成）";
  } else if (setBase > 0) {
    limit = setBase;
    source = "用户设定";
  } else {
    limit = randInt(4, 7);
    source = "随机";
  }
  // 2026-11-24：以服务器「今天还需要的次数」为硬上界。
  // 旧日志会出现「计划 6 次（剩余 3 次）」这种自相矛盾的话，多出来的几次只是空转。
  const quotaPlan = dailyQuota.planSearchUnits(pcQuota, mQuota, limit);
  limit = quotaPlan.count;
  logger.log("🔍", `服务器进度已同步，本轮计划搜索 ${limit} 次（来源 ${source}，今日还需 ${quotaPlan.remaining} 次${quotaPlan.truncated ? "，已按服务器上界截断" : ""}，PC:${search.pc.progress}/${search.pc.max} Mobile:${search.m.progress}/${search.m.max}）`);
  if (limit <= 0) {
    logger.log("🔍", "按服务器进度今日已无剩余搜索次数，本轮不再执行");
    return { status: "skip", searched: 0, progress: searchProgressSnapshot(state) };
  }
  let searched = 0;
  // 拟人化（2026-11-17）：随机开关打开时，每轮的 PC/Mobile 占比不再固定 60%，
  // 「设备选择概率恒定」本身就是一条能被拟合出来的行为特征。
  // 默认关闭 → 行为与旧版完全一致；只改变分流比例，不改变次数与得分逻辑。
  const pcRatio = normalizeLimits(cfg.limits).random
    ? humanize.randomRatio({ min: 0.5, max: 0.75 })
    : 0.6;

  while (searched < limit && (search.pc.progress < search.pc.max || search.m.progress < search.m.max)) {
    cancel.throwIfAborted();
    let pcorm = Math.random() > pcRatio ? false : true;
    if (search.pc.progress >= search.pc.max) pcorm = false;
    if (search.m.progress >= search.m.max) pcorm = true;

    const keyword = await getQueryWord(ctx);
    const device = pcorm ? "Desktop" : "Mobile";
    const dateHyphen = state.getDateHyphen();
    const baseCookie = state.buildCookieHeader(host);
    const rwho = pcorm ? "u=d" : "u=m";
    const cookie = baseCookie ? `${baseCookie}; _Rwho=${rwho}&ts=${dateHyphen}` : `_Rwho=${rwho}&ts=${dateHyphen}`;
    const ua = pcorm ? rewards.UA_PC : rewards.UA_MOBILE;
    const regionMKT = cfg.region.lock ? "&mkt=zh-CN" : "";
    const params = `q=${encodeURIComponent(keyword)}&form=QBLH${regionMKT}`;
    const query = `https://${host}/search?${params}`;

    try {
      const result = await httpRequest({
        url: query,
        headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "user-agent": ua, cookie, referer: `https://${host}/?form=QBLH` },
        cookie, // 覆盖自动组装（保留 _Rwho）
        ctx,
      });
      if (result.text) {
        const res = result.text.replace(/\s/g, "");
        const data0 = res.match(/,IG:"([^"]+)"/);
        const guid = data0 ? data0[1] : randomUUIDHex();
        const data = res.match(/class="b_algo(.*?)href="(.*?)"h="ID=(.*?)">(.*?)<\/h2/);
        const ncheader = `https://${host}/rewardsapp/ncheader?ver=88888888&IID=SERP.5047&IG=${guid}&ajaxreq=1`;
        const report = `https://${host}/rewardsapp/reportActivity?IG=${guid}&IID=SERP.5047&${params}&ajaxreq=1`;
        const headers = { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "user-agent": ua, cookie, referer: query };
        await httpRequest({ method: "POST", url: ncheader, headers, data: "wb=1%3bi%3d1%3bv%3d1", ctx });
        await httpRequest({ method: "POST", url: report, headers, data: `url=${encodeURIComponent(query)}&V=web`, ctx });
        if (data) {
          const click = `https://${host}/fd/ls/GLinkPingPost.aspx?IG=${guid}&ID=${data[3]}&url=${data[2]}`;
          await httpRequest({ url: click, headers, timeout: 10000, ctx }).catch(() => {});
        }
        if (pcorm) {
          search.pc.progress = Math.min(search.pc.progress + 3, search.pc.max);
        } else {
          search.m.progress = Math.min(search.m.progress + 3, search.m.max);
        }
        search.searchPoint = (search.pc.progress || 0) + (search.m.progress || 0);
        state.save();
        searched++;
        logger.log("🔍", `第 ${searched}/${limit} 次搜索完成（${device}），进度 PC:${search.pc.progress}/${search.pc.max} M:${search.m.progress}/${search.m.max}`);
      }
    } catch (e) {
      if (e && e.isAbort) throw e;
      logger.error(`搜索任务出错！${e.message}`);
    }
    const span = Number(cfg.search.span) || 30;
    await sleep(randInt(Math.max(span - 15, 5), span + 15) * 1000);
  }

  // 校验实际进度
  await sleep(3210);
  const finalDashboard = await rewards.getRewardsInfo(ctx);
  // 必须判 ok：失败时返回的 progress 全为 0，直接写回会把真实进度冲掉
  if (finalDashboard && finalDashboard.ok) {
    const realPc = finalDashboard.pc.progress;
    const realM = finalDashboard.m.progress;
    search.searchPoint = realPc + realM;
    if (realPc >= search.pc.max && realM >= search.m.max) {
      search.lastSearchProgress = -1;
      search.restrictedTimes = 0;
      state.setTaskDone("search", state.getDateNum());
      state.save();
      const pcReport = search.pc.max > 0 ? `\n💻电脑端搜索：${realPc}/${search.pc.max}` : "";
      const mReport = search.m.max > 0 ? `\n📱手机端搜索：${realM}/${search.m.max}` : "";
      const msg = `🔍搜索任务已完成！${pcReport}${mReport}`;
      logger.success(msg);
      await notify.sendText(ctx, "MS积分任务-搜索", msg);
      return { status: "done", pc: realPc, m: realM, searched, progress: searchProgressSnapshot(state) };
    }
    search.pc.progress = realPc;
    search.m.progress = realM;
    search.searchPoint = realPc + realM;
    state.save();
  }

  const pcReport = search.pc.max > 0 ? `\n💻电脑端搜索：${search.pc.progress}/${search.pc.max}` : "";
  const mReport = search.m.max > 0 ? `\n📱手机端搜索：${search.m.progress}/${search.m.max}` : "";
  const msg = `本轮运行正常，共搜索 ${searched} 次！${pcReport}${mReport}`;
  logger.log("🔍", msg);
  return { status: "partial", searched, pc: search.pc.progress, m: search.m.progress, progress: searchProgressSnapshot(state) };
}

// reportActivityFallback / fetchRequestToken 导出是为了让自检脚本与打桩测试能直接驱动，
// 业务侧仍通过 taskDaily / taskPromos 调用。
module.exports = {
  taskSign,
  taskAppCheckIn,
  taskRead,
  taskDaily,
  taskPromos,
  taskClaimRewards,
  // 阈值补领（独立于定时节奏，由 runner 在「每天首次运行 / 收工」两处调用）
  taskClaimByThreshold,
  // 手动「立即检查并领取」（账户详情页，不受开关/节流/阈值/时间戳影响）
  taskClaimNow,
  // 节流判定抽成纯函数导出（2026-10-06）—— 门禁要拿固定 now 直接驱动它做断言，
  // 不必真的开无头浏览器访问 rewards.bing.com
  shouldRunClaim,
  taskSearch,
  searchProgressSnapshot,
  // 额度耗尽保活：导出供离线打桩回归直接驱动（验证按天账本与「不计分」语义）
  runKeepAliveSearch,
  runKeepAliveRead,
  reportActivityFallback,
  fetchRequestToken,
  // 确认按钮匹配：导出供门禁/打桩断言驱动（函数体可序列化后投进真实页面执行）
  findClaimActionInPage,
  CLAIM_ACTION_RE,
  // 领取结果回读（2026-12-03 修 713→?）：纯函数导出供离线回归直接驱动
  parseClaimState,
  resolveClaimOutcome,
  readClaimState,
  // P0 服务器余额判据 / P1 实验通道（2026-12-04）
  resolveDomClaimOutcome,
  readServerBalance,
  serverGain,
  bestServerBalance,
  verifyClaimOutcome,
  claimOnceViaServerAction,
};
