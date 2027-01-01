/**
 * MRS 借鉴五项增强离线回归测试（不联网、不启动浏览器、不写生产目录）。
 *
 * 覆盖：
 *   ① session-hygiene：微软域白名单 / 过期与外站 Cookie 清洗 / storageState 外站 origin 过滤 / sanitizeCookies
 *   ② risk-signals & rewards-next：隐性 Bot 风控交叉判定（反例：仅 rbs=1 不误判）与 Flyout 映射
 *   ③ media-blocker：认证页豁免 / 登录后拦截 image & media / suspend 与 resume
 *   ④ humanize & error-diagnostic：按星期动态搜索比例 / URL 与 HTML 脱敏 / 诊断包落盘与滚动清理
 *   ⑤ rewards-next & rewards-activities + 配置四处对齐：searchPerk / bonusPoints / action 回退 / config 同步
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const sessionHygiene = require(path.join(ROOT, "src/session-hygiene.js"));
const mediaBlocker = require(path.join(ROOT, "src/media-blocker.js"));
const errorDiag = require(path.join(ROOT, "src/error-diagnostic.js"));
const riskSignals = require(path.join(ROOT, "src/risk-signals.js"));
const humanize = require(path.join(ROOT, "src/humanize.js"));
const rewardsNext = require(path.join(ROOT, "src/rewards-next.js"));
const rewardsActs = require(path.join(ROOT, "src/rewards-activities.js"));
const browserMod = require(path.join(ROOT, "src/browser.js"));
const cfgDefaults = require(path.join(ROOT, "src/config.js")).DEFAULTS;
const globalDefaults = require(path.join(ROOT, "src/global-config.js")).GLOBAL_DEFAULTS;

const lines = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    lines.push("  ✅ " + name);
  } catch (e) {
    failed++;
    lines.push("  ❌ " + name + " — " + String((e && e.message) || e).slice(0, 260));
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-mrs-enh-"));
  try {
    await test("① session-hygiene：外站 origin 过滤、过期/外站 Cookie 清洗与会话 Cookie 保留", () => {
      assert.equal(sessionHygiene.isOwnDomain("rewards.bing.com"), true);
      assert.equal(sessionHygiene.isOwnDomain(".login.live.com"), true);
      assert.equal(sessionHygiene.isOwnDomain("evil-bing.com"), false);
      assert.equal(sessionHygiene.isOwnDomain("zhihu.com"), false);
      assert.equal(sessionHygiene.isMicrosoftOrigin("https://cn.bing.com"), true);
      assert.equal(sessionHygiene.isMicrosoftOrigin("https://www.toutiao.com"), false);
      assert.equal(sessionHygiene.isMicrosoftOrigin("not-a-url"), false);

      const nowMs = Date.UTC(2027, 0, 1, 0, 0, 0);
      const futureSec = Math.floor((nowMs + 3600_000) / 1000);
      const pastSec = Math.floor((nowMs - 3600_000) / 1000);
      const rawState = {
        cookies: [
          { name: "_U", value: "v1", domain: ".bing.com", path: "/", expires: futureSec },
          { name: "_U", value: "v2", domain: ".bing.com", path: "/", expires: futureSec },
          { name: "SESS", value: "s", domain: ".live.com", path: "/", expires: -1 },
          { name: "OLD", value: "o", domain: ".bing.com", path: "/", expires: pastSec },
          { name: "EXT", value: "x", domain: ".zhihu.com", path: "/", expires: futureSec },
        ],
        origins: [
          { origin: "https://rewards.bing.com", localStorage: [] },
          { origin: "https://login.live.com", localStorage: [] },
          ...Array.from({ length: 50 }, (_, i) => ({ origin: `https://ext-${i}.example.com`, localStorage: [] })),
        ],
      };
      const cleaned = sessionHygiene.filterStorageState(rawState, { nowMs });
      assert.equal(cleaned.removedExpired, 1);
      assert.equal(cleaned.removedForeign, 1);
      assert.equal(cleaned.removedOrigins, 50);
      assert.equal(cleaned.storageState.origins.length, 2);
      assert.equal(cleaned.storageState.cookies.length, 2);
      assert.equal(cleaned.storageState.cookies.find((c) => c.name === "_U").value, "v2");
      assert.ok(cleaned.storageState.cookies.some((c) => c.name === "SESS"));

      const sanitized = browserMod.sanitizeCookies([
        { name: "_U", value: "ok", domain: ".bing.com", expires: Math.floor(Date.now() / 1000) + 3600 },
        { name: "EXP", value: "no", domain: ".bing.com", expires: 1000 },
        { name: "FOR", value: "no", domain: ".zhihu.com", expires: -1 },
        { name: "SESS2", value: "ok", domain: ".microsoft.com", expires: -1 },
      ]);
      assert.deepEqual(sanitized.map((c) => c.name), ["_U", "SESS2"]);
    });

    await test("② risk-signals & rewards-next：隐性 Bot 风控交叉判定与反例验证", () => {
      const limitedPayload = {
        userInfo: {
          profile: {
            attributes: { rbs: "1", SerpBotScore_upd: "2027-01-01", AdsBotScore_upd: "2027-01-01" },
          },
        },
        flyoutResult: {
          userStatus: {
            counters: {
              PCSearch: [{ pointProgressMax: 60 }],
              ActivityAndQuiz: [{ pointProgressMax: 0 }],
              DailyPoint: [{ pointProgressMax: 60 }],
            },
          },
        },
      };
      const imp = riskSignals.detectImplicitBotLimit(limitedPayload);
      assert.equal(imp.likelyLimited, true);
      assert.equal(imp.hasBotProfileMarkers, true);
      assert.equal(imp.hasCollapsedActivities, true);

      const parsed = riskSignals.parseRiskSignals(limitedPayload);
      assert.equal(parsed.implicitLimited, true);
      assert.equal(riskSignals.evaluateAccountRisk(parsed, { pauseOnImplicit: true }).pause, true);
      assert.equal(riskSignals.evaluateAccountRisk(parsed, { pauseOnImplicit: false }).pause, false);

      // 反例：有 rbs=1 与评分更新，但活动额度未坍缩 → 绝不误判暂停
      const healthyPayload = JSON.parse(JSON.stringify(limitedPayload));
      healthyPayload.flyoutResult.userStatus.counters.ActivityAndQuiz = [{ pointProgressMax: 30 }];
      healthyPayload.flyoutResult.userStatus.counters.DailyPoint = [{ pointProgressMax: 90 }];
      assert.equal(riskSignals.detectImplicitBotLimit(healthyPayload).likelyLimited, false);

      // 反例：仅高评分（无警告、无隐性坍缩）仍放行
      const scoreOnly = riskSignals.parseRiskSignals({ profile: { attributes: { serpbotscore: 99 } } });
      assert.equal(riskSignals.shouldPauseAccount(scoreOnly).pause, false);
      assert.equal(riskSignals.evaluateAccountRisk(scoreOnly).pause, false);

      // Flyout 解析层应映射隐性限流为显性 BOT_WARNING
      const fly = rewardsNext.parseFlyout(limitedPayload);
      assert.equal(fly.implicitLimited, true);
      assert.ok(fly.warnings.includes(riskSignals.BOT_WARNING));
    });

    await test("③ media-blocker：认证页豁免、登录后拦截 image/media、挂起与恢复", async () => {
      assert.equal(mediaBlocker.isAuthenticationPage("https://login.live.com/oauth20_authorize.srf"), true);
      assert.equal(mediaBlocker.isAuthenticationPage("https://account.microsoft.com/security"), true);
      assert.equal(mediaBlocker.isAuthenticationPage("https://rewards.bing.com/auth/signin"), true);
      assert.equal(mediaBlocker.isAuthenticationPage("https://www.bing.com/search?q=test"), false);
      assert.equal(mediaBlocker.isAuthenticationPage("https://rewards.bing.com/earn"), false);

      let handler = null;
      const fakeCtx = { route: async (_pat, fn) => { handler = fn; } };
      // disabled 时不挂载 route（零开销）
      const off = await mediaBlocker.attachMediaBlocker(fakeCtx, { enabled: false });
      assert.equal(off.attached, false);
      assert.equal(handler, null);

      const on = await mediaBlocker.attachMediaBlocker(fakeCtx, { enabled: true });
      assert.equal(on.attached, true);

      const dispatch = async (pageUrl, resourceType) => {
        let action = "";
        await handler({
          request: () => ({
            resourceType: () => resourceType,
            url: () => pageUrl,
            frame: () => ({ page: () => ({ url: () => pageUrl }) }),
          }),
          abort: async () => { action = "abort"; },
          continue: async () => { action = "continue"; },
        });
        return action;
      };
      assert.equal(await dispatch("https://www.bing.com/search?q=a", "image"), "abort");
      assert.equal(await dispatch("https://www.bing.com/search?q=a", "media"), "abort");
      assert.equal(await dispatch("https://www.bing.com/search?q=a", "script"), "continue");
      assert.equal(await dispatch("https://login.live.com/oauth20_login", "image"), "continue");

      mediaBlocker.suspendMediaBlocking(fakeCtx);
      assert.equal(await dispatch("https://www.bing.com/search?q=a", "image"), "continue");
      mediaBlocker.resumeMediaBlocking(fakeCtx);
      assert.equal(await dispatch("https://www.bing.com/search?q=a", "image"), "abort");
    });

    await test("④ humanize 按星期动态比例 + error-diagnostic 脱敏落盘与滚动清理", async () => {
      const wednesday = new Date(2026, 11, 30, 10, 0, 0).getTime(); // 周三
      const sunday = new Date(2027, 0, 3, 10, 0, 0).getTime(); // 周日
      assert.equal(humanize.weekdaySearchRatio({}, wednesday, () => 0), 0.85);
      assert.equal(humanize.weekdaySearchRatio({}, wednesday, () => 1), 1);
      assert.equal(humanize.weekdaySearchRatio({}, sunday, () => 0), 0.7);
      assert.equal(humanize.weekdaySearchRatio({}, sunday, () => 1), 0.95);
      assert.equal(humanize.applyDailySearchRatio(60, 0.85, 3), 51);
      assert.equal(humanize.applyDailySearchRatio(60, 0.1, 3), 30);
      assert.equal(humanize.applyDailySearchRatio(60, 1.5, 3), 60);

      assert.equal(
        errorDiag.sanitizeUrl("https://login.live.com/oauth20_desktop.srf?code=SECRET123&lc=2052#frag"),
        "https://login.live.com/oauth20_desktop.srf"
      );
      const html =
        '<input type="password" value="myPass!">' +
        '<input name="__RequestVerificationToken" value="tok_xyz">' +
        '<div>Bearer eyJhbGciOiJIUzI1NiJ9.secret</div>' +
        '<span>alice.wonder@example.com</span>';
      const safe = errorDiag.redactDiagnosticHtml(html);
      assert.ok(!safe.includes("myPass!"));
      assert.ok(!safe.includes("tok_xyz"));
      assert.ok(!safe.includes("eyJhbGciOiJIUzI1NiJ9"));
      assert.ok(!safe.includes("alice.wonder@example.com"));
      assert.ok(safe.includes("[REDACTED]"));
      assert.ok(safe.includes("a***@example.com"));

      const diagRoot = path.join(tmp, "diag");
      const fakePage = {
        isClosed: () => false,
        url: () => "https://login.live.com/login.srf?code=SECRET",
        content: async () => html,
        screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      };
      const disabled = await errorDiag.saveUnknownLoginDiagnostic(fakePage, {
        accountId: "user@example.com",
        baseDir: diagRoot,
        enabled: false,
      });
      assert.equal(disabled.saved, false);
      assert.equal(fs.existsSync(diagRoot), false);

      const d1 = await errorDiag.saveUnknownLoginDiagnostic(fakePage, {
        accountId: "user@example.com", stage: "login", baseDir: diagRoot, enabled: true, nowMs: 1700000001000, maxKeep: 2,
      });
      await errorDiag.saveUnknownLoginDiagnostic(fakePage, {
        accountId: "user@example.com", stage: "login", baseDir: diagRoot, enabled: true, nowMs: 1700000002000, maxKeep: 2,
      });
      await errorDiag.saveUnknownLoginDiagnostic(fakePage, {
        accountId: "user@example.com", stage: "login", baseDir: diagRoot, enabled: true, nowMs: 1700000003000, maxKeep: 2,
      });
      assert.equal(d1.saved, true);
      const dirs = fs.readdirSync(diagRoot);
      assert.equal(dirs.length, 2, "诊断包应自动滚动清理，仅保留最近 2 份");
      assert.ok(dirs.every((n) => !n.includes("user@example.com")), "目录名不得包含明文邮箱");
      const latestMeta = JSON.parse(fs.readFileSync(path.join(diagRoot, dirs.sort().pop(), "metadata.json"), "utf8"));
      assert.ok(!latestMeta.url.includes("SECRET"));
    });

    await test("⑤ rewards-next/activities 新活动与 action 回退 + 四处配置对齐", () => {
      const H = (c) => c.repeat(64);
      const dashRaw = {
        dashboard: {
          userStatus: { availablePoints: 500, counters: {} },
          userWarnings: [],
          streakProtectionPromo: {
            offerid: "SP_1", streakProtectionStatus: "False", isStreakProtectionOnEligible: "True", remainingDays: "3",
          },
          promotionalItem: {
            offerId: "optin_3x_search",
            hash: H("a"),
            title: "3x Search Boost",
            description: "Search 3x more points",
            complete: false,
            pointProgressMax: 0,
            attributes: { searchMultiplier: "3", offerid: "optin_3x_search" },
          },
          streakBonusPromotions: [
            { offerId: "StreakBonus_100", hash: H("b"), title: "Bonus 100", complete: false, pointProgressMax: 100, attributes: {} },
            { offerId: "RedeemBonus_Skip", hash: H("c"), title: "Redeem Bonus", destinationUrl: "https://rewards.bing.com/redeem/sku/x", complete: false, pointProgressMax: 100, attributes: {} },
          ],
          punchCards: [],
          morePromotions: [],
          promotionalItems: [],
        },
        profile: { attributes: {} },
      };
      const parsed = rewardsNext.parseDashboard(dashRaw);
      assert.equal(parsed.searchPerk.multiplier, 3);
      assert.equal(parsed.bonusPoints.length, 1);
      assert.equal(parsed.bonusPoints[0].offerId, "StreakBonus_100");

      const pending = rewardsActs.collectPending(parsed, { skipNonPointTasks: true });
      assert.ok(pending.some((x) => x.kind === "searchPerk"), "searchPerk 即使 points=0 也不应被过滤");
      assert.ok(pending.some((x) => x.kind === "bonusPoints"), "bonusPoints 应进入待办");

      assert.equal(rewardsActs.resolveActionId({ reportSetStreakProtection: "id1" }, "reportToggleStreakProtection"), "id1");
      assert.equal(rewardsActs.resolveActionId({ reportActivity: "id2" }, "reportClaimBonusPoints"), "id2");

      // 四处配置默认值对齐
      assert.equal(cfgDefaults.browser.blockMedia, false);
      assert.equal(globalDefaults.browser.blockMedia, false);
      assert.deepEqual(cfgDefaults.humanize, globalDefaults.humanize);
      assert.deepEqual(cfgDefaults.diagnostics, globalDefaults.diagnostics);
      assert.deepEqual(cfgDefaults.activities, globalDefaults.activities);
      const typesSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/types/index.ts"), "utf8");
      const mockSrc = fs.readFileSync(path.join(ROOT, "src-renderer/src/api/mock.ts"), "utf8");
      for (const field of ["blockMedia", "humanize", "diagnostics", "activities"]) {
        assert.ok(typesSrc.includes(field), `types/index.ts 缺少 ${field}`);
        assert.ok(mockSrc.includes(field), `api/mock.ts 缺少 ${field}`);
      }
    });

    console.log(lines.join("\n"));
    console.log(`\nmrs-enhancements: ${lines.length - failed}/${lines.length} PASS`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
