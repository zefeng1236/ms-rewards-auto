import type {
  Account,
  AccountLogEntry,
  AccountMeta,
  AccountRunStatusMap,
  AppConfig,
  Appearance,
  AppearanceSetResult,
  BgSrcResult,
  BgProgress,
  CheckAppUpdateResult,
  CheckFingerprintUpdateResult,
  ChromiumStatus,
  CloseAction,
  ClusterIdentity,
  ClusterReportStats,
  ClusterRuntimeState,
  DeepPartial,
  ClaimNowResult,
  DesktopManualResult,
  LogExportOptions,
  LogExportResult,
  DesktopAppInfo,
  FeatureGates,
  DownloadResult,
  FingerprintStatus,
  HistorySnapshot,
  Hitokoto,
  InstallBrowserResult,
  InstallFingerprintResult,
  InstallProgress,
  LaunchConfig,
  Overview,
  PushTestResult,
  RunAllOptions,
  RunResult,
  SaveTextResult,
  SetupState,
  TestUrlResult,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  UpdateDownloadState,
  VaultResult,
  VaultStatus,
  WipeResult,
} from "./index";

/** 安全审计条目（2026-10-11 安全中心第二层） */
export interface SecurityAuditEntry {
  /** ISO 时间戳 */
  time: string;
  /**
   * 事件类型：
   * `path.denied` 越界被拒 · `file.delete` 删除文件 · `proc.spawn` 启动子进程
   * `nav.blocked` 拦截导航 · `install.denied` 安装包路径被拒
   */
  type: string;
  /** 结构化详情，随 type 而变（路径相对 storage 根、命令与参数、拒绝原因等） */
  detail: Record<string, unknown>;
}

/** 安全策略档位（2026-10-11 安全中心第三层） */
export type SecurityApprovalMode = "ask" | "auto" | "full";

export interface SecurityPolicy {
  mode: SecurityApprovalMode;
}

/**
 * src/electron-preload.js 通过 contextBridge 暴露的接口。
 * 这里的签名必须与 preload 严格一一对应，改动 preload 时同步更新本文件。
 */
export interface ElectronApi {
  // ---- 账户 ----
  listAccounts(): Promise<Account[]>;
  createAccount(name: string): Promise<AccountMeta>;
  removeAccount(id: string): Promise<boolean>;
  /** 保留账户元信息，只清空该账户的配置、状态、Cookie/令牌与历史日志 */
  clearAccountData(id: string): Promise<{ ok: boolean; error?: string }>;
  renameAccount(id: string, name: string): Promise<unknown>;
  setAccountEnabled(id: string, enabled: boolean): Promise<unknown>;

  // ---- 账户配置 ----
  getConfig(id: string): Promise<AppConfig>;
  setConfig(id: string, patch: DeepPartial<AppConfig>): Promise<AppConfig>;
  /** 账户的独立覆盖值（未覆盖的字段回落全局） */
  getOverrides(id: string): Promise<DeepPartial<AppConfig>>;
  setUseGlobal(id: string, v: boolean): Promise<unknown>;

  // ---- 全局配置 ----
  getGlobalConfig(): Promise<AppConfig>;
  setGlobalConfig(patch: DeepPartial<AppConfig>): Promise<AppConfig>;

  // ---- 仪表盘 ----
  overview(): Promise<Overview>;
  /** 某账户某月的日历 + 连续签到 + 勋章计数（year/month 缺省为当前月） */
  getHistory(id: string, year?: number, month?: number): Promise<HistorySnapshot>;

  // ---- 微软 Rewards 桌面应用 ----
  /** 只读探测：是否安装 / 是否在运行 / 调试端口是否就绪（不启动应用） */
  detectDesktopApp(): Promise<DesktopAppInfo>;
  /** 功能发布闸门：哪些功能还在「测试中 · 延迟上线」 */
  featureGates(): Promise<FeatureGates>;
  /** 打开 Microsoft Store 的 Rewards 安装页（地址固定在主进程，不接受参数） */
  openDesktopStore(): Promise<{ ok: boolean; error?: string }>;

  // ---- 外观 ----
  getAppearance(): Promise<Appearance>;
  setAppearance(patch: Partial<Appearance>): Promise<AppearanceSetResult>;
  /** auth=true 时按登录页/向导背景（authBg）解析，与主界面 bgType 无关 */
  getBgSrc(opts?: { fresh?: boolean; auth?: boolean }): Promise<BgSrcResult>;
  pickImage(): Promise<string | null>;
  testBgUrl(url: string): Promise<TestUrlResult>;
  downloadWallpaper(url: string): Promise<DownloadResult>;
  /** 把文本（恢复密钥）存成 txt，弹窗让用户选保存位置；canceled=true 表示用户取消 */
  saveTextFile(text: string, defaultName?: string): Promise<SaveTextResult>;

  // ---- 启动与托盘 ----
  getLaunch(): Promise<LaunchConfig>;
  setLaunch(patch: Partial<LaunchConfig>): Promise<LaunchConfig>;
  /** 是否存在电池（笔记本）；Web / 探测失败恒为 false，用于决定是否显示「仅在插电时生效」 */
  hasBattery(): Promise<boolean>;
  /** 关闭窗口「每次询问」选项卡的选择；remember=true 时存为默认关闭行为 */
  closeChoice(choice: Exclude<CloseAction, "ask">, remember: boolean): Promise<{ ok: boolean }>;
  /** 主进程拦截到关闭请求且行为为「每次询问」时推送；返回退订函数 */
  onClosePrompt(cb: () => void): () => void;

  // ---- 首次启动向导 ----
  getSetup(): Promise<SetupState>;
  setSetup(patch: Partial<SetupState>): Promise<SetupState>;

  // ---- 保险库（登录态加密） ----
  getVaultStatus(): Promise<VaultStatus>;
  /** 首次设置：用密码建库，返回恢复密钥 */
  vaultSetup(password: string, hint?: string): Promise<VaultResult>;
  /** remember：仅 Web 版有效 —— 勾选后会话 cookie 有效期 6 小时（免登录），否则关浏览器即失效 */
  vaultUnlock(password: string, remember?: boolean): Promise<VaultResult>;
  /** 用恢复密钥解锁（忘记密码时） */
  vaultUnlockRecovery(key: string, remember?: boolean): Promise<VaultResult>;
  vaultLock(): Promise<VaultStatus>;
  /** Windows Hello（PIN / 指纹 / 面容）是否可用，以及用户是否选了用它解锁 */
  vaultHelloStatus(): Promise<{ supported: boolean; available: boolean; reason: string; enabled: boolean }>;
  /** 弹系统级验证窗，验证通过后从钥匙串取 VK 解锁（仅 Windows） */
  vaultHelloUnlock(): Promise<VaultResult>;
  /** 用当前会话的主密钥重建系统免密凭据（开启 Windows Hello 时先跑一次） */
  vaultRefreshKeychain(): Promise<{ ok: boolean; error?: string }>;
  /** 主动清除系统免密凭据（关闭 Windows Hello 解锁时调用） */
  vaultDiscardKeychain(): Promise<{ ok: boolean; error?: string }>;
  vaultChangePassword(current: string, next: string, hint?: string): Promise<VaultResult>;
  /** 取恢复密钥（仅已解锁时可用，内部会轮换一把新的） */
  vaultRecoveryKey(): Promise<VaultResult>;
  /** 忘记密码：用恢复密钥重置密码（无需原密码，主密钥不变） */
  vaultResetPasswordWithRecovery(
    key: string,
    next: string,
    hint?: string
  ): Promise<VaultResult>;
  /**
   * 忘记密码且恢复密钥也丢失：清空全部账号数据（含保险库与历史日志），
   * 个性化设置与启动设置保留（壁纸 API 密钥作为凭据一并清除）。
   */
  wipeAccountData(): Promise<WipeResult>;
  /** 删除一枚通行密钥（仅 Web/Docker 有实现；桌面版返回不支持） */
  passkeyRemove(id: string): Promise<{ ok: boolean; error?: string }>;

  // ---- 每日一言 ----
  /**
   * 取当天的一言（后端按天缓存，界面与推送共用同一句）。
   * 接口不可用/未取到时返回 null，界面据此隐藏该区域。
   */
  getHitokoto(): Promise<Hitokoto | null>;

  /**
   * 把一言送到窗口原生标题栏（仅「标题栏」位置时调用）。
   * 传空串恢复原标题；浏览器 / mock 环境为 no-op。
   */
  setWindowSubtitle(text: string): Promise<boolean>;

  // ---- 推送测试 ----
  testPush(notice: AppConfig["notice"]): Promise<PushTestResult>;

  // ---- 任务 ----
  login(id: string): Promise<RunResult>;
  run(id: string, opts?: RunAllOptions): Promise<RunResult>;
  /** opts.force = 一次性完成模式：忽略单次执行数量限制，一轮做完当天全部任务 */
  runAll(opts?: RunAllOptions): Promise<RunResult>;
  /** 运行勾选的多个账号（串行 + 账号间随机 20–60 秒） */
  runSelected(ids: string[]): Promise<RunResult>;
  sync(id: string): Promise<RunResult>;
  stop(): Promise<{ ok: boolean; error?: string }>;
  /** 只停止单个账号（正在执行则中断该账号；排队中则移除） */
  stopAccount(id: string): Promise<{ ok: boolean; error?: string }>;
  isRunning(): Promise<boolean>;
  /** 每账号运行态快照 */
  getRunStatus(): Promise<AccountRunStatusMap>;

  // ---- 日志与环境 ----
  getLogs(): Promise<string[]>;
  /** 某账号的最近日志（详情页只显示该账号） */
  getAccountLogs(id: string): Promise<AccountLogEntry[]>;
  /** 某账号有历史日志的日期列表（新日期在前） */
  getAccountLogDays(id: string): Promise<string[]>;
  /** 某账号指定日期的历史日志 */
  getAccountLogHistory(id: string, day: string): Promise<AccountLogEntry[]>;
  /** 「报告问题」：所有存在日志的日期（新→旧），自定义日期选择器据此置灰 */
  getLogAvailableDays(): Promise<string[]>;
  /** 「报告问题」：按时间段导出日志为 zip，桌面版会弹保存位置对话框 */
  exportLogs(opts: LogExportOptions): Promise<LogExportResult>;
  /** 账户详情页：立即检查是否有待领取积分，有就立即领取（不受定时/节流影响） */
  claimNow(id: string): Promise<ClaimNowResult>;
  /** 账户详情页：手动执行一次桌面应用专属任务（仅限手动模式，每账号每天 1 次） */
  desktopRunManual(id: string): Promise<DesktopManualResult>;
  chromiumStatus(): Promise<ChromiumStatus>;
  installBrowser(): Promise<InstallBrowserResult>;

  // ---- 环境拟真浏览器（可选增强）----
  fingerprintStatus(): Promise<FingerprintStatus>;
  /** 下载并安装环境拟真浏览器（约 181MB，走 gh-proxy 镜像链）；force 为 true 时强制重装 */
  installFingerprint(opts?: { force?: boolean }): Promise<InstallFingerprintResult>;
  /** 取消当前环境拟真浏览器下载任务 */
  cancelFingerprintInstall(): Promise<{ ok: boolean; error?: string }>;
  /**
   * 卸载环境拟真浏览器。
   * @param payload.engine 指定卸哪个内核（多内核时用来卸「非当前」的那个）；不传则卸当前。
   */
  uninstallFingerprint(payload?: { engine?: string }): Promise<{
    ok: boolean;
    error?: string;
    /** 实际删除掉的目录绝对路径（便于日志与排查） */
    removed?: string[];
  }>;
  /**
   * 切换环境拟真内核（2026-10-06）。
   * 主进程会落盘配置；在「只保留单个内核」模式下卸载旧内核，并自动开始下载目标内核。
   * @returns 成功 { ok:true, engine, removed }；失败 { ok:false, error }（内核不可选 / Docker 预装）
   */
  setFingerprintEngine(key: string): Promise<{ ok: boolean; engine?: string; removed?: string[]; error?: string }>;
  /** 检查更新：只查询上游版本，不下载不安装 */
  checkFingerprintUpdate(): Promise<CheckFingerprintUpdateResult>;
  /**
   * 运行时版本号（主进程读 package.json，与窗口标题同源）。
   * ⚠️ 渲染层自己的 version.ts 是**打包时编译进 JS 的常量**，改了不重新 build:web
   * 就仍是旧值 —— 曾出现「标题栏 0.14.6.1、侧边栏 0.14.5」的分叉。
   * 「当前版本是多少」的展示一律走这条通道。
   */
  getRuntimeVersion(): Promise<{ version: string; base: string; buildNumber: string; electron: string; platform?: string }>;
  /** 应用本身更新检查：查询 GitHub Releases 最新正式版（自动加速），只查不下载 */
  checkAppUpdate(): Promise<CheckAppUpdateResult>;
  /** 内置下载安装包到系统「下载」目录，进度经 onUpdateDownloadProgress 推送 */
  /**
   * 内置下载更新安装包。
   *
   * ⚠️ version 必传：主进程写 `update.readyVersion`，而「已下好待装」的判定要求
   * `readyFile && readyVersion` 都非空。漏传会让每次启动都重下同一个包。
   */
  downloadUpdate(url: string, assetName: string, version: string): Promise<UpdateDownloadResult>;
  /** 查询当前下载会话快照（弹窗关闭/重开后恢复进度与结果） */
  getUpdateDownloadState(): Promise<UpdateDownloadState>;
  /** 取消当前更新下载 */
  cancelUpdateDownload(): Promise<{ ok: boolean; error?: string }>;
  /** 运行下载好的安装包（NSIS 会覆盖本体，主进程随后退出应用） */
  runUpdateInstaller(filePath: string): Promise<{ ok: boolean; error?: string }>;
  /** 打开安装包所在文件夹并选中 */
  revealUpdateFile(filePath: string): Promise<{ ok: boolean; error?: string }>;
  /** 取指定版本的更新日志（不传 = 当前版本） */
  releaseNotes(version?: string): Promise<ReleaseNotesResult>;
  // —— 安全中心（2026-10-11）——
  /** 读最近的安全审计记录（删了什么、起了什么进程、哪些越界被拦） */
  securityAuditRecent(limit?: number): Promise<{ ok: boolean; entries?: SecurityAuditEntry[]; error?: string }>;
  /** 清空审计记录 */
  securityAuditClear(): Promise<{ ok: boolean; error?: string }>;
  /** 读当前策略档位 */
  securityPolicy(): Promise<{ ok: boolean; policy?: SecurityPolicy; error?: string }>;
  /** 设置策略档位 */
  securitySetPolicy(next?: string | { mode?: string }): Promise<{ ok: boolean; policy?: SecurityPolicy; error?: string }>;
  // —— 跨客户端汇总（2026-10-11）——
  /** 读集群运行状态：角色、上次报告/上报结果、HTTP 监听、本机身份与当前配置 */
  clusterState(): Promise<{ ok: boolean; state?: ClusterRuntimeState; http?: { running: boolean; port: number }; identity?: ClusterIdentity; config?: AppConfig["cluster"]; error?: string }>;
  /** 手动生成并发一份汇总报告（汇总机） */
  clusterReportNow(): Promise<{ ok: boolean; text?: string; stats?: ClusterReportStats; error?: string }>;
  /** 客户端手动上报一次（不等下个周期） */
  clusterPushNow(): Promise<{ ok: boolean; status?: number; error?: string }>;
  /** 测发送通道：notice 真发一条测试消息；app 只验 token/会话 ID（不打扰群） */
  clusterTest(): Promise<{ ok: boolean; note?: string; error?: string }>;
  /** 配置改完立即重启编排（改端口/角色/间隔必须走这条才生效） */
  clusterRestart(): Promise<{ ok: boolean; role?: string; listenPort?: number; error?: string }>;
  /** 清空汇总表（换环境 / 排查脏数据） */
  clusterClear(): Promise<{ ok: boolean; error?: string }>;
  /**
   * 安装已下载的更新包：先校验文件确实存在，再校验完整性（大小 + PE 头 + sha256），
   * 通过后才启动安装包。静默下载场景尤其必要 —— 下完到点安装可能隔好几天。
   */
  installUpdate(payload?: { file?: string }): Promise<{ ok: boolean; error?: string }>;
  /** 关掉更新提示：当天不再弹 */
  dismissUpdatePrompt(version?: string): Promise<{ ok: boolean }>;
  /** 手动检查更新（忽略「当天已弹过」的限制） */
  checkUpdateNow(): Promise<CheckAppUpdateResult>;
  /** 主进程推来的更新提示；返回退订函数 */
  onUpdatePrompt(cb: (v: UpdatePromptPayload) => void): () => void;
  /** 更新下载进度推送：{ loaded, total, pct, speed }；返回退订函数 */
  onUpdateDownloadProgress(cb: (v: UpdateDownloadProgress) => void): () => void;

  // ---- 主进程推送 ----
  onRunning(cb: (v: boolean) => void): () => void;
  onLog(cb: (line: string) => void): () => void;
  onAccounts(cb: (list: Account[]) => void): () => void;
  onAppearance(cb: (v: Appearance) => void): () => void;
  /** 壁纸下载进度推送：{ loaded, total, pct } 或 { done: true }；返回退订函数 */
  onBgProgress(cb: (v: BgProgress) => void): () => void;
  onChromiumStatus(cb: (v: ChromiumStatus) => void): () => void;
  /** 环境拟真浏览器安装/卸载后的状态推送 */
  onFingerprintStatus(cb: (v: FingerprintStatus) => void): () => void;
  /** Chromium 自动安装进度：{ stage, message?, pct?, speed?, eta?, loaded?, total? }；返回退订函数 */
  onInstallProgress(cb: (v: InstallProgress) => void): () => void;
  /** 每账号运行态变更；返回退订函数 */
  onAccountStatus(cb: (v: { id: string; status: AccountRunStatusMap[string]["status"]; reason?: string }) => void): () => void;
  /** 每账号结构化日志；返回退订函数 */
  onAccountLog(cb: (entry: AccountLogEntry) => void): () => void;
}

declare global {
  interface Window {
    api: ElectronApi;
  }
}
