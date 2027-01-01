/**
 * 领取「确认按钮 + 结果回读」离线回归（2026-12-03 用户日志「713→?」）。
 *
 * 背景：用户日志显示「已确认对话框按钮『兑换』」后，回读报「点击后未生效（713→?）」。
 * 两个独立坑：
 *   ① findClaimActionInPage 检测不到对话框时把整个 body 当作用域，weak 里的「兑换」
 *      是导航词 → 点的是导航栏，日志却写成「已确认对话框按钮」。
 *   ② readPendingPoints 只认「可领取 N」，领取成功后卡片变成「已领取 / 暂无可领取」
 *      甚至消失 → after=null → 明明领到了却判 stalled。
 *
 * 全程离线：Module._load 打桩后 require 真实 src/tasks.js，用极简 fake DOM 直接驱动
 * findClaimActionInPage，并驱动三个纯函数；不联网、不开浏览器、不碰账号数据。
 * 用法: npm run test:claim-verify
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");

function loadTasks(sink = { logs: [], pushes: [] }, deps = {}) {
  const orig = Module._load;
  const noop = () => {};
  const storageDir = deps.storageDir || ROOT;
  const stubs = {
    "./logger": {
      info: (m) => sink.logs.push(String(m)),
      warn: (m) => sink.logs.push(String(m)),
      error: (m) => sink.logs.push(String(m)),
      success: (m) => sink.logs.push(String(m)),
      log: (_l, m) => sink.logs.push(String(m)),
      setContext: noop, clearContext: noop,
    },
    "./http": { httpRequest: async () => ({ text: "" }) },
    "./rewards": deps.rewards || {},
    "./rewards-next": deps.rewardsNext || {},
    "./notify": { sendText: async (_ctx, title, body) => { sink.pushes.push({ title, body }); } },
    "./cancel": { sleep: async () => {}, throwIfAborted: noop },
    "./browser": deps.browser || {},
    "./query-sources": { createCache: () => ({}) },
    "./storage-path": {
      resolve: (f) => path.join(storageDir, String(f)),
      ensure: () => storageDir, root: () => storageDir, storageRoot: storageDir,
    },
  };
  Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return orig.apply(this, arguments);
  };
  try {
    const safetyPath = require.resolve(path.join(ROOT, "src", "account-safety.js"));
    delete require.cache[safetyPath];
    const p = require.resolve(path.join(ROOT, "src", "tasks.js"));
    delete require.cache[p];
    return require(p);
  } finally {
    Module._load = orig;
  }
}

/* ---------------- 极简 fake DOM ---------------- */

function makeButton(text, opts = {}) {
  return {
    tagName: (opts.tag || "button").toUpperCase(),
    innerText: text,
    attrs: Object.assign({}, opts.attrs),
    getAttribute(n) {
      if (n === "aria-label") return opts.ariaLabel || null;
      return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null;
    },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    removeAttribute(n) { delete this.attrs[n]; },
    getBoundingClientRect: () => ({ width: 100, height: 32, x: 0, y: 0 }),
    querySelectorAll: () => [],
  };
}

function makeScope(text, buttons) {
  return {
    innerText: text,
    querySelectorAll: (sel) => (/button|a\[href\]|role/.test(sel) ? buttons : []),
    getBoundingClientRect: () => ({ width: 900, height: 700, x: 0, y: 0 }),
  };
}

/** 在函数执行期间把 document / getComputedStyle 换成 fake，结束后无条件还原。 */
function withFakeDom(cfg, fn) {
  const dialogSpecs = cfg.dialogs || [];
  const dialogs = dialogSpecs.map((d) => makeScope(d.text, d.buttons));
  const pageButtons = cfg.pageButtons || [];
  const pageElements = cfg.pageElements || [];
  const body = makeScope(cfg.pageText || "", pageButtons);
  const allElements = [...pageElements, ...pageButtons, ...dialogSpecs.flatMap((d) => d.buttons)];
  const prevDoc = global.document;
  const prevStyle = global.getComputedStyle;
  const prevLoc = global.location;
  global.getComputedStyle = () => ({ display: "block", visibility: "visible", cursor: "pointer" });
  global.location = { href: cfg.url || "https://rewards.bing.com/dashboard" };
  global.document = {
    body,
    querySelectorAll(sel) {
      if (sel.includes("data-msr-confirm")) {
        return allElements.filter((b) => b.hasAttribute("data-msr-confirm"));
      }
      // 领取入口候选池：button, a[href], [role='button'], [role='link'], div, span
      if (sel.includes("div, span")) return pageElements;
      // 对话框选择器（含 role='dialog' / class*=dialog|modal|popup|drawer / aria-modal）
      if (/dialog|modal|popup|drawer|aria-modal/i.test(sel)) return dialogs;
      return [];
    },
    querySelector: () => allElements.find((b) => b.hasAttribute("data-msr-claim")) || null,
  };
  try {
    return fn();
  } finally {
    global.document = prevDoc;
    global.getComputedStyle = prevStyle;
    global.location = prevLoc;
  }
}

const S = (points, zero = false, confidence = null) => ({ points, zero, confidence });

async function main() {
  const tasks = loadTasks();
  const {
    findClaimActionInPage, CLAIM_ACTION_RE,
    parseClaimState, resolveClaimOutcome, readClaimState,
    serverGain, bestServerBalance,
  } = tasks;
  assert.equal(typeof findClaimActionInPage, "function");
  assert.equal(typeof parseClaimState, "function");
  assert.equal(typeof resolveClaimOutcome, "function");
  assert.equal(typeof readClaimState, "function");

  /* ---- ① 确认按钮：整页作用域不许点「兑换」 ---- */

  // 复现 2026-12-03：点完「领取」弹窗还没挂语义标记，整页只有导航栏「兑换」
  withFakeDom({
    pageText: "可领取 713 领取 兑换 首页 积分明细",
    pageButtons: [makeButton("兑换"), makeButton("首页"), makeButton("积分明细")],
  }, () => {
    const r = findClaimActionInPage(CLAIM_ACTION_RE);
    assert.equal(r.marked, false, "整页作用域把导航栏「兑换」当成确认按钮 → 领取必然不生效");
    assert.equal(r.hasDialog, false);
    assert.equal(r.inPage, true);
    assert.equal(r.level, null);
  });

  // 但 strong 文案在整页仍可点（例如整页兑换页上的「领取积分」）
  withFakeDom({
    pageText: "2,845 待领取 领取积分 兑换",
    pageButtons: [makeButton("兑换"), makeButton("2,845 待领取 领取积分")],
  }, () => {
    const r = findClaimActionInPage(CLAIM_ACTION_RE);
    assert.equal(r.marked, true, "strong 文案在整页作用域必须仍可点");
    assert.equal(r.level, "strong");
    assert.equal(r.text, "2,845 待领取 领取积分".slice(0, 20));
  });

  // 真对话框内「兑换」允许点，且只能点对话框里的按钮
  withFakeDom({
    pageText: "可领取 713 领取 兑换 首页",
    pageButtons: [makeButton("兑换"), makeButton("首页")],
    dialogs: [{
      text: "确认兑换 713 积分",
      buttons: [makeButton("兑换"), makeButton("取消")],
    }],
  }, () => {
    const r = findClaimActionInPage(CLAIM_ACTION_RE);
    assert.equal(r.hasDialog, true);
    assert.equal(r.inPage, false);
    assert.equal(r.marked, true);
    assert.equal(r.level, "weak");
    assert.equal(r.text, "兑换");
    assert.ok(r.diag[0].buttons.includes("兑换"), "diag 必须带出对话框按钮清单");
  });

  // 同弹窗内 strong 一定压过 weak
  withFakeDom({
    pageText: "首页",
    pageButtons: [],
    dialogs: [{
      text: "确认领取",
      buttons: [makeButton("兑换"), makeButton("领取积分"), makeButton("关闭")],
    }],
  }, () => {
    const r = findClaimActionInPage(CLAIM_ACTION_RE);
    assert.equal(r.marked, true);
    assert.equal(r.level, "strong", "strong 必须优先于 weak");
    assert.equal(r.text, "领取积分");
  });

  // iframe 是弹窗上下文：显式 allowWeak 后整页「兑换」可点
  withFakeDom({
    pageText: "兑换",
    pageButtons: [makeButton("兑换")],
  }, () => {
    const r = findClaimActionInPage({ ...CLAIM_ACTION_RE, allowWeak: true });
    assert.equal(r.marked, true, "iframe 弹窗上下文要允许 weak 泛词");
    assert.equal(r.level, "weak");
  });

  // 落地页兜底规则（weak 收紧到 strong）仍不能点「兑换」
  const landedRule = { ...CLAIM_ACTION_RE, weak: CLAIM_ACTION_RE.strong };
  withFakeDom({
    pageText: "兑换",
    pageButtons: [makeButton("兑换")],
  }, () => {
    assert.equal(findClaimActionInPage(landedRule).marked, false);
  });

  // deny 生效：干扰按钮不参与
  withFakeDom({
    pageText: "取消 了解更多 权益说明",
    pageButtons: [makeButton("取消"), makeButton("了解更多"), makeButton("权益说明")],
  }, () => {
    assert.equal(findClaimActionInPage(CLAIM_ACTION_RE).marked, false);
  });

  /* ---- ② 回读：领取成功态不能被读成 null ---- */

  // 旧正则对成功态无能为力 —— 先复现「713→?」，再确认新解析修好
  const legacy = /可领取[^0-9]{0,20}([\d,]{1,9})/.exec("已领取 713 积分 暂无可领取的积分");
  assert.equal(legacy, null, "旧正则确实读不到成功态（这就是日志里的 ?）");

  assert.deepEqual(parseClaimState("可领取 713 领取"), {
    points: 713, zero: false, confidence: "explicit", state: "pending",
  });
  assert.equal(parseClaimState("可领取 2,845 积分").points, 2845, "千分位逗号要去掉");
  assert.deepEqual(parseClaimState("可领取 0 分"), {
    points: 0, zero: true, confidence: "explicit", state: "zero",
  });
  assert.equal(parseClaimState("已领取 713 积分").confidence, "soft", "弱成功态要标记 soft");
  assert.equal(parseClaimState("已领取 713 积分").points, null, "弱信号不给硬数字，必须复核");
  assert.equal(parseClaimState("暂无可领取的积分").confidence, "explicit");
  assert.equal(parseClaimState("兑换成功").points, 0);
  assert.equal(parseClaimState("All claimed").points, 0);
  assert.equal(parseClaimState("可领取").points, null, "只有标签没有数字 = 还在加载，不能冒充归零");
  assert.equal(parseClaimState("可领取").state, "loading");
  assert.equal(parseClaimState("").points, null);
  assert.equal(parseClaimState("").state, "unknown");
  assert.equal(parseClaimState("210 积分 默认搜索奖励 上个月赚取的积分: 待领取").points, null,
    "历史「待领取」文案不能被当成归零成功态");

  /* ---- ③ 结论收敛：硬判据仍是数字变小 ---- */

  let o = resolveClaimOutcome(713, [S(713), S(0)]);
  assert.equal(o.kind, "claimed");
  assert.equal(o.delta, 713);
  assert.equal(o.after, 0);

  o = resolveClaimOutcome(713, [S(713), S(713), S(713), S(713)]);
  assert.equal(o.kind, "stalled", "数字一直没变才是真的没生效");
  assert.equal(o.after, 713);

  o = resolveClaimOutcome(713, [{ points: null, zero: false }, { points: 0, zero: true, confidence: "explicit" }]);
  assert.equal(o.kind, "claimed", "明确归零文案可以定案");
  assert.equal(o.delta, 713);

  const soft = () => ({ points: null, zero: true, confidence: "soft" });
  o = resolveClaimOutcome(713, [soft(), soft()]);
  assert.equal(o.kind, "claimed", "连续两次弱成功态才定案");

  o = resolveClaimOutcome(713, [soft(), { points: null, zero: false }]);
  assert.equal(o.kind, "unverified", "只出现一次弱信号不能算领到");

  o = resolveClaimOutcome(713, [{ points: null, zero: false }, { points: null, zero: false }]);
  assert.equal(o.kind, "unverified", "读不到不再硬说「点击后未生效」");
  assert.equal(o.after, null);

  o = resolveClaimOutcome(null, [S(0)]);
  assert.equal(o.kind, "unverified", "起始分都没读到，不能凭 after 判成功");
  assert.equal(resolveClaimOutcome(713, []).kind, "unverified");

  /* ---- ③b P0：服务器余额为主判据，DOM 只作降级 ---- */
  o = resolveClaimOutcome(713, [{ points: null, zero: false }], { before: 10000, after: 10713 });
  assert.equal(o.kind, "claimed", "服务器余额 +713 应定案成功，哪怕 DOM 读不到");
  assert.equal(o.verifiedBy, "server");
  assert.equal(o.delta, 713);
  assert.equal(o.after, 0, "after 按「可领取」口径回填 0，供上层文案使用");

  o = resolveClaimOutcome(713, [{ points: 0, zero: true, confidence: "explicit" }], {
    before: 10000, after: 10000,
  });
  assert.equal(o.kind, "unverified", "服务器余额没涨时，不许 DOM 归零冒功");
  assert.equal(o.verifiedBy, "server");

  o = resolveClaimOutcome(713, [S(713), S(713)], { before: 10000, after: 10000 });
  assert.equal(o.kind, "stalled", "服务器与 DOM 都没变 = 真的没生效");

  o = resolveClaimOutcome(713, [soft(), soft()], { before: null, after: null });
  assert.equal(o.kind, "claimed", "服务器读数不可用时退回 DOM 判定，昨天修好的路径不能退化");
  assert.equal(o.verifiedBy, "dom");

  assert.equal(serverGain(10000, [{ points: 10000 }, { points: 10713 }]), 713);
  assert.equal(serverGain(null, [{ points: 10713 }]), 0, "没有基线就不能算增长");
  assert.equal(bestServerBalance([{ points: null }, { points: 10713 }, { points: 10000 }]), 10713);
  assert.equal(bestServerBalance([]), null);
  const ack = require(path.join(ROOT, "src", "rewards-next.js")).serverActionAcknowledged;
  assert.equal(ack('0:{"a":1}\n1:true\n'), true, "RSC flight 的 1:true = 服务端已接受");
  assert.equal(ack("1:false"), false, "HTTP 200 不等于服务端确认");

  /* ---- ④ readClaimState：诊断信息与异常兜底 ---- */

  const pageOk = {
    evaluate: async () => ({ text: "已领取 713 积分", url: "https://rewards.bing.com/dashboard" }),
  };
  const st = await readClaimState(pageOk);
  assert.equal(st.points, null, "「已领取」是弱信号，不给硬数字");
  assert.equal(st.zero, true);
  assert.equal(st.confidence, "soft");
  assert.equal(st.url, "https://rewards.bing.com/dashboard");
  assert.ok(st.snippet.includes("已领取"), "诊断片段要保留页面文本，才能定位登录页/加载中");

  const pageFail = { evaluate: async () => { throw new Error("execution context destroyed"); } };
  const stFail = await readClaimState(pageFail);
  assert.equal(stFail.points, null);
  assert.equal(stFail.state, "unknown");
  assert.ok(stFail.error.includes("execution context"), "异常不能被吞成成功");

  /* ---- ⑤ 打桩驱动真实 taskClaimNow：P0 / P1 全流程对照 ---- */
  function makeHarness(cfg = {}) {
    const sink = { logs: [], pushes: [] };
    const counters = { claim: 0, confirm: 0, reloads: 0, posts: 0, balanceReads: 0, openContexts: 0 };
    let stage = "initial";
    let bi = 0;
    const balanceList = cfg.balances || [10000, 10713];
    // 余额按读取顺序给，超过数组长度就沿用最后一个值
    const nextBalance = () => balanceList[Math.min(bi++, balanceList.length - 1)];
    const claimElements = [
      makeButton("可领取 713 领取", { tag: "button" }),
      makeButton("可领取 713 领取", { tag: "div" }),
      makeButton("可领取", { tag: "div" }),
      makeButton("领取", { tag: "div" }), // 12-03 日志里的精确匹配目标
      makeButton("210 积分 默认搜索奖励 上个月赚取的积分: 待领取", { tag: "button" }),
    ];
    const confirmButton = makeButton("领取积分");
    const cancelButton = makeButton("取消");
    const mainFrame = {};
    const fakePage = {
      goto: async () => { stage = "initial"; },
      reload: async () => { stage = "success"; counters.reloads++; },
      url: () => "https://rewards.bing.com/dashboard",
      frames: () => [mainFrame],
      mainFrame: () => mainFrame,
      locator: (sel) => ({
        first: () => ({
          click: async () => {
            if (sel.includes("data-msr-claim")) counters.claim++;
            else if (sel.includes("data-msr-confirm")) counters.confirm++;
          },
        }),
      }),
      // 领取后页面变成「已领取」，旧版 readPendingPoints 在这里读到 null → 713→?
      evaluate: async (fn, arg) => withFakeDom({
        pageText: stage === "initial" ? "可领取 713 领取" : "已领取 713 积分",
        pageButtons: stage === "initial" ? [confirmButton, cancelButton] : [],
        pageElements: stage === "initial" ? claimElements : [],
        dialogs: stage === "initial"
          ? [{ text: "确认领取 713 积分", buttons: [confirmButton, cancelButton] }]
          : [],
      }, () => fn(arg)),
    };
    const rewardsNextStub = {
      REWARDS: "https://rewards.bing.com",
      fetchDashboard: async () => {
        counters.balanceReads++;
        const n = nextBalance();
        return Number.isFinite(n) && n > 0
          ? { ok: true, availablePoints: n, source: "getuserinfo" }
          : { ok: false, reason: "stub-unavailable" };
      },
      discoverActions: async () => cfg.discovery || {
        ok: true, actions: { reportClaimAllPoints: "a".repeat(40) },
      },
      reportServerAction: async () => {
        counters.posts++;
        return cfg.postResult || { ok: true, status: 200, acknowledged: true, bodyBytes: 120 };
      },
      routerStateTree: () => "tree",
    };
    const tasksMod = loadTasks(sink, {
      storageDir: cfg.storageDir,
      browser: {
        openContext: async () => {
          counters.openContexts++;
          bi = 0; // 回退 UI 点击时重新从余额基线开始，保证 A/B 场景判定干净
          return { context: { pages: () => [fakePage], newPage: async () => fakePage } };
        },
        closeContext: async () => {},
      },
      rewardsNext: rewardsNextStub,
      rewards: { getRewardsInfo: async () => ({ ok: false, balance: 0 }) },
    });
    const ctx = {
      id: "acc-test",
      name: "秦誉天",
      state: { getCookies: () => [], get: () => ({}), save: () => {} },
      config: { get: () => ({ claimSchedule: { serverAction: cfg.serverAction === true } }) },
    };
    return { sink, counters, tasksMod, ctx };
  }

  async function runScenario(cfg) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msr-claim-verify-"));
    try {
      const h = makeHarness({ ...cfg, storageDir: tmpDir });
      const res = await h.tasksMod.taskClaimNow(h.ctx);
      return { ...h, res };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // A. 默认关 + 服务器余额 +713 → 由服务器定案，UI 点击仍走一遍
  let s = await runScenario({ balances: [10000, 10713] });
  assert.equal(s.res.ok, true, "领取成功后不能再报「点击后未生效（713→?）」");
  assert.equal(s.res.gained, 713);
  assert.equal(s.counters.claim, 1, "领取入口要被真实点击一次");
  assert.equal(s.counters.confirm, 1, "对话框确认按钮要被真实点击一次");
  assert.equal(s.counters.posts, 0, "实验开关默认关，绝不发 Server Action POST");
  assert.ok(s.sink.logs.some((l) => l.includes("依据=server")), "P0 应由服务器余额定案");
  assert.ok(s.sink.logs.some((l) => l.includes("通道=ui")));
  assert.ok(s.sink.logs.some((l) => l.includes("回读验证")), "回读诊断行要写进日志");
  assert.equal(s.sink.pushes.length, 1, "手动入口要主动推一条结果");

  // B. 服务器读数不可用 → 退回 DOM（12-03 修好的降级路径不能退化）
  s = await runScenario({ balances: [null] });
  assert.equal(s.res.ok, true, "服务器不可用时仍能靠页面状态判成功");
  assert.ok(s.sink.logs.some((l) => l.includes("依据=dom")));

  // C. P1 开启 + action id 存在 + 上报成功 → 只发一次 POST，不点页面按钮
  s = await runScenario({ serverAction: true, balances: [10000, 10713] });
  assert.equal(s.res.ok, true);
  assert.equal(s.counters.posts, 1, "实验通道单轮只发一次 POST");
  assert.equal(s.counters.claim, 0, "实验通道不应点页面按钮，A/B 才干净");
  assert.ok(s.sink.logs.some((l) => l.includes("实验通道已上报")));
  assert.ok(s.sink.logs.some((l) => l.includes("通道=server-action")));

  // D. P1 找不到 action id → 回退 UI 点击，且不发 POST
  s = await runScenario({ serverAction: true, discovery: { ok: false, actions: {} } });
  assert.equal(s.counters.posts, 0);
  assert.equal(s.counters.claim, 1, "找不到 action id 必须回退页面点击");
  assert.equal(s.res.ok, true);
  assert.ok(s.sink.logs.some((l) => l.includes("回退页面点击")));

  // E. P1 上报 HTTP 500 → 回退 UI 点击，本次 POST 绝不重发
  s = await runScenario({
    serverAction: true,
    postResult: { ok: false, status: 500, acknowledged: false, bodyBytes: 0 },
  });
  assert.equal(s.counters.posts, 1, "服务端状态未知时绝不重发同一个 POST");
  assert.equal(s.counters.claim, 1);
  assert.equal(s.res.ok, true);

  // F. P1 上报 200 但余额没涨 → 不许冒充成功（11-17 真机实证）
  s = await runScenario({ serverAction: true, balances: [10000] });
  assert.equal(s.counters.posts, 1);
  assert.equal(s.counters.claim, 0);
  assert.equal(s.res.ok, false, "HTTP 2xx / acknowledged 都不等于积分到账");
  assert.ok(
    s.sink.logs.some((l) => l.includes("服务器余额未变化") || l.includes("结论=stalled")),
    "日志要说明服务器余额没有变化"
  );

  console.log(
    "test:claim-verify OK — 确认按钮 7 例 / 状态解析 11 例 / 结论收敛 9 例 / " +
    "P0 服务器判据 8 例 / 回读诊断 2 例 / taskClaimNow 全流程 6 例"
  );
}

main().catch((e) => {
  console.error("test:claim-verify FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
