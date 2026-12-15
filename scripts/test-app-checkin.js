/**
 * App 每日签到（type=103）离线回归（2026-11-29 用户反馈「不记录微软 APP 签到」）。
 *
 * 全程离线：Module._load 打桩 http / logger / notify / browser，驱动**真实**的
 * rewards.getCheckInPro 与 tasks.taskAppCheckIn；不联网、不登录、不发真实请求。
 * 用法: npm run test:app-checkin
 */
"use strict";
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-app-checkin-"));

const todayUtc = () => new Date().toISOString().slice(0, 10);
const yesterdayUtc = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);

function meFixture({ checkInUpdated, progress = 3, streak = 280, balance = 1000 }) {
  return {
    response: {
      balance,
      promotions: [
        {
          name: "Gamification_Sapphire_DailyCheckIn_Promotion",
          attributes: {
            offerid: "Gamification_Sapphire_DailyCheckIn", type: "checkin",
            progress: String(progress), last_updated: checkInUpdated, max: "11760",
          },
        },
        {
          name: "Gamification_Streak_Counter_Promotion",
          attributes: { type: "streak", activity_progress: String(streak), last_updated: `${todayUtc()}T07:48:24Z` },
        },
      ],
    },
  };
}

function loadTasks(sc) {
  const orig = Module._load;
  const stubs = {
    "./http": {
      httpRequest: async (opts) => {
        sc.calls.push({ method: opts.method || "GET", url: opts.url, headers: opts.headers || {}, data: opts.data });
        if (/dapi\/me\?/.test(opts.url)) {
          sc.gets = (sc.gets || 0) + 1;
          return { text: JSON.stringify(sc.gets > 1 && sc.meAfter ? sc.meAfter : sc.me) };
        }
        if (/dapi\/me\/activities/.test(opts.url)) return { text: JSON.stringify({ response: { balance: sc.postBalance } }) };
        return { text: "" };
      },
    },
    "./logger": {
      info: (m) => sc.logs.push(String(m)), warn: (m) => sc.logs.push(String(m)),
      error: (m) => sc.logs.push(String(m)), success: (m) => sc.logs.push(String(m)),
      log: (l, m) => sc.logs.push(String(m)),
    },
    "./notify": { sendText: async (_ctx, title, body) => { sc.pushes.push({ title, body }); } },
    "./cancel": { sleep: async () => {}, throwIfAborted: () => {} },
    "./browser": {},
    "./query-sources": { createCache: () => ({}) },
    "./storage-path": { resolve: (f) => path.join(tmp, String(f)), ensure: () => tmp, root: () => tmp, storageRoot: tmp },
  };
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return orig.apply(this, arguments);
  };
  try {
    for (const f of ["tasks.js", "rewards.js"]) {
      const p = require.resolve(path.join(ROOT, "src", f));
      delete require.cache[p];
    }
    return require(path.join(ROOT, "src", "tasks.js"));
  } finally {
    Module._load = orig;
  }
}

function loadRunner(sc, opts = {}) {
  const orig = Module._load;
  const abortAt = Number(opts.abortAt) || 5;
  const abort = new Error("TEST_ABORT_AFTER_CHECKIN");
  const tasksModule = opts.tasksModule || {
    taskAppCheckIn: async () => { sc.appCheckInCalls++; return { status: "skip", gained: 0, doneToday: true }; },
  };
  const stubs = {
    "./account": {},
    "./auth": { ensureAccessToken: async () => "token-1" },
    "./browser": { syncCookies: async () => ({ loggedIn: true }) },
    "./logger": {
      setTag: () => {}, info: (m) => sc.logs.push(String(m)), warn: (m) => sc.logs.push(String(m)),
      error: (m) => sc.logs.push(String(m)), success: (m) => sc.logs.push(String(m)),
    },
    "./notify": { sendText: async () => {} },
    "./rewards": {
      mainlandCheck: async () => ({ ok: true }),
      getRewardsInfo: async () => ({ ok: true, risk: null }),
    },
    "./risk-signals": { shouldPauseAccount: () => ({ pause: false }) },
    "./rewards-activities": {
      runActivities: async () => ({ ok: true, dryRun: true, pending: [], punchCardCount: 0, streakProtection: { on: false } }),
      summarizePending: () => "",
    },
    "./desktop-circuit": {},
    "./desktop-runtime": {},
    "./tasks": tasksModule,
    "./plugins": {},
    "./plugin-rules": {},
    "./cancel": {
      throwIfAborted: () => { sc.cancelCalls++; if (sc.cancelCalls === abortAt) throw abort; },
      sleep: async () => {},
    },
    "./goals": {},
    "./history": { STATUS: {} },
  };
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return orig.apply(this, arguments);
  };
  try {
    const p = require.resolve(path.join(ROOT, "src", "runner.js"));
    delete require.cache[p];
    if (opts.sourceTransform) {
      const src = fs.readFileSync(p, "utf8");
      const transformed = opts.sourceTransform(src);
      const m = new Module(p, module);
      m.filename = p;
      m.paths = Module._nodeModulePaths(path.dirname(p));
      m._compile(transformed, p);
      return { runner: m.exports, abort };
    }
    return { runner: require(p), abort };
  } finally {
    Module._load = orig;
  }
}

function scenario(overrides = {}) {
  const sc = Object.assign({
    calls: [], logs: [], pushes: [], saves: 0,
    me: meFixture({ checkInUpdated: `${yesterdayUtc()}T12:00:00Z` }),
    postBalance: 1005,
  }, overrides);
  return sc;
}

function ctxWith(sc, overrides = {}) {
  const store = Object.assign({ streakDays: 0, appCheckInProgress: 0, appCheckInPoint: 0, lastAppCheckInDate: 0 }, overrides.state);
  sc.store = store;
  return {
    id: "acc-1", name: "测试账号",
    config: { get: () => ({ tasks: Object.assign({ appCheckIn: true }, overrides.tasks) }) },
    state: {
      get: () => store, save: () => { sc.saves++; },
      getDateNum: () => 20261129, isTaskDoneToday: () => false, setTaskDone: () => {},
    },
  };
}

function runnerCtx(sc, overrides = {}) {
  const store = Object.assign({
    streakDays: 0, appCheckInProgress: 0, appCheckInPoint: 0, lastAppCheckInDate: 0,
    signPoint: 0, readPoint: 0, dailyPoint: 0, promosPoint: 0, searchPoint: 0, todayPointsServer: 0,
  }, overrides.state);
  sc.store = store;
  return {
    id: "acc-tdz", name: "TDZ测试账号",
    config: { get: () => ({ tasks: Object.assign({ appCheckIn: true, sign: false, read: false, claim: false, daily: false, desktopApp: false }, overrides.tasks) }) },
    state: {
      get: () => store, save: () => { sc.saves++; },
      resetIfNewDay: () => false, getDateNum: () => 20261129,
      isTaskDoneToday: () => false, setTaskDone: () => {},
    },
  };
}

const lines = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); lines.push(`  ✅ ${name}`); }
  catch (e) { failed++; lines.push(`  ❌ ${name} — ${String((e && e.message) || e).slice(0, 220)}`); }
}

async function main() {
  await test("① 昨日未签：提交一次 type=103 / SAIOS / startapp，按余额差计 +5 分", async () => {
    const sc = scenario();
    const tasks = loadTasks(sc);
    const r = await tasks.taskAppCheckIn(ctxWith(sc), "token-1");
    const posts = sc.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1, "未签当天应恰好提交一次");
    const body = JSON.parse(posts[0].data);
    assert.equal(body.type, 103);
    assert.equal(body.channel, "SAIOS");
    assert.equal(body.amount, 1);
    assert.equal(posts[0].headers["x-rewards-appid"], "SAIOS/33.4.440603001");
    assert.equal(posts[0].headers["x-rewards-partnerid"], "startapp");
    assert.equal(posts[0].headers["x-rewards-ismobile"], "true");
    assert.equal(r.status, "done");
    assert.equal(r.gained, 5);
    assert.equal(sc.store.appCheckInPoint, 5);
    assert.equal(sc.store.lastAppCheckInDate, 20261129);
    assert.equal(sc.pushes.length, 1, "签到成功应推送一条");
  });

  await test("② 服务器显示今日已签：不再 POST（幂等，不重复打扰账号）", async () => {
    const sc = scenario({ me: meFixture({ checkInUpdated: `${todayUtc()}T01:00:00Z` }) });
    const tasks = loadTasks(sc);
    const r = await tasks.taskAppCheckIn(ctxWith(sc), "token-1");
    assert.equal(sc.calls.filter((c) => c.method === "POST").length, 0);
    assert.equal(r.status, "skip");
    assert.equal(r.doneToday, true);
  });

  await test("③ 开关关闭 / 无 token：一个请求都不发", async () => {
    const sc = scenario();
    const tasks = loadTasks(sc);
    const off = await tasks.taskAppCheckIn(ctxWith(sc, { tasks: { appCheckIn: false } }), "token-1");
    assert.equal(off.disabled, true);
    const noTok = await tasks.taskAppCheckIn(ctxWith(sc), null);
    assert.equal(noTok.unauthorized, true);
    assert.equal(sc.calls.length, 0);
  });

  await test("④ POST 200 但余额不变 = 今日已签过，不算失败", async () => {
    const sc = scenario({ postBalance: 1000 });
    const tasks = loadTasks(sc);
    const r = await tasks.taskAppCheckIn(ctxWith(sc), "token-1");
    assert.equal(r.status, "skip");
    assert.equal(r.doneToday, true);
    assert.equal(r.gained, 0);
    assert.equal(sc.store.appCheckInPoint, 0);
  });

  await test("⑤ 连续天数与签到累计落状态并进日志（streak 判案依据）", async () => {
    const sc = scenario({ me: meFixture({ checkInUpdated: `${yesterdayUtc()}T12:00:00Z`, streak: 280, progress: 7 }) });
    const tasks = loadTasks(sc);
    await tasks.taskAppCheckIn(ctxWith(sc), "token-1");
    assert.equal(sc.store.streakDays, 280);
    assert.equal(sc.store.appCheckInProgress, 7);
    assert.ok(sc.logs.some((l) => l.includes("连续天数=280")), "日志应输出总 streak");
    assert.ok(sc.logs.some((l) => l.includes("App 签到累计=7")), "日志应输出签到累计");
  });

  await test("⑥ 配置四处对齐 + runner 接线（缺任一处就是开关失效或白屏）", async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(/appCheckIn: true/.test(read("src/config.js")));
    assert.ok(/appCheckIn: true/.test(read("src/global-config.js")));
    assert.ok(/appCheckIn: boolean/.test(read("src-renderer/src/types/index.ts")));
    assert.ok(/appCheckIn: true/.test(read("src-renderer/src/api/mock.ts")));
    assert.ok(/key: "appCheckIn"/.test(read("src-renderer/src/components/SettingsForm.tsx")));
    const runner = read("src/runner.js");
    assert.ok(/tasks\.taskAppCheckIn\(ctx, token\)/.test(runner), "runner 任务链必须接 App 签到");
    assert.ok(/App 签到: /.test(runner), "每日汇总必须有 App 签到行");
    assert.ok(/连续天数: /.test(runner), "每日汇总必须有连续天数行");
    // 2026-11-29 用户定：手机签到是任务链第一步
    const iCi = runner.indexOf("tasks.taskAppCheckIn(ctx, token)");
    assert.ok(iCi >= 0);
    assert.ok(iCi < runner.indexOf("tasks.taskClaimByThreshold(ctx, { trigger: \"start\" })"), "签到应在阈值补领之前");
    assert.ok(iCi < runner.indexOf("tasks.taskSign(ctx, token)"), "签到应在 PC 签入之前");
    assert.ok(iCi < runner.indexOf("tasks.taskRead(ctx, token)"), "签到应在阅读之前");
    // 签到后立刻 persistSummary()，其 const 定义必须已初始化（防 TDZ 中断整轮）
    assert.ok(runner.indexOf("const persistSummary =") < iCi, "persistSummary 必须定义在签到调用之前");
  });

  await test("⑧ 本地账本今日已提交：一个请求都不发（签到卡判据失效时的主判据）", async () => {
    const sc = scenario();
    const tasks = loadTasks(sc);
    const r = await tasks.taskAppCheckIn(ctxWith(sc, { state: { lastAppCheckInDate: 20261129 } }), "token-1");
    assert.equal(r.doneToday, true);
    assert.equal(sc.calls.length, 0, "账本早退应在任何请求之前");
  });

  await test("⑨ 签到成功后重读：状态与返回落服务器新 streak，而非签到前旧值", async () => {
    const sc = scenario({
      meAfter: meFixture({ checkInUpdated: `${yesterdayUtc()}T12:00:00Z`, streak: 281, progress: 0 }),
    });
    const tasks = loadTasks(sc);
    const r = await tasks.taskAppCheckIn(ctxWith(sc), "token-1");
    assert.equal(r.status, "done");
    assert.equal(r.streakDays, 281, "应落重读后的服务器 streak");
    assert.equal(sc.store.streakDays, 281);
    assert.equal(sc.gets, 2, "签到前一次 + 成功后重读一次");
  });

  await test("⑩ runner 真实路径：签到后 persistSummary 不再 TDZ，能走到取消检查", async () => {
    const sc = { logs: [], saves: 0, cancelCalls: 0, appCheckInCalls: 0 };
    const { runner, abort } = loadRunner(sc);
    const store = { signPoint: 0, readPoint: 0, dailyPoint: 0, promosPoint: 0, searchPoint: 0, todayPointsServer: 0 };
    const ctx = {
      id: "acc-tdz", name: "TDZ测试账号",
      config: { get: () => ({ tasks: { appCheckIn: true, sign: false, read: false, claim: false, daily: false, desktopApp: false } }) },
      state: {
        get: () => store, save: () => { sc.saves++; },
        resetIfNewDay: () => false, getDateNum: () => 20261129,
      },
    };
    let caught = null;
    try { await runner.runOnce(ctx, {}); } catch (e) { caught = e; }
    assert.equal(caught, abort, "应被第 5 次取消检查主动中止，而不是 TDZ/其他错误");
    assert.equal(sc.appCheckInCalls, 1, "签到必须实际走到");
    assert.equal(sc.cancelCalls, 5, "走到签到后的取消检查");
    assert.ok(sc.saves >= 2, "初始保存 + 签到后 persistSummary 保存");
    assert.equal(store.todayPoints, 0, "persistSummary 已执行");
  });

  await test("⑪ 运行时反例：persistSummary 定义搬回签到后，真实 runOnce 必须抛 TDZ", async () => {
    const sc = { logs: [], saves: 0, cancelCalls: 0, appCheckInCalls: 0 };
    const sourceTransform = (src) => {
      const s = src.replace(/\r\n/g, "\n");
      const block = s.match(/  const persistSummary = \(extra\) => \{[\s\S]*?\n  \};/)?.[0];
      assert.ok(block, "必须能摘出 persistSummary 定义块");
      return s.replace(block + "\n\n", "").replace(
        "  persistSummary();\n  cancel.throwIfAborted();",
        "  persistSummary();\n  cancel.throwIfAborted();\n\n" + block
      );
    };
    const { runner } = loadRunner(sc, { sourceTransform });
    let caught = null;
    try { await runner.runOnce(runnerCtx(sc), {}); } catch (e) { caught = e; }
    assert.ok(caught instanceof ReferenceError, "旧顺序必须抛 ReferenceError");
    assert.match(caught.message, /Cannot access 'persistSummary' before initialization/);
    assert.equal(sc.cancelCalls, 4, "TDZ 发生在签到后的第 5 次取消检查之前");
  });

  await test("⑫ 完整链：真实 taskAppCheckIn + runOnce，签到后继续到 PC 签入", async () => {
    const sc = scenario({ calls: [], logs: [], pushes: [], saves: 0, cancelCalls: 0, signCalls: 0 });
    const tasks = loadTasks(sc);
    const signAbort = new Error("TEST_ABORT_AFTER_SIGN");
    tasks.taskSign = async () => { sc.signCalls++; throw signAbort; };
    const { runner } = loadRunner(sc, { tasksModule: tasks, abortAt: 6 });
    let caught = null;
    try { await runner.runOnce(runnerCtx(sc), {}); } catch (e) { caught = e; }
    assert.equal(caught, signAbort, "应走到 PC 签入才被测试主动中止");
    assert.equal(sc.signCalls, 1, "签到后任务链必须继续");
    assert.equal(sc.calls.filter((c) => c.method === "POST").length, 1, "真实 App 签到恰好提交一次");
    assert.ok(sc.saves >= 2, "签到后 persistSummary 已保存");
  });

  await test("⑦ 反例：type 改回 101 / 去掉账本早退与重读 / 摘掉 runner 接线 → 守卫变红", async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
    const gTasks = (s) => /type: 103,/.test(s) && /channel: "SAIOS",/.test(s) &&
      /if \(pro\.ok && pro\.checkedInToday\) \{/.test(s) &&
      /lastAppCheckInDate \|\| 0\) === Number\(state\.getDateNum\(\)\)/.test(s) &&
      /const fresh = await rewards\.getCheckInPro\(ctx, token\);/.test(s);
    const gRunner = (s) => /tasks\.taskAppCheckIn\(ctx, token\)/.test(s);
    const gRunnerOrder = (s) => s.indexOf("const persistSummary =") >= 0 &&
      s.indexOf("const persistSummary =") < s.indexOf("tasks.taskAppCheckIn(ctx, token)");
    const t = read("src/tasks.js");
    const r = read("src/runner.js");
    assert.equal(gTasks(t), true);
    assert.equal(gRunner(r), true);
    assert.equal(gRunnerOrder(r), true);
    const oldT = t
      .replace("type: 103,", "type: 101,")
      .replace(/if \(pro\.ok && pro\.checkedInToday\) \{/, "if (false) {")
      .replace("const fresh = await rewards.getCheckInPro(ctx, token);", "const fresh = { ok: false };");
    const oldR = r.replace("await tasks.taskAppCheckIn(ctx, token)", "await Promise.resolve({ status: \"skip\" })");
    // 复刻 19:59 真机故障：把 persistSummary 的 const 定义搬回签到调用之后
    // 源码是 CRLF，先归一化 LF 再摘块/插回，避免注入串因行尾不同而静默不命中。
    const rLf = r.replace(/\r\n/g, "\n");
    const persistBlock = rLf.match(/  const persistSummary = \(extra\) => \{[\s\S]*?\n  \};/)?.[0];
    assert.ok(persistBlock, "必须能摘出 persistSummary 定义块");
    const oldOrder = rLf.replace(persistBlock + "\n\n", "").replace(
      "  persistSummary();\n  cancel.throwIfAborted();",
      "  persistSummary();\n  cancel.throwIfAborted();\n\n" + persistBlock
    );
    assert.notEqual(oldT, t);
    assert.notEqual(oldR, r);
    assert.notEqual(oldOrder, rLf);
    assert.equal(gTasks(oldT), false);
    assert.equal(gRunner(oldR), false);
    assert.equal(gRunnerOrder(oldOrder), false);
  });

  await test("⑬ 东八区签到日：北京时间 0:00–8:00 不再串到前一天", async () => {
    const { cstDateKey } = require(path.join(ROOT, "src", "rewards.js"));
    assert.equal(cstDateKey("2026-12-13T18:00:00Z"), "2026-12-14", "北京 12-14 02:00");
    assert.equal(cstDateKey("2026-12-14T02:00:00Z"), "2026-12-14", "北京 12-14 10:00");
    assert.equal(cstDateKey("2026-12-14T18:00:00Z"), "2026-12-15", "北京 12-15 02:00");
    assert.equal(cstDateKey(""), "", "空串不能当成今天");
    assert.ok(cstDateKey("0001-01-01T00:00:00Z"), "服务器恒 0001-01-01 时不能抛");
    const utc = (v) => new Date(v).toISOString().slice(0, 10);
    assert.notEqual(
      cstDateKey("2026-12-13T18:00:00Z"), utc("2026-12-13T18:00:00Z"),
      "东八区与 UTC 在这段必须不同，否则等于没修"
    );
  });

  console.log(lines.join("\n"));
  console.log(`\napp-checkin: ${lines.length - failed}/${lines.length} PASS`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    if (failed) process.exit(1);
  });
