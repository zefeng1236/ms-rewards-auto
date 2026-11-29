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
    assert.ok(iCi < runner.indexOf('tasks.taskClaimByThreshold(ctx, { trigger: "start" })'), "签到应在阈值补领之前");
    assert.ok(iCi < runner.indexOf("tasks.taskSign(ctx, token)"), "签到应在 PC 签入之前");
    assert.ok(iCi < runner.indexOf("tasks.taskRead(ctx, token)"), "签到应在阅读之前");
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

  await test("⑦ 反例：type 改回 101 / 去掉账本早退与重读 / 摘掉 runner 接线 → 守卫变红", async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
    const gTasks = (s) => /type: 103,/.test(s) && /channel: "SAIOS",/.test(s) &&
      /if \(pro\.ok && pro\.checkedInToday\) \{/.test(s) &&
      /lastAppCheckInDate \|\| 0\) === Number\(state\.getDateNum\(\)\)/.test(s) &&
      /const fresh = await rewards\.getCheckInPro\(ctx, token\);/.test(s);
    const gRunner = (s) => /tasks\.taskAppCheckIn\(ctx, token\)/.test(s);
    const t = read("src/tasks.js");
    const r = read("src/runner.js");
    assert.equal(gTasks(t), true);
    assert.equal(gRunner(r), true);
    const oldT = t
      .replace("type: 103,", "type: 101,")
      .replace(/if \(pro\.ok && pro\.checkedInToday\) \{/, "if (false) {")
      .replace("const fresh = await rewards.getCheckInPro(ctx, token);", "const fresh = { ok: false };");
    const oldR = r.replace("await tasks.taskAppCheckIn(ctx, token)", "await Promise.resolve({ status: \"skip\" })");
    assert.notEqual(oldT, t);
    assert.notEqual(oldR, r);
    assert.equal(gTasks(oldT), false);
    assert.equal(gRunner(oldR), false);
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
