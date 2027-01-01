/**
 * 业务数据类型定义
 *
 * 全部字段对照主进程真实返回值书写：
 *   Account  ← src/account.js  describe()
 *   AppConfig ← src/config.js  DEFAULTS + src/global-config.js GLOBAL_DEFAULTS
 *   Appearance ← src/appearance.js DEFAULTS
 */

// ============ 配置项 ============

/** 自动运行模式 */
export type ScheduleMode = "interval" | "windows" | "daily";

/** 搜索词来源 */
export type SearchApi =
  | "offline"
  | "hot.nntool.cc"
  | "hot.baiwumm.com"
  | "hot.cnxiaobai.com";

/** 出口 IP / 归属地查询服务（auto 时按 ip.sb→太平洋→ipinfo→ip-api 降级，全挂再由 Bing 兜底） */
export type IpProvider = "auto" | "ipsb" | "pconline" | "ipinfo" | "ipapi" | "bing";

export interface ScheduleWindow {
  start: string; // "HH:mm"
  end: string; //   "HH:mm"
}

/** 拟人化静默时段规则（命中时不触发自动运行） */
export interface QuietHourRule {
  days: string[];
  start: string; // "HH:mm"
  end: string; //   "HH:mm"
}

export interface GoalItem {
  name: string;
  scope: "balance";
  target: number;
  rewardName?: string;
  showDashboard?: boolean;
}

/** 任务结果（runner 返回，结构较松散，只取 GUI 需要的部分） */
export interface RunTaskResult {
  ok?: boolean;
  reason?: string;
  [k: string]: unknown;
}

/**
 * 「运行全部」的可选参数
 */
export interface RunAllOptions {
  /**
   * true = 一次性完成模式：忽略每个任务的「单次执行数量」限制
   * （即按 limits.read / limits.promos = 0 处理），一轮把当天任务全部做完。
   * 仅对本次运行生效，不会改用户的配置。
   */
  force?: boolean;
}

/**
 * 每日一言（接口 https://v1.hitokoto.cn）。
 * 后端按天缓存到 storage/hitokoto.json，界面与推送共用同一句 ——
 * 前端不要自己去 fetch 公益接口，否则 QPS 翻倍且两边句子不一致。
 */
export interface Hitokoto {
  text: string;
  /** 出处（作品名） */
  from: string;
  /** 作者 */
  fromWho: string;
  uuid: string;
  /** 缓存日期 YYYY-MM-DD */
  date: string;
}

/**
 * 每日一言在界面上的显示位置。
 * 取值必须与 src/hitokoto.js 的 POSITIONS.key 严格一一对应（selfcheck 有跨文件守卫）。
 */
export type HitokotoPosition = "sidebar" | "bottomRight" | "topbar";

/** 有效配置（已按「全局 → 账户覆盖」合并后的结果） */
export interface AppConfig {
  /** 仅账户级配置才有：true 表示完全跟随全局 */
  useGlobal?: boolean;
  /** 内部迁移元数据（不展示）：lastSeenVersion 用于跨版本只覆盖一次加速配置 */
  meta?: { lastSeenVersion?: string };
  /** 下载引擎：默认 aria2-next，8 并发；node 仅作故障回退 */
  downloader?: {
    engine?: "aria2" | "node" | "auto";
    aria2Connections?: number;
  };
  tasks: {
    sign: boolean;
    /** App 每日签到（2026-11-29）：累积「使用必应 APP 签到 / 连续签到 7 天」升级活动，默认开启 */
    appCheckIn: boolean;
    read: boolean;
    /** 每日活动（dashboard dailySet），默认关闭 */
    daily: boolean;
    /** 积分活动（earn 页更多活动） */
    promos: boolean;
    /** 定期收取积分（自动点「领取」），默认关闭；节奏见 claimSchedule */
    claim: boolean;
    search: boolean;
    /**
     * 桌面应用专属任务（2026-10-31），默认关闭。
     * 这类活动必须由微软 Rewards 桌面应用内的**真实点击**完成才计分，
     * 用本软件自带浏览器会被服务端判为程序化访问（dmreload=1）而不给分。
     */
    desktopApp: boolean;
  };
  /**
   * 定期收取积分的节奏（2026-10-06）。
   *
   * 独立成段而不并进 tasks.claim：那个是 boolean 开关，改成对象会破坏存量配置。
   */
  claimSchedule: {
    /**
     * threshold = 遵循下方阈值执行（**默认**）：只按金额触发，不跑定时节奏；
     * interval  = 每隔 everyDays 天一次；daily = 每天到 dailyAt 一次。
     */
    mode: "threshold" | "interval" | "daily";
    /** interval 模式：每隔几天（1~30）。默认 7（与旧行为一致） */
    everyDays: number;
    /** daily 模式：每天几点（本地时区 HH:MM，如 "09:00"） */
    dailyAt: string;
    /**
     * 阈值补领（默认 300）：每天「首次运行」和「任务收工」各读一次「可领取」，
     * ≥ 此值就立刻领掉。设为 0 关闭这道补领。
     */
    threshold: number;
    /** 实验：改走 reportClaimAllPoints Server Action 领取（默认 false，失败回退页面点击） */
    serverAction: boolean;
  };
  /**
   * 桌面应用专属任务的触发方式（2026-11-19，仅桌面版生效）。
   *
   * 独立成段而不并进 tasks.desktopApp（那是 boolean 开关，改对象会破坏存量配置）。
   * notify =（默认）空闲达标发系统通知、点通知授权执行；
   * auto = 空闲达标自动执行；manual = 仅限手动（账户详情「执行桌面任务」按钮，每天 1 次）。
   * 三种模式执行完都会结束 Rewards 进程。
   */
  desktopTask: {
    /** notify（默认）= 空闲发通知、点通知授权跑；auto = 空闲自动跑；manual = 仅限手动 */
    mode: "notify" | "auto" | "manual";
    /** 键鼠空闲多少分钟后触发（1~480，即 1 分钟~8 小时），默认 5；manual 模式不看此项 */
    idleMinutes: number;
    /**
     * 「1小时内多次未响应弹窗自动运行」（2026-11-22，默认关闭，仅 notify 模式有意义）。
     * 关 = 触发限流后只停止弹窗；开 = 触发限流时改为自动执行一次（仍不弹窗）。
     */
    missAutoRun: boolean;
    /**
     * 自动运行时间段（2026-12-14，默认关 = 不限制）。开启后段外不启动闲置检测 /
     * 通知 / 自动执行；手动执行按钮不受限。start 晚于 end 表示跨午夜。
     */
    activeWindow: {
      enabled: boolean;
      /** 开始时刻（HH:MM），含 */
      start: string;
      /** 结束时刻（HH:MM），不含 */
      end: string;
    };
  };
  region: {
    lock: boolean;
    /** 出口 IP / 归属地查询服务 */
    ipProvider: IpProvider;
  };
  search: {
    span: number;
    api: SearchApi;
  };
  /**
   * 单次执行数量上限（把当天任务摊到多轮里做）
   *
   * read / promos 为 0 表示不限制（一次做完）。
   * random 打开后在设定值上随机 ±2–4：不会一次做完、也不会变成 0 个，
   * 命中保护条件时放弃随机并保持设定值。
   */
  limits: {
    random: boolean;
    /** 阅读文章每次最多几篇，0 = 不限制（默认 6） */
    read: number;
    /** 积分活动每次最多几个，0 = 不限制（默认 0） */
    promos: number;
    /** 搜索每次每轮的次数，0 = 沿用内置随机节奏（4–7，一次性完成模式 6–9）；默认 6 */
    search: number;
    /** 允许阅读计划超过剩余篇数；活动仍只能执行实际存在的条目 */
    allowExceed: boolean;
  };
  schedule: {
    enable: boolean;
    mode: ScheduleMode;
    intervalMinutes: number;
    stopWhenDone: boolean;
    maxRounds: number;
    time: string;
    /** 自动运行每天最早开始时间（HH:mm），默认 09:00 */
    startTime: string;
    windows: ScheduleWindow[];
    /** 定时触发后先随机延迟再开始（规避固定时刻特征） */
    randomDelay: boolean;
    /** 随机延迟下限（秒） */
    randomDelayMin: number;
    /** 随机延迟上限（秒） */
    randomDelayMax: number;
  };
  notice: {
    wework: string;
    /** 企业微信通道总开关（默认开）；关掉 = 保留配置但不再推送 */
    weworkEnabled: boolean;
    dingding: string;
    /** 钉钉通道总开关（默认开）；关掉 = 保留配置但不再推送 */
    dingdingEnabled: boolean;
    dingdingKeyword: string;
    /** 钉钉加签密钥（SEC 开头）；与关键词可同时开，留空则不加签 */
    dingdingSecret: string;
    /** 钉钉要 @ 的手机号（逗号/顿号/空格分隔，最多 20 个）；留空不@ 人 */
    dingdingAtMobiles: string;
    feishu: string;
    /** 飞书通道总开关（默认开）；关掉 = 保留配置但不再推送 */
    feishuEnabled: boolean;
    pushme: string;
    /** PushMe 通道总开关（默认开）；关掉 = 保留配置但不再推送 */
    pushmeEnabled: boolean;
    bark: string;
    /** Bark 通道总开关（默认开）；关掉 = 保留配置但不再推送 */
    barkEnabled: boolean;
    /**
     * 企业微信是否用 markdown 排版，**默认关闭**；开启则走 markdown 消息体。
     *
     * 需要关的场景：企微群消息能被转发到**微信客户端**，微信不支持 markdown，
     * 收到的是「**标题**」「`字段`」这类带标记的裸文本。
     * ⚠️ 只作用于企业微信 —— 钉钉/飞书客户端都支持 markdown，不受此开关影响。
     */
    weworkMarkdown: boolean;
    /**
     * 推送中是否附加每日一言，默认开启。
     * 界面显示开关已迁去个性化菜单（appearance.hitokoto / hitokotoPosition /
     * hitokotoTypes），与推送侧独立：
     *   - 关界面 + 开推送 → 推送依旧带一言
     *   - 开界面 + 关推送 → 界面仍显示一言，推送不带
     *   - 都关 → 两处都无一言
     */
    hitokotoInPush: boolean;
  };
  logging: {
    /** 历史日志保留天数，默认 7，范围 1–365 */
    retentionDays: number;
  };
  goals: {
    enable: boolean;
    items: GoalItem[];
  };
  /**
   * 网络出口（2026-12-15）：任务流量是否绕过系统代理。
   * auto/direct/proxy 三态；tunAware 只识别 TUN 与 fake-ip 并启用 IPv4 优先。
   * ⚠️ 四处对齐：config.js / global-config.js / 本文件 / api/mock.ts。
   */
  network: {
    /** auto=跟随系统 | direct=绕过代理执行任务 | proxy=只用指定代理 */
    proxyMode: "auto" | "direct" | "proxy";
    /** proxy 模式的代理地址，空串表示未配置 */
    proxyUrl: string;
    /** TUN 模式适配（识别 fake-ip + IPv4 优先），不改变系统路由 */
    tunAware: boolean;
  };
  /** 浏览器（登录授权 / 领取奖品要走真实页面） */
  browser: {
    /** 登录后拦截图片与媒体资源（自动放行登录/验证码页），默认关闭 */
    blockMedia?: boolean;
    /**
     * 环境拟真浏览器（可选增强，需在设置页单独下载约 181MB）。
     * 未启用或未安装时自动回落普通 Chromium。
     */
    fingerprint: {
      enable: boolean;
      /** 取消普通浏览器兜底（默认 false）。
       *  true 时不再回落普通 Chromium：指纹浏览器不可用就让本轮任务报错停下。
       *  前提是 enable=true；Docker 版不生效（容器里只有镜像内置的指纹浏览器）。 */
      noFallback: boolean;
      /** 环境拟真内核：chromix = Chromix 157（默认）；fp150 = adryfish
       *  fingerprint-chromium 150（备用，当前不可选 —— 有 canvas 读像素崩溃缺陷，
       *  上游 issue #94 暂无补丁）。保留是为了等上游修好后直接放开选择。 */
      engine: string;
      /** 只保留单个内核（默认 true）：开启时切换内核会自动卸载上一个，
       *  避免两个内核各占 ~500MB 常驻磁盘。关掉才能两个同时留着、随时切换。 */
      singleEngineOnly: boolean;
      /** 拟真种子（32 位整数）；0 = 按账户 ID 自动派生，保证同账号长期稳定 */
      seed: number;
      /** UA / Client Hints 声明的品牌 */
      brand: string;
      /** CPU 核数；0 = 由拟真种子生成 */
      hardwareConcurrency: number;
      /** 声明给网站的操作系统：windows | macos | linux（默认 windows）。
       *  为什么不跟 process.platform：Docker 容器里真实平台恒为 Linux，
       *  照实声明会让登录设备显示为 Linux，既不像是「有图形界面的正常桌面
       *  浏览器」，也与 HTTP 层声明的 Windows UA 自相矛盾。 */
      platform: string;
      /** 下载镜像源：auto=按顺序尝试全部，也可指定单个节点或 direct 直连 GitHub */
      mirror: string;
    };
  };
  /** 拟人化节流与隐性风控保护（默认关闭节流，隐性风控暂停默认开启） */
  humanize?: {
    enabled: boolean;
    skipWhenCompletedToday: boolean;
    weekdayRatio: boolean;
    pauseOnImplicitRisk: boolean;
    quietHours: QuietHourRule[];
  };
  /** 异常登录现场诊断包（脱敏保存 HTML + 截图，默认关闭） */
  diagnostics?: {
    errorCapture: boolean;
  };
  /** 新版 Rewards 活动增强（默认仅只读盘点；开启 autoExecute 后仍受 6 道安全闸门约束） */
  activities?: {
    autoExecute: boolean;
    ensureStreakProtection: boolean;
    activateSearchPerk: boolean;
    claimBonusPoints: boolean;
    visualSearch: boolean;
  };
  /** 软件本体更新（0.14.5 起） */
  update: {
    /** 后台静默下载新版本安装包，默认关闭 */
    silentDownload: boolean;
    /** 当天是否已弹过更新提示（YYYY-MM-DD），点叉后当天不再弹 */
    lastPromptDate: string;
    /** 已静默下载完成、等待安装的版本号（空 = 无待装包） */
    readyVersion: string;
    /** 待装安装包的落盘路径（空 = 无） */
    readyFile: string;
    /** 待装包下载时的字节数（安装前复核） */
    readyBytes: number;
    /** 待装包的 sha256（安装前复核；GitHub 不提供官方 digest，这是留存基准） */
    readySha256: string;
    /** 用户点叉忽略的版本号，避免同一版本反复弹 */
    dismissedVersion: string;
  };
  /** 安全中心：敏感操作的审批档位（2026-10-11） */
  security: {
    /**
     * ask 询问审批 · auto 自动通过（必记审计）· full 完全访问（不记敏感操作审计）。
     * ⚠️ 不覆盖路径边界：越界路径在任何档位下都会被拒。
     */
    approvalMode: "ask" | "auto" | "full";
    /** 允许弱密码（不推荐，默认 false）：开启后密码规则放宽为「≥6 位且含字母与数字」，
     *  不再要求大小写/特殊字符/强度第 3 段；开启时必须弹窗告知安全性降低。 */
    allowWeakPassword: boolean;
    /** 下次启动时要求输入密码（默认 false）：开启后跳过系统钥匙串免密解锁。 */
    requirePasswordOnStart: boolean;
    /** 用 Windows Hello（PIN / 指纹）代替输入软件密码解锁（仅 Windows）。
     *  它只是「授权门」—— 验证通过后再从系统钥匙串取真密钥。 */
    unlockWithWindowsHello: boolean;
  };

  /** 跨客户端汇总：多台客户端推同一个群时，一眼看出谁没完成 */
  cluster: {
    /**
     * 本机角色。
     * off = 不参与；hub = 汇总机（收上报 + 定时发群）；client = 客户端（定时上报）。
     */
    role: "off" | "hub" | "client";
    /**
     * 汇总机上报地址（客户端填）。带协议，可含端口与路径。
     * 网络怎么打通交给用户：ZeroTier/Tailscale 虚拟 IP、Cloudflare Tunnel 域名、公网地址都行。
     */
    reportUrl: string;
    /** 共享密钥。汇总机用它校验来源；留空则汇总机拒收（防公网裸奔） */
    reportToken: string;
    /** 客户端上报间隔（分钟） */
    pushIntervalMin: number;
    /** 汇总机内置监听端口（Electron 版用；Docker 版复用主服务端口） */
    listenPort: number;
    /** 应做账号清单（逗号/换行分隔）。留空则「未完成」段为空 */
    expectedAccounts: string;
    /** 汇总报告间隔（分钟）。0 = 不定时推送，只手动触发 */
    reportIntervalMin: number;
    /** 报告发送方式：notice = 复用推送通知里已配的 webhook；app = 企业内部应用机器人 */
    reportVia: "notice" | "app";
    /** 企业内部应用 Client ID（reportVia=app 时必填，同时作 robotCode） */
    appKey: string;
    /** 企业内部应用 Client Secret */
    appSecret: string;
    /** 群 ID（openConversationId），不是群名 */
    openConversationId: string;
  };
}

/** 补丁写入用的深层可选类型 */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

// ============ 跨客户端汇总（cluster） ============

/** 本机身份：clientId = 主机名派生的十六进制串，跨机唯一且稳定 */
export interface ClusterIdentity {
  clientId: string;
  host: string;
  createdAt?: string;
}

/** 报告统计（生成报告后的摘要，用于界面回显） */
export interface ClusterReportStats {
  /** 账号总行数（展开到账号级后去重过） */
  total: number;
  /** 已完成账号数 */
  done: number;
  /** 未完成账号数（含从未上报 + 在线没做满） */
  missing: number;
  /** 处于在线窗口内的账号行数 */
  online: number;
  /** 参与的客户端台数 */
  clients: number;
}

/** 一台客户端上报上来的单个账号摘要（⚠️ 不含 cookie/token 等敏感字段） */
export interface ClusterAccountRow {
  account: string;
  points: number;
  balance?: number;
  pc: { progress: number; max: number };
  m: { progress: number; max: number };
  done: boolean;
  loggedIn?: boolean;
  date?: string;
}

/** 集群运行期状态（界面上的「跨客户端汇总」面板据此回显） */
export interface ClusterRuntimeState {
  started: boolean;
  role: "off" | "hub" | "client";
  /** 最后一次生成报告的时间（ISO 串），未生成过为空 */
  lastReportAt: string;
  lastReportOk: boolean;
  lastReportError: string;
  /** 最后一次上报到汇总机的时间（ISO 串），客户端专用 */
  lastPushAt: string;
  lastPushOk: boolean;
  lastPushError: string;
  reportCount: number;
  pushCount: number;
  /** 各机上报快照（含本机），仪表盘据此显示在线/完成情况 */
  view?: {
    me?: ClusterIdentity & { host?: string };
    clients?: Array<{
      clientId: string;
      host: string;
      at: string;
      online: boolean;
      isMe?: boolean;
      payload?: { accounts?: ClusterAccountRow[] };
    }>;
  };
}

// ============ 账户 ============

export interface SchedInfo {
  dayDone: boolean;
  rounds: number;
  /** 尚未完成的任务名 */
  pending: string[];
  mode: ScheduleMode;
  enable: boolean;
  intervalMinutes: number;
  /** 下次预计运行时间，如 "08-31 14:20"，无则空串 */
  nextRunText: string;
}

export interface AccountState {
  loggedIn: boolean;
  hasRefreshToken: boolean;
  todayPoints: number;
  lastBalance: number;
  lastResult: string;
  /** YYYYMMDD 数字，0 表示从未运行 */
  lastRunDate: number;
  signDone: boolean;
  readDone: boolean;
  /** 是否开启「每日活动」任务（关闭时详情页不显示该卡片） */
  dailyEnabled?: boolean;
  dailyDone?: boolean;
  dailyPoint?: number;
  promosDone: boolean;
  searchDone: boolean;
  signPoint?: number;
  readPoint?: number;
  promosPoint?: number;
  searchPoint?: number;
  /** 形如 "12/15 · M:3/10" */
  searchProgress: string;
  /** 形如 "7/10 篇" */
  readProgress: string;
  readArticlesDone: number;
  readArticlesTotal: number;
  restrictedTimes: number;
  cookiesCount: number;
  sched: SchedInfo;
  /** 单个账户数据损坏时的提示 */
  broken?: string;
}

export interface Account {
  id: string;
  name: string;
  createdAt: number;
  enabled: boolean;
  config: AppConfig;
  useGlobal: boolean;
  state: AccountState;
}

/** accounts:create 返回的纯元数据 */
export interface AccountMeta {
  id: string;
  name: string;
  createdAt: number;
  enabled: boolean;
  error?: string;
}

// ============ 仪表盘 ============

export interface OverviewStats {
  total: number;
  enabled: number;
  loggedIn: number;
  todayPoints: number;
  balance: number;
  dayDone: number;
  pendingAccounts: number;
}

export interface Overview {
  accounts: Account[];
  stats: OverviewStats;
}

// ============ 外观 ============

export type AppearancePreset = "normal" | "opaque";

export type ThemeMode = "dark" | "light" | "system";

/**
 * 主界面壁纸主分类（一级）：
 *   - none：关闭
 *   - bing：必应每日一图
 *   - upx8 / qy98 / unsplash：第三方壁纸源，被选中时展示壁纸类别（二级分类 bgCategory）
 *   - url / file：图片直链/API 或本地图片
 * UAPI 的随机壁纸来源已移除（只保留其必应每日壁纸）；
 * flow 不属于主界面壁纸（那是登录页/向导的 authBg），故不在本联合内。
 */
export type BgType = "none" | "bing" | "upx8" | "qy98" | "unsplash" | "pexels" | "url" | "file";

/**
 * 登录页 / 初始化向导的背景（独立于主界面的 bgType）：
 *   - flow：内置 Canvas 流场粒子动画（默认，无网络请求）
 *   - bing：必应每日一图
 * 主界面软件里不渲染流场——这是用户明确要求的分工。
 */
export type AuthBgType = "flow" | "bing";

/** upx8 壁纸 API 的二级分类（category 参数，random = 不限分类随机） */
export type Upx8Category =
  | "random"
  | "nature"
  | "anime"
  | "game"
  | "animal"
  | "city"
  | "abstract"
  | "space"
  | "car"
  | "girl"
  | "sport";

/** 98qy 壁纸的二级分类（lx 参数） */
export type Qy98Category = "suiji" | "fengjing" | "dongman" | "meizi";

/** Unsplash 的二级分类（映射为官方 API 的 query 关键词，random = 不限主题） */
export type UnsplashCategory =
  | "random"
  | "nature"
  | "animals"
  | "architecture"
  | "travel"
  | "city"
  | "ocean"
  | "space"
  | "food"
  | "flowers";

/** Pexels 的二级分类（映射为官方 API 的 query 关键词，random = 走 /curated 精选流） */
export type PexelsCategory =
  | "random"
  | "nature"
  | "animals"
  | "architecture"
  | "travel"
  | "city"
  | "ocean"
  | "space"
  | "food"
  | "flowers"
  | "abstract";

/** 壁纸二级分类（仅 upx8/qy98/unsplash/pexels 主分类生效），与后端 wallpapers.SOURCES 对齐 */
export type BgCategory = Upx8Category | Qy98Category | UnsplashCategory | PexelsCategory;

export interface Appearance {
  preset: AppearancePreset;
  mode: ThemeMode;
  /** 0.20 – 1.00 */
  opacity: number;
  accent: string;
  glow: boolean;
  bgType: BgType;
  /** 登录页 / 向导背景（与主界面 bgType 相互独立） */
  authBg: AuthBgType;
  bgUrl: string;
  bgFile: string;
  bgCategory: BgCategory;
  bgUnsplashKey: string;
  bgPexelsKey: string;
  /** 轮换间隔秒数，0 = 不轮换 */
  bgRotate: number;
  /** 高级：cron 表达式轮换（分 时 日 月 周，本地时区）。空串 = 不启用；非空时优先于 bgRotate */
  bgRotateCron: string;
  /** 背景模糊 0–40 */
  bgBlur: number;
  /** 背景暗化 0–0.85 */
  bgDim: number;
  /** 液态玻璃表面开关 */
  glass: boolean;
  /** 鼠标指针光晕开关（需配合 glass 才有视觉意义） */
  pointerHalo: boolean;
  /** 跟随壁纸亮度自动反色（亮壁纸→浅色主题，暗壁纸→深色主题） */
  autoTheme: boolean;
  /** Bing 每日图解析缓存 */
  bgResolved: { date: string; url: string } | null;
  /**
   * 界面上是否显示每日一言。与推送开关（notice.hitokotoInPush）拆开：
   *   - 整个开关在「个性化」菜单里管
   *   - 推送时是否带一言在「任务全局设置 → 推送通知」里管
   */
  hitokoto: boolean;
  /** 一言显示位置：sidebar / bottomRight / topbar。值定义见 HitokotoPosition。 */
  hitokotoPosition: HitokotoPosition;
  /** 一言句子类型（接口 c 参数）。字母数组，空数组 = 不限类型。 */
  hitokotoTypes: string[];
}

// ============ 其他 IPC 返回 ============

export interface ChromiumStatus {
  ready: boolean;
  executable: string | null;
}

/** 环境拟真浏览器状态（可选增强，见 src/fingerprint-browser.js） */
export interface FingerprintStatus {
  /** 当前平台是否提供环境拟真浏览器（macOS 暂不支持） */
  supported: boolean;
  platform: string;
  /** 是否已安装且可执行文件可定位 */
  ready: boolean;
  executable: string | null;
  /** 已安装版本，未安装为 null */
  version: string | null;
  /** 本项目钉死的版本（当前所选内核的） */
  pinned: string;
  installDir: string;
  /** 可选内核清单（2026-10-06 多内核）。
   *  unavailable 的条目**要展示出来但禁用**，不能隐藏 —— 隐藏会让用户以为
   *  「没这个内核」，看不到「等它修好就能用」这条路径。
   *  unavailableReason 必须原样展示（那是实测结论，不要前端自己编措辞）。 */
  engines?: {
    key: string;
    label: string;
    version: string;
    available: boolean;
    unavailableReason: string;
    notes: string;
    /** 该内核是否已装（装了两边都在时用来区分） */
    installed: boolean;
    /** 是否默认内核 */
    default: boolean;
  }[];
  /** 是否由**镜像内置预装**（Docker 版：/opt/fingerprint-chromium）。
   *  为 true 时界面隐藏「下载/重新下载/删除」——那些动作在容器里要么无意义
   *  （已在镜像层），要么会造成一次多余的大体积运行时下载。 */
  preinstalled?: boolean;
  downloadUrl: string | null;
  /** 可选下载镜像源（供界面渲染下拉，由主进程下发，避免前后端各写一份）；
   *  label 已带实测延迟后缀，latencyMs 供需要单独渲染延迟的界面用 */
  mirrors?: { value: string; label: string; latencyMs?: number | null }[];
  /** 主进程当前是否正在下载（首次运行会后台自动下）。
   *  界面据此把按钮切成「取消下载」并持续显示进度条 —— 否则用户点「立即下载」
   *  会被主进程以「正在下载，请稍候」拒绝，表现为进度条闪一下就消失。 */
  downloading?: boolean;
  /** 0.14：后台 staging 信息 —— 新版本下载到临时目录后等待闲时切换。
   *  ready=false：还没下载完 / 下载失败；ready=true：可以尝试切换了；
   *  committed=true：已是钉死版本（staging 是上次清扫的产物，不用切）。 */
  staged?: { version: string | null; ready: boolean; committed: boolean };
  /** 0.14：当前活跃指纹浏览器上下文数；UI 用来告诉用户"还有几个旧内核在跑" */
  fpContextCount?: number;
}

/** 「检查更新」的查询结果（只查不下载，0.9.4.18 起与安装动作分离） */
export interface CheckFingerprintUpdateResult {
  ok: boolean;
  /** 上游最新 tag；查询失败为 null */
  latest: string | null;
  /** 已安装版本；未安装为 null */
  installed: string | null;
  /** 本项目钉死的版本 */
  pinned: string;
  /** 上游有比钉死版本更新的 tag（仅提示，不自动跟） */
  updateAvailable: boolean;
  /** 已安装版本与钉死版本不一致（含未安装），点「重新安装」可对齐 */
  reinstallAvailable: boolean;
  error?: string;
}

/** 应用本身的更新检查结果（查询 GitHub Releases 最新正式版，只查不下载） */
export interface CheckAppUpdateResult {
  ok: boolean;
  /** 有比当前版本更新的正式版可用 */
  updateAvailable: boolean;
  /** 当前运行版本 */
  currentVersion: string;
  /** 上游最新正式版 tag（不含 v 前缀，如 "0.11.0"） */
  latestVersion: string;
  /** Release 资产直链（走 gh-proxy 加速的原始 GitHub URL，实际下载在浏览器里由用户完成） */
  downloadUrl: string;
  /** 资产文件名，如 MS-Rewards-Auto-Setup-0.11.0.exe */
  assetName: string;
  /** Release 页面地址（立即更新按钮默认打开这里） */
  pageUrl: string;
  /** Release 正文（Markdown 原文，界面自行按纯文本渲染） */
  releaseNotes: string;
  /** ISO 时间戳 */
  publishedAt: string;
  error?: string;
}

/**
 * 主进程推给界面的更新提示（打开 GUI 时按规则触发）。
 * mode=ready：静默下载已下完，可直接安装；mode=available：只是告知有新版本。
 */
export interface UpdatePromptPayload {
  mode: "ready" | "available";
  /** 相关版本号 */
  version: string;
  /** mode=ready 时是安装包路径 */
  file?: string;
  /** mode=available 时是新版本更新日志正文 */
  notes?: string;
}

/** 指定版本的更新日志（设置页「当前版本更新日志」按钮） */
export interface ReleaseNotesResult {
  ok: boolean;
  /** 请求的版本号（不含 v 前缀） */
  version: string;
  /** Release 正文（Markdown 原文） */
  notes: string;
  /** 该版本的 Release 页面地址 */
  pageUrl: string;
  error?: string;
}

/** 应用更新安装包的内置下载进度（主进程 update-download-progress 推送） */
export interface UpdateDownloadProgress {
  /** 已下载字节 */
  loaded?: number;
  /** 总字节（取不到 Content-Length 时为 0） */
  total?: number;
  /** 进度百分比 0–100 */
  pct?: number;
  /** 平均下载速度（字节/秒） */
  speed?: number;
}

/** 应用更新安装包的内置下载结果（app:downloadUpdate 返回） */
export interface UpdateDownloadResult {
  ok: boolean;
  /** 下载完成的本地路径 */
  path?: string;
  /** 文件字节数 */
  bytes?: number;
  /** 用户主动取消 */
  canceled?: boolean;
  /** 已有下载在跑，本次调用未启动新下载；UI 应接管进度而非报失败 */
  inProgress?: boolean;
  /** 已有下载的当前进度（与 inProgress 一起返回） */
  progress?: UpdateDownloadProgress | null;
  error?: string;
}

/** 主进程保存的更新下载快照：弹窗关闭/重开后可恢复同一会话 */
export interface UpdateDownloadState {
  active: boolean;
  progress: UpdateDownloadProgress | null;
  result: UpdateDownloadResult | null;
  error: string | null;
}

export interface InstallFingerprintResult {
  ok: boolean;
  error?: string;
  version?: string;
  executable?: string;
  /** 解压方式：tar / powershell */
  method?: string;
  /** 已是目标版本、跳过下载 */
  skipped?: boolean;
  /** 用户主动取消下载 */
  canceled?: boolean;
}

export interface BgSrcResult {
  /** 当前背景图地址（远程随机图源为本地缓存的 file:// 路径，保证各处看到同一张） */
  src: string;
  /** 壁纸平均亮度 0–1；取不到时为 null（autoTheme 此时退回手动模式） */
  luma: number | null;
}

/** 壁纸下载进度推送（用于「正在切换壁纸，已下载 xx%」气泡） */
export interface BgProgress {
  /** 已下载字节 */
  loaded?: number;
  /** 总字节（取不到 Content-Length 时为 0） */
  total?: number;
  /** 进度百分比 0–100 */
  pct?: number;
  /** 下载结束（成功或失败）时为 true */
  done?: boolean;
}

export interface TestUrlResult {
  ok: boolean;
  status?: number;
  contentType?: string;
  finalUrl?: string;
  error?: string;
}

export interface DownloadResult {
  ok: boolean;
  path?: string;
  bytes?: number;
  error?: string;
  canceled?: boolean;
}

/** 保存文本文件（如恢复密钥 txt）的结果 */
export interface SaveTextResult {
  ok: boolean;
  path?: string;
  error?: string;
  /** 用户在保存对话框点了取消 */
  canceled?: boolean;
}

/**
 * 微软 Rewards 桌面应用的探测结果（只读，不启动应用）。
 *
 * 勾选「桌面应用专属任务」前先探一次：没装的话这个开关开了也跑不起来，
 * 应当拦下来并引导去 Microsoft Store 安装。
 */
export interface DesktopAppInfo {
  /** 是否安装了 Rewards 桌面应用（MSIX 包） */
  installed: boolean;
  /** 是否正在运行 */
  running: boolean;
  /** 调试端口（9333）是否已就绪 —— 只有本软件拉起的实例才有 */
  portReady: boolean;
  /** 探测本身失败时的原因（按「未安装」展示，但保留原文便于排查） */
  error?: string;
  /** 功能暂缓上线（2026-11-04）：true 时不要提示「未安装」，那是误导 —— 原因不是没装 */
  delayed?: boolean;
  /** 暂缓上线的说明文案 */
  note?: string;
}

/** 功能发布闸门（主进程是真源，渲染层只读） */
export interface FeatureGates {
  desktopApp: { allowed: boolean; note: string };
}

export interface AppearanceSetResult {
  ok: boolean;
  appearance: Appearance;
  restartNeeded: boolean;
}

/** 点击 × 关闭主窗口的行为 */
export type CloseAction = "ask" | "tray" | "exit";

/** 启动与托盘设置（对应主进程 launch.json） */
export interface LaunchConfig {
  /** 开机自动启动：注册到系统登录项 */
  autoLaunch: boolean;
  /** 开机自启后驻留托盘：启动后不弹主窗口，后台静默运行 */
  launchToTray: boolean;
  /** 开机启动延迟（秒），仅 autoLaunch 时生效；默认 10 */
  launchDelay: number;
  /** 关闭主窗口的行为：ask=每次询问 / tray=退出到托盘 / exit=完全退出 */
  closeAction: CloseAction;
  /** 阻止计算机休眠（powerSaveBlocker / prevent-app-suspension） */
  preventSleep: boolean;
  /** 仅在插电时阻止休眠；有电池的设备才显示该选项，用电池时自动放开 */
  preventSleepOnlyOnAc: boolean;
}

/** 首次启动向导状态（对应主进程 setup.json） */
export interface SetupState {
  /** 向导是否已完成；true 后不再弹出 */
  done: boolean;
  /** 界面语言。当前只有 zh-CN 可用，其余语种尚未开发 */
  lang: string;
  /** 是否已勾选「已阅读并同意」协议 */
  agreed: boolean;
  /** 初始是否启用液态玻璃效果 */
  liquidGlass: boolean;
  /** 初始是否开机自启 */
  autoLaunch: boolean;
  /** 开机自启时是否隐藏到托盘 */
  launchToTray: boolean;
  /** 初始是否阻止计算机休眠（由主进程同步到 launch.json） */
  preventSleep: boolean;
  /** 初始是否「仅在插电时生效」 */
  preventSleepOnlyOnAc: boolean;
}

/**
 * 保险库状态（账户登录态的加密存储）
 *
 * 未配置时登录态按旧版明文存储；一旦配置，Cookie 与 token 只以密文落盘，
 * 且未解锁前一律无法读取、也无法覆写。
 */
export interface VaultStatus {
  /** 是否已配置保险库 */
  configured: boolean;
  /** 当前是否已解锁（未解锁则所有需要登录态的操作被挡住） */
  unlocked: boolean;
  /** 系统钥匙串是否可用：不可用时每次启动都要手动输密码 */
  keychain: boolean;
  /** 密码提示（明文保存，仅帮助用户回忆，不参与加密） */
  hint: string;
  /** 本次是否由环境变量解锁（无桌面/Docker 场景） */
  byEnv: boolean;
}

/** 保险库操作返回值 */
export interface VaultResult {
  ok: boolean;
  error?: string;
  /** 建库或取回时下发的恢复密钥（忘记密码时的唯一退路） */
  recoveryKey?: string;
}

/** 「清空账号数据」的执行结果（返回实际清掉了多少东西，便于界面反馈） */
export interface WipeResult {
  ok: boolean;
  error?: string;
  /** 被清空的账户数量 */
  accounts: number;
  /** 被清空的历史日志份数（按账号目录计） */
  logs: number;
  /** 保险库是否已随之移除（密码与密钥都丢失时它已无法解开） */
  vault: boolean;
  /** 是否清掉了壁纸 API 密钥（个性化设置里的第三方凭据） */
  wallpaperKey: boolean;
  /** 向导状态是否被重置（账号与保险库都没了，下次启动重新进入首次启动向导） */
  wizardReset: boolean;
}

/** 运行类操作的统一返回 */
export interface RunResult {
  ok: boolean;
  error?: string;
  aborted?: boolean;
  result?: RunTaskResult;
  results?: RunTaskResult[];
  loggedIn?: boolean;
  /** login/sync 的结果说明文案（主进程 account:login / account:sync 返回） */
  message?: string;
}

export interface InstallBrowserResult {
  ok: boolean;
  method?: string;
  error?: string;
  canceled?: boolean;
}

/** Chromium 自动安装进度（主进程 ensureDeps.onProgress 通过 ipc "install-progress" 推送） */
export interface InstallProgress {
  /** 进度阶段：playwright/镜像、playwright/官方、choco 等 */
  stage?: string;
  /** 阶段说明文本（与日志同步） */
  message?: string;
  /** 0-100，已 clamp；没有 total 时只是计数 */
  pct?: number;
  /** 字节/秒 */
  speed?: number;
  /** 剩余秒数 */
  eta?: number;
  /** 已写入字节 */
  loaded?: number;
  /** 总字节（HEAD 探测到时才有） */
  total?: number;
  /** 当前下载文件路径（调试用） */
  url?: string;
}

/** 推送测试返回（notify.testPush，字段不固定） */
export interface PushTestResult {
  ok?: boolean;
  error?: string;
  [k: string]: unknown;
}

/**
 * 单个账号的运行态（仪表盘徽标 / 详情页停止按钮用）。
 * running 正在工作（转圈）| waiting 排队等待 | warning 需要注意（橙感叹号）
 * | error 发生错误（红色）| idle 空闲（不显示任何标记）
 */
export type AccountRunStatusValue = "running" | "waiting" | "warning" | "error" | "idle";

export interface AccountRunStatus {
  status: AccountRunStatusValue;
  /** 状态说明（橙/红标记的提示文案） */
  reason?: string;
  /** 进入该状态的时间戳（毫秒） */
  at?: number;
}

/** id -> 运行态（app:getRunStatus 的返回） */
export type AccountRunStatusMap = Record<string, AccountRunStatus>;

/** 单账号日志条目（结构化，来自主进程 logger 缓冲 / account-log 推送） */
export interface AccountLogEntry {
  time: string;
  level: string;
  msg: string;
  /** 已拼好时间戳/级别/账号前缀的整行，可直接展示 */
  line: string;
  accountId: string | null;
  accountName: string | null;
}

/* ------------------------------------------------------------------ *
 * 日历 / 签到勋章（history.json）
 * ------------------------------------------------------------------ */

/**
 * 每日状态四档。
 * done    全部启用任务完成 —— 只有这一档计入「连续签到」
 * partial 完成一部分      idle 当天未运行      error 运行出错无进度
 */
export type DayStatus = "done" | "partial" | "idle" | "error";

/** 日历中的一格 */
export interface CalendarDay {
  /** 1-31 */
  day: number;
  /** YYYY-MM-DD */
  key: string;
  status: DayStatus;
  /** 已完成 / 启用的任务数 */
  done: number;
  total: number;
  /** 当日积分 */
  points: number;
  /** 是否有真实记录（false 表示这天从没跑过，颜色按 idle 画但提示不同） */
  hasRecord: boolean;
  /** 是否周末（周六/周日）→ 蓝数字 */
  weekend?: boolean;
  /** 农历日名（如「十五」；初一是该农历月起点，显示月份名如「八月」） */
  lunar?: string;
  /** 传统节日短名（如「中秋」「七夕」，单日） */
  festival?: string;
  /** 法定节假日短名（如「中秋」「国庆」，来自网络，含多日假期与调休） */
  holidayName?: string;
  /** 法定放假日（蓝「休」角标） */
  rest?: boolean;
  /** 调休上班日（橙「班」角标） */
  workday?: boolean;
  /** 单元格小字的最终显示（法定休节名 > 传统节日 > 农历） */
  label?: string;
}

/** 一个月的数据 */
export interface CalendarMonth {
  year: number;
  month: number;
  days: CalendarDay[];
  /** 整月每一天都完成 */
  perfect: boolean;
  doneDays: number;
}

/** 勋章获得记录：累计次数 + 最近获得日期 */
export interface BadgeRecord {
  count: number;
  last: string;
  /** 仅月全勤勋章使用：YYYY-MM，用于同月去重 */
  month?: string;
}

/** 历史汇总统计 */
export interface HistoryStats {
  /** 首次记录的日期 */
  first: string;
  trackedDays: number;
  doneDays: number;
  partialDays: number;
  errorDays: number;
  totalPoints: number;
  /** 当前连续签到天数 */
  streak: number;
  /** 历史最长连续 */
  bestStreak: number;
  /** 获得过的勋章种类数 */
  badgeCount: number;
  /** 获得勋章总次数 */
  badgeTotal: number;
}

/** getHistory 的完整返回 */
export interface HistorySnapshot {
  month: CalendarMonth;
  streak: number;
  badges: Record<string, BadgeRecord>;
  stats: HistoryStats | null;
  /** 有记录的年份（新在前），用于快速跳转 */
  years: number[];
  /** 今天 YYYY-MM-DD */
  today: string;
}

/* ---------------- 报告问题：日志导出（2026-11-06） ---------------- */

/** 导出时间段预设。custom 时用 from/to 指定起止日期（YYYY-MM-DD） */
export type LogRangePreset = "today" | "24h" | "48h" | "72h" | "week" | "month" | "all" | "custom";

export interface LogExportOptions {
  preset: LogRangePreset;
  /** custom 专用：起止日期 YYYY-MM-DD（含两端） */
  from?: string;
  to?: string;
  /** 脱敏：隐藏账号 ID 与推送地址里的密钥。默认 false（用户指定） */
  redact: boolean;
}

export interface LogExportResult {
  ok: boolean;
  /** 取消保存对话框时为 true（不是错误，不要弹失败提示） */
  canceled?: boolean;
  /** 桌面版：实际保存路径；Web 版：下载用的文件名 */
  path?: string;
  bytes?: number;
  sha256?: string;
  /** 打进包里的文件清单 */
  files?: string[];
  lines?: number;
  error?: string;
  /** Web/Docker 版没有原生保存对话框，返回 base64 让浏览器下载 */
  base64?: string;
  fileName?: string;
}

/** 手动「立即检查并领取待领取积分」结果 */
export interface ClaimNowResult {
  ok: boolean;
  /** 领取到的积分；0 表示没有可领取或未成功 */
  gained: number;
  /** 给用户看的一句话结论 */
  message: string;
  error?: string;
}

/** 手动「执行桌面任务」结果（仅限手动模式，每账号每天 1 次） */
export interface DesktopManualResult {
  ok: boolean;
  /** 是否真驱动了 Rewards 应用（false = 被跳过：额度用过/冷却中/未安装/未登录…） */
  ran: boolean;
  /** 给用户看的一句话结论（formatDesktopLine 文案） */
  message: string;
  /** true = 今日额度已用过，本次未执行 */
  todayUsed?: boolean;
  error?: string;
}
