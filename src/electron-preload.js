const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  listAccounts: () => ipcRenderer.invoke("accounts:list"),
  createAccount: (name) => ipcRenderer.invoke("accounts:create", name),
  removeAccount: (id) => ipcRenderer.invoke("accounts:remove", id),
  clearAccountData: (id) => ipcRenderer.invoke("account:clearData", id),
  renameAccount: (id, name) => ipcRenderer.invoke("accounts:rename", id, name),
  setAccountEnabled: (id, enabled) => ipcRenderer.invoke("accounts:setEnabled", id, enabled),

  getConfig: (id) => ipcRenderer.invoke("account:getConfig", id),
  setConfig: (id, patch) => ipcRenderer.invoke("account:setConfig", id, patch),
  // 账户的独立覆盖值（未覆盖的字段回落全局值，供独立设置表单渲染）
  getOverrides: (id) => ipcRenderer.invoke("account:getOverrides", id),
  // 切换「遵循全局设置」
  setUseGlobal: (id, v) => ipcRenderer.invoke("account:setUseGlobal", id, v),

  // 全局设置（所有账户默认共用）
  getGlobalConfig: () => ipcRenderer.invoke("global:getConfig"),
  setGlobalConfig: (patch) => ipcRenderer.invoke("global:setConfig", patch),

  // 仪表盘聚合数据
  overview: () => ipcRenderer.invoke("app:overview"),
  // 日历与签到勋章：某账户某月的每日状态 + 连续签到 + 勋章计数
  getHistory: (id, year, month) => ipcRenderer.invoke("history:get", id, year, month),

  // 微软 Rewards 桌面应用：是否安装 / 是否在运行（勾选「桌面应用专属任务」前先探一次）
  detectDesktopApp: () => ipcRenderer.invoke("desktop:detect"),
  /** 功能发布闸门：哪些功能还在「测试中 · 延迟上线」（界面据此置灰） */
  featureGates: () => ipcRenderer.invoke("app:featureGates"),
  // 打开 Microsoft Store 安装页。URL 固定写在主进程，渲染层不传地址（防被当成任意跳板）
  openDesktopStore: () => ipcRenderer.invoke("desktop:openStore"),

  // 外观个性化（应用级偏好，独立于账户）
  getAppearance: () => ipcRenderer.invoke("appearance:get"),
  setAppearance: (patch) => ipcRenderer.invoke("appearance:set", patch),
  // 背景图地址解析（远程图源会先缓存到本地，保证各处看到同一张）
  // opts: { fresh } —— 换一张 / 轮换到期时强制重新拉取
  getBgSrc: (opts) => ipcRenderer.invoke("appearance:bg-src", opts),
  pickImage: () => ipcRenderer.invoke("appearance:pickImage"),
  // 壁纸预览：探测自定义图片地址是否可访问
  testBgUrl: (url) => ipcRenderer.invoke("appearance:testUrl", url),
  // 下载当前壁纸到本地（弹保存位置对话框）
  downloadWallpaper: (url) => ipcRenderer.invoke("appearance:downloadWallpaper", url),
  // 把文本（恢复密钥）存成 txt，弹窗让用户选保存位置
  saveTextFile: (text, defaultName) => ipcRenderer.invoke("app:saveTextFile", text, defaultName),

  // 启动与托盘（应用级偏好，独立于账户）
  getLaunch: () => ipcRenderer.invoke("launch:get"),
  setLaunch: (patch) => ipcRenderer.invoke("launch:set", patch),
  // 是否有电池（笔记本）：决定 UI 要不要显示「仅在插电时生效」
  hasBattery: () => ipcRenderer.invoke("app:hasBattery"),

  // 关闭主窗口的「每次询问」选项卡：上报用户选择（tray/exit + 是否记住）
  closeChoice: (choice, remember) => ipcRenderer.invoke("app:close-choice", choice, remember),
  // 主进程拦截到关闭请求且行为为「每次询问」时推送；返回退订函数
  onClosePrompt: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("app:close-prompt", handler);
    return () => ipcRenderer.removeListener("app:close-prompt", handler);
  },

  // 首次启动向导（是否已完成、语言、协议勾选与初始选择）
  getSetup: () => ipcRenderer.invoke("setup:get"),
  setSetup: (patch) => ipcRenderer.invoke("setup:set", patch),

  // 保险库：账户登录态的加密存储（未配置时按旧版明文存储）
  getVaultStatus: () => ipcRenderer.invoke("vault:status"),
  vaultSetup: (password, hint) => ipcRenderer.invoke("vault:setup", password, hint),
  vaultUnlock: (password) => ipcRenderer.invoke("vault:unlock", password),
  vaultUnlockRecovery: (key) => ipcRenderer.invoke("vault:unlockRecovery", key),
  vaultLock: () => ipcRenderer.invoke("vault:lock"),
  // Windows Hello（PIN / 指纹）：状态查询与「验证后解锁」
  vaultHelloStatus: () => ipcRenderer.invoke("vault:helloStatus"),
  vaultHelloUnlock: () => ipcRenderer.invoke("vault:helloUnlock"),
  /** 用当前会话的主密钥重建系统免密凭据（开启 Windows Hello 时先跑一次） */
  vaultRefreshKeychain: () => ipcRenderer.invoke("vault:refreshKeychain"),
  /** 主动清除系统免密凭据（关闭 Windows Hello 解锁时调用） */
  vaultDiscardKeychain: () => ipcRenderer.invoke("vault:discardKeychain"),
  vaultChangePassword: (cur, next, hint) =>
    ipcRenderer.invoke("vault:changePassword", cur, next, hint),
  vaultRecoveryKey: () => ipcRenderer.invoke("vault:recoveryKey"),
  // 忘记密码：用恢复密钥重置密码（无需原密码）
  vaultResetPasswordWithRecovery: (key, next, hint) =>
    ipcRenderer.invoke("vault:resetPasswordWithRecovery", key, next, hint),
  // 忘记密码且密钥也丢失：清空账号数据（含保险库），保留个性化设置
  wipeAccountData: () => ipcRenderer.invoke("app:wipeAccountData"),
  // Passkey 仅 Web/Docker 实现；桌面版走系统钥匙串免密，这里明确返回不支持
  passkeyRemove: async () => ({ ok: false, error: "桌面版不支持通行密钥（使用系统钥匙串免密）" }),

  // 每日一言：后端按天缓存，界面与推送共用同一句（避免重复请求公益接口）
  getHitokoto: () => ipcRenderer.invoke("hitokoto:get"),
  // 把一言送到窗口原生标题栏（位置设为 topbar 时；传空串恢复原标题）
  setWindowSubtitle: (text) => ipcRenderer.invoke("window:setSubtitle", text),

  // 推送通知测试：把当前表单填的通道试发一遍，日志输出具体（脱敏）地址
  testPush: (notice) => ipcRenderer.invoke("notify:test", notice),

  login: (id) => ipcRenderer.invoke("account:login", id),
  run: (id, opts) => ipcRenderer.invoke("account:run", id, opts),
  // opts: { force } —— 一次性完成模式，忽略单次执行数量限制
  runAll: (opts) => ipcRenderer.invoke("app:runAll", opts),
  // 运行勾选的多个账号（串行 + 账号间随机 20–60 秒）
  runSelected: (ids) => ipcRenderer.invoke("app:runSelected", ids),

  // 手动刷新登录状态（重新读取浏览器 Cookie）
  sync: (id) => ipcRenderer.invoke("account:sync", id),
  // 停止当前任务（全部）
  stop: () => ipcRenderer.invoke("app:stop"),
  // 只停止单个账号（正在执行则中断该账号；排队中则移除）
  stopAccount: (id) => ipcRenderer.invoke("account:stop", id),
  isRunning: () => ipcRenderer.invoke("app:isRunning"),
  // 每账号运行态快照：{ [id]: { status, reason, at } }
  getRunStatus: () => ipcRenderer.invoke("app:getRunStatus"),

  getLogs: () => ipcRenderer.invoke("app:getLogs"),
  // 某账号的最近日志（详情页只显示该账号）
  getAccountLogs: (id) => ipcRenderer.invoke("app:getAccountLogs", id),
  getAccountLogDays: (id) => ipcRenderer.invoke("app:getAccountLogDays", id),
  getAccountLogHistory: (id, day) => ipcRenderer.invoke("app:getAccountLogHistory", id, day),
  /** 「报告问题」：可用日志日期 + 导出 zip */
  getLogAvailableDays: () => ipcRenderer.invoke("app:getLogAvailableDays"),
  exportLogs: (opts) => ipcRenderer.invoke("app:exportLogs", opts),
  /** 账户详情页：立即检查并领取待领取积分 */
  claimNow: (id) => ipcRenderer.invoke("account:claimNow", id),
  /** 账户详情页：手动执行一次桌面应用专属任务（仅限手动模式，每天 1 次） */
  desktopRunManual: (id) => ipcRenderer.invoke("account:desktopRunManual", id),
  chromiumStatus: () => ipcRenderer.invoke("app:chromiumStatus"),
  installBrowser: () => ipcRenderer.invoke("app:installBrowser"),
  fingerprintStatus: () => ipcRenderer.invoke("app:fingerprintStatus"),
  installFingerprint: (opts) => ipcRenderer.invoke("app:installFingerprint", opts),
  cancelFingerprintInstall: () => ipcRenderer.invoke("app:cancelFingerprintInstall"),
  uninstallFingerprint: (payload) => ipcRenderer.invoke("app:uninstallFingerprint", payload),
  /**
   * 切换环境拟真内核（2026-10-06）。
   * 单内核模式下会顺带卸载旧内核，并自动开始下载目标内核。
   * 返回 { ok, engine, removed } 或 { ok:false, error }（内核不可选 / Docker 预装）。
   */
  setFingerprintEngine: (key) => ipcRenderer.invoke("app:setFingerprintEngine", key),
  checkFingerprintUpdate: () => ipcRenderer.invoke("app:checkFingerprintUpdate"),

  // 应用本身更新检查（查询 GitHub Releases 最新正式版，自动加速）
  checkAppUpdate: () => ipcRenderer.invoke("app:checkAppUpdate"),
  // 内置下载安装包（不跳浏览器）到系统「下载」目录；进度经 onUpdateDownloadProgress 推送
  //
  // ⚠️ version 必须传：主进程靠它写 `update.readyVersion`，而「已下好待装」的判定是
  //    `readyFile && readyVersion` **两者都非空**。曾经这里只传 url/assetName，
  //    渲染层也没传 version，导致 readyVersion 恒空 ⇒ 每次启动都判"没下好"
  //    而重下一遍同一个安装包（用户实测 16:06 / 16:11 / 16:12 连下三次）。
  downloadUpdate: (url, assetName, version) =>
    ipcRenderer.invoke("app:downloadUpdate", { url, assetName, version }),
  // 查询当前下载会话：弹窗关闭不会停止下载，重开时据此恢复进度/结果
  getUpdateDownloadState: () => ipcRenderer.invoke("app:getUpdateDownloadState"),
  cancelUpdateDownload: () => ipcRenderer.invoke("app:cancelUpdateDownload"),
  // 运行下载好的安装包（NSIS 会覆盖本体，主进程随后退出应用）
  runUpdateInstaller: (filePath) => ipcRenderer.invoke("app:runUpdateInstaller", filePath),
  // 打开安装包所在文件夹并选中
  revealUpdateFile: (filePath) => ipcRenderer.invoke("app:revealUpdateFile", filePath),
  // 取指定版本的更新日志（不传 = 当前版本）
  releaseNotes: (version) => ipcRenderer.invoke("app:releaseNotes", version),

  // —— 安全审计 / 策略（2026-10-11 安全中心）——
  securityAuditRecent: (limit) => ipcRenderer.invoke("security:auditRecent", limit),
  securityAuditClear: () => ipcRenderer.invoke("security:auditClear"),
  securityPolicy: () => ipcRenderer.invoke("security:policy"),
  securitySetPolicy: (next) => ipcRenderer.invoke("security:setPolicy", next),

  // —— 跨客户端汇总（2026-10-11）——
  // 状态里含运行态（role / 上次报告与上报结果）、HTTP 监听、本机身份与当前配置
  clusterState: () => ipcRenderer.invoke("cluster:getState"),
  // 手动生成并发一份汇总报告（汇总机）
  clusterReportNow: () => ipcRenderer.invoke("cluster:reportNow"),
  // 客户端手动上报一次（不等下个周期）
  clusterPushNow: () => ipcRenderer.invoke("cluster:pushNow"),
  // 测发送通道（notice 真发一条；app 只验 token/会话 ID）
  clusterTest: () => ipcRenderer.invoke("cluster:test"),
  // 配置改完立即重启编排（改端口/角色/间隔必须走这条才生效）
  clusterRestart: () => ipcRenderer.invoke("cluster:restart"),
  // 清空汇总表
  clusterClear: () => ipcRenderer.invoke("cluster:clear"),
  // 安装已下载的更新包：先校验文件存在，再校验完整性（大小 + PE 头 + sha256）
  installUpdate: (payload) => ipcRenderer.invoke("app:installUpdate", payload),
  // 关掉更新提示：当天不再弹
  dismissUpdatePrompt: (version) => ipcRenderer.invoke("app:dismissUpdatePrompt", version),
  // 手动检查更新（忽略「当天已弹过」）
  checkUpdateNow: () => ipcRenderer.invoke("app:checkUpdateNow"),
  // 运行时版本号（读主进程 package.json，与窗口标题同源）。
  // ⚠️ 渲染层自己的 version.ts 是**打包时编译进 JS 的常量**，改了不重新
  // build:web 就还是旧值 —— 曾出现「标题栏 0.14.6.1、侧边栏 0.14.5」的分叉。
  // 凡是「当前版本是多少」的展示都必须走这条通道，别用 DISPLAY_VERSION。
  getRuntimeVersion: () => ipcRenderer.invoke("app:getRuntimeVersion"),
  // 主进程推更新提示：{ mode: "ready"|"available", version, notes?, file? }
  onUpdatePrompt: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("update-prompt", handler);
    return () => ipcRenderer.removeListener("update-prompt", handler);
  },
  // 更新下载进度推送：{ loaded, total, pct, speed }；返回退订函数
  onUpdateDownloadProgress: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("update-download-progress", handler);
    return () => ipcRenderer.removeListener("update-download-progress", handler);
  },

  // 实时运行状态（主进程在任务开始/结束时推送）
  onRunning: (cb) => { const h = (_e, v) => cb(v); ipcRenderer.on("running", h); return () => ipcRenderer.removeListener("running", h); },
  onLog: (cb) => { const h = (_e, line) => cb(line); ipcRenderer.on("log", h); return () => ipcRenderer.removeListener("log", h); },
  // Chromium 就绪状态变化时推送（后台自动安装 / 手动安装完成后刷新徽标）
  onChromiumStatus: (cb) => { const h = (_e, v) => cb(v); ipcRenderer.on("chromium-status", h); return () => ipcRenderer.removeListener("chromium-status", h); },
  // 环境拟真浏览器状态变化推送（安装 / 卸载后刷新面板）
  onFingerprintStatus: (cb) => { const h = (_e, v) => cb(v); ipcRenderer.on("fingerprint-status", h); return () => ipcRenderer.removeListener("fingerprint-status", h); },  // Chromium 安装进度推送：{ stage, message?, pct?, speed?, eta?, loaded?, total? }
  // 返回退订函数，组件卸载时调用避免重复订阅
  onInstallProgress: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("install-progress", handler);
    return () => ipcRenderer.removeListener("install-progress", handler);
  },
  // 每账号运行态变更推送：{ id, status, reason }
  // 返回退订函数，组件卸载时调用避免重复订阅
  onAccountStatus: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("account-status", handler);
    return () => ipcRenderer.removeListener("account-status", handler);
  },
  // 每账号结构化日志推送：{ time, level, msg, line, accountId, accountName }
  onAccountLog: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("account-log", handler);
    return () => ipcRenderer.removeListener("account-log", handler);
  },
  // 账户数据周期推送（卡片自动刷新，无需手动点按钮）
  onAccounts: (cb) => { const h = (_e, list) => cb(list); ipcRenderer.on("accounts", h); return () => ipcRenderer.removeListener("accounts", h); },
  // 外观变更推送（主进程保存后实时同步到渲染进程）
  onAppearance: (cb) => { const h = (_e, v) => cb(v); ipcRenderer.on("appearance", h); return () => ipcRenderer.removeListener("appearance", h); },
  // 壁纸下载进度推送：{ loaded, total, pct } 或 { done: true }
  onBgProgress: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on("bg-progress", handler);
    return () => ipcRenderer.removeListener("bg-progress", handler);
  },
});
