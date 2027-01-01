const path = require("path");
const fs = require("fs");
const globalConfig = require("./global-config");
const sp = require("./storage-path");

// 存储根（打包环境指向 userData/storage，见 storage-path.js）
const ROOT = sp.storageRoot;

const DEFAULTS = {
  // 是否遵循全局设置。
  // true  -> 忽略本账户 config.json 里的业务字段，直接用 storage/global-config.json
  // false -> 用本账户自己的覆盖值（在全局值基础上叠加）
  useGlobal: true,
  // 内部迁移元数据：跨版本只覆盖一次加速配置
  meta: { lastSeenVersion: "" },
  // 下载引擎（2026-12-02 用户定）：默认直接用 aria2-next，并发固定 8；
  // node 仅保留为二进制缺失/哈希不符/启动失败时的故障回退。
  // ⚠️ 必须与 global-config.js 的 GLOBAL_DEFAULTS.downloader 逐字段对齐。
  downloader: {
    engine: "aria2",
    aria2Connections: 8,
  },
  // 任务开关
  tasks: {
    sign: true,    // 每日签入
    // App 每日签到（2026-11-29）：累积「使用必应 APP 签到 / 连续签到到必应用 7 天」升级活动。
    // 默认开启：每天一次幂等提交，已签过不会重复计分；关闭后微软侧签到 streak 不再累积。
    appCheckIn: true,
    read: true,    // 阅读文章
    promos: true,  // 积分活动（earn 页更多活动）
    daily: true,   // 每日活动（dashboard dailySet，每日三格）
    claim: false,  // 定期收取积分（自动点「领取」），默认关闭
    search: true,  // 搜索积分
    // 桌面应用专属任务（2026-10-31）
    // 驱动微软 Rewards 桌面应用（外部 MSIX 进程）完成「必须在本应用内完成」的活动。
    // 默认关闭：它是本软件唯一依赖外部程序的任务，未安装应用时开启只会每轮报错。
    desktopApp: false,
  },
  /**
   * 定期收取积分的节奏（2026-10-06）。
   *
   * ⚠️ **刻意不塞进 tasks.claim** —— 那个字段是 boolean（开关），改成对象会
   * 让所有存量配置读到 `tasks.claim.mode` 时拿到 undefined，且 types 里的
   * `claim: boolean` 也得跟着变，牵连渲染层一堆判断。独立成段最省心。
   *
   * 两种模式（由用户在设置页选）：
   *   interval —— 每隔 everyDays 天跑一次（lastClaimDate 差值 >= N 才执行）
   *   daily    —— 每天到 dailyAt（HH:MM）后跑一次，当天已跑过就跳过
   * ⚠️ 必须与 global-config.js / types/index.ts / api/mock.ts 逐字段对齐。
   */
  claimSchedule: {
    // threshold = 遵循下方阈值执行（默认）：只按金额触发，不跑定时节奏。
    // interval   = 每隔 everyDays 天；daily = 每天到 dailyAt 一次。
    mode: "threshold", // threshold | interval | daily
    everyDays: 7,     // interval 模式：每隔几天（1~30）。默认 7 = 与旧行为一致
    dailyAt: "09:00", // daily 模式：每天几点（本地时区 HH:MM）
    /**
     * 阈值补领（2026-11-04 用户定的默认规则）。
     *
     * 除了上面的定时节奏，每天「首次运行」和「任务收工」各读一次「可领取」，
     * 只要 ≥ threshold 就立刻领掉。0 = 关闭这道补领。
     * 为什么需要：定时节奏（默认 7 天）在「可领取」早已过百时显得太迟钝，
     * 而每次都读又要开浏览器；两个固定时机 + 阈值正好折中。
     */
    threshold: 300,
    /**
     * 实验：用 Next.js Server Action（reportClaimAllPoints）领取，而不是页面点击。
     * 默认关：action id 依赖 JS chunk 里的具名引用，微软改版/剥离名称就失效；
     * 且非 UI 写路径风控更高。失败时自动回退页面点击，单轮只发一次 POST。
     * ⚠️ 四处对齐（config / global-config / types / mock），缺一 → 旧配置白屏。
     */
    serverAction: false,
  },
  /**
   * 桌面应用专属任务的触发方式（2026-11-19 用户要求「别打断工作」）。
   *
   * ⚠️ 独立成段，不塞进 tasks.desktopApp（那是 boolean 开关，改对象会破坏存量配置，
   *    同 claimSchedule 的教训）。必须与 global-config.js / types/index.ts / api/mock.ts
   *    逐字段对齐（四处缺一 → 白屏）。
   *
   * 三种模式（仅桌面版生效，Web/Docker 无外部应用与系统通知）：
   *   notify ——（默认，2026-11-19 用户定「默认先通知」）空闲达标时发系统通知，
   *              用户点通知打开软件授权后才执行，执行完结束进程；
   *   auto   —— 检测到键鼠空闲 ≥ idleMinutes 就自动执行，执行完结束 Rewards 进程；
   *   manual —— 仅限手动（2026-11-19 用户定）：空闲/通知都不触发，只在账户详情
   *              点「执行桌面任务」手动跑，按账号每天一次（state.lastDesktopManualDate）。
   * 之所以按「空闲」触发：驱动每做一项就重启一次应用、必然弹窗抢焦点，只有挑用户
   * 不在的时候跑才不打断工作（见 desktop-runtime.js 空闲门禁注释）。
   */
  desktopTask: {
    mode: "notify",   // notify（默认）| auto | manual
    idleMinutes: 5, // 空闲多少分钟后触发（1~480，即 1 分钟~8 小时），默认 5；manual 模式不看此项
    // 1 小时内多次「无响应弹窗」→ 触发限流时改为自动执行一次（默认关闭 = 只停止弹窗）
    // 2026-11-22 用户定，仅 notify 模式有意义；⚠️ 四处对齐见 global-config.js
    missAutoRun: false,
    /**
     * 自动运行时间段（2026-12-14 用户定）：默认关 = 不限制。
     * 开启后仅在此段内允许桌面任务「自动运行」，段外连闲置检测 / 通知限流结算 /
     * notify 探针都不启动；账户详情页的手动执行按钮不受限。
     * start > end 表示跨午夜（如 22:00–06:00）；含 start、不含 end。
     * ⚠️ 四处对齐（config / global-config / types / mock），缺一 → 旧配置白屏。
     */
    activeWindow: { enabled: false, start: "09:00", end: "23:00" },
  },
  // 区域设置
  region: {
    lock: true, // 锁定国区（IP 非中国大陆则停止）
    // 出口 IP / 归属地查询服务：bing（默认，用 Bing 首页 RevIpCC，与MS Rewards 同源）| ipsb | pconline | ipinfo | ipapi | auto
    // 设为 auto 时按 ip.sb → 太平洋 → ipinfo → ip-api 依次降级，全挂再由 Bing 兜底
    ipProvider: "bing",
  },
  // 搜索设置
  search: {
    span: 30,   // 搜索间隔（秒），实际会在 ±15 秒随机
    api: "hot.nntool.cc", // 搜索词来源: hot.nntool.cc | hot.baiwumm.com | hot.cnxiaobai.com | offline
  },
  // 单次执行数量上限（把当天任务摊到多轮里做，避免一轮清空）
  //
  //   read / promos 为 0 表示不限制（一次做完），保持旧行为。
  //   random 打开后，在设定值上随机 ±2–4，但绝不会一次做完、也不会变成 0 个，
  //   命中保护条件时直接放弃这次随机、保持设定值。规则见 src/task-limit.js。
  limits: {
    random: false,
    read: 6,
    promos: 0,
    // 搜索每轮次数：0 = 沿用内置随机节奏（普通模式 4–7，一次性完成模式 6–9）；
    // >0 = 固定每轮搜这么多次，不再随机。这样用户既能控制节奏，
    // 又不用为「不想动脑」被迫接受默认随机值。默认 6。
    search: 6,
    // 允许执行数量超过剩余的「可执行任务总数」：默认关闭（严格截断到剩余量）。
    // 开启后阅读计划不再被剩余篇数截断；积分活动仍只能执行实际存在的条目。
    allowExceed: false,
  },
  // 自动运行（本地调度，按账户独立）
  //
  // 三种模式：
  //   interval —— 默认。每 intervalMinutes 分钟跑一轮，当天任务全部完成后
  //               标记「今日已完成」并停止本日循环（次日 0 点自动解锁）。
  //   windows  —— 只在指定时间段内按 intervalMinutes 循环，段外不跑。
  //   daily    —— 旧行为：每天在 time 这个时刻只跑一次。
  schedule: {
    enable: true,
    mode: "interval",       // interval | windows | daily
    intervalMinutes: 45,    // 循环间隔（分钟）
    stopWhenDone: true,     // 当天全部任务完成后退出循环
    maxRounds: 0,           // 每天最多自动运行轮数，0 = 不限
    time: "08:00",          // daily 模式的触发时刻（24 小时制 HH:mm）
    startTime: "09:00",     // 每天最早开始运行时刻（上午 9 点），三种模式统一生效
    windows: [              // windows 模式的时间段，可多段
      { start: "09:00", end: "23:00" },
    ],
    // 随机启动延迟：定时触发后先随机等一段时间再真正开跑，
    // 避免每次都在「整点/固定间隔」上精确启动，弱化定时器特征。
    randomDelay: true,
    randomDelayMin: 20,     // 秒
    randomDelayMax: 300,    // 秒（5 分钟）
  },
  // 推送通知（留空则不启用）
  notice: {
    // 通道级开关（默认全开）。关掉 = **保留配置但不再往该通道推送**（设置页显示为橙点）。
    // ⚠️ 判定统一用 `xxxEnabled !== false`：旧配置没有这些字段（undefined），
    //    按「默认开」语义必须当成启用 —— 用 `=== true` 会让老用户的全部通道静默失灵。
    wework: "",
    weworkEnabled: true,
    dingding: "",
    dingdingEnabled: true,
    dingdingKeyword: "",
    // 钉钉「加签」安全模式的密钥（SEC 开头那串），2026-10-11 用户定。
    // 钉钉三种安全模式相互独立、可任意叠加：
    //   关键词 = dingdingKeyword · 加签 = dingdingSecret（填了才签名）
    // 两个都填 = 双重保险（推荐）。
    // ⚠️ 留空 = 只靠 access_token，谁拿到 URL 都能发消息。
    dingdingSecret: "",
    // 钉钉要 @ 的手机号列表（逗号/顿号/空格分隔，最多 20 个）。
    // 用途：@统计机器人让它把各客户端的完成情况回吐出来，
    // 本客户端再定时把汇总发回同一个群（跨地点多账号时一眼看出谁没完成）。
    // 留空 = 不@ 人（本项目默认，避免误触发）。
    dingdingAtMobiles: "",
    feishu: "",
    feishuEnabled: true,
    pushme: "",
    pushmeEnabled: true,
    bark: "",
    barkEnabled: true,
    // 企业微信是否用 markdown 排版。**默认关**（2026-10-09 用户定）。
    // 为什么默认关：企微群消息能被转发到**微信客户端**，而微信不支持 markdown，
    // 收到的是「**标题**」「`字段`」这种带标记的裸文本，很难读。
    // 纯文本在企微客户端里同样可读（换行、emoji 都在），是最稳的公共分母。
    // ⚠️ 只影响企业微信 —— 钉钉/飞书仍走 markdown（它们的客户端都支持）。
    weworkMarkdown: false,
    // 推送是否附加一言：与界面显示开关（appearance 段的 hitokoto）拆开。
    // 此前 `hitokoto` 一个开关同时管「界面 + 推送」，但「界面位置/句子类型」属于外观，
    // 已迁去个性化菜单，这里只留推送侧的开关。
    // 旧配置只有 hitokoto=true 没 hitokotoInPush 时，normalize 会按 hitokoto 同值兜底（保持旧意图）。
    hitokotoInPush: true,
  },
  // 日志保留策略（仅全局设置生效；账户独立设置保持同一结构便于表单复用）
  logging: {
    retentionDays: 7,
  },
  // 浏览器（登录授权 / 领取奖品要走真实页面）
  //
  // fingerprint 一节只在设置里下载过环境拟真浏览器之后才有意义；
  // 没下载 / 没启用时自动回落到 Playwright 自带 Chromium，行为与以前完全一致。
  // ⚠️ 必须与 global-config.js 的 GLOBAL_DEFAULTS.browser 逐字段对齐。
  browser: {
    // 登录后拦截图片/媒体资源（自动放行微软登录与验证码页），默认关闭
    blockMedia: false,
    fingerprint: {
      enable: true,    // 启用环境拟真浏览器（未安装则自动回落普通 Chromium；默认开启，首次运行自动下载）
      // 取消普通浏览器兜底（2026-11-04 用户定义语义）：
      // 勾选后**不再回落**普通 Chromium，只允许用指纹浏览器 —— 指纹浏览器未启用 /
      // 未安装 / 主程序损坏时，本轮任务直接报错停下，而不是悄悄用普通 Chromium 顶上。
      // 宁可失败，也不要跑在「一眼假」的环境里。
      // 前提：必须先启用 enable（未启用时不允许勾选，见 resolveBrowserSource）。
      // Docker 版不生效：容器里只有镜像内置的指纹浏览器，本就是「无兜底」。
      noFallback: false,
      // 环境拟真内核（2026-10-06）：chromix=Chromix 157（默认）/ fp150=旧内核（备用，当前不可选）
      // 非法值回落 chromix；两个内核的差异全在 src/fingerprint-browser.js 的 ENGINES 里
      engine: "chromix",
      // 只保留单个内核（默认开）：切换内核时自动卸载上一个，省 ~500MB 磁盘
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
   * ⚠️ 四处对齐（config.js / global-config.js / types/index.ts / api/mock.ts）。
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
   * 网络出口（2026-12-15，参考 yetone/magpie 的 netproxy / netguard 判据）。
   * ⚠️ 必须与 global-config.js / types/index.ts / api/mock.ts 逐字段对齐。
   * 默认 auto = 完全保持既有行为；direct 才给任务浏览器加 --no-proxy-server。
   */
  network: {
    // auto=跟随系统/环境变量 | direct=绕过代理执行任务 | proxy=只用指定代理
    proxyMode: "auto",
    // proxy 模式下的代理地址（http:// / socks5://；host:port 按 http 处理）
    proxyUrl: "",
    // TUN 识别 + IPv4 优先（只做适配与诊断，不改路由 / 不改全局网络设置）
    tunAware: true,
  },
  // 软件本体更新（0.14.5 起）。
  // ⚠️ 必须与 global-config.js 的 GLOBAL_DEFAULTS.update 逐字段对齐。
  update: {
    silentDownload: false, // 后台静默下载，默认关闭
    lastPromptDate: "",    // 当天是否已弹过（YYYY-MM-DD）
    readyVersion: "",      // 已下好待安装的版本号
    readyFile: "",         // 待装安装包路径
    readyBytes: 0,         // 待装包字节数（安装前复核）
    readySha256: "",       // 待装包 sha256（安装前复核）
    dismissedVersion: "",  // 用户点叉忽略的版本
  },
  // 积分目标。可配多个，按账户总积分余额判断，可选设置奖品与详情页显示。
  // 达成判定：当前余额 >= target；奖品数量按 floor(余额 / target) 计算。
  goals: {
    enable: true,
    items: [
      // { name: "积分目标", scope: "balance", target: 300, rewardName: "", showDashboard: true }
    ],
  },
};

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (extra && typeof extra === "object" && !Array.isArray(extra)) {
    for (const k of Object.keys(extra)) {
      if (extra[k] && typeof extra[k] === "object" && !Array.isArray(extra[k]) && out[k] && typeof out[k] === "object") {
        out[k] = deepMerge(out[k], extra[k]);
      } else {
        out[k] = extra[k];
      }
    }
  }
  return out;
}

/** 业务字段名单：判断一份老配置里是否真的存过设置 */
// 业务对象键：取 globalConfig.GLOBAL_DEFAULTS 的全部对象型顶层字段（与全局配置可持久化业务字段完全对齐），
// 避免新增配置组（limits/claimSchedule/browser 等）在账户独立配置或老配置迁移时被漏掉。
const BIZ_KEYS = Object.keys(globalConfig.GLOBAL_DEFAULTS || {}).filter((k) =>
  globalConfig.GLOBAL_DEFAULTS[k] && typeof globalConfig.GLOBAL_DEFAULTS[k] === "object" && !Array.isArray(globalConfig.GLOBAL_DEFAULTS[k])
);

/**
 * 老配置迁移
 *
 * 引入全局设置之前，每个账户的 config.json 里都是一份完整配置。
 * 这些文件没有 useGlobal 字段，若直接按「遵循全局」处理，用户配好的
 * webhook、任务开关会被全局默认值顶掉 —— 属于静默丢数据。
 *
 * 策略：
 *   全局配置文件还不存在  -> 把这份账户配置提升为全局设置，账户转为遵循全局。
 *                            单账户场景下用户设置完整保留，且落到了正确的位置。
 *   全局配置文件已存在    -> 说明别的账户已经建过全局了，这份配置转为
 *                            账户独立覆盖（useGlobal: false），行为不变。
 *
 * @returns {object|null} 需要写回磁盘的配置，null 表示无需迁移
 */
function migrateLegacy(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(raw, "useGlobal")) return null;
  const hasBiz = BIZ_KEYS.some((k) => raw[k] && typeof raw[k] === "object");
  if (!hasBiz) {
    // 空壳配置，直接标记为遵循全局
    return { ...raw, useGlobal: true };
  }
  if (!fs.existsSync(globalConfig.GLOBAL_FILE)) {
    const seed = {};
    for (const k of BIZ_KEYS) if (raw[k]) seed[k] = raw[k];
    globalConfig.set(seed);
    return { useGlobal: true };
  }
  return { ...raw, useGlobal: false };
}

/**
 * 创建绑定到指定目录的配置实例
 *
 * 关键设计：`get()` 返回的是**有效配置**（effective config），已经把
 * 全局设置和账户覆盖解析完毕。这样 tasks/rewards/runner/notify 里
 * 十几处 `ctx.config.get()` 全都不用改，继承逻辑收口在这一层。
 *
 * 三层叠加顺序：DEFAULTS -> 全局设置 -> 账户覆盖（仅当 useGlobal 为 false）
 *
 * @param {string} dir 账户目录
 */
function createConfig(dir) {
  const CONFIG_FILE = path.join(dir, "config.json");
  let rawCache = null;      // 磁盘上的原始内容（账户自己的覆盖值）
  let effectiveCache = null; // 解析继承后的有效配置

  function ensureFile() {
    if (fs.existsSync(CONFIG_FILE)) return;
    fs.mkdirSync(dir, { recursive: true });
    // 新账户默认遵循全局设置，只写这一个标志，避免把当时的全局值"快照"进去
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ useGlobal: true }, null, 2), "utf-8");
  }

  /** 读取账户自己的原始配置（不做继承解析），顺带做一次老配置迁移 */
  function loadRaw() {
    ensureFile();
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")) || {};
    } catch {
      raw = { useGlobal: true };
    }
    const migrated = migrateLegacy(raw);
    if (migrated) {
      raw = migrated;
      try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(raw, null, 2), "utf-8");
      } catch {}
    }
    rawCache = raw;
    return rawCache;
  }

  /** 解析出有效配置 */
  function resolve() {
    const raw = loadRaw();
    const useGlobal = raw.useGlobal !== false;
    // 先铺默认值，再盖全局设置
    let out = deepMerge(DEFAULTS, globalConfig.get());
    if (!useGlobal) {
      // 独立模式：把账户覆盖值叠上去。useGlobal 本身不参与业务合并。
      const override = { ...raw };
      delete override.useGlobal;
      out = deepMerge(out, override);
    }
    out.useGlobal = useGlobal;
    effectiveCache = out;
    return out;
  }

  function load() {
    // 全局设置可能被别处改过，这里强制重新解析
    globalConfig.invalidate();
    return resolve();
  }

  function get() {
    return effectiveCache || resolve();
  }

  /**
   * 写入账户级配置
   *
   * 注意：只写进账户自己的 config.json。若该账户正遵循全局设置，
   * 这些值暂时不生效，但会保留下来 —— 用户关掉「遵循全局」开关后，
   * 之前调过的独立设置能立刻恢复，不会丢。
   */
  function set(patch) {
    const raw = loadRaw();
    const merged = deepMerge(raw, patch || {});
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), "utf-8");
    rawCache = merged;
    return resolve();
  }

  /** 账户自己的原始覆盖值（供 GUI 渲染独立设置表单用） */
  function getRaw() {
    return loadRaw();
  }

  /**
   * 独立设置表单要显示的值
   *
   * 账户没设过的字段回落到全局值，这样切到独立模式时表单不是空的，
   * 而是以当前全局值为起点，用户改哪项改哪项。
   */
  function getOverrides() {
    const raw = loadRaw();
    const base = deepMerge(DEFAULTS, globalConfig.get());
    const override = { ...raw };
    delete override.useGlobal;
    const out = deepMerge(base, override);
    out.useGlobal = raw.useGlobal !== false;
    return out;
  }

  /** 切换是否遵循全局设置 */
  function setUseGlobal(v) {
    return set({ useGlobal: !!v });
  }

  return {
    load,
    get,
    set,
    getRaw,
    getOverrides,
    setUseGlobal,
    getConfigFile: () => CONFIG_FILE,
  };
}

module.exports = { createConfig, DEFAULTS, ROOT, deepMerge };

