/**
 * 全局设置
 *
 * 所有账户默认共用这一份配置（storage/global-config.json）。
 * 账户可以在自己的设置里关掉「遵循全局设置」，此时才使用账户自己的
 * config.json 覆盖值 —— 具体的合并逻辑在 src/config.js 的 createConfig 里。
 *
 * 这一层只负责「读写全局那一份 JSON」，不掺和继承规则。
 */
const path = require("path");
const fs = require("fs");
const sp = require("./storage-path");
const configMigrations = require("./config-migrations");
const version = require("./version");

// 注意：electron-main.js 必须在 require 本模块之前设好
// process.env.MS_REWARDS_STORAGE_DIR（打包环境指向 userData），
// 否则这里算出来的就是项目根目录下的 storage/。
const STORAGE_DIR = sp.storageRoot;
const GLOBAL_FILE = sp.globalConfigFile;

// 全局设置的默认值。注意这里不包含 useGlobal —— 那是账户级的标志。
const GLOBAL_DEFAULTS = {
  // 内部迁移元数据（不展示在 UI）；lastSeenVersion 用于「跨版本只覆盖一次加速配置」
  meta: { lastSeenVersion: "" },
  // 下载引擎：默认 aria2-next，并发固定 8；node 仅作故障回退。
  // ⚠️ 必须与 src/config.js 的 DEFAULTS.downloader 逐字段对齐。
  downloader: {
    engine: "aria2",
    aria2Connections: 8,
  },
  tasks: {
    appCheckIn: true,
    sign: true,
    read: true,
    promos: true,
    daily: true,
    claim: false,
    search: true,
    // 桌面应用专属任务：默认关闭（唯一依赖外部应用的开关）
    desktopApp: false,
  },
  /**
   * 定期收取积分的节奏（2026-10-06）。
   * ⚠️ 必须与 src/config.js 的 DEFAULTS.claimSchedule、types/index.ts 的
   * AppConfig.claimSchedule、api/mock.ts 逐字段对齐（铁律：四处缺一 → 白屏）。
   *
   * 独立成段而不塞进 tasks.claim：那个是 boolean 开关，改成对象会破坏存量配置。
   */
  claimSchedule: {
    // threshold=遵循下方阈值执行（默认）| interval=每隔 everyDays 天 | daily=每天到 dailyAt
    mode: "threshold",
    everyDays: 7,     // interval 模式：1~30，默认 7（与旧行为一致）
    dailyAt: "09:00", // daily 模式：本地时区 HH:MM
    // 阈值补领：每天首次运行 / 收工时各读一次「可领取」，≥ 此值就领。0 = 关闭
    threshold: 300,
    // 实验：改走 reportClaimAllPoints Server Action（默认关，失败回退页面点击）
    serverAction: false,
  },
  /**
   * 桌面应用专属任务触发方式（2026-11-19）。⚠️ 必须与 config.js DEFAULTS.desktopTask、
   * types/index.ts AppConfig.desktopTask、api/mock.ts 逐字段对齐（四处缺一 → 白屏）。
   * notify=（默认）空闲达标发系统通知、点通知授权跑；auto=空闲达标自动跑；
   * manual=仅限手动（账户详情点「执行桌面任务」，按账号每天一次）。执行完都结束 Rewards 进程。
   */
  desktopTask: {
    mode: "notify",   // notify（默认）| auto | manual
    idleMinutes: 5, // 空闲多少分钟后触发（1~480，即 1 分钟~8 小时）；manual 模式不看此项
    missAutoRun: false, // 1 小时内多次无响应弹窗 → 自动运行（默认关闭，仅 notify 有意义）
    // 自动运行时间段（默认关 = 不限制；开启后段外连闲置检测都不启动，跨午夜见 desktop-window.js）
    activeWindow: { enabled: false, start: "09:00", end: "23:00" },
  },
  region: {
    lock: true,
    ipProvider: "bing",
  },
  search: {
    span: 30,
    api: "hot.nntool.cc",
  },
  // 单次执行数量上限：0 = 不限制（一次做完）；random 打开后随机 ±2–4，见 src/task-limit.js
  // 默认把当天任务摊到多轮：阅读每轮 6 篇、搜索每轮 6 次；积分活动仍不限制（一次做完）。
  limits: {
    random: false,
    read: 6,
    promos: 0,
    // 搜索每轮次数：0 = 沿用内置随机节奏（4–7，force 模式 6–9）；>0 = 固定值
    search: 6,
    // 允许执行数量超过剩余任务总数（默认关闭）
    allowExceed: false,
  },
  schedule: {
    enable: true,
    mode: "interval",
    intervalMinutes: 45,
    stopWhenDone: true,
    maxRounds: 0,
    time: "08:00",
    startTime: "09:00",
    windows: [{ start: "09:00", end: "23:00" }],
    // 定时触发后随机延迟再开始（秒），弱化固定时刻特征
    randomDelay: true,
    randomDelayMin: 20,
    randomDelayMax: 300,
  },
  notice: {
    // 通道级开关（默认全开）。关掉 = **保留配置但不再往该通道推送**（设置页显示为橙点）。
    // ⚠️ 判定统一用 `xxxEnabled !== false`：旧配置没有这些字段（undefined），
    //    按「默认开」语义必须当成启用 —— 用 `=== true` 会让老用户的全部通道静默失灵。
    // 必须先与 config.js 的 DEFAULTS.notice 逐字段对齐（项目铁律）。
    wework: "",
    weworkEnabled: true,
    dingding: "",
    dingdingEnabled: true,
    dingdingKeyword: "",
    dingdingSecret: "",
    dingdingAtMobiles: "",
    feishu: "",
    feishuEnabled: true,
    pushme: "",
    pushmeEnabled: true,
    bark: "",
    barkEnabled: true,
    // 企业微信是否用 markdown 排版。**默认关**（转发到微信时不会显示标记）。
    // ⚠️ 必须与 src/config.js 的 DEFAULTS.notice 逐字段对齐。
    weworkMarkdown: false,
    // 推送是否附加一言：与界面显示开关（appearance 段的 hitokoto）拆开。
    // 此前 `hitokoto` 一个开关同时管「界面 + 推送」，但「界面位置/句子类型」属于外观，
    // 已迁去个性化菜单（与 src/config.js 的 DEFAULTS.appearance.hitokoto 同源），
    // 这里只留推送侧的开关。
    // 旧配置只有 hitokoto=true 没 hitokotoInPush 时，normalize 会按 hitokoto 同值兜底（保持旧意图）。
    hitokotoInPush: true,
  },
  // 日志设置（应用级）：历史日志按账号、按天保留
  logging: {
    retentionDays: 7,
  },
  // 浏览器（登录授权 / 领取奖品要走真实页面）
  // ⚠️ 必须与 src/config.js 的 DEFAULTS.browser 逐字段对齐（含嵌套的 fingerprint），
  // 否则跨版本升级后旧 global-config.json 缺字段会在渲染层抛 TypeError → 白屏。
  browser: {
    // 登录后拦截图片/媒体资源（自动放行微软登录与验证码页），默认关闭
    blockMedia: false,
    fingerprint: {
      enable: true,    // 启用环境拟真浏览器（未安装则自动回落普通 Chromium；默认开启，首次运行自动下载）
      // 取消普通浏览器兜底（2026-11-04）：勾选后只用指纹浏览器，不可用就报错停下，
      // 详见 config.js 同名注释。前提是 enable 已开启；Docker 版不生效（本就无兜底）。
      noFallback: false,
      // 环境拟真内核（2026-10-06 起两个内核并存，用户可自选）：
      //   chromix = Chromix 157（默认，稳定）
      //   fp150  = adryfish/fingerprint-chromium 150（备用，**当前不可选**：
      //             有 canvas 读像素崩溃缺陷，上游 issue #94 暂无补丁）
      // 保留 fp150 是为了等上游修好后能直接放开选择，不用重新写一遍适配。
      // 非法值一律回落 chromix（normalizeEngine 负责）。
      engine: "chromix",
      // **只保留单个内核**（默认开）。开启时切换内核会自动卸载上一个，
      // 避免两个内核各占 ~500MB 常驻磁盘。关掉才能两个同时留着、随时切换。
      singleEngineOnly: true,
      seed: 0,         // 拟真种子（32 位整数）；0 = 按账户 ID 自动派生，保证同账号长期稳定
      brand: "Chrome", // UA / Client Hints 声明的品牌：Chrome | Edge | Opera | Vivaldi
      hardwareConcurrency: 0, // CPU 核数；0 = 由拟真种子生成
      platform: "windows", // 声明给网站的操作系统：windows | macos | linux（Docker 里避免暴露 Linux）
      mirror: "cdn.gh-proxy.org", // 下载镜像源：默认 cdn.gh-proxy.org；auto 测速 / ip-direct 优选 IP / direct 系统 DNS
    },
  },
  /**
   * 拟人化节流与隐性风控保护（默认关闭拟人化节流，隐性风控交叉暂停默认开启）。
   * ⚠️ 必须与 src/config.js / types/index.ts / api/mock.ts 逐字段对齐。
   */
  humanize: {
    enabled: false,
    skipWhenCompletedToday: true,
    weekdayRatio: true,
    pauseOnImplicitRisk: true,
    quietHours: [],
  },
  /** 异常登录页脱敏诊断包（默认关闭，开启后写入 storage/diagnostics/） */
  diagnostics: {
    errorCapture: false,
  },
  /** 新版 Rewards 活动增强（默认仅只读盘点；autoExecute 需显式开启且仍经 6 道安全闸门） */
  activities: {
    autoExecute: false,
    ensureStreakProtection: true,
    activateSearchPerk: true,
    claimBonusPoints: true,
    visualSearch: true,
  },
  /**
   * 网络出口（2026-12-15，参考 magpie netproxy / netguard 判据）。
   * ⚠️ 必须与 config.js DEFAULTS.network、types/index.ts AppConfig.network、
   *    api/mock.ts 同级 network 段逐字段对齐。
   * auto 是默认：不改变 Chromium 既有代理行为；direct 才绕开系统代理。
   * tunAware 只识别 TUN / fake-ip 并启用 IPv4 优先，绝不改系统路由（无管理员权限）。
   */
  network: {
    proxyMode: "auto",
    proxyUrl: "",
    tunAware: true,
  },
  /**
   * 软件本体更新（0.14.5 起）。
   *
   * ⚠️ 必须与 src/config.js 的 DEFAULTS.update、src-renderer/src/types/index.ts 的
   * GlobalConfig.update、src-renderer/src/api/mock.ts 的 browser 同级 update 段
   * **逐字段对齐** —— 旧配置缺新字段会导致渲染层白屏（0.13.x 踩过）。
   */
  update: {
    // 后台静默下载新版本安装包。默认关闭：不未经允许就在后台拉 100MB+。
    silentDownload: false,
    // 当天是否已弹过更新提示（YYYY-MM-DD）。用户点叉后当天不再弹。
    lastPromptDate: "",
    // 已静默下载完成、待安装的版本号（空 = 没有待装包）
    readyVersion: "",
    // 待装安装包的落盘路径（相对或绝对；空 = 无）
    readyFile: "",
    // 待装包下载时的字节数与 sha256（安装前复核用；GitHub 不提供官方 digest，
    // 这是我们自己留存的基准，用于发现文件损坏/被动过）
    readyBytes: 0,
    readySha256: "",
    // 已忽略的版本号（用户点叉的那个版本，避免同版本反复弹）
    dismissedVersion: "",
  },
  /**
   * 安全中心（2026-10-11）。
   * approvalMode: ask（询问审批）| auto（自动通过，必记审计）| full（完全访问，不记敏感操作审计）。
   * ⚠️ 策略**不覆盖路径边界**：sp.resolve("../..") 在任何档位下都会被拒。
   *    策略管「合不合法的事要不要问」，越界是「不合法」，两件事。
   * ⚠️ 必须与 types/index.ts 的 AppGlobalConfig.security、api/mock.ts 的
   *    security 段对齐（铁律：四处缺一 → 白屏）。
   */
  security: {
    approvalMode: "auto",
    // 允许弱密码（不推荐，2026-11-04）：开启后保险库密码只要求「≥6 位且含字母与数字」，
    // 不再要求大小写/特殊字符/强度第 3 段。开启时界面必须弹窗告知安全性降低。
    // 关闭（默认）走强密码规则。主进程始终保留「≥6 位」硬底线。
    allowWeakPassword: false,
    // 下次启动时要求输入密码（2026-11-04）：开启后跳过系统钥匙串的免密自动解锁，
    // 启动即弹解锁界面。关闭时恢复「日常启动免密」。
    requirePasswordOnStart: false,
    // 用 Windows Hello（PIN / 指纹 / 面容）代替输入软件密码解锁（2026-11-04，仅 Windows）。
    // ⚠️ 它只是「授权门」：验证通过后仍从系统钥匙串取真密钥，因为系统不返回 PIN 本身，
    //    无法用 PIN 派生密钥。能挡「别人坐到你电脑前开软件」，挡不住「恶意程序已在你账户下运行」。
    unlockWithWindowsHello: false,
  },
  // 跨客户端汇总（多台/多地客户端推送到同一个群时，一眼看出谁没完成）
  //
  // 【为什么是「上报到汇总机」而不是「读群消息」】（2026-10-11 实测定案）
  //   最初设想是客户端推送时 @统计机器人，汇总机从群里读回这些消息。**实测走不通**：
  //     ① 官方文档：群聊中「只有 AT 机器人的消息才能被机器人收到，其他消息无法投递」
  //     ② 钉钉应用机器人**没有 userId**，无法被其他机器人用标准 @ 机制触发
  //        （官方插件仓库 issue #288 明确结论：两个机器人相互 @ 无法实现）
  //     ③ 拉群聊天记录的接口不存在（im/chat/scenes/messages → 404）
  //   所以改成：**客户端把状态 POST 给汇总机**，汇总机聚合后发群。不依赖钉钉读消息。
  //
  // 【为什么只存一个 URL 而不是内置组网客户端】
  //   ZeroTier / Tailscale / EasyTier / Cloudflare Tunnel 都需要**系统级虚拟网卡
  //   驱动**（TUN/TAP）+ 管理员权限，Electron 运行时去装内核驱动既装不干净，
  //   又容易被杀软拦、和用户已有网络栈打架。所以内置不可取。
  //   本软件只认「上报地址 URL + 共享密钥」，**网络怎么打通完全交给用户**：
  //   装了 ZeroTier 就填它的虚拟 IP，用了 Tailscale 就填 MagicDNS 名字，
  //   走了 Cloudflare Tunnel 就填域名，有公网机就填公网地址。
  //   对软件完全透明 → 以后出任何新组网方案都不用改一行代码。
  //
  // 【两个角色】role 决定这台机器干什么：
  //   off    —— 不参与（默认）
  //   hub    —— 汇总机：开监听收各机上报，定时把汇总发进群
  //   client —— 客户端：定时把自己的账号状态 POST 给汇总机
  cluster: {
    // 本机角色：off | hub | client
    role: "off",
    // —— 客户端（role=client）——
    // 汇总机上报地址。带协议，可含端口与路径，如
    //   http://100.64.0.5:3210        （ZeroTier / Tailscale 虚拟 IP）
    //   http://hub-pc:3210            （Tailscale MagicDNS / 内网主机名）
    //   https://msr.example.com       （Cloudflare Tunnel / 公网域名）
    reportUrl: "",
    // 共享密钥：汇总机校验上报来源。**留空则汇总机拒收**（防公网裸奔）。
    // 两边填同一个值即可，不需要多复杂 —— 它只是挡陌生扫描，不是账号密码。
    reportToken: "",
    // 客户端上报间隔（分钟）。太密费流量，太疏统计不及时，5 分钟是个平衡点。
    pushIntervalMin: 5,
    // —— 汇总机（role=hub）——
    // 内置监听端口。Electron 版没有 HTTP 服务，所以要自己在主进程开一个；
    // Docker 版复用已有的 server.js，这个端口不生效（用主服务端口）。
    listenPort: 3210,
    // 应做账号清单（逗号/换行分隔）。留空则「未完成」段为空，只看完成清单。
    expectedAccounts: "",
    // 汇总报告间隔（分钟）。0 = 不定时推送，只在仪表盘点按钮时生成
    reportIntervalMin: 60,
    // 报告怎么发进群：
    //   notice —— 复用「推送通知」里已配好的 webhook（最省事，用户多半已配）
    //   app    —— 用企业内部应用机器人 groupMessages/send（需要下面三项）
    reportVia: "notice",
    // 企业内部应用机器人（reportVia=app 时必填）。
    // robotCode 取 Client ID；openConversationId 是群 ID（不是群名）。
    appKey: "",
    appSecret: "",
    openConversationId: "",
  },
  // 积分目标。可配多个，按账户总积分余额判断，可选设置奖品与详情页显示。
  // 达成判定：当前余额 >= target；奖品数量按 floor(余额 / target) 计算。
  // ⚠️ 必须与 src/config.js 的 DEFAULTS.goals 对齐（含 items: []）。
  // 历史版本这里漏了 goals，跨版本升级后的旧 global-config.json 只有
  // { enable: true } 而没有 items，全局设置页读 value.goals.items 抛 TypeError
  // → React 卸载整棵树 → 白屏（0.9.4 生产事故）。deepMerge 只对「整体缺失」兜底，
  // 必须把 items: [] 写进默认值才能对「有 enable 缺 items」的旧文件补回空数组。
  goals: {
    enable: true,
    items: [
      // { name: "积分目标", scope: "balance", target: 300, rewardName: "", showDashboard: true }
    ],
  },
};

/**
 * 深合并。数组整体替换而不是逐项合并 ——
 * schedule.windows 是数组，逐项合并会把删掉的时间段又"复活"。
 */
function deepMerge(base, extra) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (extra && typeof extra === "object" && !Array.isArray(extra)) {
    for (const k of Object.keys(extra)) {
      const v = extra[k];
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

let cache = null;

function ensureFile() {
  if (fs.existsSync(GLOBAL_FILE)) return;
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  fs.writeFileSync(GLOBAL_FILE, JSON.stringify(GLOBAL_DEFAULTS, null, 2), "utf-8");
}

function load() {
  ensureFile();
  try {
    const raw = JSON.parse(fs.readFileSync(GLOBAL_FILE, "utf-8"));
    const merged = migrateNoticeHitokoto(deepMerge(GLOBAL_DEFAULTS, raw));
    const migration = configMigrations.migrateAccelerationConfig(merged, version.baseVersion);
    cache = migration.config;
    // 迁移标记必须落盘，否则下次启动还会覆盖用户后来改的加速源。
    if (migration.changed) {
      try { fs.writeFileSync(GLOBAL_FILE, JSON.stringify(cache, null, 2), "utf-8"); } catch {}
    }
  } catch {
    // 文件损坏时退回默认值，不要让整个程序起不来
    cache = JSON.parse(JSON.stringify(GLOBAL_DEFAULTS));
  }
  return cache;
}

/**
 * 一次性迁移：老配置只在 notice 里写 hitokoto（同时管界面 + 推送），
 * 0.14.14 拆成 appearance.hitokoto（界面）+ notice.hitokotoInPush（推送）。
 * 旧字段还在、但新字段没写时，按旧意图兜底，避免一次升级就把用户的"关闭推送一言"配置丢了。
 *
 * 边界：
 *   - 老 notice.hitokoto=true + 没有 hitokotoInPush → 推送仍开（true）
 *   - 老 notice.hitokoto=false + 没有 hitokotoInPush → 推送关（false）
 *   - 老 notice.hitokoto=true + 新 hitokotoInPush=false → 用户已显式覆盖，**以新为准**（不再回填）
 *   - 全新配置 → 不动（已用默认值）
 */
function migrateNoticeHitokoto(cfg) {
  const notice = cfg && cfg.notice;
  if (!notice || typeof notice !== "object") return cfg;
  if ("hitokotoInPush" in notice) return cfg; // 新字段已显式写过 → 用户意图明确，不动
  if ("hitokoto" in notice) notice.hitokotoInPush = notice.hitokoto === true;
  return cfg;
}

/** 读取全局设置（带缓存） */
function get() {
  return cache || load();
}

/** 写入全局设置补丁，返回合并后的完整配置 */
function set(patch) {
  const merged = migrateNoticeHitokoto(deepMerge(load(), patch || {}));
  const migration = configMigrations.migrateAccelerationConfig(merged, version.baseVersion);
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  fs.writeFileSync(GLOBAL_FILE, JSON.stringify(migration.config, null, 2), "utf-8");
  cache = migration.config;
  return cache;
}

/** 丢弃缓存，下次 get() 重新读盘 */
function invalidate() {
  cache = null;
}

module.exports = {
  GLOBAL_DEFAULTS,
  GLOBAL_FILE,
  deepMerge,
  load,
  get,
  set,
  invalidate,
  migrateNoticeHitokoto,
};
