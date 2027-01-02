# 更新日志

本文件记录各版本的重要变更。版本格式为主版本.次版本.修订号，带 `-beta` 后缀的为测试版本。带「.N」四位小版本的为内部交付号（安装包文件名与 exe FileVersion 使用），主版本段仍为 0.9.4。

## 0.19.3

发布日期：2027-01-02 · Windows 安装包 `MS-Rewards-Auto-Setup-0.19.3.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.19.3`（`latest` 同步推送）。

本版为紧急补丁更新，修复环境拟真浏览器下载时的并发重复任务与取消失效问题，并将默认下载方式切换为「先测速、自动选最快加速源」。

### 修复环境拟真浏览器并发重复下载与取消失效

- **主进程防重入与句柄防覆写（`src/electron-main.js`）**：`pushFingerprintStatus(opts)` 增加 `skipBgCheck` 参数，中止或收尾等中间态不再同步重入 `maybeStartBackgroundFingerprint()`；`maybeStartBackgroundFingerprint()` 增加 `fingerprintInstallBusy` 与 `fingerprintBgPausedByUser` 拦截，并按实例比对清理 `fingerprintStagedController` / `fingerprintStagedPromise`，避免旧任务 `finally` 误清活跃句柄。
- **手动接管等待旧任务退出 & 支持取消后台下载**：`runInstallFingerprintImpl()` 中止后台下载后先等待 `prevStagedPromise` 真正退出（最长 3s）再启动前台下载；`app:cancelFingerprintInstall` 同时取消前台与后台下载且与卸载操作一样暂止自动重拉，直至用户再次主动点击下载。
- **下载模块进程内单飞锁（`src/fingerprint-browser.js`）**：为 `downloadAsset()` 新增 `_activeDownload` 单飞护栏与 `hasActiveDownload()` 导出，从结构上杜绝同一进程并发拉起多个 `aria2-next`。
- **回归测试与自检守卫**：新增离线回归 `scripts/test-fp-singleflight.js`（`npm run test:fp-singleflight`）并在 `scripts/selfcheck.js` 补充防重入与单飞锁守卫。

### 默认下载方式切换为「先测速、自动选最快」

- **全仓 7 处默认镜像统一改为 `"auto"`**：同步更新 `src/fingerprint-browser.js`、`src/config.js`、`src/global-config.js`、`src/config-migrations.js`、`src-renderer/src/api/mock.ts`、`src-renderer/src/components/FingerprintBrowserPanel.tsx` 与 `src-renderer/src/views/SetupWizard.tsx`，新装与回落默认先对各加速源执行 64KB Range 吞吐与延迟并发测速，再由 `aria2-next`（默认 8 线程）多源并发拉取，失败自动兜底优选 IP。
- **测速进度与优选节点日志**：在环境拟真浏览器下载与 `src/app-update.js` 应用更新下载开始前推送「正在测速各加速源，自动寻找最快节点…」进度提示，并在探测完成后于日志中记录冠军节点、延迟、实测速率与参与排序的节点数。

## 0.19.2

发布日期：2027-01-02 · Windows 安装包 `MS-Rewards-Auto-Setup-0.19.2.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.19.2`（`latest` 同步推送）。

本版加固 Windows NSIS 安装与卸载安全性，将默认环境拟真浏览器升级为 Chromix 159 并彻底移除旧 `fingerprint-chromium`（`fp150`），在「关于」页与第三方声明补充 Astryx 并刷新全部依赖版本，同时清零全部 28 条 Dependabot 与 3 条 CodeQL 安全告警。

### NSIS 安装器安全加固

- **清单化安全卸载（防误删用户目录）**：新增 `scripts/install-manifest.js` 并接入 `scripts/afterPack.js`，打包末期生成 UTF-16 LE 无 BOM 安装清单 `install-manifest.txt`（支持中文路径、子目录按深度倒序）；`build/installer.nsh` 通过 `customRemoveFiles` 彻底替换 `electron-builder` 默认的 `RMDir /r $INSTDIR`，逐项校验安全相对路径后仅删清单内文件、仅用非递归 `RMDir` 清理空子目录，并对盘符根目录、`Program Files`、`Windows`、`System32`、桌面/文档/`AppData` 等受保护目录硬拦截。
- **默认且仅限为所有用户安装**：将 `package.json` 的 `build.nsis.perMachine` 设为 `true`，移除「仅为自己安装」选项。
- **非空目录自动创建空子目录**：在 `customPageAfterChangeDir` 与静默 `customInit` 加入 `EnsureSafeInstDir`，用户若选了非空且非本软件既有目录，则自动在内部创建 `MS Rewards Auto`（冲突时递增 `(2)`、`(3)`...）；既有目录原地覆盖升级不受影响。
- **真实编译沙盒回归**：新增 `scripts/test-nsis-installer.js`（`npm run test:nsis`），在 Windows 本机调用 `makensis.exe` 编译并沙盒执行安装与卸载校验（含越界 `../` 拦截、混合目录保留用户文件、纯净目录清空、无清单安全兜底）。

### 环境拟真浏览器升级与单内核收口

- **升级 Chromix 至 `159.0.8154.58`**：同步更新 `src/fingerprint-browser.js`、`docker/Dockerfile`、设置页、`mock.ts`、`types/index.ts` 与文档（Windows x64 278 patches / Linux x64 272 patches，均通过上游原生门禁；无头/无显卡场景改为按种子模拟真实显卡名而非 SwiftShader）。
- **彻底移除旧备用内核 `adryfish/fingerprint-chromium`（`fp150`）**：收口为 Chromix 单内核，精简设置页双内核切换卡片与冗余「只保留单个内核」开关；旧配置 `engine: "fp150"` 自动无感回落至 `chromix`，启动迁移 `migrateAwayLegacyEngine()` 自动清理残留旧目录。

### 「关于」页与第三方声明更新

- 新增 **Astryx（`@astryxdesign/core` `0.7.28` / `@astryxdesign/cli` `0.7.28`）**、**`@ui-sdk/core` & `@ui-sdk/react`（`0.1.0-beta.13`）**、**`dingtalk-stream`（`2.1.5`）**、**`aria2-next`（`3.1.5`）**、**`Tailwind CSS` / `@tailwindcss/vite`（`4.3.5`）**。
- 将已移除的 **`fingerprint-chromium（adryfish）`** 标为灰色 **「已弃用」** 标识（仅作历史致谢保留）。
- 刷新 `Electron 44.10.0`、`Vite 8.4.6`、`@vitejs/plugin-react 6.1.1`、`electron-builder 26.15.3`、`React / React DOM 19.3.1` 及实际随包分发的间接依赖清单，并新增 `selfcheck.js` 守卫。

### 安全告警清零（Dependabot 28 项 + CodeQL 3 项 + npm audit 2 项）

- **依赖安全升级**：在兼容主版本内升级 `ws`（`8.23.4`）、`axios`（`1.23.0`）、`vite`（`8.4.6`）、`js-yaml`（`4.4.1`）、`cross-spawn`（`7.1.2`）、`domutils`（统一 `4.2.0`）、`tar`（`8.2.5`）、`minimatch`（`11.0.33`）、`@isaacs/nonrecursive-glob-match`（`1.1.15`）及各主版本 `semver`（`5.7.3` / `6.3.2` / `7.8.6`），`npm audit` 归零。
- **打包兼容护栏**：在 `app-builder-lib` overrides 内显式回锁 `@electron/asar` → `minimatch@3.1.5`、`filelist` → `minimatch@5.1.9`，避免 `asar` 解包报错，并通过 `npm ls minimatch --all` 与 `asar.createPackageWithOptions` 冒烟实测。
- **CodeQL 告警修复（3 条 High `js/incomplete-url-substring-sanitization`）**：`src/config-migrations.js` 改用 `new URL()` 严格校验 `hostname`；`scripts/selfcheck.js` 改为校验 `fingerprint-browser.js` 导出的 `MIRROR_PREFIXES` 集合精确成员；补充域名边界测试。

## 0.19.1

发布日期：2027-01-01 · Windows 安装包 `MS-Rewards-Auto-Setup-0.19.1.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.19.1`（`latest` 同步推送）。

本版聚焦弱网地区 GitHub 加速下载提速，并落地会话卫生、隐性 Bot 风控交叉判定、认证页豁免媒体拦截、拟人化节流/脱敏诊断包与新版 Rewards 活动增强。

### GitHub 加速下载优化

- **`aria2-next` 多源并发与快速切换**：新增 `normalizeUrls` / `buildAria2Args`，支持位置参数传入多镜像 URI 自动故障转移与并发拉取；低速重试下限由 `1K` 提升至 `32K`（避免涓流久等），连接/无数据超时收敛至 `12s` / `20s`，并接入 `--no-conf=true`、`--expected-length`、`--max-file-not-found=2` 与 TUN IPv4 适配（仅选 `v6.gh-proxy.org` 时自动豁免）。
- **修复 `fast-hosts.js` 上游失效**：主数据源切至实测可用的 `raw.hellogithub.com/hosts.json`（保留 `hosts.gitcdn.top` 回退），并新增 `isValidPublicIpv4` 过滤环回/内网/fake-ip 段。
- **吞吐加权测速与节点扩充**：指纹浏览器与应用更新同步扩充官方节点 `edgeone.gh-proxy.org` 与 `hk.gh-proxy.org`；测速由纯 RTT 升级为 64KB Range 微吞吐加权排序（`scoreMirror`），避免低延迟但严重限速的边缘节点误排首位。
- **更新链全链路升级**：`fetchJsonWithMirror` 改为分波次并发竞速并支持 `api.github.com` 优选 IP 兜底；新增 `probeDownloadMirrors`、`STALL_MIN_BPS` 低速滑动窗口熔断（保断点）、`4K` 慢网宽容重试与主进程 `preferredMirror` 透传；新增离线回归 `scripts/test-github-accel.js`。

### 风控、会话卫生、省流拦截、拟人化与新版活动增强

- **会话卫生（`src/session-hygiene.js`）**：按微软自有域白名单清洗外站 Cookie 与 `storageState` 外站 `origins`，自动清理过期 Cookie（保留会话 Cookie），接入 `state.js` 与 `browser.js`。
- **隐性 Bot 风控交叉判定（`src/risk-signals.js`）**：新增 `detectImplicitBotLimit` / `evaluateAccountRisk`，仅在 `rbs=1` + `SerpBotScore_upd` + `AdsBotScore_upd` 与活动配额坍缩（`ActivityAndQuizMax=0` 且 `dailyPointMax === pcSearchMax`）同时成立时提前暂停，避免误伤正常账号。
- **媒体/图片拦截（`src/media-blocker.js`）**：默认关闭；开启后自动放行微软登录、验证与授权页，仅在登录后非认证页拦截 `image` / `media` 节省流量与加载时间。
- **拟人化节流与脱敏登录诊断（`src/humanize.js` / `src/error-diagnostic.js`）**：支持按星期动态搜索比例（工作日 85%–100%、周末 70%–95%）、静默时段与按账号今日完成去重；可选开启异常登录现场诊断包，强制剥离 URL 参数并脱敏密码、Token 与邮箱，自动滚动清理。
- **新版活动扩展与设置页入口**：`rewards-next.js` / `rewards-activities.js` 新增搜索倍率加成（`searchPerk`）、奖励积分领取（`bonusPoints`）及具名 action 回退链，默认仍保持只读盘点，开启自动执行后仍受 6 道 `account-safety.js` 闸门约束；四处配置对齐并在设置页新增「风控、拟人化与增强设置」区块；新增离线回归 `scripts/test-mrs-enhancements.js`。

## 0.19.0

发布日期：2027-01-01 · Windows 安装包 `MS-Rewards-Auto-Setup-0.19.0.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.19.0`（`latest` 同步推送）。

本版将「不透明」外观预设全面重构为 Astryx 实心设计系统，完成双预设界面质感、表单像素级对齐与全局动效升级，并落地全链路代码与前端审计修复。

### 外观：不透明预设改用 Astryx 实心设计系统重做

- 新增 `presetContext.tsx` 与静态暗色主题 `astryxTheme.ts`（`rewards-opaque`），`LiquidGlassConfig` 与 `App.tsx` 三条分支（向导 / 锁屏 / 主界面）统一透传 `preset`；切换到「不透明（Astryx）」后自动关闭玻璃光晕与 WebGL2 渲染。
- `glassKit.tsx` 全部 11 类控件（按钮、Action Button、工具栏按钮组、开关、滑块、分段控件、下拉、输入框、徽标、卡片）、`astryxKit.tsx` 时间选择器及 `fields.tsx` 短列表下拉菜单在不透明预设下全部热切换为 `@astryxdesign/core` 实心深色组件，DOM 中零 `[data-glass-host]` 与零玻璃画布。
- 动态用户主题色 `--accent` 通过 CSS 变量桥接至 Astryx `--color-accent` 等令牌；不透明模式下自动禁用仅玻璃生效的 3 项设置（液态玻璃表面、鼠标指针光晕、面板不透明度）并补充提示。

### 界面：质感升级、像素级对齐与全局动效优化

- 统一双预设表单控件高度（液态玻璃 **36px** / Astryx 不透明 **34px**）与同排标签基线：修复 `GlassSelect` 不透明标签与 `.field-label` 高度差、`glass-select-field` 间距偏差、`InputNumber` 拉伸、「开机启动延迟」宽度（「878px」→「96px」）、「点击 × 关闭主窗口时」垂直居中（`0px` 偏差）及密码输入框高度。
- 深化不透明预设深石板表面阶梯（`#0a0d13` / `#131823` / `#19202e`），为侧栏、顶栏、卡片、弹窗与统计小卡补充顶部微高光边线，升级表格悬停、聚焦环与 `6px` 细滚动条。
- 修复深色模式下液态玻璃按钮在半透明容器（如关于页致谢/友链区）内被误判为 `data-glass-tone="light"` 而显示黑字看不清的问题，统一锁定深色 `--glass-tint` 与亮色文字对比度。
- 优化全局缓动令牌与动效：升级页面切换 `.view-enter`，新增区块与统计卡阶梯入场（`backwards` 不锁住悬停抬起）、完整侧栏 1–7 项错峰滑入、原生 `<dialog>` 弹窗/遮罩与 Toast/日志控制台丝滑入场、在线状态点呼吸光晕与卡片/按钮按压微反馈，全部接入 `prefers-reduced-motion` 自动降级。

### 稳定性与全链路审计修复

- **后端**：修复每日配额 `null` 上限判断、批处理取消状态传递与重置、`net-egress` 引用栈释放、空 `accountId` 拒绝写操作（fail-closed）、手动操作与指纹浏览器下载互斥锁及停止联动、`saveTextFile` 文件名清洗与壁纸下载 `file:` 白名单、`aria2` 环境清理与错误回收、`.bak` 更新回滚、钉钉在线判定时钟偏移下界及 Web API 并发保护（保留锁屏后台挂机不变）。
- **前端与构建**：`vite.web.config.ts` 对齐桌面版 Tailwind v4 / `dedupe` / `@/` 别名；全部事件订阅补齐卸载清理；更新状态全局共享同步侧栏 `NEW` 徽标；`Toaster` 升级 `popover="manual"` Top Layer；`1181–1260px` 窄窗表格溢出恢复横向滚动；向导风险确认框迁入原生 `<dialog>` 并补齐无障碍标签；关于页依赖芯片支持键盘聚焦并直接展示许可证。

### 守卫与回归

- `scripts/selfcheck.js` 扩充至 **1303 项**；新增不透明预设 Astryx 双模分流守卫与 `test-astryx-kit.js` 用例 ⑨、`test-account-safety.js` 空账号拒绝用例；全量 34 个离线测试通过。

## 0.18.1

发布日期：2026-12-27 · Windows 安装包 `MS-Rewards-Auto-Setup-0.18.1.exe`

补丁版本：修复部分用户桌面专属任务因系统拒绝直接启动应用（`spawn EPERM`）而无法运行的问题，并优化仪表盘运行按钮交互。

- 桌面任务启动增加「系统包激活」降级通道：直接启动 `WindowsApps` 下的桌面应用被系统拒绝（EPERM/EACCES 或异步启动错误）时，自动改用系统包激活上下文 `Invoke-CommandInDesktopPackage` 拉起应用，照常注入调试端口参数与环境变量，非管理员权限可用。
- 包激活失败诊断更清晰：两条启动通道都失败时才返回合并后的原因，保留 EPERM/EACCES 可读指引并提示重新打开开关；超时自动清理后台宿主进程，不残留进程、不误杀应用。
- 仪表盘「运行选中」和每行的小运行按钮改为液态玻璃 Action Button（水滴箭头）：运行中显示「运行中」，成功后分别显示「已完成」/「完成」并在 3 秒后自动恢复；失败进入错误提示态。
- 修复 Action Button 标签被全局 `border-box` 规则挤压裁切的问题。

## 0.18.0

发布日期：2026-12-20 · Windows 安装包 `MS-Rewards-Auto-Setup-0.18.0.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.18.0`（`latest` 同步推送）。

本版是一次界面体系的重建：把此前自绘的液态玻璃控件整体换成官方组件库（bilalgursen/liquid-glass），
再以 Astryx 补齐缺件控件（进度条 / 加载态 / 时间选择 / 复选框 / 长下拉），同时统一深色主题、
给成就页补上动效，并修掉桌面任务失败被误判为完成的老问题。

### 界面：液态玻璃全量替换

- 渲染层换用 `liquid-glass` 官方实现（38 个组件文件原样落地，未改动库内代码），React 同步升到 19.3.1。
  接入层 `glassKit.tsx` 保留原有组件名与 props，29 个业务文件无需改写调用方式。
- 内容卡片（`AppCard`）、弹窗面板（`ModalPanel`）、账户运行日志面板全部改为真玻璃；
  弹窗圆角统一 22px，卡片 28px。
- 下拉统一玻璃化并按选项数自动分流：≥5 项走 `GlassSelect`，≤4 项走 `GlassDropdownMenu`；
  渲染层不再有任何原生 `<select>`。尺寸压回项目基线（36px 高 / 13px 字，紧凑位 32px / 12.5px），
  长选项文案不再溢出胶囊。
- 输入框（含数字输入）改 `GlassInput`，修正了受控组件事件模型差异导致的丢字问题。
- 时间选择器改 Astryx `TimeInput`（底部弹出轮盘，带「保存」），外层套玻璃层；关闭时瞬时收起，
  修掉滑出动画期间面板背景丢失造成的闪动。
- 句子类型 chips、工具条动作组等零散控件同步统一到玻璃按钮体系。

### 界面：统一深色

- 移除浅色模式入口（相关代码保留，但不可达）：主进程固定 `nativeTheme.themeSource = "dark"`，
  渲染层钉死 `color-scheme: dark`，重置外观时不再写回 `system`。
  这同时修掉 Windows 浅色系统下标题栏、原生滚动条与数字箭头是白色的老问题。

### 界面：成就与统计

- 统计数字改为滚动计数，日历格逐格错峰入场、翻月按方向滑入、今天呼吸描边；
  勋章逐枚入场 + 已获得扫光 + 悬停浮起；读取中显示加载态。
- 全部动效遵循系统「减少动态效果」设置。

### 修复：桌面任务失败被当成完成

- 真机日志暴露：桌面应用启动被系统拒绝（`spawn EPERM`）时插件返回 `retry`，旧逻辑用负黑名单
  判定「是否真跑过」，把失败轮当成完成 → 写 30 分钟冷却（下一轮提示「冷却中」），
  还会反过来关掉用户原本开着的 Rewards 应用。
- 改为正白名单：只有插件明说 `status === "done"` 才记冷却、才结束进程、才消耗手动当日额度；
  失败轮打明确日志，且不再触碰用户已有的应用实例。
- 收尾日志措辞同步按事实改写（PID 差集只能证明「本轮期间新增」，不能证明是任务拉起的）。

### 守卫与回归

- selfcheck 扩到 1293 项，新增守卫覆盖：玻璃尺寸档、卡片/弹窗/时间选择器真玻璃、统一深色、
  复选框统一、成就页动效、孤儿构建 chunk 等；新守卫均注入旧值做过反例验证。
- 新增 `test:astryx-kit` / `test:desktop-cooldown` 两个回归脚本。
- `clean-assets.js` 改为沿入口递归收集引用，清掉动态 import 产生的孤儿 chunk。

## 0.17.9

发布日期：2026-12-15 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.9.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.9`（`latest` 同步推送）。

### 网络出口：绕过代理执行任务 + TUN 适配

- 新增设置页「网络出口」区：代理模式三态（`auto` 跟随系统 / `direct` 绕过代理 / `proxy` 只用指定代理），默认 `auto` **完全不改变既有浏览器行为**；`direct` 才给任务浏览器加 `--no-proxy-server`，`proxy` 用指定地址并覆盖用户自设的代理启动参数。
- 新增 `src/net-egress.js`：参考 `yetone/magpie` 的代理决策优先级、Windows Internet Options 解析、环回/内网强制直连、TUN fake-ip 段识别与 IPv4 回退判据；探测失败一律 fail-open。`tunAware` 识别 Clash/Mihomo 等虚拟网卡与 `198.18.0.0/15` fake-ip 段，并让底层下载链强制 IPv4。
- **诚实边界**：TUN 在系统三层接管路由时，`direct` 只绕开系统代理设置，不保证绕开虚拟网卡出口；日志的「网络出口」诊断行会写明这一点，不改系统路由、不需要管理员权限。

### 桌面任务

- 新增自动运行时间段（`desktopTask.activeWindow`）：仅在设定时间段内允许桌面应用专属任务自动运行，闸门放在 30 秒巡检定时器最前端，段外连闲置检测、通知限流结算、通知探针都不启动；支持跨午夜，手动执行按钮不受限制。
- 新增代码改动标识 `codeMark`（`MMDD-HHMM-主题`），在每轮任务入口与后台守护启动处各打一行，日志里可直接确认跑的是哪版核心逻辑。
- 桌面任务收尾清理：任务前记浏览器进程基线，收尾只对**新增 PID** 优雅关窗，绝不碰用户原有窗口与标签页；系统浏览器只开新标签页时不发任何关窗命令。实机三场景验证过不误关。
- 签到「今日已签」辅助判据改用 `Asia/Shanghai`，修掉东八区 0–8 点把今天算成昨天；本地按天账本仍是主判据。
- 禁止 `browser.js` 使用 `storageState`，把竞品 12-04 的「Playwright storageState 会闪外站 origin」结论做成自检护栏。

### 守卫与回归

- 新增 `test:desktop-window` / `test:desktop-browser-cleanup` / `test:net-egress`；selfcheck 守卫扩到 1265 项，新增守卫均用注入旧值做过反例验证（含反例暴露的假绿/假红修正）。
- `test:app-checkin` 补东八区用例；`test:claim-verify` 与 `test-desktop-window` 在上一版基础上继续扩场景。

## 0.17.8

发布日期：2026-12-04 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.8.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.8`（`latest` 同步推送）。

### 领取积分可靠性

- **「点击后未生效（713→?）」误报**：领取成功后 dashboard 的「可领取 N」卡片会变成「已领取」或整块消失，旧实现只认这一种文案，回读拿到 null 就把成功判成失败。现改为识别归零/成功态、多次回读并输出页面诊断；读不到时如实说「未能核实」，不再硬报「点击后未生效」。
- **确认按钮误点导航栏「兑换」**：`findClaimActionInPage` 在检测不到对话框时把整个页面当作用域，而「兑换」同时是导航词；现只在真对话框 / iframe 弹窗上下文放行泛词，整页只认明确领取文案，并无条件把对话框与按钮清单写进日志。
- **服务器余额为判据（P0）**：领取前后读 `/api/getuserinfo` 的 `availablePoints`（失败退 earn 页 `balance`），余额增长才算领到；服务器读数可用但没涨时不许页面状态冒功，完全读不到才降级回页面回读。日志带 `依据=server/dom｜通道=…｜余额=…→…`。
- **Server Action 领取实验开关（P1，默认关）**：账户设置可开启「用服务器接口领取」，改走 `reportClaimAllPoints`；单轮只发一次 POST，找不到 action id 或 HTTP 非 2xx 才回退页面点击，`acknowledged` 只作诊断不当判据。成败仍以服务器余额复核。

### 桌面体验

- 托盘右键菜单随任务运行状态刷新，补「开始 / 停止任务」互斥项。
- 新增「阻止计算机休眠」开关（含引导页）；检测到电池时多显示「仅在插电时生效」。
- 修复 aria2 下载进度条来回跳：多连接预分配的文件体积不再冒充已下载字节，进程结束前忽略满值摘要行，并过滤进度残片。

### 守卫与回归

- 新增 `test:claim-verify` / `test:tray-menu` / `test:power-save` / `test:aria2-progress`；selfcheck 新增守卫均用注入旧值做过反例验证。
- `verify:pack` 源码态（`VERIFY_PACK_SRC=1`）不再要求当前版本安装包已存在，bump 后尚未打包也能跑源码自检；默认态仍严格核对 dist 产物。

## 0.17.7

发布日期：2026-12-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.7.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.7`（`latest` 同步推送）。

> **0.17.6 已撤回**：该版本把 GitHub 加速默认切到自建节点，节点随后被上游判定滥用而停用，已发布的 Release 与 tag 均已删除。按「发布后版本即冻结」纪律，修复内容改由 0.17.7 发布，不再复用 0.17.6 版本号。

### 紧急修复

- **全面停用自建加速节点，恢复公共 gh-proxy 链**：应用更新包与环境拟真浏览器两条下载链的镜像前缀、镜像表、下拉选项，以及四处默认值（`config.js` / `global-config.js` / `mock.ts` / 向导与面板）全部移除自建节点，恢复 0.17.5 时代的 gh-proxy 多节点顺序，默认值回到 `cdn.gh-proxy.org`。
- **存量配置死链清洗**：0.17.6 的「跨版本覆盖一次」已把升级用户的 mirror 强制写到停用节点。迁移改为**无条件清洗**（不依赖 `lastSeenVersion`，否则已升级用户永远触发不到），把该值改回 `cdn.gh-proxy.org`，同时不覆盖用户主动选择的其它节点；`resolveMirrors` 对账户级残留旧值也做兜底，一律走 gh-proxy 自动链。
- **守卫与回归**：selfcheck / verify-pack / `test:mirror-migration` / `test:fast-hosts` 全部改为「不得再出现可执行自建节点」，旧值反例验证变红。

### 新增（承接 0.17.6）

- **aria2-next 作为默认下载引擎**：官方 v3.1.3 Windows x64 二进制随安装包分发（`resources/tools/aria2-next/`），默认 8 连接。应用更新包与环境拟真浏览器两条下载链都优先使用 aria2 的逐连接重试、断点续传、低速恢复与 checksum；二进制缺失、哈希不符、启动失败或全镜像失败时自动回退原有 Node.js 下载链。验签哈希、MZ 头、大小、SHA256、安装前二次校验等公共信任链保持不变。
- **打包时自动锁定 aria2-next 最新正式版**：`beforePack` 每次打 Windows 包都查询 GitHub latest Release，比对官方 checksums 后同步二进制、GPLv2 `COPYING`、源码获取地址与 `metadata.json`；网络或校验失败直接中止打包。
- **更新下载会话可恢复**：主进程以 reducer 维护唯一真源，弹窗关闭不中断下载，重开/重试通过 `app:getUpdateDownloadState` 接管同一会话。
- **新测试**：`test:aria2-runtime` / `test:aria2-latest` / `test:aria2-default` / `test:mirror-migration` / `test:fast-hosts` / `test:update-download-state`。

### 修复（承接 0.17.6）

- **`engine: "aria2"` 曾是死配置**：此前只把二进制复制进安装包，没有任何下载代码调用它；现补齐两条链的分派与主进程传参，并用 selfcheck 守卫锁死。
- **依赖安全告警**：修复 GitHub Dependabot #102（minimatch / GHSA-cf2h-pxjq-68xw）与 #103（node-tar / GHSA-25mm-r35j-6hgm），并清掉官方源 `npm audit` 检出的 cross-spawn critical 与 ws high；官方源审计 0 漏洞。
- **长度双校验失效**：`downloadParallel` 此前只返回 `{ file, size }`，调用点的 `r.total > 0 && size !== r.total` 恒为 false；现补上 `total`。
- **hosts 优选 IP**：GitHub 直连兜底接入优选 IP 白名单解析。

### 升级须知

- Windows 安装包需手动下载安装（UAC 提权），不会自动升级；0.17.5 与已装 0.17.6 的用户请直接升级到 0.17.7。
- aria2-next 为 GPLv2 独立进程，项目自身仍按 MIT 分发；条款、源码获取方式与第三方声明见 `THIRD_PARTY_NOTICES.md`，根目录 `LICENSE` 保持纯 MIT。
- 安装包体积增加约 5.5 MB（压缩后）；默认下载并发固定 8，如需强制走原 Node.js 下载链可将 `downloader.engine` 设为 `node`。
- Docker 版：compose 内置 Watchtower 每 6 小时检查 `latest`；锁定版本把 `image:` 改成 `0.17.7` 并删掉 watchtower 服务。

## 0.17.5

发布日期：2026-11-29 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.5.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.5`（`latest` 同步推送）。

### 修复

- **桌面任务空闲阈值范围扩展到 8 小时**：可设置范围由 1–60 分钟改为 **1–480 分钟（1 分钟–8 小时）**，默认仍为 5 分钟；后端归一化、UI 回显、输入框 max 与保存 clamp 四处同步，旧配置 120/240 分钟原样保留。
- **App 签到后整轮中止**：签到提到任务链第一步后，`persistSummary` 的 `const` 定义仍在后面，签到分支调用时触发 TDZ（暂时性死区），报 `Cannot access 'persistSummary' before initialization`；定义已前移，签到后正常保存并继续 PC 签入/阅读/搜索等后续任务。

### 改进

- **空闲阈值测试覆盖**：新增 UI 级测试（min/max、输入 clamp、manual 模式隐藏）与配置持久化测试（480 落盘/重载、旧值不截断、缺字段默认 5）。
- **App 签到链路测试覆盖**：新增 TDZ 运行时反例（旧顺序必须抛 ReferenceError）与真实 `taskAppCheckIn` + `runOnce` 完整链集成测试（签到后继续到 PC 签入）。
- **自检守卫**：新增空闲范围四处一致与 `persistSummary` 定义早于签到调用两条守卫，旧值/旧顺序反例均验证变红。

### 升级须知

- Windows 安装包需手动下载安装（UAC 提权），不会自动升级；0.17.4 安装后直接升级到 0.17.5。
- App 签到默认开启、每账号每天一次，逻辑未改动；本版修复的是签到后保存阶段的中断。
- 桌面任务默认仍为「先通知」，空闲阈值默认 5 分钟；「仅限手动」模式不显示该设置项。
- Docker 版：compose 内置 Watchtower 每 6 小时检查 `latest`；锁定版本把 `image:` 改成 `0.17.5` 并删掉 watchtower 服务。

## 0.17.4

发布日期：2026-11-29 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.4.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.4`（`latest` 同步推送）。

### 新增

- **必应 App 每日签到**：新增 App 签到任务（type=103 / SAIOS 渠道），默认开启，排在任务执行段第一步，累积「使用必应 APP 签到 / 连续签到 7 天」升级活动；设置页新增开关；每日汇总新增「📱 App 签到」与「🔥 连续天数」行。每账号每天一次，服务端幂等，重复提交不重复计分。
- **App 签到离线回归**：新增 `test:app-checkin`，覆盖载荷组合、按天账本判重、成功后重读新连续天数、任务链顺序与旧写法反例注入。
- **桌面任务日志归属回归**：新增 `test:desktop-log-context`，覆盖日志归属账号、嵌套上下文恢复、异常恢复与旧写法反例。

### 改进

- **环境拟真内核升级到 Chromix 157.0.8103.78**：同机对照实验（10 变体 × 双二进制、CDP 零注入）确认种子派生面（canvas 噪声 / 音频 / 硬件默认 / 时区语言）跨版本逐位稳定，唯一变化为浏览器版本号本身；检测站 sannysoft 31/0、browserscan Normal 不变。装机后闲时自动切换到新内核。
- **桌面任务启动失败可读化**：权限类错误（EPERM/EACCES）立即落日志并返回可读原因（安全软件拦截 / 对 WindowsApps 应用目录无执行权限），不再静默吞错后空等 30 秒报「端口未就绪」。

### 修复

- **桌面任务日志不进账号运行日志**：空闲触发 / 手动按钮 / Web 版三个执行入口未绑定账号日志上下文，日志只写全局 app.log；新增 `withContext`（保存并恢复上下文，不清掉任务链外层账号上下文），旧日志不回填。
- **App 签到判重判据失效**：服务器签到卡 progress/last_updated 不随 type=103 提交更新，改以本地按天账本为主判据（早退发生在任何请求之前）；签到成功后重读落服务器新连续天数（此前落的是签到前旧值）。
- **只开 App 签到的账户拿不到 token**：取 token 条件漏了 appCheckIn 开关，导致签到永远跳过（未授权）。
- **GitHub 安全扫描告警 8 条**：follow-redirects 升 1.16.2（重定向携带凭据，high）；minimatch 升 11.0.1（glob 放大致 DoS，medium；glob/dir-compare 子树保留 3.1.5 保证 asar 打包兼容）；6 处 CodeQL URL 子串匹配判定改为 hostname 精确比对（`rewards.bing.com.evil.com` 类后缀伪装不再判真）。

### 升级须知

- Windows 安装包需手动下载安装（UAC 提权），不会自动升级。
- App 签到默认开启，可在设置页关闭；已在测试账号真机验证（+5 分、连续天数 +1、重复提交加分 0）。
- 内核升级后既有账户的种子派生指纹不变，仅 UA 版本号 155→157（正常浏览器升级特征）。
- Docker 版：compose 内置 Watchtower 每 6 小时检查 `latest`；锁定版本把 `image:` 改成 `0.17.4` 并删掉 watchtower 服务。

## 0.17.3

发布日期：2026-11-28 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.3.exe`；Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.3`（`latest` 同步推送）。

### 新增

- **「立即完成」开关链路离线回归**：新增 `test:force-run`，覆盖 preload → IPC → 批量执行 → 单账户执行 → 任务层的开关透传；并用旧写法注入验证守卫会拦截。

### 改进

- **「立即完成」一轮补齐当天剩余任务**：批量执行层补传 force，单账户执行收到后忽略「单次执行数量」限制；阅读、积分活动、搜索在同一轮补齐服务器剩余次数。
- **搜索 force 优先于分批设置**：force 轮本轮搜索次数取服务器今日剩余次数，不受用户设定的每轮次数限制；普通轮保持用户设定或 4–7 次随机分批。
- **运行日志区分来源**：force 轮搜索日志标注「force（一轮完成）」，普通轮保持「用户设定 / 随机」。

### 修复

- **「立即完成」退化成「立即运行」**：批量执行层未把 force 传给单账户执行，二次确认后仍按分批限制运行，阅读与搜索只完成单轮配额。
- **force 轮搜索仍分批**：用户设定的每轮次数优先于 force，且 force 分支固定随机 6–9 次；当天剩余次数超过该值时一轮无法补齐。

### 升级须知

- Windows 版需手动下载安装（UAC 提权），不会自动升级；0.17.1 安装后直接升级到 0.17.3。
- 0.17.2 仅推送 Docker 镜像，未发布 Windows 安装包；0.17.3 桌面版包含 0.17.2 的确认弹窗玻璃化与统一关闭按钮改动。
- Docker 版：compose 内置 Watchtower 每 6 小时检查 `latest`；锁定版本把 `image:` 改成 `0.17.3` 并删掉 watchtower 服务。

## 0.17.2

发布日期：2026-11-26 · Docker 镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.17.2`（`latest` 同步推送）；Windows 安装包未随本版发布。

### 新增

- **统一关闭按钮组件**：新增 `CloseButton`（关闭按钮）与 `CloseGlyph`（SVG 叉号字形）。弹窗头部、Toast 通知、标签移除、自动更新弹窗、更新提示弹窗、设置页删除目标共用同一套令牌：xs/sm/md 三档（22/30/36px）、10px 圆角玻璃按钮、默认/悬停/按压/键盘焦点/禁用/危险六种状态；深浅主题由 CSS 变量自动适配，支持减少动效偏好与高对比模式。

### 改进

- **确认弹窗改用主体玻璃界面**：`Modal.confirm`（确认弹窗接口）不再调用系统原生 `window.confirm`，改由项目 `<Modal>` 渲染；`okText`（确认按钮文字）、`cancelText`（取消按钮文字）、`danger`（危险样式）参数生效，主操作为填充按钮；长风险文案拆成段落、小标题与项目符号列表，宽度取 md 档（560px）。取消、确定、Esc、点遮罩、宿主未挂载五种情况都能结算 Promise。
- **关闭按钮焦点环跟随圆角**：原生对话框打开时会自动聚焦第一个可聚焦元素，直角 `outline` 焦点环改为圆角 `box-shadow` 环，高对比模式保留 `outline` 回退；SVG 叉号在 24 视图里由 10 单位放大到 12 单位。

### 修复

- **系统原生确认框与主体界面割裂**：白底系统对话框、系统按钮、自定义按钮文字被忽略的问题已消除；渲染层不再存在 `window.confirm` 调用，也不再存在裸 `×` 文本按钮。
- **关闭按钮四套实现并存**：移除 `.compat-modal-head button` / `.compat-toast button` 元素选择器与自绘 `.upd-close` 样式，避免旧规则以更高特异性覆盖新令牌。

## 0.17.1

发布日期：2026-11-25 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.1.exe`

### 新增

- **协议激活的系统通知**：启动时注册用户级 `msrewards://` 协议（仅打包版），通知改用 WinRT 原生 Toast（`launch` + `activationType=protocol`）。点击通知由 URL 协议拉起应用、打开主窗口并授权执行桌面任务；原生 Toast 不可用时回落 Electron 通知。
- **弹窗无响应限流**：1 小时内连续超过 3 次通知未响应，静默 2 小时。抑制期按绝对时间戳落盘，跨天与重启不清零；用户授权后连续计数清零。
- **「1小时内多次未响应弹窗自动运行」开关**：默认关闭，仅「先通知」模式显示（设置 → 任务全局设置 → 桌面任务触发方式，标实验性）。开启后触发限流时改为自动执行一次，不再弹窗。
- **用户场景抑制**：前台窗口全屏且 CPU ≥60% 或 GPU ≥50%（满足其一）时跳过弹窗；系统勿扰 / 全屏放映 / 专注助手，或 GPU 视频编解码引擎连续两次采样活跃时也跳过。视频解码按前台进程归因，动态壁纸进程（Wallpaper Engine / Lively 等）排除，其 GPU 占用不计入总负载。探针失败、超时或非 Windows 一律放行。
- **月度封顶后的每日保活**：服务器明确返回当日额度为 0 时，汇总标记「当月无需执行计分任务」，仍按天随机执行 10–20 次搜索 + 10–20 篇阅读（目标当天固定、中断续跑、跑满即停、不计分、不做积分复核）。

### 改进

- **每日次数以服务器为准**：区分「明确给 0」与「字段缺失」；每轮搜索 / 阅读次数以服务器剩余额度为硬上界；积分按 3 分/次、3 分/篇换算；上限被压缩（`originalMax > max`）时写入日志。
- **统一搜索池校验**：从 `dapi/me` 的 `type=search` 任务卡读当日上限，仅在 earn 页解析失败时兜底（复用同一请求）；服务器明确给 0 的封顶信号不被缓存覆盖。兼容 Level2 的 30 分卡、丢弃脏上限、排除抽奖卡，并保留对存在独立移动端额度池区服的兼容。撤销基于其它区服结构的 `counters.mobileSearch` 补拉。
- **场景抑制的 CPU / GPU 判定由「且」改为「或」**，全屏前提保留；单项读数缺失时另一项达标仍生效。

### 修复

- **0.17.0 点击通知无响应、未拉起应用**：Electron 最简通知缺少 `launch` / `activationType`，快捷方式无 `ToastActivatorCLSID`、注册表未登记对应 AUMID，Windows 找不到激活目标。改为协议激活。
- **动态壁纸导致通知被永久抑制**：常驻视频硬解被误判为「正在看视频」。
- **额度压缩时白跑**：阅读 `max || 30`、搜索 `max > 0 ? max : 15` 把服务器明确给的 0 当作字段缺失，回落到默认次数。
- **`verify:pack` 资源索引取错**：从工作区 `gui-react/index.html` 取资源名、却到 asar 包内查找，构建哈希变化且 `dist/` 为旧包时报 `ENOENT`；改为读取包内自身的 `index.html`。

## 0.17.0

发布日期：2026-11-22 · Windows 安装包 `MS-Rewards-Auto-Setup-0.17.0.exe`

上一版把桌面 Rewards 任务「跑通了」，这一版解决的是**它会不会打扰你**。桌面驱动每做一项都要重启一次
Rewards 应用，必然弹窗抢焦点——所以默认改成「空闲时先发通知、你点头才跑」，另给一档「仅限手动」。
同时把 11-19 ~ 11-22 真机验证里暴露的五个坑逐个修掉：应用没就绪也白耗每日额度、中途崩溃却报成功、
启动瞬间被误判成崩溃、空闲时间根本读不到、点了通知毫无反应。

### 新增

- **三种触发方式**（设置 → 任务全局设置 → 桌面任务触发方式）：
  - **先通知（默认）**：键鼠空闲达标后发系统通知，你确认后才执行；
  - **空闲自动**：空闲达标直接执行，不打扰；
  - **仅限手动**：空闲触发器完全不动，只在账户详情点「🖥 执行桌面任务」跑，**按账号每天 1 次**。
  三种方式执行完都会自动关闭 Rewards 应用。
- **账户详情新增「🖥 执行桌面任务」按钮**：开启桌面任务开关即可见；额度按账号按天计算，
  只有真正跑了一轮才消耗（应用没装 / 未登录 / 被跳过都不扣），再点会提示「今天已手动执行过」。
- **密码框强制英文**：解锁、建库、改密、恢复密钥等所有密码输入框会即时剔除中文、全角字符与 emoji，
  避免中文输入法把密码打歪。明文框（如密码提示）不受影响。
- **开启前的风险确认**：打开桌面任务开关会弹二次确认，明确告知存在账号被限制的风险，需勾选后才能开启，
  设置项上标「实验性功能」。

### 改进

- **空闲检测改用系统级接口**：原来解析 `query user` 的空闲列，而本机该列恒为「无」（实测系统已空闲
  7 分钟仍读 0），导致通知/自动两种模式永远不会触发。改用 Electron 的 `powerMonitor`（底层
  `GetLastInputInfo`），并把旧实现降级为兜底。
- **通知授权不再依赖通知点击回调**：Windows 点击通知会以 `-Embedding` 拉起新进程，而 Chromium 对
  未知单横线参数直接退出（exit 9），新进程连代码都跑不到。现在改成「发通知后 30 分钟内，把应用
  唤回前台即视为授权」，通知文案也据此改成「点这条通知或直接打开软件即可授权执行」。
- **应用标识只在安装版注册**：开发模式下设置 AUMID 会在开始菜单留下一个指向开发版 electron 的
  快捷方式，日后抢占正式版的通知点击（点了弹出 Electron 默认页）。现在仅打包版设置。
- 桌面任务的连续失效熔断、空闲参数（启动超时 / 渲染判据 / 落地停留 / 宽限期）继续支持远程热更新。

### 修复

- **没装成 / 没就绪也消耗每日额度**：判定改成只认「真正跑完一轮」，其余（应用未就绪、未安装、未登录、
  冷却中、用户在用电脑）一律不记账。
- **中途崩溃被报成成功**：扫到任务、点了几项后应用崩到恢复页时，原来会返回「完成」，既白耗额度又让
  连续失效熔断失效。现在标记为中断并返回重试，熔断能正确计入失败。
- **启动瞬间被误判崩溃**：应用刚拉起时恢复页先渲染、主界面要 4~6 秒才加载，原来一看恢复页就判崩溃，
  于是「重启 → 又抢跑 → 放弃」反复空转。现在给 18 秒宽限期（参数 `recoveryGraceMs` 可远程调）。
- **崩溃自愈与零产出误报**：崩溃实例会自动重启一次；整轮拿不到扫描结果时报「重试」而不是
  「今天没有可做的任务」。
- token 缺失时的日志措辞改为「无需处理」，不再让人以为出了故障。

## 0.16.1

发布日期：2026-11-18 · Windows 安装包 `MS-Rewards-Auto-Setup-0.16.1.exe`

本版把「桌面 Rewards 应用专属任务」正式开放（此前一直标着「测试中 · 延迟上线」的入口置灰状态解除），
并给它加了一整套失效保护：连续多次跑不通会自动关掉开关，而不是每轮白跑、反复重启你开着的 Rewards 应用。
同时把这类活动的参数改成可远程热更新，以后活动规则变了不必等新版本。

### 新增

- **桌面应用专属任务正式上线**：驱动微软 Rewards 桌面应用，完成那些「必须在本应用内完成」的
  每周 / 月度 / 联名 punchcard。走真实 CDP 接管与真实鼠标点击，落地链接不带 `dmreload=1`
  （程序化导航会被判为非用户访问、永远不计分）。11-07 ~ 11-18 连续六次真机验证，
  服务器侧 punchcard 进度确实上涨。
- **连续失效自动熔断**：连续 3 次跑不通（应用起不来 / 接管失败 / 未安装 / 桌面应用未登录）
  就自动关闭该任务开关并推送说明。跑通一次立刻清零；手动重开会自动重新给 3 次机会；
  「今天没有可做项」「点了但没到账」不算失效，不会误关。
- **熔断阈值与行为参数可远程调整**：新增统一的参数解析层，把规则文件里写了却一直没接线的
  启动超时、页面渲染判据、卡片等待上限、落地页停留时长/轮次等接进驱动；熔断阈值、
  「未安装/未登录是否计入失效」也能远程调。所有数值都有范围钳制，
  选择器 / 正则 / 判定 URL 仍是代码内的行为边界，远程改不了「怎么算计分」。
- **新版活动能力（默认只盘点、不写入）**：真机抓包后独立实现连胜保护、网页 PunchCards、
  视觉搜索与更多活动的数据盘点，以及 RFC 6238 TOTP。写入路径默认关闭且带六道安全闸门
  （数据源校验、明确风控警告拒写、单轮写入上限、双重冷却、写前落账防重发、浏览器通道）。
  真机证实「单独发 Server Action 上报不等于计分」，所以汇总文案不会把 HTTP 200 说成完成。
- **风控信号感知**：识别明确的机器人评分警告，命中就暂停该账号并推送；数值只记录不拦截，避免误伤。
- **多源搜索词 + 拟人化**：三个热榜源降级 + 归一化去重 + 本地词库兜底；随机目标比例按账号隔离，
  避免一天只跑一次的全局状态误跳过其它账号。
- **报告问题入口进侧栏**：左侧边栏补上带甲虫图标的「报告问题」按钮，点击可定位到日志导出分区。
- **关于页新增参考项目致谢**：补上 MRS助手 作者主页与项目文档链接，并同步第三方声明。

### 修复

- 桌面任务的调试端口参数曾拼成四横线、且环境变量通道在 MSIX 应用上失效，现改为
  `--edge-webview-switches` 宿主参数 + 环境变量双通道。
- 冷启动时「端口先就绪、主窗口还没出现」的竞态：改为重新枚举页面等主窗口，不再反复重启应用。
- 英文 punchcard 进度解析失败导致任务被误判为冷却期并拉黑一整天。
- 兑换类「最后领取」阶段自动化点不动，现直接跳过并计入「需人工领取」，不再每天白试。
- 领取日志编号、跨轮渲染失败累计、一轮只做一项等问题。
- 自检里几条「只数标签 / 只 grep 常量」的假守卫改为真检查，并新增离线反例回归。

### 升级提示

- **运行桌面任务时，会先关闭并重启你当前开着的 Rewards 桌面应用**（为了拿到干净的调试实例）。
- 直接覆盖安装即可，配置与账号数据不受影响。
- 桌面任务入口默认是关闭的，需要到「任务全局设置 → 桌面应用专属任务」自行打开。

## 0.16.0

发布日期：2026-11-06 · Windows 安装包 `MS-Rewards-Auto-Setup-0.16.0.exe`

本版整合了内部测试号 `v0.15.11.1` 的全部改动（该号仅本地打包验证、**未公开发布**），
是 0.15.10 之后的第一个正式版本。重点是补上「立即领取」与「报告问题」两个入口，
并修掉「点了领取但积分不涨」这条链路上的多处问题。

### 新增

- **账户详情页「🎁 立即领取」**：立即检查是否有积分待领取，有就立刻领掉。
  只做领取这一件事，不跑整条任务链；不受「定期收取积分」开关、定时节奏、
  阈值、今天是否失败过的影响，也不写任何时间戳（不污染定时间隔计算）。
  结果同时写账号日志并推送一条「🎁 立即领取结果」。
- **收取节奏新增「遵循下方阈值执行(默认)」**：三种模式互斥，各自只显示自己的输入框
  （阈值 300 分 / 间隔天数 / 每天几点），选其它两项时阈值框隐藏。
  选中阈值模式后后台定时节奏真的跳过，选项不是摆设。
- **软件设置 → 更新下面「报告问题」**：一键导出日志
  - 时间段：今天 / 24h / 48h / 72h / 本周 / 本月 / 所有 / 自定义
  - 自定义时年月日排成一行并带展开动画；**没有日志的日期置灰**
  - 脱敏开关默认关闭，开启后隐藏账号 ID 与推送地址里的密钥
  - 导出 zip，文件名自动附加当前时间与内容哈希；先弹保存位置对话框
  - 完成后弹免责提示；Web/Docker 版由浏览器下载
  - ZIP 自行实现（deflateRaw + 手写结构），不引入新依赖

### 修复

- **领取点错整张卡片 / 对话框误判**：候选池扩到可点的 div/span，打分排序让
  含数字或「可领取」字样的整卡降权；去掉 `[data-rac]`（React Aria 通用属性）误判，
  遍历全部对话框并补英文匹配；新增 iframe 兜底；候选清单打进日志。
- **手动领取「没有日志、也不推送」**：手动入口不经 runner，漏了 `logger.setContext()`，
  日志只落 app.log 而不进账号缓冲 → 详情页一片空白；汇总推送只挂在 runner 末尾 →
  手动领取一条都不发。现均已补齐，且推送渠道异常不影响领取结果。
- **确认按钮以数字开头导致 0 命中**：真实按钮文案是 `2,845 待领取 领取积分`，
  旧正则要求以「领取」开头，随后兜底误点导航栏「兑换」，积分纹丝不动。
  现改为 strong/weak/deny 分级匹配（主文档 / iframe / 落地页共用一份），
  三处统一真实鼠标点击，落地页规则收紧。
- **IP 查询失败原因被「空响应」吞掉**：`httpRequest` 出错不抛异常、只返回 `error`，
  四个解析函数却只看 `text`。现按「传输失败 → HTTP 错误码 → 真·空正文」分级报错，
  非 JSON 响应会提示可能被劫持。

### 未变

- 桌面 Rewards 应用专属任务**仍暂缓上线**：入口置灰并标「测试中 · 延迟上线」，
  探测与执行都按闸门拦住，推送汇总不输出该行。

> 逐条诊断过程与技术细节见下方 `0.15.11` 内部测试记录。

## 0.15.11（内部测试号，未公开发布）

> **内部测试版（build 1，显示 v0.15.11.1）**：仅本地打包安装验证，未打 tag、未建 Release、未推送镜像。
> 该版本号**从未公开发布**，以下全部变更已随 0.16.0 一起发布；此段保留作为技术诊断记录。

发布日期：2026-11-06（本地构建） · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.11.1.exe`

### 新增（2026-11-06 用户提的三项）

- **账户详情页「🎁 立即领取」**：立即检查是否有积分待领取，有就立刻领掉。
  只做领取这一件事，不跑整条任务链；**不受**「定期收取积分」开关、定时节奏、
  阈值、今天是否失败过的影响，也不写任何时间戳（不污染定时间隔计算）。
- **收取节奏新增「遵循下方阈值执行(默认)」**：三种模式互斥，各自只显示自己的输入框
  （阈值 300 / 间隔天数 / 每天几点），选其它两项时阈值框隐藏。
  选中阈值模式时定时节奏不再执行，只按金额触发。整块仍常驻可见，
  开关关闭时提示「不会生效」而不是把入口藏起来。
- **软件设置 → 更新下面「报告问题」**：一键导出日志
  - 时间段：今天 / 24h / 48h / 72h / 本周 / 本月 / 所有 / 自定义
  - 自定义时展开起止日期行（年/月/日），**没有日志的日期置灰**
  - 脱敏开关**默认关闭**，开启后隐藏账号 ID 与推送地址里的密钥
  - 导出 zip，文件名自动附加当前时间与内容哈希；先弹保存位置对话框
  - 完成后弹免责提示（隐私风险 / 勿随意分享 / 作者免责）
  - 桌面版走原生保存框；Web/Docker 版返回 base64 由浏览器下载
  - ZIP 自行实现（deflateRaw + 手写结构），不引入新依赖

### 界面（2026-11-06 晚）

- **报告问题 → 自定义时间段**：年 / 月 / 日三个下拉改为**同一行**
  （`.compat-select` 默认 `width:100%`，之前各占一整行），按比例分宽；
  「该日期没有日志」提示单独占下一行，不再挤压下拉。
- 选「自定义」时日期区改为**带动画展开**：常驻 DOM +
  `grid-template-rows: 0fr→1fr` 高度过渡 + 淡入位移，切走时同样平滑收起
  （条件渲染只能做「出现」，做不了收起）；三个下拉依次淡入。
  尊重系统「减少动画」偏好；关闭态 `visibility:hidden`，不会被 Tab 误聚焦。

### 修复（2026-11-06 手动领取「没有日志、也不推送」）

- **日志其实写进了 `app.log`，但没归属账号**：`logger` 是全局单例，`write()` 只有在
  `currentAccount` 非空时才写账号缓冲与账号历史。手动入口不经 `runner`，
  漏了 `logger.setContext(id, name)` → 日志没有 `[账号名]` 标签，
  账户详情页按 id 取日志拿到空数组。现已设上下文并在结束时 `clearContext()`。
- **结果推送缺失**：汇总推送只在 `runner.js` 末尾 `sendSummary()`，手动领取绕过它。
  现改为成功 / 无待领 / 失败统一推一条「🎁 立即领取结果」，版式仍由
  `withAccountHeader` 统一拼装；推送渠道异常只记日志，不影响领取结果。
- **顺带修掉领取仍不生效**（本轮日志给出了真实按钮文本）：确认按钮是
  `2,845 待领取 领取积分`，旧正则要求以「领取」开头 → 0 命中，
  随后兜底误点导航栏「兑换」，积分 2845→2845。现改为分级匹配
  （strong / weak / deny 单一真源，主文档、iframe、落地页共用），
  并且三处都改成真实鼠标点击；落地页规则收紧，不再点「兑换」。

### 修复（2026-11-05 领取不生效）

这一版主要是修**领取积分点了不生效**（2026-11-05 用户实测 `可领取 2842 → 2842`）：

### 修复：领取入口点错 + 确认弹窗认不出

- **点错整张卡片**：页面上没有文本恰好是「领取」的按钮时，旧逻辑退回「包含匹配」，
  唯一候选变成整张「可领取 2,842 领取」卡片；「面积最小」排序在只有 1 个候选时无从比较，
  点卡片等于没点。现在候选池扩到 div/span（要求确实可点），按文本长度 + 面积打分，
  **含数字或「可领取」字样的整卡加 2000 分重罚**，并把候选清单打进日志 + 整卡告警。
- **确认弹窗误判**：选择器里的 `[data-rac]` 是 React Aria 挂在所有组件上的通用属性，
  `find()` 取第一个可见元素常常是空壳（日志表现为「出现对话框但没找到确认按钮：」冒号后空白）。
  现在只认真正的对话框语义标记，遍历全部候选，按钮清单写进日志，并补英文 `Claim/Redeem/OK`。
- **落地页兜底被跳过**：旧条件在「弹窗误判 + 仍在 dashboard」时整段不执行，已改为
  `shouldTryLanded`，并新增 iframe 内查找（Rewards 兑换弹窗常嵌 iframe）。
- 两处失败日志补引导语，指向本轮候选清单。

> ⚠️ 未登录账号实测真实页面 DOM（遵守「不登录他人账号」）。页面改版后按钮的真实形态
> 要靠本地安装后下一轮运行的「候选清单」日志确认——这正是本次本地测试包的目的。

### 其它

- IP 查询失败不再一律报「空响应」：超时 / DNS / TLS / HTTP 429 / HTML 拦截页分别报错
  （见 0.15.10 之后的提交）。
- 桌面 Rewards 应用专属任务仍暂缓上线（入口置灰并标「测试中 · 延迟上线」）。

## 0.15.10

发布日期：2026-11-04 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.10.exe`

修 0.15.9 的两个界面问题：**「攒够多少分就提前领」没有入口**，补上后又**只有个裸数字看不懂**。

### 修复

- **补上「阈值补领」入口**：后端从 0.15.9 起就有「每天首次运行 / 收工各查一次可领取金额，
  攒够阈值就立刻领掉」的逻辑（默认 300，独立于「每隔 N 天」的定时节奏），
  但设置页一直没有对应输入框 —— 用户只看到「收取节奏 / 每隔 N 天」，
  自然会问「检测到 300 积分领取怎么没有」。
- **该入口不受「定期收取积分」开关遮蔽**：开关关闭时也显示，并提示「本项不会生效」。
  （原来整块节奏配置都藏在开关里，开关没开时连有这个功能都看不到）
- **修一处静默 bug**：阈值收口原为 `Number(x) || 0`，旧配置缺字段时
  `Number(undefined)=NaN` → `0` → 判定「阈值补领已关闭」，等于给存量用户凭空关掉该功能，
  且界面上看不到、无从发现。现改为：字段缺失/非数字回落 **300**，
  只有**显式 0** 才是用户主动关闭（主进程同步同一规则）。
- **输入框加单位与含义说明**：改为「攒够多少积分就立刻领（阈值补领）」+ 框内单位「分」，
  并随当前值提示（`>0` 显示「攒够 N 分就提前领；填 0 可关闭」，`=0` 显示「已关闭，填正数可恢复」）。
  同时修掉单位样式：`.compat-input-affix` 原本用 `var(--muted)`，深色玻璃底上几乎看不见。

### 说明

- 桌面 Rewards 应用专属任务**仍暂缓上线**（入口置灰并标「测试中 · 延迟上线」）。
- 本版改动含主进程与渲染层，**需要重启软件**。

## 0.15.9

发布日期：2026-11-04 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.9.exe`

安全相关的一版：补齐弱密码/启动密码/Windows Hello 解锁，纠正上一版做反的兜底开关，
并把「桌面 Rewards 专属任务」暂缓上线。详细说明见 `release-notes/0.15.9.md`。

### 新增

- **取消普通浏览器兜底**：勾选后不许回落普通 Chromium，指纹浏览器不可用则本轮任务报错停下；
  未启用指纹浏览器时不允许勾选。Docker 不生效（容器里本就只有镜像内置内核）。
  （上一版误做成「停用内置内核改用普通 Chromium」，方向相反，已重做）
- **允许弱密码（不推荐）**：开启后密码规则放宽为「总长度 ≥6 位且同时含字母与数字」，
  引导页与设置页均可设置，开启前弹窗告知安全性降低。默认仍为强密码规则。
- **下次启动时需要输入密码**：开启后跳过系统钥匙串自动解锁；**解锁成功后自动关闭**。
- **Windows Hello（PIN / 指纹）解锁**：系统级弹窗验证后解锁保险库；仅 Windows 桌面版，
  Web/Docker 恒不支持。注意它是「授权门」——系统不返回 PIN 本身，验证通过后仍从钥匙串取密钥。

### 修复

- 设置页手写 `position: fixed` 遮罩被内容容器的 `transform` 顶到视口外，弹窗不可见 → 改用 portal `Modal`。
- PIN 弹窗被应用窗口压住（实测 Z 序 0=应用窗 / 1=PIN窗）→ 主动把系统窗提到前台；
  应用自己置顶或 `blur()` 都会让情况更糟，两种做法均已实测排除。
- 「验证已通过，但本机没有可用的免密凭据」：旧 DPAPI 密文解不开 → 自动清理失效凭据并重建。
- 「立即锁定」会顺手删掉免密凭据，导致锁定后再也用不了 PIN → 锁定只清内存密钥，删凭据独立成明确入口。

### 暂缓上线

- **桌面 Rewards 应用专属任务**：入口置灰并标注「测试中 · 延迟上线」，
  主进程探测与执行全部拦住（老配置开关为开也不会运行），推送汇总不再输出该行。

## 0.15.8

发布日期：2026-10-28 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.8.exe`

修 0.15.7 引入的一个**容器部署回归**（只影响 Docker，桌面版无变化）：
映射了 GPU 的宿主升级后 **WebGL 会变成不可用**，比升级前（SwiftShader 软件渲染）更糟。

### 一、修复：容器里「加了 Vulkan 参数但没权限」→ WebGL 不可用

**现象**（NAS 实测，0.15.7 镜像 + `devices: /dev/dri`）：WebGL `getContext('webgl')` 返回 `null`，
GPU 报 `ANGLE (Mesa, Vulkan 1.3.230 (llvmpipe (LLVM 15.0.6 256 bits)), llvmpipe)`、`opengl: unavailable_off`。

**根因**：容器内 `/dev/dri/renderD128` 的属组是**宿主的 GID**（NAS 上是 `root:105`），
容器里既没有这个组名、运行时的 `node` 用户也不在其中 → 打不开渲染设备 → ANGLE 只能挑
lavapipe（软件 Vulkan），而 lavapipe 走不出的路径让 WebGL 直接不可用。
**同一套参数以 root 跑却完全正常**（`ANGLE (AMD, … (RADV RENOIR), radv)`、`opengl: enabled_on`），
所以光看「加了参数」的日志发现不了 —— 这也是 0.15.7 没测出来的原因（当时手工验证用的是 root）。

**修复**（`docker/entrypoint.sh`）：启动时按设备真实 GID 建组（如 `dri105`）并把 `node` 加进去，
再用 `gosu node test -r <设备>` **实测能读**，才追加 `--use-gl=angle,--use-angle=vulkan`；
读不到就不加参数（保持 SwiftShader，至少 WebGL 还在）。日志会明确打印走的是哪条路。

**验证**（NAS，以运行时的 `node` 身份，非 root）：

| 条件 | WebGL 渲染器 | GPU 状态 |
|---|---|---|
| 修好后 + 自动追加参数 | `ANGLE (AMD, Vulkan 1.3.230 (AMD Radeon Graphics (RADV RENOIR)), radv)`，maxTex 16384 | `opengl: enabled_on`、`gpu_compositing: enabled` |
| 不带参数（对照） | `ANGLE (Google, … SwiftShader Device (Subzero), SwiftShader driver)` | `opengl: disabled_off`，但 **WebGL 可用** |

守卫：selfcheck 新增断言锁死「按 GID 建组 + usermod + gosu 实测可读」（已做反例验证）。

### 二、修复：`docker restart` 后图形会话起不来

`restart: unless-stopped` 的崩溃自动重启、或手动 `docker restart`，都不会清 `/tmp`；
残留的 `/tmp/.X1-lock` 让新 Xvnc 直接退出（日志 `A VNC server is already running as :1`），
表现为容器起来了、但「去登录」打不开图形会话。现在启动前会先判断没有活着的 Xvnc，再清锁。

### 三、说明

- 只改了 `docker/entrypoint.sh` 与文档，**桌面版行为与 0.15.7 完全一致**（内核 155、任务逻辑、依赖版本都不变）；
- 没映射 `/dev/dri` 的部署不受这两处影响，但建议一并升级（重启清锁对它们同样有用）；
- `docker/README.md`「十、容器内硬件 GL」补了这段权限说明与日志样例。


## 0.15.7

发布日期：2026-10-28 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.7.exe`

一个纯安全更新版本：把 Dependabot 挂着的 **21 条告警（10 high / 8 medium / 3 low）清零**，
**无功能变更**。全部改动都在现有 semver 范围内升 patch 版，`package.json` 的依赖范围没动，
只有 `package-lock.json` 变化。

### 依赖安全升级

| 包 | 旧 → 新 | 告警 | 内容 |
|---|---|---|---|
| `undici` | 6.29.0 → **6.29.1**<br>7.30.0 → **7.30.1** | 9（5 high） | TLS 证书校验被丢弃导致**绕过**、跨源重定向缓存投毒、TLS 1.2 重协商 DoS |
| `vite` | 8.3.2 → **8.3.5** | 6（1 high） | `launch-editor` 的 `fs.existsSync()` 检查在 Windows 上可绕过 → 任意命令执行；`server.fs.allow` 越界读 |
| `fast-uri` | 3.1.8 → **3.1.9** | 4（2 medium） | 百分号编码 scheme 解码导致 URI scheme 欺骗、host canonicalization 绕过 |
| `electron` | 44.5.1 → **44.10.0** | 1（high） | 针对 eMudhra 中间证书被入侵的缓解（Chromium 侧） |
| `http-cache-semantics` | 4.2.0 → **4.3.0** | 1（high） | `max-stale` 处理不当 → 跨用户缓存响应泄露 |

说明：

- `undici` 6.x / 7.x 两个分支各有一份（6.x 来自 `electron-builder → @electron/rebuild → node-gyp`，
  7.x 来自 `electron → @electron/get`），都升到了各自的修复版；
- 升级只影响构建工具链与 Electron 外壳，**运行时任务逻辑、指纹参数、内核版本都没变**；
- 门禁与上一版一致：typecheck 0 error、selfcheck 992/0、verify:pack 70/70；
- 顺带记一笔：`npm audit` 在 npmmirror 源上不可用（镜像不支持 audit 端点，返回
  `[NOT_IMPLEMENTED]`），所以本轮是按 Dependabot 告警里的修复版本定向 `npm update` 的。


## 0.15.6

发布日期：2026-10-28 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.6.exe`

一个「环境真实性」版本：环境拟真内核升到 **Chromix 155**，容器部署补齐**硬件 GL**（WebGL 不再是
SwiftShader 软件渲染）。两件事都不改变任务逻辑，只让浏览器更像一台真实的机器。

### 一、内核升级：Chromix 154.0.8037.57 → 155.0.8059.79

上游 2026-10-20 发布，231 个 patch。与本项目相关的修复：**启动时区同步**（本项目靠
`--fingerprint-timezone` 伪装时区，之前有启动阶段取到宿主时区的窗口）、PNG 导出、
`WebString::FromUtf8`。

**真机验证**（解压后的 `chrome.exe` FileVersion = 155.0.8059.79，SHA256 与上游 digest 一致）：

- `login.live.com` / `rewards.bing.com` / `www.bing.com` 三域正常加载，渲染进程**零崩溃**；
- 伪装生效：UA `Chrome/155.0.x`、brands `Google Chrome/155`、tz `Asia/Shanghai`（−480）、
  lang `zh-CN`、`webdriver=false`、plugins 5、cores 8；
- **154 vs 155 逐项对照**（WebGL / Canvas / Audio 矩阵，含同种子的 canvas 噪声哈希）**完全相同**
  → 存量账户的指纹不会因为这次升级发生突变。

`--fingerprint-*` 的 flag 契约无破坏性变更，启动参数不用改。同步的落点：`src/fingerprint-browser.js`
的 `ENGINES`、`docker/Dockerfile` 的 `FPCB_VERSION`、`THIRD_PARTY_NOTICES.md`、`README.md`、
关于页 / 内核面板文案，以及 selfcheck 里「故意断言具体版本」的那组守卫。

Docker 镜像重建后会自动预装 155；存量用户在面板里点一下即可换新（旧内核不影响任务运行）。

### 二、容器部署：WebGL 从 SwiftShader 换成真显卡

**现象**：Docker 里 WebGL 报
`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)`，
`opengl: disabled_off` —— 明写的「软件渲染」，比字体、canvas 那些细节更早暴露非真人环境。
即使 `/dev/dri` 已经透传、`gpu-backend=compatibility` + 显式 vendor/renderer 也压不住
（上游规则：软件上下文保留真实身份）。

**根因**：镜像里没有 Vulkan ICD（`/usr/share/vulkan/icd.d` 不存在），ANGLE 只有内置 SwiftShader 可用。

**修复**：

- `docker/Dockerfile`：apt 清单加 `mesa-vulkan-drivers` + `libvulkan1`（提供 RADV / ANV）；
- `docker/entrypoint.sh`：探测到 `/dev/dri/renderD*` 才追加 `--use-gl=angle,--use-angle=vulkan`。
  **刻意不写进默认参数**——实测无 `/dev/dri` 时加这两个参数会让
  `getContext('webgl')` 直接返回 `null`（WebGL 完全不可用，比软件渲染更糟），
  而 compose 的 `devices` 默认是注释状态。想强制回软件后端可设 `MS_REWARDS_GPU_VULKAN=0`。

**效果**（NAS，AMD 核显）：
`ANGLE (AMD, Vulkan 1.3.230 (AMD Radeon Graphics (RADV RENOIR)), radv)`，maxTex 16384，
`opengl: enabled_on`、`gpu_compositing: enabled`。此后再叠 `compatibility` + 显式 GPU 身份也生效。

`docker/README.md` 新增「十、容器内硬件 GL」（三场景对照表 + 三条硬规则）；
selfcheck 新增 3 条守卫（apt 含两包 / entrypoint 有探测 / 默认值不含该参数），均做过反例验证。

### 三、注释与文档订正

- `src/browser.js`：订正「种子统一生成插件 / CPU / 内存」的不实注释（实测 plugins 为原生、
  CPU/内存是固定默认值）；补注 **headful 必须 `viewport: null`** —— Chromix 的 screen 几何跟随
  传给 renderer 的 viewport，给固定值等于把 screen 锁死（实测默认 1280×720 会让窗口比屏幕还大）。
- 指纹覆盖复核：容器内真实形态下 screen 为 1920×1080 / avail 1920×1032 / DPR 1，与桌面版一致。


## 0.15.5

发布日期：2026-10-25 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.5.exe`

一个法律文本修复版本：恢复声明与用户条款中的 Microsoft 真实商标名。

### 一、修复：声明与用户条款误用脱敏商标名

**现象**：初始化向导声明页显示「本软件非**MS**官方授权产品」。

**根因**：此前做品牌脱敏（产品自称「微软/Microsoft」→「MS」）时，误伤了
**免责声明、隐私政策、服务条款**里的真实商标名。这类法律文本中提及的权利主体
必须使用真实商标（Microsoft、Microsoft Corporation、Microsoft Rewards），
改成「MS」在法律上站不住。

**修复**（规则：所有声明和用户条款里面不能改）：

- 声明横幅恢复「本软件非 **Microsoft** 官方授权产品」（向导声明页 / 关于页 / README）；
- 隐私政策恢复「代替您访问 **Microsoft Rewards** 页面完成签入」「本软件会访问
  **Microsoft** 的官方服务……受 **Microsoft** 自身隐私政策约束」；
- 服务条款恢复「**Microsoft Rewards** 的页面结构、接口与风控策略随时可能变化」；
- 关于页 / README 的归属声明保持「与 **Microsoft Corporation** 无任何关联」；
- 安装包 EULA（`build/license.txt`）本来就正确，未改动。

**守卫**：selfcheck 新增 4 条断言锁死——声明横幅写法、用户条款三件套保留真实
商标名、条款文本无「非MS官方」类替换残留、EULA 保留 Microsoft Corporation /
Microsoft Rewards。已做反例验证（注入旧值 3 条精准变红）。

### 二、口径不变

产品自称仍统一用「MS」（MS Rewards Auto），品牌脱敏规则只作用于产品自称，
不再触碰任何声明 / 免责 / 用户条款 / 商标归属文本。

## 0.15.4

发布日期：2026-10-18 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.4.exe`

一个「好看了一点」的视觉版本，外加一个「显示不全」的修复。登录页与初始化向导的
背景重做为流场艺术视觉；推送里的运营商名不再被砍成半截。

### 一、登录页 / 初始化向导背景：流场视觉

背景重做为参考稿 `flow-field-art.html` 的视觉：

- 3D Perlin 噪声场（z 轴随时间演化）+ 6000 粒子 typed-array 驱动，日落八色渐变；
- 粒子按生命值三档透明度，`lighter` 合批描线；
- 新增 `.flow-vignette` 暗角层（压四角、焦点收中心，不拦交互）；
- 底色 `#120e18` → `#07070c`，对比更沉；
- 互动只保留指针尾流 —— 参考稿的种子重生成 / 保存 PNG / R/S 快捷键 / 信息面板
  **刻意不加**：登录页要输主密码，快捷键会抢输入。

作用范围仅限登录前（登录页 / 初始化向导）。按既定规矩，流场不会出现在登录后的
主界面。

### 二、修复：推送运营商名显示不全

**现象**：推送里「🏢 Hytron Network Services Limi…」——运营商名被砍成半截。

**根因**：`src/ip-lookup.js` 的 `normIsp()` 按字符数硬截断到 28：
`Hytron Network Services Limited` 是 31 个字符，被砍成
`Hytron Network Services Limi…`，与用户收到的推送一字不差。

该截断源自**旧版式**——当时 IP / 归属地 / 运营商挤在同一行（钉钉窄屏会折行），
所以给运营商留了很小的额度。2026-10-09 改版后三项已各占一行，运营商独享整行
宽度，28 字符的紧箍咒没有存在必要；且按字符数（而非显示宽度）截断对英文偏严、
中文偏松，本身也不自洽。

**修复**：删除长度截断，只保留「剥 AS 号」与「多值取第一个」两步；函数注释
写明移除原因与日期，防止后人加回。另新增一条自检守卫（运行时断言 + 正则反例），
任何形式的「按长度截断」写法都会让门禁变红。

### 三、工程：CI 发布链路加固

v0.15.3 发布当天的事故复盘（维护者手动 `gh release create --latest` 抢先发布了
**未签名**正文，所有客户端验签失败拒绝更新，而 CI 全绿无人察觉）：

- release job 的 checkout 增加 `fetch-tags` —— 默认 `--no-tags` 会让 CI 把草稿
  建到 `untagged-<sha>` 上，签名正文根本进不了线上 Release；
- 新增守卫：tag 上已有**已发布**的 Release 直接抛错，逼人工介入 —— 发布必须是
  「CI 建草稿 → 人核对 → 点 publish」这一条路。

### 四、守卫

selfcheck 增至 **985 项**：新增「ISP 归一化不再按长度截断」守卫（运行时断言 +
两条正则反例，反例验证变红后才合入）。

## 0.15.3

发布日期：2026-10-12 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.3.exe`

一个「对不上」的修复版本。核心是一个会让**推送明细和汇总对不上**的真 bug：
签入明明拿到 5 分、推送也写着「+5 分」，同轮运行的汇总却只显示「已签入」。
另附上一批界面打磨与守卫加固。

### 修复：签入分数「推送显示、汇总不显示」

**现象**：签入推送「✨今日签入奖励：5」，同轮汇总「📅 签入: 已签入」——同一轮运行两套数据。

**根因**：`state.js` 的 `setTaskDone()` 第一行 `load()` 无条件重读磁盘、覆盖内存，
而任务代码的写入顺序是「先写字段、后标完成」：

```js
state.get().signPoint = Math.max(0, point || 0);  // 内存写入 5
state.setTaskDone("sign", …);                     // load() 把 5 冲回磁盘旧值 -1
```

推送用**局部变量** `point`（所以显示 5 分），汇总读 `state.get().signPoint`（所以是 -1）。
阅读 / 每日活动 / 积分活动 / 搜索共 10 处调用全是同一顺序，同模式字段都可能被冲。

**修复**：`setTaskDone` 改用 `get()`（仅缓存为空时才读盘），不再覆盖同进程内已写入的值。
另补 6 条自检守卫（5 条行为级跑真实状态序列 + 1 条静态锚定），反例验证全部变红后才合入。

### 界面：更新类弹窗定宽 + 「知道了」收尾

- 确认框统一走 `MODAL_WIDTH` 档位，更新日志 / 更新提示三个裸 dialog 挂 `.compat-modal--lg`
  定宽 780px —— 长更新日志不再顶满屏宽，文字行宽回到易读区间。
- 更新日志弹窗底部新增蓝色「知道了」按钮，看完一键收尾，不用再去右上角找 ×。

### 其他

- selfcheck 增至 981 项：新增「主进程 JS 语法解析」守卫（三类真实语法错反例验证）与
  本轮 6 条 `setTaskDone` 守卫 —— 前者补上「主进程语法错带着全绿溜进提交」的门禁漏洞。

## 0.15.2

发布日期：2026-10-11 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.2.exe`

一次「补地基」的版本。三个新大件：**安全中心**（路径边界 / 操作审计 / 三档策略）、
**更新包签名**（防供应链投毒）、**推送设置重构**（编辑弹窗 + 供应商状态点）；
另有跨客户端汇总、钉钉加签 @人，以及一批修复。

### 新：安全中心（三层）

**第一层 · 路径边界** —— 修了三个现在就存在的真问题：

- `storage-path.resolve` 是纯 `path.join`，`..` 会被正常拼接 —— 全项目 49 处
  删除操作共用它。现在越界即拒。
- 账户 id 未校验：`remove(id)` 收到 `..` 就是递归删除 accounts 之外的目录。
  现在要求 36 位小写 UUID，按 id 拼路径统一收口到一个出口。
- 界面传来的安装包路径直接交给 `shell.openPath`，现在必须落在 updates 目录内。

**第二层 · 操作审计** —— 回答「这软件到底动了我什么」：越界被拒、账户删除、
依赖安装（全项目唯一会触发 UAC 的操作）、指纹包装解压、导航拦截与安装包路径
拒绝，六类落点全部落审计日志。三条自我约束：写失败绝不抛（旁路不能带崩主流程）；
不假装防篡改；默认过滤程序自己的缓存目录，免得刷屏把真记录淹掉。

**第三层 · 三档策略** —— `ask`（拒绝 + 留待办：桌面软件没有「等待审批」的
交互位置）/ `auto`（默认，放行但记审计）/ `full`（全放行）。策略不覆盖路径
边界：越界在任何档位都被拒，`full` 档下也照样记审计。

### 新：更新包 Ed25519 签名（供应链）

原来的哈希校验是**防损坏，不防投毒**：能改 GitHub Release 的人可以把 exe 和
SHA256 一起换掉，校验就成了自己证明自己。现在发布说明里带一段 Ed25519 签名
（HTML 注释，不影响阅读），公钥硬编码在客户端内，私钥只在 CI。签名对不上、
keyid 不认识、文件名对不上，一律拒绝更新（fail-closed）。验签通过的哈希由主
进程缓存，下载时只认缓存 —— 界面上伪造哈希没用。

### 新：推送设置重构

推送通知设置从一长列内联配置改成「标题右侧『编辑』按钮 + 弹窗双栏」：
左栏是各推送通道（企业微信 / 钉钉 / 飞书 / PushMe / Bark）与「推送附加一言」，
右侧是选中项的详细配置；状态点三色 —— 绿=已启用、橙=已配置未启用、红=未配置。
每个通道新增独立启用开关，升级用户的旧配置默认全开，行为不变。

### 新：跨客户端汇总（默认关闭，需自行配置）

多台客户端把完成情况推到同一个钉钉群时，群消息是时间流，看不出谁漏做。
现在可以把一台设为**汇总机**、其余设为**客户端**：客户端定时上报账户状态，
汇总机定期生成结构化报告发进群（也可以手动生成）—— 谁在线、谁做满、
谁漏做一眼可见。在设置「跨客户端汇总」里配角色与地址；**不配置就不启动**。

### 新：钉钉加签认证 + @人

钉钉推送原只有关键词一种安全模式；现在支持加签（HMACSHA256）与 @手机号
（上限 20 个，自动归一化），三种安全模式可同时开。

### 修

- 弹窗宽度改回按 size 档位固定（上一版改成自适应后，内容少的弹窗被撑满）。
- CodeQL 通报的净化链不完整（#18/#19）：裸尖括号剥离补上。
- 渲染进程显式声明沙箱，并补 `will-navigate` 拦截。
- 更新弹窗不再显示发布说明里的签名块：正文里那段 HTML 注释在自己写的 markdown
  渲染里会当普通文本露出来（0.15.0 检查更新时可见）。界面侧统一改用剥掉签名块的
  副本，验签仍用原始正文。
- `bump --check` 假红：会把关于页历史注释里的旧版本号当成真值。已与 selfcheck
  同判法（剥注释 + 认单源导入）。
- 一组守卫强化与新增（主进程 JS 语法解析、fail-closed 逐分支锚定、
  审计锚定调用点等），全部配反例验证。

## 0.15.0

发布日期：2026-10-09 · Windows 安装包 `MS-Rewards-Auto-Setup-0.15.0.exe`

一次以「修错误表述」为主的版本。三条改动看着都很小，但共同点是
**程序在说一些它并不知道的事** —— 要么凭空断言没查到的结论，要么把没跑说成跑了，
要么界面提示与实际行为不符。这类问题不会崩、不会报错，只会让人按错误信息去排查，
所以比崩溃更难发现。

### 修：汇总推送里的两处错误表述

- **签到不再写「已签入（无额外奖励）」。** 微软每日签到的奖励分是**变值**，
  `signPoint` 只在「本次接口调用当场返回了分数」时才拿得到真值；今天已签过
  （走 skip 分支）或跨天重置（修正成 0）这两种情况下拿不到，旧文案却一律断言
  「没有额外奖励」——等于编了一个没查到的结论，会让人以为签到根本不给分。
  现在拿不到分数就只说「已签入」，不修饰。
- **积分活动区分「今日无此任务」与「未运行」。** 旧逻辑只看有没有拿到分数，
  没拿到就一律写「未运行」。但 earn 页当天**确实没有活动**时，任务其实
  正常跑完了（返回已完成 + 0 分）—— 那是「今日无此任务」，不是「未运行」。
  写「未运行」会让人以为程序漏跑去排查故障。
- 顺带：**受单次数量限制只做了一半时**，会写明「还剩 N 个」，不再只显示累计分
  （否则看到「已完成」却下一轮又跑一遍，会以为有 bug）；开关关闭时显示「未启用」。
- 「每日活动」行是同一个毛病，一并修了。

### 修：安装包里登录页左侧空白（dev 模式正常，只有安装版坏）

0.14.x 打包瘦身时为排除本地验证截图，`build.files` 与 `.gitignore` 各加了一条
`*.png` 一刀切，**把登录页插图一起排除了**——这张图从来没进过版本库。
结果 dev 与预览一切正常，只有安装包和别人克隆的仓库里登录页左半是空的。

- 两处都改成「先全忽略 + 显式白名单放行运行时真正用到的图」；
- 加了守卫：**自动扫描源码里所有图片引用**，漏放行就直接报错，不用再靠人记。

### 修：面板不透明度的说明文案在说假话

旧提示写「仅在半透明类预设下有视觉差异」，实际这个滑块**处处生效**
（内容卡默认走的就是消费该变量的那条规则）。改为
「调低让背景更透，调高让面板文字更易读」。

### 修：对外文档里的示例数据自相矛盾

发布说明与更新日志的示例里，IP 换成了演示地址，归属地和运营商却还是真实
VPS 的查询结果，出现「8.8.8.8 + 台北 + 某运营商」这种对不上的内容。
已按实测值更正（8.8.8.8 = 美国 / Google），并加了守卫防止再犯。

## 0.14.14

发布日期：2026-10-09 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.14.exe`

推送版式与内容的一次整体重做，全部在**真实钉钉 / 企业微信 webhook** 上逐条验证过
（`errcode:0`），不是纸面推演。

**修版式：钉钉把多行压成一行**

- 根因是钉钉 / 企微的 markdown **不认单个换行符，只认空行分段**。原先「按空行分段、
  段内用单换行连接」，同一段的多行在钉钉被压成一行 —— 用户名和后面的正文黏在一起。
  现在每一行独立成块。
- 用户名与版本号之间改**两个半角空格**（原为两个全角，窄屏会把版本号挤到下一行）。
- 用户名行不再转成列表项（否则钉钉渲染成圆点），头部与正文之间加分割线。
- 标签从 `**加粗**` 改成 `` `等宽` ``，字段名与值一眼分得开。

**每日一言拆成两个独立开关**

- 原来一个开关同时管「界面显示」和「推送附加」，位置和句子类型也挤在任务设置里。
  现在：界面三件套（开关 / 位置 / 句子类型）搬到**软件设置 → 个性化**，
  推送侧只留一个「推送附加一言」开关 —— **关一边不影响另一边**。
- 老配置会迁移：原来关掉推送一言的用户，升级后不会被默认值悄悄打开。

**企业微信可退回纯文本（默认关闭）**

- 企微群消息能被转发到**微信客户端**，而微信不支持 markdown，收到的是带标记的裸文本。
  新增「企业微信 Markdown 排版」开关，**默认关**，关掉走 `msgtype=text`，标记剥干净。
- 判据用「显式开启」而非「显式关闭」—— 否则老配置缺字段时会被当成没关。

**区域拦截推送信息更全**

- IP 行后面加**运营商**（如 ），判断「是代理节点换了还是
  宽带出口变了」不再只能靠猜；四家 IP 服务各自的运营商字段形态很杂，已归一化
  （剥 AS 号、多值取第一个）。
- 归属地前面加**国旗**；香港 / 澳门 / 台湾是中国的一部分，统一用中国国旗。
- IP / 归属地 / 运营商**各占一行**，行首各带图标，不再挤在一行。
- IP 行加红色标记。**注意**：三家平台里只有企业微信（markdown 模式）支持文字上色，
  钉钉与企微纯文本只能用红色方块 emoji 表达。

**顺带修两处文案 bug**

- 积分目标名叫「每日目标」时会拼成「每日目标**目标**」。
- 达成倍数文案改成「已达成，当前为目标的 N 倍（当前/目标）」，原来「每日目标当前已达成
  42.8 倍目标」很拗口。

## 0.14.13

发布日期：2026-10-08 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.13.exe`

**把「安装」退回成和手动双击安装包一模一样**：软件只用普通权限打开安装包，
UAC 由安装包自己弹，一路点到「下一步 / 安装 / 完成」，不再代为提权、不再静默。

- **为什么回退**：0.14.6 起软件会自己调 PowerShell 提权启动安装包，这条路在实机上
  **连续失败两次** —— 带静默参数时提权进程秒退、安装根本没发生；去掉静默参数后
  仍打不开安装包。两次失败都只能靠猜，链路本身不可靠。
- **顺带修一个隐藏缺陷**：打开安装包失败时，系统是**返回一段错误文本**而不是
  抛异常，原先没有判空 —— 等于把「没打开」当成「打开成功」，界面不给任何提示，
  这正是那两版「点了没反应」的机制。现在会显示真实原因并允许重试。
- **安装窗口默认展开详细过程**：文件列表不再折叠，出错能直接看到卡在哪个文件。

## 0.14.12

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.12.exe`

三处界面修复与一处文案改进，均为实测取证后定位，非推测。

- **「运行平台」不再恒为「未知」**：该字段此前读的是界面层的
  `process.platform`，而界面层是沙箱、压根不存在 `process` 这个全局对象，
  所以永远落到兜底的「未知」。现由主进程下发真实平台。
- **更新日志弹窗居中**：窗口是「铺满整屏」的容器（此前实测 1032px 宽），
  真正决定视觉位置的是里面的面板（680px 且无margin），于是被顶到左边缘
  （实测居中偏差 -176px）。现已让面板真正居中（偏差 0）。
- **目标达成后补充「距离下一阶段还差多少」**：此前只写「当前已达成 N 倍目标」，
  看不出接下来还要攒多少，容易让人以为已经到顶。现补上差值。
- **目标卡字号按格子宽度自动缩放**：文案变长后不再把单个卡片撑高，
  同排卡片保持齐平（实测 15px → 11px，行数 2.9 → 1.4）。
- **进度文案补分隔空格**：「已获得19728还差272积分」→「已获得 19728，还差 272 积分」。

## 0.14.11

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.11.exe`

**修复「点安装新版本没反应」** —— 从 0.14.6 起安装一直是后台静默执行，
出问题时不弹 UAC、没有安装窗口、软件直接关闭，全程零线索。本版改回交互式安装。

- **安装改回有窗口**：点「安装新版本」→ 弹 UAC → 弹出安装窗口并显示详细文件
  列表 → 装完由完成页的「运行」按钮自动打开新版。
- **静默失败的根因**：静默模式失败时**没有任何窗口承载错误信息**，系统侧照样
  返回成功，于是表现为"界面零反馈 + 软件自己关掉"。实测确认安装根本没发生
  （安装目录文件时间戳仍是上一次构建时刻），而手动安装同一个包完全正常。
- **细节面板默认展开**：出错时能直接看到卡在哪个文件，而不是只剩一个进度条。
- 新增 2 条自动检查，防止以后有人把安装"优化"回静默（都已做反例注入验证）。

## 0.14.10

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.10.exe`

按反馈重排「软件设置 → 浏览器」里环境拟真面板的字段布局，此前该区域字段
顺序混乱、控件挤在错误的位置。纯界面调整，不改任何运行逻辑。

- **两张内核卡片并排同一行**：内核选择改为占满整行的卡片视图，「当前 / 备用」
  二选一一眼可见，不再被多列栅格挤成上下两张。
- **「只保留单个内核」开关独占一行**：此前它混在内核卡片与输入框之间，
  既不像开关组的一部分，也不属于内核卡片，看着最突兀。
- **三个下拉菜单放一起**：浏览器品牌 / 声明操作系统 / 下载镜像源归到同一行。
- **拟真种子下移**，与 CPU 核数同在最后一行。

## 0.14.9

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.9.1.exe`

修复 0.14.8 引入的**启动黑屏**，以及更新链路的两个老毛病。

- **黑屏根治**：0.14.8 改「版本号统一来源」时，一段`useState` 被误放到模块顶层。
  React 只在组件渲染期间提供 dispatcher，顶层调用会让整棵界面树不渲染 —— 窗口
  只剩背景色，看起来就是纯黑。该问题**类型检查与构建都不报错**，只在运行时炸。
  已加自动检查：扫描全部前端源码，模块顶层出现 React hook 即判失败。
- **不再重复下载同一个安装包**：「已下好待装」的判定此前要求版本号字段同时非空，
  而该字段因为渲染层没传参一直是空的 —— 于是每次启动都判「没下好」并重下一遍
  100MB 的包（实测日志里连下三次）。现已修正为只看安装包本身，版本号缺失时从
  文件名反解。
- **点「立即安装」打不开有据可查**：此前启动安装器的输出被完全丢弃，界面上表现为
  「点了没反应」、日志里也查不到原因。现在会记录启动失败的真实原因。
- **代码扫描恢复**：删除了与 GitHub 内置扫描配置互斥的工作流文件，
  两者并存会导致每次扫描都失败。

门禁：类型检查 0 错 · 自检 824 通过 / 0 失败 · 安装包校验 70 项。

## 0.14.8

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.8.1.exe`

修复「同一个窗口里标题栏与侧边栏显示的版本号不一样」，并清掉最后一条 CodeQL 告警。

- **版本号单一来源**：此前标题栏显示 `v0.14.6.1`、侧边栏左下角却显示 `0.14.5`。原因是版本号有两套来源——标题栏读运行时 `package.json`，而侧边栏与关于页用的是前端**打包时烧进 JS 的常量**，改了版本号但没重新构建前端就会停留在旧值。现已新增运行时版本号通道，侧边栏、关于页、更新面板、更新弹窗四处统一向主进程取真值，编译期常量仅作预览环境的回落。
- **CodeQL `js/prototype-pollution-utility`**：深合并函数补上 `hasOwnProperty` 显式守卫。仅在循环里跳过危险键并不足以让静态分析认账。
- **CI 守卫的测试数据入库**：一条校验发布说明语法的守卫把样本放在了被 `.gitignore` 排除的目录，导致本地恒绿而 CI 恒红。样本已移入 `scripts/fixtures/`，并新增前置守卫把「读不到样本」与「语法不支持」两种失败区分开。

门禁：typecheck 0 错 ·自检 811 通过 / 0 失败 · 安装包校验 70 项。

## 0.14.7

发布日期：2026-10-07 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.7.1.exe`

本版四件事：根治**自动更新下载卡死**、清掉 GitHub Code scanning 的 **15 条安全告警**、
把**双内核切换**从下拉框改成一眼可见的卡片、以及修掉**弹窗不居中 / 安装包被系统拦截**
两个界面与安装体验问题。

### 【修复】自动更新下载不再卡死（本次最影响体验的一条）

弱网下点「下载更新」经常停在某个百分比不动，进度条再也不走，界面也没有任何报错 ——
只能关掉重来。根因有三层，本次一并解决：

- **空闲超时**：连接半死时 `fetch` 不报错也不返回，程序就在那里永久等待。
  现在**30 秒收不到任何字节就判定停滞**，自动断开并换下一个镜像节点。
- **断点续传**：失败、换源、甚至手动取消后重新下载都从断点继续，不用每次从 0 重来。
  （镜像忽略 Range 请求时会自动识别并整体重下，不会拼出坏文件。）
- **写盘错误立即失败**：磁盘写满/权限不足时立刻报错，而不是干等一个永远不来的回调。

另外补了安装包完整性校验：某些镜像出错时会返回 **200 状态码 + 一个 HTML 错误页**，
体积还特别小——这种「假安装包」现在会被识别并拒掉，不会装到一半才出问题。

### 【安全】GitHub Code scanning 15 条告警清零

- **主题色注入风险**：外观设置里的主题色会拼进界面模板，已加白名单校验（只接受合法颜色格式），
  非法值一律回落默认色。
- **原型链污染**：设置合并逻辑会跳过 `__proto__` / `constructor` / `prototype` 三个危险键。
- **URL 校验改精确比对**：四处「判断是不是官方域名」的写法可被 `cdn.npmmirror.com.evil.com`
  这类伪装域名绕过，现已改为解析 URL 后比对主机名。
- **正则转义补全**：五处只转义了点号（括号、星号等元字符仍可注入），改为完整转义。
- **CI 权限最小化**：两个 job 补上只读权限声明。

### 【改进】双内核切换改成卡片，一眼看得见

上一版把两个内核做成了下拉选择，但它和「拟真种子 / CPU 核数 / 操作系统 / 镜像源」
排在一起、长得也一样，**很多人根本找不到「这是切内核的地方**」。
现在改成两张并排卡片：当前使用的会高亮并标注「当前」，另一个点一下就切；
不可用的（fingerprint-chromium 150，因上游缺陷暂停）灰显但仍列出，
鼠标悬停可看到为什么暂时不能选。

### 【修复】界面与安装体验

- **弹窗居中**：首次启动的更新提示、更新对话框等弹窗不再偏到顶部（部分环境下原生居中失效）。
- **软件设置侧栏新增「更新」分类**：自动更新相关设置此前没有独立入口。
- **安装不再被系统拦截**：点「立即安装」现在会正常弹出权限确认。
  此前走的是不会弹权限请求的启动方式，无签名安装包容易被 Windows 智能应用控制拦下，
  需要用户每次手动放行。
- **README 修正**：具体访问域名统一改为「项目需要访问的必要域名」（单一来源维护），
  并修掉一段 Markdown 因符号相邻导致的渲染错乱。

## 0.14.6

发布日期：2026-10-06 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.6.exe`

本版三件事：让环境拟真浏览器的**两个内核可以并存并自选**（含卸载与单内核模式）、
给**定期收取积分**加上自定义时间调度、以及修掉一条**「提示了却等于没说」**的任务状态文案。

### 【新增】环境拟真浏览器：双内核并存，可自选、可卸载

原先只有一个内核，现在 Chromix 154 与 fingerprint-chromium 150 **可以同时安装**，
在「环境拟真浏览器」面板里点选切换。

- **fp150 暂不可选**：其上游 issue #94 的 canvas 像素读取会导致 `SIGSEGV` 崩溃。
  入口**可见但禁用**并写明原因，作者修复后开放选择只需把 `available` 改为 `true`。
- **两个内核可独立卸载**：切换后就再也没法清理另一个，500MB 会白占磁盘 ——
  现在可以指定卸载任一内核。
- **新增「只保留单个内核」开关（默认开启）**：开启时切换内核会自动卸载旧的，只留一个；
  关闭才能两个都留着随时来回切。

> **修掉一个方向不对称的严重 bug**：默认内核装在**根目录**、备用内核装在根目录**里面**，
> 于是卸载默认内核时会把备用内核**一起删掉**。日志明明说「已卸载旧内核」，
> 但要保留的那个目录也消失了 —— 而反方向（删子目录）完全正常，
> 所以这个坑**只在一个方向出现**，靠直觉发现不了。
> 现在改为：删默认内核前先把其它内核搬到临时位置，删完再放回；
> **搬不动就放弃删除**，宁可让用户手动清磁盘也不能连带删掉另一个内核。

### 【新增】定期收取积分：支持自定义时间

原先固定「7 天一次」，现在可选：

- **每隔 N 天**（1～30 天）
- **每天固定时间**（如每天 09:00，按本机本地时区）

内部仍用 7 天节流作为兜底；配置项独立成 `claimSchedule` 段，
不影响原有 `tasks.claim` 开关的语义。

> 判定抽成纯函数并**允许注入当前时间**——「今天到点了吗」这类断言若直接读系统时间，
> 会在非目标时段让门禁假红（详见项目内的验证纪律）。
> 另外 `everyDays` 收口到 1~30：写成 0 会让「天数差 < 0」恒不成立，**每次运行都去领**。

### 【修复】「部分任务未完成，稍后会自动重试」但看不到未完成哪一项

用户反馈：任务提示说「需要注意：部分任务未完成，稍后会自动重试」，
但界面上找不到是哪一项没完成。

**根因是三层叠加**，每一层单看都「说得过去」，叠起来就成了「提示了等于没说」：

1. 任务返回 `{ status: "retry" }` 时**不带任何原因**，判定层拿不到该说什么；
2. 判定逻辑在两个文件里**各写了一份**，输出固定文案「部分任务未完成」，**不点名是哪个任务**；
3. 前端徽标只写死「需要注意」四个字，具体原因挂在**鼠标悬停提示**里 —— 不悬停根本看不到。

**修复后**直接指名具体项与原因：

```
修复前: 部分任务未完成，稍后会自动重试
修复后: 阅读（进度接口获取失败），稍后会自动重试
```

同时把汇总行里的 retry 从「未运行」改成「未完成(原因)」——
原先会把「执行了但被接口挡住」误报成「根本没执行」。
两处重复的判定逻辑已收口到单一模块，避免今后只改一边导致漂移。

### 【修复】页面导航期间日志刷 `Execution context was destroyed`

导航瞬间并发触发多次评估，旧文档的执行上下文已被销毁，`evaluate` 必然抛错。
**这不是故障**，下次加载会自然重试。

现已识别此类导航竞态并降为普通信息 + 60 秒节流，不再干扰真正的问题排查；
真的脚本错误（如 TypeError）仍按错误级别上报。

---

## 0.14.5

发布日期：2026-10-06 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.5.exe`

本版两件事：修掉环境拟真浏览器升级时的**下载踩踏与假卡死**，以及给软件本体更新
补上一整套**后台静默下载 + 校验安装 + 更新日志弹窗**。

### 【重要】指纹内核升级：一次升级下了三遍 202MB

用户实测日志（2026-10-05 22:45）暴露的三个独立缺陷，都会让内核升级「看起来在反复下载、
进度条一前一后、最后卡住不动」：

1. **手动下载与后台下载共用同一个目录**
   `downloadAsset` 第二轮失败重试时会**清场**（删掉目标 zip 与全部分片）。后台静默下载
   正在写的 16 个 `.partN` 会被手动那轮的清场直接删掉 → 后台报 `ENOENT ... .part0`。
   表现：cdn 源已跑到 202MB 却被作废，从 12.6MB 重头再来。
   **修法**：后台走独立目录 `fp-download-staged/`，与手动路径**物理隔离** ——
   只加「正在下载就别重复触发」的检查不够，路径隔离才是结构性的根治。

2. **换镜像源时旧分片没有被中止**
   `Promise.all` 的语义是「任一 reject 就整体 reject」，但它**不取消其余仍在 pending 的分片**。
   外层 catch 到错误换了下一个源，上一个源的僵尸分片还在跑、还在回调进度 →
   界面出现**两条进度条交替跳**，其中那条永远到不了 100%（看着像卡死）。
   `downloadSegment` 自己虽有 AbortController，但只桥接外部 signal；换源走的是
   「Promise.all 被 reject」这条路，signal 从头到尾没被 abort 过。
   **修法**：每轮分片自建一个共享的 `roundAc`，并把外部 signal 桥接进来，
   catch 到错误先 `roundAc.abort()` 再抛。

3. **手动下载漏查后台下载控制器**
   主进程里两处入口的防重入检查**不对称**（一处双向检查、一处只查自己），
   后台下载中手动点「立即下载」会直接放行，两个任务并发写同一组分片。
   **修法**：手动入口补上对称检查，并**先中止后台下载**再开始自己的。

### 闲时替换的判断与显示修正

- **闲时 = 没在跑账户任务**，不再被登录/同步/下载拉成「忙」。
  原来复用一个泛化的忙标志（账户任务、登录、同步、下载全都置它），
  结果只要有人在登录，内核就一直切不上。新增只表示账户任务的 `taskRunning`。
- 下载完成后不再把进度条永久卡在 **99%**（`Math.min(99, pct)` + `pct < 100` 的组合
  让它永远渲染），改为显示「等待安装」并说明当前活跃内核数。
- 切换成功后不再每 30 秒刷一条「闲时切换未触发: staging 没有新版本」——
  定时器在成功时已经清掉，却被紧跟着的重建又续上了。

### 【新】软件本体更新：后台静默下载 + 一键安装

设置页新增「更新」分区（侧边栏同步多一个入口）：

- **后台静默下载开关**（默认关闭）+ 当前版本 / 平台 / 检查更新 / 当前版本更新日志
- **下载目录**优先落在软件安装目录下的 `updates/`，**实测可写**才用；
  写不进去（装在受保护的 `Program Files` 且无提权）就静默回落到
  `%APPDATA%\ms-rewards-auto\updates/`。
  **静默下载绝不提权** —— 弹 UAC 就不叫静默了。
- 弹窗时机：**静默下完** → 下次打开 GUI 弹；**未开启** → 当天第一次打开 GUI 弹；
  无论哪种，**点叉后当天不再弹**（记 `lastPromptDate` / `dismissedVersion`）。
- 点「安装」先**校验文件确实存在**再**校验完整性**（大小 + PE 头 + 下载时留存的
  sha256），通过后提权启动安装程序并自动退出软件；**装完自动拉起新版本**。
  GitHub Releases 不提供 asset 官方 digest，所以采用「下载时算并留存、安装时重算比对」，
  足以检出半截文件与损坏。
- 每次下好新包后**自动清理旧安装包**（保留最新 1 个，连带清 blockmap）。
- 安装包本体在**安装/卸载时默认展开详细日志**，出问题时能直接看到卡在哪一步
  （此前 NSIS 默认折叠，只给一个进度条）。

## 0.14.4

发布日期：2026-10-05 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.4.exe`

本版三件事：环境拟真浏览器**换内核**（Chromix 154 取代 fingerprint-chromium 150）、
新增 Pexels 图源并放开壁纸自动轮换、修掉交互登录的三处体验问题。

### 【重要】环境拟真浏览器换内核：adryfish/fingerprint-chromium 150 → xiaozhou26/Chromix 154

这不是常规升级，是**换上游**。原因是有实测证据的缺陷：

fingerprint-chromium **150.0.7871.186** 在**开启 canvas 伪装**时，页面调用
`getImageData()` 或 WebGL `readPixels()` 读回像素，会让渲染进程 **SIGSEGV**
（上游 issue #94，2026-10-03 报出，至今未修）。而本项目每天必访的
`login.live.com` / `rewards.bing.com` **正好落在触发路径上** —— 对照实测：

| 域 | fp-chromium 150 | **Chromix 154** |
|---|---|---|
| `login.live.com` | ❌ 崩溃 | ✅ |
| `rewards.bing.com` | ❌ 崩溃 | ✅ |
| `rewards.bing.com/earn` | ❌ 崩溃 | ✅ |
| `www.bing.com` / `cn.bing.com` | ✅ | ✅ |

（崩溃有随机性，同一份脚本第一轮过第二轮崩，判定必须每域跑多次。）
150 之后上游再无新版本，等下去也不会好。

**换内核带来的三处用户可见变化**：

1. **升级后会重新下载一次浏览器**（约 200MB）。这是**预期行为**——程序现在会
   校验已装版本，发现是旧的 150 就判定「不可用」并引导重装，而不是继续用那个
   有崩溃缺陷的内核。目录名仍叫 `fingerprint-chromium`（没跟着上游改名），
   就是为了让老用户能被正确识别出「需要更新」而不是当成全新安装。
2. **Docker 用户必须重建镜像**才能用上 154。旧镜像里的 150 会被判为
   「预装版本不符 → 不可用」，这是预期行为。
3. **启动参数全套改名**（少改一个不会报错，只是被静默忽略 → 时区/语言露馅且无察觉）：
   `--timezone=` → `--fingerprint-timezone=`，`--accept-lang=` / `--lang=` →
   `--fingerprint-locale=`；`--fingerprint` / `-platform` / `-brand` /
   `-brand-version` / `-hardware-concurrency` 保持同名。

**Chromix 154 实测结论**（GUI 模式、项目真实运行参数）：

- **creepjs：0 lie / 0 fail**，UA / Client Hints / 时区 / 语言全部自洽。
- **canvas `getImageData` 正常返回** —— 正是 150 必崩的那一步，这是换内核的直接价值。
- **WebRTC 零泄露**：站方 9 个 STUN 服务器逐个显示「未检测到 WebRTC IP 泄露」，
  本机 API 侧 ICE 候选 0 条。**Chromix 默认就关闭了 WebRTC 的 IP 暴露通道，
  项目没有加任何额外 flag。**
- **Cloudflare Turnstile 非交互自动通过**（≈500ms）。
- 已知限制：`--window-size` 在 Chromix 下**不生效**（窗口几何由种子接管）。

### 壁纸：新增 Pexels 图源 + 轮换放开到所有非 Bing 源

- **新增 Pexels 图源**（个性化页可填 API Key）。随机档走 `/v1/curated`，
  分类档走 `/v1/search`，只取横图。Key 走裸 `Authorization` 头，存在
  `appearance.bgPexelsKey`，凭据清理（`wipe.js` / 免责声明弹窗）已同步。
- **自动轮换放开到除 Bing 每日外的所有图源**。此前只有部分源能轮换，
  现在条件收敛为「不是 none、也不是 bing」。
- 换源后可**交叉比对**同一台机器在不同图源下的观感。

### 交互登录三处修复

1. **登录被「莫名手动停止」**：`account:login` / `account:sync` 两个入口
   在进入与 `finally` 都补了 `cancel.reset()`，并把**真正的用户中止**与
   普通错误分开判定（之前中止被当成登录失败）。**停一次之后仍能再登录。**
2. **条款页出现后浏览器闪退**：新增 `isTermsGatePage(url, html)`。
   条款页不再被 `checkLoggedIn` 误判为已登录；超时后额外给约 2 分钟宽限，
   避免 `closeContext` 提前把浏览器关掉。
3. **Bing 搜索页缺登录提示**：新增 `bing-login` 提示态，**明确告诉用户点右上角「登录」**。
   Bing 是 SPA 晚渲染，提示补了短周期重试（命中即停）。
   提示由页内 `MutationObserver` 自闭环更新（DOM 一变就重算），
   **零新增 CDP 通道**——没有用 `exposeBinding` / `addInitScript`，
   避免给检测面加料。状态未变就不改 DOM，防止自激循环。

## 0.14.3

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.3.exe`

本版四项：壁纸定时轮换补齐约束、外观设置页移除深浅模式、主导航重新分组、
区域拦截推送版式按用户指定的样式重排。

### 壁纸定时自动切换（补齐约束）

轮换功能此前已存在（`bgRotate`，秒为单位），本版把行为收紧到三条硬约束：

- **默认关闭**：`bgRotate = 0` 即不轮换，新建配置天然就是关的。
- **只接受正整数秒**：小数一律向下取整（12.9 → 12 秒），负数 / 非数字 / 空串
  统一回落 0（关闭），而不是静默沿用旧值——「用户填了个看不懂的数」比
  「界面无变化但实际还在轮换」安全。上限 86400（24 小时）。
- **切到后台自动暂停**：用 `visibilitychange` 判定（窗口最小化 / 切虚拟桌面 /
  锁屏都会触发），后台不装定时器，回前台从头计时。刻意不用 `blur`——
  点 DevTools 也会 blur，会把「还在看但失焦」误判成后台。
- **每 IP 每分钟最多 30 次请求**（原 60）：滑动窗口限流在 0.13.x 已有，
  本版把档位降半。30 次/分远超正常轮换频率（最快合法间隔 60 秒 = 1 次/分），
  余量是给「换一张」手动点击与多标签页并发的，不是给刷接口的。
  超限行为不变：桌面端沿用上一张缓存图、Web 端 429，绝不把「换不了壁纸」
  升级成「背景挂了」。

### 外观设置页移除深浅模式

浅色主题存在不生效的问题，且观感不如深色。深浅模式切换与
「跟随壁纸自动反色」开关从外观设置页移除，主题解析端固定返回深色
（`useTheme` 不再读取 mode / autoTheme，旧配置里的 light/system 不会再生效）。
日后要恢复：解析逻辑的对比度选主题辅助函数仍保留在 `useTheme.ts`（已导出），
界面 JSX 可从 git 历史取回。

### 主导航重新分组

- 「成就与统计」从仪表盘下方移到**「任务全局设置」下面**（工作台组末位）
- 「软件设置」从工作台组移到**「其它」组**，排在**「关于」上面**

现在的顺序：工作台（仪表盘 → 账户详情 → 任务全局设置 → 成就与统计）/
其它（软件设置 → 关于）。工作台放日常操作，其它放低频与关于本软件。

### 区域拦截推送版式

按用户指定的样式重排（纯文本渠道，钉钉/企微 `msgtype=text` 不支持富文本）：

```
⚠️ 检测到非中国大陆区域（由 bing 判定），本次任务已取消执行
当前 IP：8.8.8.8    🇺🇸 Mountain View/US(美国)
下次执行时间：10-03 13:49
用户名：zefeng　　v0.13.14(PC)
```

- 首行加 ⚠️ 警示符——中止类通知要一眼看出事态；
- IP 与归属地之间改为 **🔴 + 4 个空格**，删掉原来的全角括号；
  红点用 emoji 表达（文本渠道无颜色能力，`<font color>` 不生效）；
- **用户名行末尾标注运行环境**：`(PC)`（Electron 桌面版）或 `(Docker)`
  （Web 服务端），判定依据 `process.versions.electron`。多端共用推送时
  一眼可辨这条来自哪一端。判定逻辑导出为 `notify.runtimeTag()`，
  版式验收脚本复用同一份，避免两处漂移。

### 守卫

selfcheck 新增 13 条（684 → 697）：限流档位 30、轮换间隔正整数/非法回落 0/
上限 86400、visibilitychange 门控、主导航顺序三断言、强制深色三断言、
拦截推送版式三条、runtimeTag 导出。全部反例注入验证（限流改 60、版式改回
全角括号、导航顺序调回旧版，各自变红且报错精确）。

### 验证

- typecheck: 0 错
- selfcheck: 697 / 697
- bump-version --check: 9 / 9
- 浏览器实测：导航顺序与分组正确；`data-theme=dark`；外观页无深浅模式控件；
  壁纸轮换输入框 step=1 且提示文案更新

## 0.14.2

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.2.exe`

热修版：把 0.14.1 那套「文艺风」文案改回平实直白的说法。改动只涉及文字，不动任何逻辑。

### 文案改回直白

- **勋章名从文言改回直白**（6 枚连续签到勋章）：

  | 0.14.1（文艺） | 0.14.2（改回） |
  |---|---|
  | 三日之约 | **连续 3 天** |
  | 七日成习 | **连续 7 天** |
  | 旬日如初 | **连续 10 天** |
  | 双周之契 | **连续 14 天** |
  | 廿日长明 | **连续 20 天** |
  | 廿八星宿 | **连续 28 天** |

  按你的反馈：「三日之约」「七日成习」「旬日如初」不好 —— 名字是给人看的，
  不是给人猜的。现在一眼就能看出是几天。
  主进程 `src/badges.js` 与前端 `src-renderer/src/data/badgeMeta.ts`
  **两份都改了**（勋章名在两处各存一份，跨文件一致性守卫盯着）。
  节日勋章不受影响（春节、元宵节、中秋节…本来就是正常词）。

- **连续签到文案改回原样**：
  0.14.1 的「连续 N 天，一日不断」→ 恢复成
  **「您已使用本软件连续签到 N 天，继续努力」**。

### 守卫

- selfcheck 新增 3 条，防止文艺风再回来：
  ① 6 枚连续勋章名必须严格等于「连续 N 天」；
  ② `badgeMeta.ts` 里不得再出现「三日之约 / 七日成习 / 旬日如初 / 双周之契 /
  廿日长明 / 廿八星宿」任何一个词；
  ③ 每枚勋章的描述必须等于「连续 N 天全部完成」。
  连续签到文案的守卫也同步回退成断言原始说法。三条全部做过反例注入验证（能变红）。

### 验证

- typecheck: 0 错
- selfcheck: 681 / 681（+3）
- 浏览器实测：勋章名渲染为「连续 3 天 … 连续 28 天」，连续签到文案为
  「您已使用本软件连续签到 4 天，继续努力」，侧边栏底部无多余字符

<!-- TODO: 补写本版变更说明（至少一段概述 + 变更列表），否则发版说明不完整 -->

## 0.14.1

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.1.exe`

热修版：修掉 0.14.0 引入的一个界面渲染 bug（侧边栏底部多出一段无意义字符），
并把「连续签到」的文案改得更有诗意。

### 修复

- **侧边栏左下角不再出现一段莫名字符（0.14.0 引入的回归）**：
  `Sidebar.tsx` 里版本号按钮上方的 JSX 块注释，闭合时误多写了一个引号
  （`*/"}` 而非 `*/}`）。这个 `"}` 会被 JSX 当成**文本节点**渲染出来，
  于是侧边栏「共 N 个账户」与版本号之间冒出一段乱码般的「。。」。
  ⚠️ **TypeScript 与 Vite 都不报错**——纯文本节点合法，编译期完全静默，
  只有肉眼能看出来。所以 selfcheck 新增一条正则守卫专门拦它
  （`/\*\/\s*"\s*\}/` 命中即红），反例注入验证过能变红。

### 文案

- **「连续签到」文案改得更文艺**：`您已使用本软件连续签到 N 天，继续努力`
  → `连续 N 天，一日不断`，与勋章命名（「三日之约」「七日成习」「旬日如初」）
  同一调性。**保留「连续」「天」两个实词**——文艺但不能读不懂算什么，
  自检里也把这两点写成硬性要求。另加 `streak === 0` 分支显示
  `今日启程，从第一天开始`，避免出现「连续 0 天，一日不断」这种自相矛盾。

### 工程

- `bump-version.js` 兼容 0.14 引入的 mock 单源写法：`mock.ts` 的
  `currentVersion` 已改为 `DISPLAY_VERSION`（与 package.json 单源，
  不再写死字面量），bump 脚本原先会报「未命中 0.14.0」。现在识别该形态
  并记为 `SAME 已是目标值`。
- selfcheck 678 / 678（+1：JSX 注释多余引号；连续签到文案守卫改写并加严）。

## 0.14.0

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.14.0.exe`

本轮聚焦 **"指纹内核不再打扰当前任务"** 与 **"在用户必经路径上降低摩擦"**：升级上游 Chromium 150、把后台下载改造成「写 staging / 闲时切换」、停止任务彻底立即生效，再为 Bing 与微软条款更新页加一个尺寸较小的置顶引导提示。

### 升级

- **指纹内核升级到 Chromium 150**：`PINNED_VERSION = "150.0.7778.215" → "150.0.7871.186"`（Docker 镜像 `ARG FPCB_VERSION` 同步）。资产命名规则（`ungoogled-chromium_<v>-1.1_windows_x64.zip` / `…-1-x86_64_linux.tar.xz`）不变，无需额外兼容。150 的 release 不再发 macOS .dmg，本项目本就只支持 Win/Linux，行为不变。

### 后台下载 / 闲时替换

- **新版本在后台静默下载，不打断当前任务**：内核 pinned 升上去后，再次启动应用或任何一次状态推送时都会自动评估「installed !== pinned 且 staging 里没有 pinned」 → 触发 `installStaged`。它只往 `storage/fingerprint-chromium-staging` 写解压产物，**完全不碰 installDir**，旧内核的文件句柄、目录锁都不被动到。
- **闲时自动切换到新内核**：`commitStagedInstall` 在三个条件全满足时才执行：① `stagedVersion === PINNED_VERSION`；② 当前没有正在跑的指纹浏览器上下文（`fpContextActive() === 0`，由 `browser.js` openContext/closeContext 维护一个计数器）；③ 调用方明确说"现在没有账户任务在跑"（来自主进程 `running` 标志）。切换流程是 `installDir → installDir.old` → `staging → installDir` → 写 `version.txt`；旧 .old 尽力删除，删不掉（旧 exe 仍在跑）就留到下次。
- **切换不打断当前任务**：旧内核进程的文件句柄在 Windows 上是「文件对象级」锁定，目录重命名后旧进程继续用旧二进制跑当前任务；新启动的 fp 进程自然走 installDir 里的新版本。背景动机：用户原话「**用户在新版本首次启动完成后，仍可继续使用旧版本内核执行当前任务**」。
- **周期兜底 + UI 状态可见**：commit 成功后停掉定时器；不满足条件就每 30s 重评估（最多空闲几秒内切上）。`pushFingerprintStatus` 下发 `downloading = 任一 fp 下载控制器非空`，向导与设置页两处 busy 判定都把后台下载并入，按钮 / 进度条不会被「正在下载、请稍候」莫名拒绝。

### 设置

- **设置项「启用环境拟真浏览器」后追加 `(adryfish/fingerprint-chromium)`**：明确告诉用户这个内核来自哪个上游仓库（用户原话）。

### Bing / 微软页面引导

- **打开 Bing 自动检测并点击右上角登录按钮**：新增 `src/page-guide.js`。在 `browser.js` openContext 给每个 page 挂上 `context.on('page', attachPageGuide)`，**环境拟真浏览器模式下也跑**（不依赖 `addInitScript`，所以不会触发环境一致性检测站对 CDP 注入的识别；走 page.evaluate 注入 DOM，等同既有 `tasks.js:495/539` 的 DOM 范式）。检测"#id_l / a[aria-label='登录'] / #id_a" 任一可见元素，点击；已登录（用户菜单 / 注销按钮）则跳过。
- **微软条款更新页（截图那个"我们即将更新条款 / 下一步"）右下角小尺寸置顶引导**：标题关键词扫描覆盖 "更新条款 / 更新服务协议 / 更新隐私政策 / 服务协议更新 / Privacy Policy / Terms of use"。命中后提示元素切到红色主题、文本换成「请按微软要求点下方「下一步」按钮继续」；默认主题下显示「任务正在自动执行 / 停止按钮立即生效」作为常驻引导。提示元素 `position:fixed; right:24px; bottom:24px; z-index:2147483647; max-width:280px;` + `pointer-events:none`（不挡用户操作），只有 × 关闭按钮可点。

### 任务停止（立即生效）

- **sleep / waitForTimeout / networkidle 全切到可中止通道**：`src/browser.js` 的 syncCookies / ensureBingSSO / ensureBingLoginByClick / waitForRewardsSession / loginInteractive 五处共 6 处 `page.waitForTimeout(...)` 全部换成 `cancel.sleep(...)`，让"停止任务"立即打断这些静默等待（之前用户截图 17:42:03 → 17:42:23 整整 20 秒日志不动，就是这种 wait 不可中断造成的）。
- **每个目标 / 每轮循环入口都加 throwIfAborted**：syncCookies / ensureBingLoginByClick 的轮询循环顶部加 `cancel.throwIfAborted()`；ensureBingSSO 的 for-loop 同样处理。命中 AbortError 时不再当成普通失败 swallow，立刻抛出 → `runAccountGuarded` 接住归一化为 "此账号任务已被手动停止"。
- **启动延时日志补全**：`runner.js` 自动调度分支在 `pickStartDelay` 后打印 `计划于 <ISO 起算> + 延时时长`；延时睡醒后再打一行 `实际开始执行（<ISO>, 实际等了 N 秒）`，方便核对"任务是否在合理时刻起来"。

### 下载链路（沿用 0.13.17 的修复 + 这次收紧）

- **并发下载自适应 4..16 线程**（用户原话 "至少 4 线程，最高不超过 16 线程，自动依据服务器限制调整"）：`PARALLEL_CONNECTIONS = 16` 拆成 `MIN=4 / MAX=16`，新增 `pickConnections(total)`：< 8MB → 4；< 64MB → 8；≥ 64MB → 16。服务器"返回 200 而不是 206"（不支持 Range）时仍走 `noRange` 抛错降级为 `downloadOnce` 单连接。
- **GitHub 连通判定修正（用户原话关键纠错）**：① "127.0.0.1 那个 host 是本地的代理，Watt Toolkit 的 hosts 代理" —— Watt Toolkit / Steam++ / DevSidecar 都会把 github.com 指向 127.0.0.1 作为本地客户端监听端口，那**不是阻断**而是它们在替你出网；`src/fast-hosts.js` 头注释从"很多国内网络环境...指向 127.0.0.1 直接阻断"改成"不能据此判定，连通性必须靠真实 HTTP 探测"。② "fetch-github-hosts 的用法是针对本地 github 无法连通" —— 改逻辑：`downloadAsset` 的 `wantPinned` 退化为只看 `mirror === IP_DIRECT`，不再因 auto 链轮到了 direct 就自动接管 hosts.gitcdn.top 的 IP（那样会绕过 Watt Toolkit 的本地代理）。③ "不能 ping github，因为 hosts 把他指向了 127.0.0.1" —— 没有任何代码用 ping 做判定，全部走真实 HTTPS 请求（这条提醒已写进注释）。

### 版本显示

- **修复"检查更新"双 V（用户截图「VV0.13.15」）**：`src/app-update.js` `checkAppUpdate` 把 `latest.tag_name`（GitHub 自带 "v" 前缀）`replace(/^v/i, "")` 后再返回；同时 `Sidebar.tsx / UpdateDialog.tsx / mock.ts` 三处 UI 不再硬拼前缀 `v`（如 `v{DISPLAY_VERSION}` / `v${info.latestVersion}`）—— 现在版本号字符串自带展示文案，UI 不掺和 v 的拼装。**单点修源头 = 治标；UI 同步去 v = 治本**；selfcheck 新增 5 条守卫防止以后任意一处再次回退（注入旧值已实测全部可变红）。
- **侧边栏左下角版本号与「检查更新」里的当前版本对齐**：`mock.ts` 的 `currentVersion` 从写死 `"0.14.0"` 改为走 `DISPLAY_VERSION`（与 `package.json` 单源）—— 以前装 0.13.16 时侧边栏底部 "v0.13.16" 与检查更新弹窗里 "0.14.0" 看着对不齐，根因是 mock 写死了 "0.14.0"，与 Sidebar 实际的 DISPLAY_VERSION 不一致。
- **版本号进入 0.14.0**：本轮按"大版本更新中间位 +1"的规则直接到 `0.14.0`（不是 `0.13.18`）。`0.13.17` 上一轮未提交的工作以 `0.13.17-beta`（GitHub Release tag 标 pre-release）形式先发布；`0.14.0` 紧随其后接住本批新功能。

### 工程

- 新增 `src/page-guide.js`（独立模块，便于维护与单测）。
- `src/fingerprint-browser.js` 新增 `stagingDir / stagingVersionFile / stagedVersion / commitStagedInstall / installStaged / fpContextActive / notifyFpContext / pickConnections` 八个新导出；`status()` 新增 `staged`（含 `version / ready / committed`）与 `fpContextCount` 两个字段。
- `src/electron-main.js` 新增 `fingerprintStagedController` / `maybeStartBackgroundFingerprint` / `tryCommitFingerprintStaged` / `ensureFingerprintCommitTimer` 四个新构件；`uninstall()` 同步清 staging 残骸。
- `src/browser.js` openContext 给 fp 上下文 +1、closeContext 给 -1；每个 page 都装 page-guide。
- selfcheck 新增【R】段共 25 条守卫：内核版本、并发自适应、staging/installStaged/commit 守门、主进程编排、page-guide、停止/延时日志、Watt Toolkit 注释、双 V 修复、文案追加等；反例注入全部可变红（实测）。
- TypeScript 0 错；selfcheck 671 / 671；verify-pack / bump-version --check 全绿（具体数字随提交而定）。

## 0.13.17

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.13.17.exe` · **预发布版本**（GitHub Release tag 标记为 `v0.13.17-beta` 并勾选 pre-release；本文件版本号仍是 semver `0.13.17`，仅发布渠道为 beta 通道）

本轮把「指纹浏览器内核下载」从「点击后看运气」改为「点按钮/首次运行就稳下完」：重新设计下载链路、直连走 GitHub 优选 IP、并发分片拉满、解压绕开 GNU tar 那个隐性坑。

### 下载链路

- **向导「立即下载」步骤的进度条不再「闪一下就消失」**：根因是首次运行主进程会后台自动下载 181MB，但界面只认点击态 → 用户一点就「正在下载、请稍候」拒绝、finally 又把 busy 置 false。现在主进程把 `downloading` 标志主动推给渲染层，按钮、进度条、镜像下拉全部按这个标志切换文案与可用态。
- **直连 GitHub 用 hosts 优选 IP 兜底**：本机 hosts 把 `github.com` 指向 127.0.0.1 直接阻断；`hosts.gitcdn.top` 提供按国内线路优选的真实 IP。新增 `src/fast-hosts.js` 拉 `hosts.json` → `{域名: IP}`，半天 TTL 缓存。⚠️ github.com 与 api.github.com 是同网段不同机器（实测 `.166` / `.168`），必须按域名分别取 IP，串了 api 会回 403。
- **底层 HTTP 客户端支持固定 IP + 手动跟随重定向**：新增 `src/http-get.js`。Release 资产会 302 跳到 `release-assets.githubusercontent.com`（优选 IP 表里没有），必须让第二跳走系统 DNS；新增客户端显式支持「指定 IP + SNI 仍按域名走证书校验 + 手动 302 跟随」，返回 shape 与 `fetch` 同形（`ok` / `json()` / `headers.get(name)`）。
- **环境拟真浏览器附加 github.com 的 `.168 / 148.158.x.x / 第二代/第三代/第四代…` 16 线程并发下载**：实测单连接 0.63 MiB/s → 16 连接 5.51 MiB/s（端到端 45 秒装完），分片并行是提速关键；磁盘按分片独立临时文件落盘，续传时按「分片大小 == 期望长度」判定是否完成，规避「写文件指针 + 异常后状态脱节」的坑。
- **官方 sha256 校验成为最后一道防线**：新增通过 GitHub Releases API 拿资产 `digest`（API 探测与下载走同源、按域名分别取 IP，自动补 `User-Agent` 防 403），下完比 `sha256`，gh-proxy 提前断流 / 中间人篡改一律抓出来，失败就清分片重下。早期写法「HEAD 通了就跳过 API」会让 digest 永远为 null（实测踩到），现在 HEAD 与 API 并发无依赖。

### 解压修复

- **解压「压缩包可能已损坏」具误导性的报错被根除**：PowerShell `Expand-Archive` 也有丢包盘的情况。实测定到 `C:\Windows\System32\tar.exe`（bsdtar 3.8.8，libarchive）解同一个包直接成功 —— 现在按绝对路径优先挑 bsdtar，PortableGit 的 GNU tar 不再抢先；bsdtar 把 `-f C:\...` 里的冒号当远程主机，所以 cwd 切到包所在处、参数给纯文件名绕开。

### 守卫与回归

- **新增 7 条下载链路自检守卫**（selfcheck【D】段）：① `fast-hosts.js` 必须在仓库；② `WANTED` 白名单含 `github.com` + `api.github.com`；③ `apiGithubIp()` 必须按域名分别取；④ `pinnedLookup` 只在白名单接管其余走系统 DNS；⑤ `http-get.js` 必须导出 `get` / `requestOnce` 并支持 `ip` 选项 + `ok/json/headers.get` 同形响应；⑥ `PARALLEL_CONNECTIONS = 16` 且 `IP_DIRECT` 不进 `MIRROR_KEYS`；⑦ tar 调用链必须挑 `C:\Windows\System32\tar.exe` 第一位、且 `cwd` 切到包目录。全部 7/7 反例注入验证（注入旧值立刻变红）。
- **dependency 升级 C 档**（已本地测试、未推送）：electron-builder `25 → 26.15.3`（26.17.0 有 rcedit 图标写入回归，已回退）、Electron `31 → 44`、vite `5 → 8`。`npm audit` 从 60 → 8（剩余 8 条全 dev-only，`npm audit --omit=dev` = 0），生产链不变。
- **TypeScript 0 错**；`bump-version --check` 全部绿；selfcheck / verify-pack 全部绿（具体数字随提交而定）；新增守卫全部带反例验证。

### 已知

- 0.14.0 紧接着发布，含内核升级 + 停止机制 + Bing 引导提示等本批未含的功能。

## 0.13.16

发布日期：2026-10-03 · Windows 安装包 `MS-Rewards-Auto-Setup-0.13.16.exe`

本轮把「检查更新 → 立即更新」从「跳转浏览器到 Release 页」升级为**应用内直接下载安装包**：下载走与检查更新同源的 gh-proxy 镜像链，带实时进度/速度、可取消，下载完成后一键「立即安装」或「打开所在文件夹」。

### 变更

- **内置下载更新**：更新弹窗的「下载更新」不再 `window.open` 跳浏览器，而是由主进程流式下载 `MS-Rewards-Auto-Setup-*.exe` 到系统「下载」目录。
  - 下载走镜像链（`cdn.gh-proxy.org` → `gh-proxy.com` → … → 直连），国内直连 GitHub 慢/失败时自动换下一个节点，与「检查更新」同一套加速策略。
  - 实时进度条 + 百分比 + 已下载/总大小 + 平均速度，支持「取消下载」（清理半截文件）。
  - 下载完成后可「立即安装」（主进程退出本体并启动 NSIS 安装向导）或「打开所在文件夹」定位文件。
  - Web/Docker 版无桌面安装包，点下载给出「请用 `docker compose pull` 更新镜像」的明确提示（不走无效下载）。

### 工程

- 新增「下载链路」自检守卫（【接口链路】段）：`downloadUpdate` 在 preload / 主进程四 handler / app-update 流式实现 / web.ts / mock / 类型声明 六处同步，反例注入已验证可变红。
- 主进程下载用原生 `fetch` 流式写盘（而非 `session.downloadURL`），便于逐个镜像回退与后台场景使用。

## 0.13.15

发布日期：2026-10-02 · Windows 安装包 `MS-Rewards-Auto-Setup-0.13.15.exe` · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.15`

本轮聚焦「区域锁定」的可信度：锁定国区不再由单一 GeoIP 源说了算，被拦截时也不再静默无声；另新增「每天开始时间」与「允许自定义数量超过剩余任务数」两项调度/数量开关。

### 变更

- **区域锁定改为多源保守判定**：锁定国区时并发探测 `cn.bing.com` **与** `www.bing.com` 双站（取最坏结果）、用户选定的第三方 IP 服务，并**额外强制**交叉验证一次 ip.sb（境外 GeoIP，用于测真实任务出口）。任一探针判定非中国大陆即拦截；全部探针都给不出结论时仍按原设计**保守放行**，不因某个服务抽风误停全天任务。
  背景：Clash / Mihomo 的 TUN 分流规则下 `GEOIP,CN,DIRECT` 会让 `cn.bing.com` 走国内直连，而任务实际走代理 —— 单源检测会得出「境内」的假结论。
- **去掉区域判定的模块级缓存**：此前首次解析结果缓存在模块变量上，多账户 `lock` 状态不一致时会互相污染（后一个账户复用了前一个账户的判定）。改为每次直接读配置。
- **被区域拦截时推送通知**：拦截不再只是写一条 `lastResult`，会推送当前 IP、归属地（如 `Tokyo/JP(东京/日本)`）、取消说明与下次执行时间。推送失败只记 warn，不影响拦截本身。
- **新增「每天开始时间」**（设置页 → 自动运行，默认 `09:00`）：三种调度模式统一生效，不到该时刻不自动启动；「下次运行时间」也随之不再早于该时刻（此前会把夜间算成可运行窗口）。
- **新增「允许自定义数量超过剩余任务数」**（设置页 → 任务数量，默认关闭）：开启后阅读按设定篇数继续尝试，不再被剩余篇数截断；积分活动仍只能执行当前实际存在的条目；没有可执行任务时始终为 0。

### 工程

- **CI 新增 Windows 桌面安装包构建**：`.github/workflows/ci.yml` 增加 `desktop` 任务（`windows-latest`：依赖安装 → 前端构建 → `electron-builder --win nsis` → 上传 exe 产物）。此前刻意只在本地打包（NSIS 依赖 wine），现改用原生 Windows runner，不再需要 wine。PR 触发时跳过该任务以节省时长，推送 main 与手动触发都会产出安装包。
- **新增版本库完整性守卫（【P】段）**：专治「本地有、仓库没有」的隐雷 —— ① 工作区不得存在未纳入版本库的游离文件；② 被 `package.json` / Dockerfile / CI 工作流 / 源码 `require` 引用的文件必须已入库。
  背景（两次真实事故）：`build/license.txt` 被 `/build/*.txt` 忽略却仍被 `nsis.license` 引用（clone 后安装器不弹协议页）；`参考js脚本/` 被忽略却仍在打包白名单（第三方脚本随包分发）。两者共性：electron-builder 只按文件系统收集，看不见 git。
- selfcheck **627 通过 / 0 失败**；新增守卫全部做过反例注入验证（注入旧值即变红、还原回绿）。TypeScript 0 错；版本一致性 `0.13.15` 10/10 通过。

## 0.13.14

发布日期：2026-10-01 · Windows 安装包 `MS-Rewards-Auto-Setup-0.13.14.exe`

本轮聚焦优化「成就与统计」页面：Web 版字号卡片收紧，桌面版全屏不再铺满（限宽居中 + 勋章墙右移）。

### 变更

- **桌面版成就页全屏不再铺满**：内容限宽 `1460px` 并在屏幕中间居中，宽屏两侧留白；日历不再拉满整屏。
- **勋章墙移到日历右侧**：视口 ≥1280px 时勋章墙（标题 + 三组勋章）整体移到日历右栏（宽 `clamp(300px, 32cqw, 420px)`），日历在左、图例在日历下方；窄屏仍回落到日历下方纵向堆叠。
- **桌面版字号封顶**：日期 ≤30px、统计数字 ≤32px、连续签到数字 ≤40px、日历格下限 112px（实际高度随列宽约 134px），字号到合适大小即停，不再随屏幕继续放大。
- **Web 版成就页独立紧凑排版**（保留）：统计数字上限 26px、日期上限 22px、日历格高度上限 96px；窄屏改为顶部横向侧栏与导航，释放日历可用宽度。

### 开发

- 桌面版多视口实测（Playwright + Edge）：1920/2560 下内容宽 `1460px` 居中（左右留白对称）、日期 `30px`、统计 `32px`、勋章墙位于日历右侧且内容紧跟标题、无横向溢出；1100 窄窗勋章墙回落到日历下方。
- selfcheck **580 通过 / 0 失败**（新增限宽居中 / 勋章墙右移 / 字号封顶 3 条守卫）；版式反例 **4/4** 注入即红、还原回绿；Docker Web 生产构建成功。
- 安装包 `verify-pack` **69 项通过**：限宽、两栏分区、字号封顶、勋章墙右栏容器均已进包；打包版启动冒烟输出 `GUI_LOADED_OK`（安装版为全新空 `userData`，账户列表为空属预期隔离）。
- TypeScript 0 错；版本一致性 `0.13.14` 10/10 通过。


## 0.13.13

发布日期：2026-10-01 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.13`

本轮为一言的两项增强：句子类型可选 + 加入 hitokoto.cn 友情链接。

### 变更

- **一言新增「句子类型」可选设置**（接口 `c` 参数，多选）：设置页「推送通知 → 句子类型」
  给出官方 11 类（动画 / 漫画 / 游戏 / 文学 / 原创 / 来自网络 / 其他 / 影视 / 诗词 /
  网易云 / 哲学 / 抖机灵），默认「全部（不限）」保持原随机行为。勾选后只从选中类型里取句，
  改动 15 秒内换新范围的一句。类型与缓存绑定：切类型不会残留上一范围的句子。
  取句的三处调用（主进程 IPC / Web API / 推送）都按全局配置透传类型。
  依据：https://developer.hitokoto.cn/sentence/
- **关于页「友情链接」新增一言 Hitokoto**：地址指向其站点，
  **图标取自 hitokoto.cn 官方站点**（favicon 内嵌的 256px PNG，紫色六边形）。
  为不影响原有 GitHub Mark 的暗色反相逻辑，把反色滤镜从 `.friend-mark-img` 收窄到
  独立的 `.friend-mark-invert` —— 紫色图标在暗色主题下一起反相会变绿。
- **关于页「每日一言」补来源链接与类型说明**：注明句子来自 hitokoto.cn 公益接口，
  并提示可在「全局设置 → 推送通知」选类型。

### 开发

- tsc 0 错；selfcheck **575 通过 / 0 失败**（新增句子类型 10 条：类型表 a–l 与官方文档
  逐项一致、`buildUrl` 拼 `c` 参数、归一化丢非法值去重、四处默认值空数组、设置页 chip
  表跨文件同步、三处调用透传 types）。
- 反例验证 3 组全红且已还原：①设置页类型标签改名 → 1 红；②主进程去掉 `types` 透传 → 1 红；
  ③`buildUrl` 不拼 `c` 参数 → 1 红。
- 公益接口**实测**：`types=['i']` 返回诗词（`type=i`）、`types=['h']` 返回影视（`type=h`）、
  不限类型返回 `type=a`，与参数一一对应。
- 浏览器实测（playwright + msedge）：13 个 chip（含「全部（不限）」）、初始仅「全部」选中、
  点「诗词」后只剩诗词、切页返回仍保留选择；关于页一言友链地址与图标均加载成功（`naturalWidth>0`）。
- verify-pack 新增 4 条断言（`asarHasHkTypeApi` / `asarHkTypesDefaultsBlank` /
  `jsHasHkTypeChips` / `jsHasHkFriendLink`），result + checks 两处同步。

## 0.13.12

发布日期：2026-10-01 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.12`

本轮为体验修正版：默认任务节奏调整、一言位置与刷新、关于页新增一言板块。

### 变更

- **单次执行数量默认值调整**：阅读文章每次 **6** 篇、搜索每次 **6** 次（原为 0 = 不限制），
  积分活动每次仍为 0（不限制）。默认把当天任务摊到多轮里做，单轮不再一次清空。
- **一言「标题栏」位置改为窗口原生标题栏**（按用户反馈）：原来是把小字渲染在应用内顶栏，
  现在改为拼进**窗口原生标题栏**（`MS Rewards 自动任务 vX · 一言`），任务栏与 Alt+Tab
  同样可见；切走该位置或关闭一言时自动还原标题。界面内不再重复渲染这行小字。
- **一言刷新间隔 30 秒 → 15 秒**：前端轮询与后端缓存 TTL 同步改为 15 秒，换句更频繁。
- **关于页新增「每日一言」板块**：展示当前一言（带引用块排版），支持一键复制；
  与界面角落显示的是同一句。

### 修复

- **浏览器预览环境全局设置改不动**：mock 的全局配置读写每次都返回默认常量，导致预览里
  改完立刻被回滚（一言位置这类全局项在 `dev:web` 下根本切不动，容易误判成功能失效）。
  改为持有可变副本 + 深合并写入。

### 开发

- selfcheck **560 通过 / 0 失败**（新增标题栏一言 5 条 + 关于页一言 3 条 + mock 可写 1 条，
  并把「一言 30 秒轮询」守卫改为 15 秒 + 后端 TTL 同频）；
  反例多组全红（顶栏回退自渲染 / 主进程不 setTitle / 关于页一言板块去掉样式类）。
- 主进程 `window:setSubtitle` 走**打桩真实路径**验证（劫持 Module._load 注入假 electron，
  捕获 setTitle 调用）：一言上报 3/3 通过，空串与纯空白均正确还原原标题。
- 浏览器端（playwright + msedge）实测：全局设置切「标题栏」后 `document.title` 变为
  `MS Rewards 自动任务 v0.13.12 · <一言>`，切回侧边栏自动还原；关于页一言板块正常渲染。

## 0.13.11

发布日期：2026-09-30 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.11`（预览版）

**新增「成就与统计」独立页** —— 签到日历、勋章墙与运行统计从仪表盘拆出，自成一页；
日历升级为「大日期 + 农历小字 + 法定节假日/调休角标」，节假日数据联网自动获取。

### 新增

- **独立页面「成就与统计」**：侧边栏新增奖杯入口，承载签到日历、27 枚勋章墙与运行统计；
  仪表盘回归任务面板本职。页面顶部新增**五项统计卡**——累计完成天数 / 最长连续 /
  总积分 / 获得勋章次数 / 追踪天数。
- **签到日历与勋章体系**（自 0.13.10.2 起积压的首个大版本）：
  - **月视图日历**：按天记录每个账号的完成情况，四态浅色半透明（贴合液态玻璃）——
    绿=全部完成 / 橙=部分完成 / 灰=未启动 / 红=出错无进度；格子悬浮可看当日任务数与积分。
    一次展示一个月，箭头或滚轮上下翻月，可一键回到本月。
  - **只看一个账号**：日历顶部下拉切换账号，数据互不混淆。
  - **连续签到**：显示「您已使用本软件连续签到 X 天，继续努力」。
    连续口径=当天**全部启用任务完成**（绿色）才算一天，部分完成会中断；
    今天还没跑时从昨天往前数，不给"早上打开就断签"的挫败感。
  - **勋章墙（27 枚）**：连续 3/7/10/14/20/28 天各一枚（造型互不相同）+
    月全勤单独一枚 + 20 个节日专属。每枚都统计**获得次数**（断了再达成同一档位会再 +1）。
  - **节日勋章含农历**：内置 1900-2100 农历换算，春节/元宵/龙抬头/端午/七夕/中秋/重阳/腊八/除夕
    按农历准确定位（除夕自动识别腊月廿九或三十）；清明按节气浮动；
    另有元旦/情人节/愚人节/地球日/劳动节/儿童节/国庆/万圣节/感恩节/圣诞节。
    节日当天完成即得，当年每年各计一次。
  - **数据来源**：新增每账户 `history.json`（与 state.json 分离，state 跨天清零而 history 只增不改），
    在 `runAccountGuarded` 层统一记录 —— 覆盖 IP 受限、未登录等中途退出分支，
    同日多次运行按「好状态优先」合并（先报错后跑通记绿，先跑通后报错不降级）。
- **日历联网节假日**：每日格子升级为「上大号日期 + 下小字（节日名或农历，初一显月份名）」；
  周末与法定假期数字转蓝；法定休假日右上角**蓝色圆形「休」标**，调休上班日**橙色「班」标**
  （如 2026 中秋 9/25-27 三天休、10/10 调休上班）。节假日数据联网自动获取
  （holiday-cn 数据源 + 备源，磁盘缓存 15 天，启动预热），断网时静默降级为只显农历。
- **节日只标节日当天**（按用户反馈收紧）：中秋三天假期只有八月十五当天显示「中秋」，
  续假的十六、十七照常显示农历；休/班角标不受影响，整段假期仍全部标注。
- **滚轮翻月只限月份栏**（按用户反馈收紧）：滚轮切换月份只在「‹ 年月 › / 回到本月」
  这条导航条上生效，日历格子区滚动回归正常翻页，不再误切月份；在月份栏滚动时
  吃掉滚动事件，不带着页面一起滚。
- **勋章墙展开动画**：展开/收起改为平滑过渡（高度 0↔内容高度渐进 + 淡入上移），
  不再瞬间出现/消失。
- **日历字号随卡片缩放**（按用户反馈）：日历内全部文字（日期/农历/角标/统计/勋章等）
  改为容器查询流式字号，随卡片宽度等比放大——全屏/宽屏下不再字小，小窗维持原有大小；
  休/班圆角标同步放大并改用 flex 居中。

### 开发

- selfcheck **550 通过 / 0 失败**：农历换算用已知春节/中秋/端午/七夕日期钉死、
  勋章元数据前后端逐字段比对、勋章累计/全勤/状态合并真实读写临时目录验证、
  接口链路六处同步检查、节假日休/班归一化与蓝数字判据、页面路由与统计卡守卫、
  滚轮作用域与勋章墙动画守卫、日历流式缩放守卫（容器查询 + clamp/cqw）。
  多组反例（含「续假也标节名」「仪表盘重新内嵌日历」「滚轮挂回格子区」「日期字号钉死固定 px」
  等旧写法回注）全部变红。
- 新增 `src/holiday.js` 双源节假日模块（holiday-cn + timor.tech 备源），
  `history.getMonth` 给每日补 `weekend/lunar/festival/rest/workday/label` 等字段，无需新增 IPC。



## 0.13.10.2（预发布）

发布日期：2026-09-29 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.10.2`

**修复 0.13.10.1 引入的推送版式回归** —— 一言从首行移到末行，标题/用户名重新回到第一行。

### 修复

- **推送首行回归**：0.13.10.1 为了让「汇总推送也刷新一言」，误删了 `sendText` 里原有的
  `isSummary ? ""` 判断，并给 `buildRequests` 加了 `lead` / `skipTop` 机制把一言顶到标题之上。
  结果是**每日汇总推送的第一行变成了一句话，「用户名」被挤走** —— 多账户运行时无法
  一眼辨认这条推送来自哪个账号。
  现已回到「**一言固定末行**」：
  - 普通任务推送：`标题` → `用户名+版本号` → 正文 → 空行 → 一言
  - 每日汇总推送：`用户名+版本号` → 正文 → 空行 → 一言
  - `buildRequests` 的 `lead` 与 `withAccountHeader` 的 `skipTop` 机制**整体移除**，
    杜绝再次往首行塞内容。
- **一言刷新语义保留**：`force` 只影响「取哪一句」，与「放在哪一行」解耦 ——
  推送时依然 `withAccountHeader(ctx, text, { force: true })` 跳过 30 秒 TTL 取新句，
  30 秒轮询、后台暂停、点击复制等 0.13.10.1 的功能全部不受影响。

### 开发

- selfcheck **468 通过 / 0 失败**；新增 4 条版式守卫（一言固定末行 / 首行不被挤走 /
  推送 force 刷新 / 测试推送 force 刷新）。
- **4 组反例验证全部变红**：分别注入「首行也插一言」「buildRequests 重新支持 lead」
  「sendText 退回旧版」「推送不再 force」四种旧写法，确认守卫真实有效。
- `scripts/verify-notify-format.js` 的断言基调从「首行一言」翻转为「标题在前 + 末行一言」，
  并新增「一言不该出现在首行/第二行」的反向断言。


## 0.13.10.1（预发布）

发布日期：2026-09-29 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.10.1`

本批次作用于元旦剩余未了事项：
- **每日一言按 30 秒 TTL 缓存**（原按天）+ 推送时强制取新句 + 后台/窗口隐藏时暂停轮询、切回前台立即刷新；
- **点击一言复制到剪切板**（侧边栏 / 标题栏 / 右下角三处展示位）；
- **「立即完成当日所有任务」从全局改为单账户级**，并在账户详情页加上带 5 秒倒计时二次确认的红色按钮。

### 变更

- **一言（Hitokoto）30 秒 TTL + 推送强制刷新**：`src/hitokoto.js`
  缓存判据从「按天 `date`（ISO 日期）」改为「毫秒时间戳 `ts`」，
  默认 30 秒过期；新增 `get({ force: true })` 跳过缓存。接口失败时
  回落上一句（不管多旧），不再让界面/推送里一句话突然消失。
  推送链路 `src/notify.js` 的 `quoteLine` 新增第三参数 `force`，
  所有推送（含**每日汇总**）一律 force 取新句 —— 收到推送时第一行永远是
  「刚取得的那句话」，而不是界面正在显示的旧句。
- **后台暂停 / 前台恢复**：`src-renderer/src/hooks/useAppState.tsx`
  把一言从「单次取值」改为 **30 秒轮询**，监听 `document.visibilitychange`：
  窗口隐藏、最小化时 `stop()`（不轮询公益接口）；切回前台时立即
  `fetchQuote()` 再恢复定时器。既省请求（官方 QPS 2），又不会让界面
  停在过时的一句话上。
- **点击复制**：`src-renderer/src/App.tsx` / `Sidebar.tsx` 三处展示位
  （侧边栏 / 标题栏 / 右下角）加 `copyHitokoto` → `navigator.clipboard.writeText`，
  `.hk-clickable` 悬停反馈。
- **单账户立即完成按钮**：移除 `TopbarActions` 全局红色「⚡ 立即完成全部」按钮，
  改到 `AccountDetail.tsx` 账户详情页；`RunAllConfirm` 新增 `accountName` prop
  支持单账户语义；按钮带 5 秒倒计时 + 手动二次确认双闸门，发射时传 `force:true`
  忽略分批限制，一键完成该账户当天全部搜索/阅读/活动任务。
- **版式修复**：`buildRequests` 的 `lead` 与 `includeTitleInBody` 此前耦合在
  同一个三元表达式里，标题不进正文时一言之首行被一起丢掉 → 已拆为 `titlePart`，
  lead 恒在最前。影响每日汇总推送观感（第一行从「用户名：」恢复为一言）。

### 开发

- 验证守卫扩充至 **467 通过 / 0 失败**：新增 7 条一言 UI 守卫（轮询间隔 / 后台暂停 / 点击复制）+ 3 条汇总推送带 lead 守卫。
- **7 组反例验证全部变红**：将旧写法逐个注入回去确认守卫真实有效，临时脚本跑完即删。
- 门禁三件套（`tsc` + `selfcheck` + `build:web`）全绿。


## 0.13.10

发布日期：2026-09-27 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.10`

壁纸系统重构为**两级分类**：新增 Upx8 图源（默认 4K）、引入 98qy 与 Unsplash，
并下线已失修的 UAPI 随机图源（仅保留其必应每日壁纸）。

### 新增

- **Upx8 壁纸源（默认 4K）**：接入 `wp.upx8.com`，请求固定带
  `resolution=3840x2160`，可选 11 个类别（随机 / 风景 / 动漫 / 游戏 / 动物 /
  城市 / 抽象 / 宇宙 / 汽车 / 美女 / 运动）。
- **98qy 壁纸源**：接入 `98qy.com/sjbz`，4 个类别（随机 / 风景 / 动漫 / 美图）。
- **Unsplash 摄影源**：10 个类别（随机 / 自然 / 动物 / 建筑 / 旅行 / 城市 /
  海洋 / 太空 / 美食 / 花卉），沿用 `regular` 尺寸（约 1080 宽；
  98qy 返回原图，无分辨率参数）。
- **两级分类 UI**：个性化页「背景来源」先选**主分类**（关闭 / Bing 每日 /
  Upx8 壁纸 / 98qy 壁纸 / Unsplash / 自定义），选中后在其下方展开该类别的
  **二级壁纸类别** chips；当前生效项以高亮标出。

### 变更

- **下线 UAPI 随机图源**：`src/uapi.js` 从「随机图 + 必应每日」缩为**仅必应每日**，
  `randomImageUrl` / `qy98WallpaperUrl` / `unsplashRandom` 三个函数移除。
  旧配置里 `bgType: "uapi"` 会自动回退到 `bing`（`appearance.js` 白名单校验兜底，
  无需迁移脚本）。
- **分类目录收敛为唯一真源**：新建 `src/wallpapers.js`，三源的类别表、URL 拼装、
  跨源非法值回落全部集中在此；前端 `Personalize.tsx`、后端 `electron-main.js` /
  `web-api.js`、旧版兜底 UI `gui/renderer.js` 均以它为准。
- **类型收窄**：`BgType` 改为 `none | bing | upx8 | qy98 | unsplash | url | file`
  （移除 `uapi`；`flow` 仍只属于登录页的 `AuthBgType`）；新增 `Upx8Category` /
  `Qy98Category` / `UnsplashCategory`。
- **免责声明文案**：`UAPI` → `Upx8`。

### 工程

- **版本号 bump 工具链**：新增 `scripts/bump-version.js` + `npm run bump`，
  一条命令同步七处版本号（package.json / package-lock.json ×2 / version.ts /
  About.tsx / mock.ts / docker-compose.yml ×3 / README.md），并提供
  `--check`（只校验）、`--dry`（预演）、`--build N`（小版本号）三种模式。
  此前发版靠手工替换，漏改一处即门禁变红。
- **selfcheck 新增【21】17 项守卫**（总 401 → 418）：覆盖 UAPI 随机图下线、
  `BG_TYPES` 白名单、前后端分类表逐 key 对齐、upx8 4K 静态与运行值、
  跨源非法分类回落、两级 UI 结构、`BgType` 同步等；已跑反例验证
  （13/13 新绿旧红，基线取自 `git show HEAD` 的 0.13.9 源码，无空转守卫）。

## 0.13.9

发布日期：2026-09-26 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.9`

修复 Docker 版四个实际问题（证书报错 / 登录无法终止 / 登录设备显示 Linux / 过不了 环境一致性检测），
并把「环境拟真过不过」从口头结论变成可复现的验收项。

### 修复

- **Docker 版 WebGL 全废（环境拟真上的致命伤）**：容器里 GPU 进程默认起不来，
  `GL_VENDOR = Disabled` / `BindToCurrentSequence failed`，页面拿不到任何 WebGL 上下文 ——
  「桌面浏览器没有 WebGL」是最顶级的机器人特征。补上 `--disable-gpu-sandbox` 后 GPU 进程
  正常启动，WebGL 恢复，且环境拟真浏览器**如实上报种子生成的 Windows GPU**
  （`ANGLE (Intel, Intel(R) Arc(TM) Graphics ... D3D11)`）。同时从镜像里移除有害的
  `--disable-gpu`（它会让 WebGL 永久不可用）。
- **拟真模式下不再注入任何 JS 补丁**：实测环境拟真浏览器原生的 `navigator.webdriver` 就是 `false`，
  且 getter 是 `[native code]`；旧补丁把 getter 写成箭头函数，`toString()` 出来是 `() => false`，
  等于主动自曝。更关键的是：Playwright 的 `addInitScript` 底层是 CDP 的
  `Page.addScriptToEvaluateOnNewDocument`，**只要调用一次就会被 环境一致性检测站 的 Navigator 项
  识破** —— 对照实验里注入一句 `/* noop */` 注释，verdict 即从 Normal 掉到 Robot
  （WebDriver / User-Agent / CDP 三项仍然全过）。所以拟真模式改为**零注入**，
  补丁只在回落普通 Chromium 时生效。
- **对 `--disable-gpu` 显式告警**：用户自改 `MS_REWARDS_CHROMIUM_ARGS` 带上它时给出警告，
  避免一次误配把 WebGL 关死后无人察觉。
- **login-done 跳转不再报证书错误**：原先硬编码 `http://`，TLS 打开时被 302 到 https 后触发
  `net::ERR_CERT_AUTHORITY_INVALID`。改为按实际监听的协议自适应（TLS 开走 https、关走 http）
  并反向兜底，上下文同时加 `ignoreHTTPSErrors` 信任自签证书。
- **WebUI / 桌面都能终止登录任务**：登录是独立入口、不进 `runStatus`，账号详情页原本没有
  对应的停止按钮，点全局停止也毫无反应（轮询不检查取消标志）。现在新增「■ 停止登录」按钮，
  登录流程的 5 分钟轮询与 90 秒抓会话循环都会响应取消，被中止时返回 `aborted`
  并提示「登录已停止」而不是「登录失败」红字。
- **登录设备不再显示 Linux**：新增「声明操作系统」配置项（默认 `windows`），经
  `--fingerprint-platform` 让 UA / `navigator.platform` / Client Hints 三处与 HTTP 层声明的
  Windows UA 对齐，不再是「一台一眼假的 Linux 设备」。
- **`__RequestVerificationToken` 提取增强**：页面改版后 token 落点不固定（`<input>` 的 value、
  `<meta>` 的 content、内联 JSON 都可能），改为多形态逐一尝试，并顺带尝试 `/earn` 页。
  取不到时降级为 info 并说明 quiz 专报不受影响 —— 不再每次运行都刷一条 WARN 制造「出错了」的错觉。

### 验收（测试环境容器内实测）

| 检测项 | 修复前 | 修复后 |
|---|---|---|
| 环境一致性自检页 | 2 项失败（WebGL Vendor / Renderer = `Canvas has no webgl context`） | **0 项失败**（通过 31 项） |
| 环境一致性检测 | **Robot**（Navigator 项判红） | **Normal**（四项全过） |
| `navigator.webdriver` | `false`，但 getter 泄漏为 `() => false` | `false`，getter 为原生 `[native code]` |
| WebGL 渲染器 | 上下文为 `null` | `ANGLE (Intel, Intel(R) Arc(TM) Graphics ... D3D11)` |

有头（noVNC 手动登录）与无头（日常任务）两条路径均已验证一致。

## 0.13.8

发布日期：2026-09-25 · Docker 版镜像 `ghcr.io/zefeng1236/ms-rewards-auto:0.13.8`

Docker 版改为「环境拟真浏览器独占 + 镜像预装」，并支持直接拉取预构建镜像。

### 变更

- **Docker 版默认且只用环境拟真浏览器**：镜像里不再安装 apt Chromium。普通 Chromium 的
  `sec-ch-ua` / Client Hints 在应用层改不动，会留下「UA 自称 Edge、CH 说 Chromium」的
  自相矛盾环境特征；环境拟真浏览器由源码 patch 生成，三处同源。
- **环境拟真浏览器改为镜像预装**：构建时把 `fingerprint-chromium` 的 Linux 资产（约 134.7MB）
  解压进 `/opt/fingerprint-chromium` 并用 `MS_REWARDS_FINGERPRINT_PREINSTALLED` 指向它。
  容器启动即就绪，运行时不再发起任何浏览器下载。
- **补齐 Chromium 运行时依赖**：这些库原本是 `apt install chromium` 顺带装上的，
  移除 Chromium 后必须显式列出（`libnss3` / `libgtk-3-0` / `libatk-bridge2.0-0` 等），
  否则环境拟真浏览器一启动就报 `libnss3.so: cannot open shared object file`。
  构建期用 `ldd` 自检，缺库直接让构建失败，不把问题留到用户现场。
- **预装时强制启用环境拟真浏览器**：容器里没有第二个浏览器，配置里 `enable=false`
  （默认值）也必须走环境拟真浏览器，否则会一路走到「未检测到可用的浏览器」把任务打断。
- **向导 Web 版删除环境拟真浏览器下载页**：`IS_WEB` 时向导为 5 步（末页「个性化」即完成），
  桌面版仍为 6 步，保留可选增强入口。
- **设置页环境特征面板适配预装形态**：标签显示「● 镜像内置」，隐藏「下载/重新下载/删除」
  与下载镜像源下拉，并把「启用」开关置为强制开启。预装状态下后端会拒绝安装与卸载
  （避免白下 134MB，也避免删除镜像层给假成功）。
- **支持 `docker pull` 直接拉取**：compose 的 `image` 指向
  `ghcr.io/zefeng1236/ms-rewards-auto:0.13.8`。拉取即用
  （`docker compose pull && docker compose up -d`），本地构建仍是
  `docker compose up -d --build`。国内可通过 `ghcr.1ms.run` 加速。

### 验证

- tsc 0 错；selfcheck 392+ 全绿（新增 11 条守卫，含反例验证）；
  打桩验证 18/18（预装探测、状态、拒绝安装/卸载、浏览器来源强制分支）
- Docker 镜像在服务器重建，容器内 `ldd` 无缺失库、环境拟真浏览器可执行，
  health 返回 `version:0.13.8`

## 0.13.7

发布日期：2026-09-25 · 安装包 `MS-Rewards-Auto-Setup-0.13.7.exe`

### 修复 Passkey 无法保存到浏览器

- **`residentKey` 由 `preferred` 改为 `required`**：`preferred` 允许浏览器降级成「非可发现凭据」——注册能成功、也能登录，但通行密钥不会出现在浏览器/系统密码管理器里，观感就是「没保存到浏览器」。改为 `required` 强制存成可发现的 passkey。
- **注册/登录异常不再静默吞掉**：`navigator.credentials.create/get` 被浏览器拒绝（如 rpId 是裸 IP）时，之前只走 `finally`、界面「点了没反应」；现在捕获异常并带出真实原因。
- **内网 IP 访问明确提示**：可发现通行密钥要求 rpId 是域名或 localhost，裸 IP 会被浏览器拒绝。现在检测到 IP 访问时，设置页 Passkey 区会提示「改用域名（或 localhost）访问」，并禁用注册按钮，避免反复注册无果。

## 0.13.6

发布日期：2026-09-25 · 安装包 `MS-Rewards-Auto-Setup-0.13.6.exe`

### Bing 未自动登录时模拟点登录按钮兜底

- 在 0.13.5 的静默 SSO 之上再加一层「真人式」兜底：静默授权在部分账号会卡在「选择账户 / 隐私政策确认 / 需点『是』继续」等中间态。本版检测到静默 SSO 没补上 `_U` 票据后，自动去 Bing 首页点击右上角「登录」按钮，进入MS登录流程后自动点确认主按钮 / 选择已登录账户，直到真正补齐 Bing 登录态。
- 两条同步路径（定时同步 Cookie 与授权登录后的会话抓取）都接入了这层兜底，无需用户操作。

## 0.13.5

发布日期：2026-09-25 · 安装包 `MS-Rewards-Auto-Setup-0.13.5.exe`

### 修复部分用户 Bing 不自动登录

- **根因**：登录/同步后只把「MS账号在线」（login.live.com 的 MSA 票据）当成已登录，但 Bing 侧的 `_U` 票据**只有走过 Bing 自己的登录入口才会下发**——仅访问 bing 首页不触发 SSO。部分用户的会话因此一直缺 `_U`：Bing 首页显示「登录」，积分页被重定向到登录页，搜索不计分。
- **登录态分层判定**：`_U` / `.MSA.Auth` 等 Bing 侧票据才算已登录；ESTSAUTH / WLSSC 等 MSA 票据只说明MS账号在线，不再误判。
- **静默 SSO 自动补票**：同步 Cookie 与交互登录两条路径上，检测到「MSA 在线但 Bing 缺 `_U`」时，自动走一次 `bing.com/fd/auth/signin` 静默授权补齐 Bing 登录态，无需重新授权登录。
- **同步目标补全**：Cookie 同步与登录后的会话抓取现在会依次访问 cn.bing.com / www.bing.com / rewards.bing.com，避免 `_U` 只落在其中一个域上。

## 0.13.4

发布日期：2026-09-25 · 安装包 `MS-Rewards-Auto-Setup-0.13.4.exe`

### 初始化向导统一为登录页同款玻璃卡片

- **整条向导换装**：欢迎 → 协议 → 声明 → 加密 → 个性化 → 环境特征 六个步骤全部改为与登录页一致的「深色玻璃卡片 + 流场背景」观感——半透明深底、背景模糊、顶部高光描边，流场粒子从磨砂后透出。
- **卡片放大并统一尺寸**：由 760×620 放大到 960×700，各步骤严格同一尺寸；单页内容放不下时在卡片内部滚动，不再撑破卡片。
- **Web 端观感归一**：移除 Web（Docker 版）向导铺满整个视口的旧覆盖，浏览器里与桌面端同为居中浮动玻璃卡片，与登录页一致。

## 0.13.3

发布日期：2026-09-25 · 安装包 `MS-Rewards-Auto-Setup-0.13.3.exe`

### 登录页翻页重构 · 6 小时免登录 · 深色玻璃质感

- **忘记密码改为卡片内翻页**：登录卡片右栏改为 3D 翻页容器（rotateY + 缓动动画），点「忘记密码?」整面翻转到自救面板，「← 返回登录」翻回；自救表单再长也只在卡片内滚动，不再溢出或点不到。桌面端「设置 → 安全」里的自救面板保持原手风琴样式不变。
- **6 小时免登录（Web 版）**：密码框下方新增「6 小时内免登录」复选框，勾选后会话 Cookie 有效期 6 小时（关闭浏览器也在）；不勾则为会话级 Cookie，关闭浏览器后需重新登录。密码 / 恢复密钥 / Passkey 三条登录路径都遵循该选项。服务端会话改为带过期时间的 Map，过期令牌一律拒绝；未勾选时服务端保留 24 小时兜底上限。
- **登录页深色玻璃质感**：整页固定深色观感（不随全局浅色主题翻车）——深蓝黑底、左侧 3D 艺术图区改深色渐变，登录卡片改为半透明深底 + 背景模糊 + 顶部高光描边的类玻璃材质，流场粒子从磨砂后隐约透出。

## 0.13.2

发布日期：2026-09-24 · 安装包 `MS-Rewards-Auto-Setup-0.13.2.exe`

### 流场背景归位：只属于登录页与向导

- **分工纠正**：0.13.1 把流场粒子动画做成了全局默认背景（含主界面），与需求不符。本版起流场**只在登录页与初始化向导的背后播放**，主界面软件不渲染流场。
- **新增独立设置「登录页 / 向导背景」**：设置 → 个性化 → 背景图片内新增切换项，**流场动态（默认）** 与 **Bing 每日一图** 可随时互切；与主界面壁纸设置相互独立。
- **主界面壁纸回归**：主背景默认恢复为 Bing 每日一图，原有「关闭 / Bing / 随机美图 / 自定义」选项不变；旧配置里误存为 flow 的值会自动回退，无需手动处理。
- 登录页卡片与向导卡片改为浮在背景层之上（z-index 修正），流场不再遮挡表单文字；登录前界面自动使用深色主题保证可读性，解锁后主题交还用户设置。

## 0.13.1

发布日期：2026-09-24 · 安装包 `MS-Rewards-Auto-Setup-0.13.1.exe`

### HTTP 兼容与流场动态背景

- **HTTP 自动跳转 HTTPS**：TLS 端口改为同端口双协议分流（`net` 层按首字节 `0x16` 判别 TLS 握手），明文 HTTP 请求不再 `ERR_EMPTY_RESPONSE`，而是 **302 跳转到同主机同路径的 https 地址**——旧的 `http://IP:25560` 书签照常能用。
- **流场动态背景**：新增 Canvas 粒子流场动画（Perlin 噪声流场 + 3800 粒子，指针划过搅起尾流），并设为**默认背景**；登录页 / 初始化向导 / 主界面三处统一渲染，深色主题观感最稳。
- **背景切换**：设置 → 个性化新增「流场动态」来源，与「Bing 每日一图」等原有来源可随时互切；Bing 每日一图保留为可选项。
- 性能兜底：devicePixelRatio 钳制 1.6、页面隐藏时暂停绘制、卸载时完整解绑事件与 RAF。

## 0.13.0

发布日期：2026-09-24 · 安装包 `MS-Rewards-Auto-Setup-0.13.0.exe`

### Web/Docker 登录与无人值守（对齐参考设计）

- **登录页重做**：改为 1Panel 风格布局 —— 左侧品牌插画 + 右侧登录表单；主登录方式为 **Passkey（WebAuthn 通行密钥）**，密码 / 恢复密钥保留为备选页签；非安全上下文（HTTP）下 Passkey 按钮禁用并提示需 HTTPS。
- **容器自签 HTTPS**：`MS_REWARDS_TLS=auto`（默认）时 entrypoint 用 openssl 自动生成 10 年自签证书（SAN 含 `DNS:localhost`、`IP:127.0.0.1`）到 `storage/tls/`，服务以 `https.createServer` 启动；WebAuthn 所需安全上下文开箱即用。healthcheck 同步改为 https（`rejectUnauthorized:false`）。
- **保险库自动解锁**：启用后 setup/unlock/reset 时把恢复密钥写回 `storage/vault-autounlock.key`（0600），重启后服务端守护自动解锁并照常执行定时任务——**不登录也能自动跑任务**；锁定仅拦截管理 API。设置页新增「重启后自动解锁」开关。
- **Passkey 服务端**：`/api/passkey/{register-options,register,auth-options,auth}`，纯 Node crypto 校验（challenge / origin / rpIdHash / UP 位），签名算法支持 ES256（-7，P1363→DER）与 RS256 回退；凭据存 `storage/vault-passkey.json`（0600）。设置页支持注册 / 删除通行密钥。
- `/api/health` 新增 `tls` 与 `passkey` 状态字段；`getVaultStatus` 增加 Passkey 状态。

## 0.12.0

发布日期：2026-09-23 · 安装包 `MS-Rewards-Auto-Setup-0.12.0.exe`

### 自动更新弹窗重做（对齐参考设计）

- 弹窗改为「自动更新」标题 + 频道 pill（正式版 / 测试版，按版本号是否带预发布后缀判定）。
- **检查中态**：居中琥珀色转圈 + 「正在检查更新...」+ 当前版本；每次打开弹窗都重新查询。
- **结果态**：圆形 accent 图标 + 「版本更新可用」+ 旧 → 新 版本箭头行 + 可上下滚动的更新日志卡片；日志支持 Markdown-lite 渲染（标题 / 列表 / 行内代码 / 加粗，纯 React 节点不走 innerHTML）。
- 已是最新 / 查询失败各有对应提示态；底部「关闭」+「下载更新」（检查中或无更新时禁用）。
- 左下角版本号改为可点击按钮，直接打开自动更新弹窗（NEW 徽标仍是主入口）。
- 新增独立组件 `src-renderer/src/components/UpdateDialog.tsx`，替换原 Modal 版更新弹窗。

### 依赖升级

- `@ttqtt/liquid-glass-react` 0.0.1 → **0.0.2**（npmmirror 已有）。按官方迁移文档适配破坏性改动：
  按钮 variant 改名（primary→glassProminent 等）、`GlassToolbarSeparator→ToolbarSpacer`、
  `GlassNavBar→TabBar`、工具栏结构变化、内容容器换 Card/List/MaterialView。
  本项目实际用到的组件（GlassButton/GlassSurface/GlassSwitch/GlassSlider/GlassSegmentedControl/
  GlassProvider/MaterialView）与 12 个 `.lg-*` 覆写类在 0.0.2 全部兼容，无需改调用。

### 验证

- tsc 0 错误；selfcheck 全绿；build:web 通过。

## 0.11.0

发布日期：2026-09-23 · 安装包 `MS-Rewards-Auto-Setup-0.11.0.exe`

### 应用自动检查更新（NEW 徽标 + 更新弹窗）

- 启动后自动查询本仓库 GitHub Releases 最新**正式版**（跳过 draft / prerelease），自动走 gh-proxy 镜像加速，查询失败一律静默、不打扰用户。
- 检测到新版本时，侧边栏 logo 右上角显示红色 **NEW** 徽标；点击弹出更新日志弹窗（正文可上下滑动），底部为「立即更新 / 取消」。
- 「立即更新」当前打开对应 Release 页面（项目开源后再完善为应用内下载/替换）。
- 三端同接口：Electron（`app:checkAppUpdate`）/ Web-Docker（RPC `checkAppUpdate`）/ 预览 mock 一致。

### 登录与抓取健壮性

- 关闭登录浏览器前循环确认认证 Cookie / Rewards 页面特征已抓齐再退出，兼容「隐私政策更新弹窗」需用户点「是」后才下发票据的情况；Bing / Rewards 抓取延长等待（访问超时 60s + networkidle + 额外驻留）。
- 首次添加账号后自动刷新数据时，账号级状态正确置为「正在运行」（此前只置全局 running，界面不显示）。

### 环境拟真浏览器下载

- 默认镜像源改为 `cdn.gh-proxy.org`（实测多数国内机器更快、延迟更低），六处默认值同步一致。
- 下载支持**取消**：设置页与向导的下载按钮在下载中变为「取消下载」，取消经 IPC/RPC → AbortController 全链路中断；首次运行的后台自动下载同样可被取消。
- Chromium 与环境拟真浏览器进度按 `stage` 严格分流，二者并发下载时进度条不再互相串台；Chromium 进度只统计本次安装开始后新建的 ZIP。

### 向导与启动

- 向导「个性化」页新增「开机后隐藏到托盘」开关（依赖开机自启），与设置页「启动与托盘」同源，改动即时写入系统登录项。
- 修复向导镜像源下拉菜单文字不可见（显式设置 select 与 option 前景/背景色）。
- 修复液态玻璃开关不生效（旧配置缺字段时默认值改为开启）。

### 验证

- tsc 0 错误；selfcheck 361/0；主进程 JS 全部 `node --check` 通过；`build:web` 通过。

## 0.10.1

发布日期：2026-09-22 · 安装包 `MS-Rewards-Auto-Setup-0.10.1.exe`

0.10.0 的修复与增强版。

### 修复环境拟真浏览器 chrome.dll 损坏导致的登录失败

用户侧报错 `browserType.launchPersistentContext: Target page, context or browser has been closed`，底层是 `Failed to load Chrome DLL ...: %1 不是有效的 Win32 应用程序 (0xC1)` —— chrome.dll 文件损坏（下载/解压不全，或被杀软隔离），chrome.exe 启动后加载自身 DLL 失败即退出。

- 就绪判定从「chrome.dll **存在**」升级为「chrome.dll **是有效 PE**」（MZ 魔数 + 体积下限 64MB），坏文件不再被当成已安装、一路崩到 Playwright 启动才报晦涩错误。
- Windows 分支不再回退到「缺少有效 chrome.dll 的 chrome.exe」（那种回退等于启动即崩）。
- 安装失败时区分「没解出主程序」与「chrome.dll 缺失或损坏」，后者提示排查杀毒软件隔离。
- 镜像自报总长须 ≥20MB 才采信，防止镜像返回错误页污染权威长度。

### 下载镜像源可配置

- 新增配置项 `browser.fingerprint.mirror`：`auto`（按顺序试全部）/ 6 个 gh-proxy 节点 / `direct`（直连 GitHub）。
- 指定节点时只用该节点（不再掺入自动链）；`auto`、空值、未知值一律退回完整链，脏配置不会把下载卡死。
- 镜像清单与**各节点实测延迟**由主进程下发（HEAD 测 RTT，2 分钟缓存），界面不再另写一份。
- 设置页「环境拟真浏览器」面板与向导末页均可选择镜像源，改动即时写入全局配置。

### 向导新增第 6 页（环境拟真浏览器下载）

- 页面顺序：欢迎 / 协议 / 声明 / 加密 / 个性化 / **环境拟真浏览器**。
- 顶部「跳过」复选框：勾选后下方内容整体置灰禁用，不下载直接放行。
- 未跳过时提供**加速源下拉（带延迟标注）**与**「立即下载」**按钮，下载在后台执行、进度实时回推，完成前「开始使用」保持禁用。
- 放行条件同源（页内算后上报页脚），平台不支持时强制放行。

### 下载完整性校验

- 以 GitHub Releases API 资产自带的官方 `sha256` digest 为准，下载完成后流式校验；不匹配即判定完整性失败，清空分片换源重下。
- API 不可达时退回长度校验。
- 修复「HEAD 探测成功就提前返回、导致 digest 恒为 null」的实现缺陷（HEAD 与 API 改为并发，长度取 HEAD、digest 恒取 API）。

### 「重新下载」修复

- 设置页按钮改为**强制重装**（就绪态传 `force`），并清空解压目录与下载缓存，不再误判「已是最新版本」而跳过、也不再续传可能已坏的分片。

### 侧边栏环境拟真浏览器状态

- Chromium 徽章下方新增环境拟真浏览器徽章：`● 环境拟真浏览器就绪` / `○ 未安装` / 下载中显示百分比与进度条。
- 两种安装进度共用一条事件通道，按 `stage` 严格分流，不会相互串台。

### 验证

- tsc 0 错误；selfcheck **331/331**（新增守卫含反例注入验证）。
- 运行时测试 8/8：sha256 与 crypto 对照、probeTotal 真值 + digest、镜像延迟实测、force 清目录。

## 0.10.0

发布日期：2026-09-21 · 安装包 `MS-Rewards-Auto-Setup-0.10.0.exe`

0.9.4.16 ~ 0.9.4.22 这批测试版（`-test` 后缀）验证完毕，合并进主线并发布为**正式版 0.10.0**。版本号规则调整：**`buildNumber` 为 `0` 表示正式版**，展示串与安装包文件名都用干净三段（`v0.10.0` / `0.10.0.exe`）；后续热修把 `buildNumber` 递增到 1、2… 才回到四位（`0.10.0.1`）。

正式版包含的主要变更：

- **设置页拆分**：原「全局设置」改名「任务全局设置」（图标换任务书），只留与积分任务有关的配置；新增「软件设置」标签页，按**个性化 / 启动与托盘 / 浏览器 / 安全**四类分区。
- **环境拟真浏览器默认启用**（adryfish，BSD-3）：未安装时首次运行后台自动下载（gh-proxy 镜像链 + 空闲超时换源），未装则静默回落普通 Chromium；设置页有独立面板（开关 / 品牌 / 种子 / 下载 / 更新 / 删除）。
- **软件设置分类选项卡**：进入后侧栏变为分类选项卡，点击平滑定位、右侧滚动自动高亮（scroll-spy）、底部「返回」；进出场有滑入/离场动画，切页内容区上浮淡入。
- **首次登录后自动同步**：授权成功即自动跑一次刷新链路（Cookie → 积分 → 搜索/阅读进度）。
- **仪表盘卡片修复**：签入 `-1` 哨兵不再当真值显示；每日/积分活动未运行时显示「未运行」；受限次数恒显数字。数字统一千分位。
- **关于页**：依赖版本修正（React 19.3.0 / liquid-glass-react 0.0.1），第三方组件**点击整行打开项目主页**，新增 gh-proxy 友情链接；侧栏左下角显示版本号。
- **许可**：`THIRD_PARTY_NOTICES.md` 补齐 fingerprint-chromium（BSD-3）等第三方声明。

## 0.9.4.22

发布日期：2026-09-21

### 第三方组件改为整行点击打开主页

0.9.4.20 在第三方开源组件每项右侧加的「↗ 主页」按钮视觉上破坏了原有列表样式，本版回退：

- 移除「↗ 主页」按钮，恢复原来的行样式与宽度。
- 改为**点击整行直接打开项目主页**：行加 `cursor: pointer` 与悬停高亮反馈，悬停 title 显示目标链接；支持键盘操作（Tab 聚焦 + Enter/空格触发）。
- 六个直接依赖（Electron / Playwright Core / React / React DOM / liquid-glass-react / fingerprint-chromium）行为一致。

### 验证

- tsc 0 错误；selfcheck **297/297**。
- UI 实测 **24/24**：6 行均有含主页链接的 title、按钮 0 残留。

## 0.9.4.21

发布日期：2026-09-21

### 进入 / 退出软件设置的切换动画

此前点「软件设置」时侧边栏是瞬间换掉整列（主导航 → 分类选项卡），观感很硬。现在两阶段过渡：

- **离场**：当前列表挂 `is-out` 播 150ms 淡出左移，随后才卸载。
- **入场**：新列表挂载播 280ms 滑入（右侧 16px → 归位），分类条目按 45ms 递增错开进场。
- **胶囊**：整列切换期间先淡出（`is-hidden`），位置跳变发生在不可见时，切换完成后再淡入——否则胶囊会从「软件设置」那一行硬瞬移到分类首行。
- **内容区**：切任意标签页都播一次上浮淡入（`.view-enter`，key=当前视图，只有切页才重播）。
- 返回（侧栏底部「返回」）走同一套反向动画；离场途中再点回来会立刻取消，不会卡在淡出态。

### 验证

- tsc 0 错误；selfcheck **297/297**（新增 2 条守卫：侧栏两阶段切换接线、nav-switch 关键帧与胶囊 is-hidden）。
- UI 实测（playwright-core + msedge + vite dev）**23/23**：用 `animationstart` 事件取证 `navSwitchOut → navSwitchIn → navItemIn / viewIn` 真实播放，并采样确认 `is-out` / `is-hidden` 出现过且切换完成后摘掉。

## 0.9.4.20

发布日期：2026-09-21

### 软件设置左侧分类选项卡（点击定位 + scroll-spy + 返回）

进入「软件设置」后左侧边栏切换为分类选项卡（个性化 / 启动与托盘 / 浏览器 / 安全）：

- **点击定位**：点选项卡平滑滚动到对应分区（scrollIntoView + scroll-margin），滑动胶囊（nav-indicator 320ms）跟着滑过去。
- **scroll-spy**：右侧滚动时自动高亮当前所处分类；滚到底强制选中最后一节。点击后的平滑滚动期间加锁忽略上报，避免胶囊被途经分区来回拽。
- **返回**：侧栏底部新增「返回」，回仪表盘后侧栏恢复主导航。
- 分区 id 规约 `swsec-<key>`，分类清单 `SOFTWARE_SECTIONS`（Sidebar 选项卡与页面分区共用，Web 版自动少「启动与托盘」）。

### 首次登录后自动同步账户信息

登录成功（授权码换 token）后自动执行一次「刷新状态」链路（Cookie 同步 → 积分余额 → 搜索/阅读进度），不再需要手动点「⟳ 刷新状态」。Dashboard 与账户详情页两个登录入口都已接入。

### 仪表盘卡片信息缺失修复

- **签入显示 -1**：`signPoint=-1` 是「从未签入」的哨兵初值，未跑任务时 describe 原样透出、展示层把 -1 当真值渲染。现按无数据处理显示「--」。
- **空态文案**：每日活动 / 积分活动未运行时显示「未运行」而不是「--」；受限次数恒显数字（0 = 今日没被限流），并注明含义。
- 卡片副标题说明数据来源：总积分/今日合计/搜索/阅读来自服务器实时进度，签入/每日活动/积分活动要等任务实际运行后才有数据。

### 关于页更新

- 修正依赖版本显示（React 18.3.1→19.3.0、@ttqtt/liquid-glass-react 0.2.0→0.0.1）。
- 第三方开源组件（直接依赖）每项新增「↗ 主页」按钮，点击经系统浏览器打开项目主页。
- 友情链接新增「GitHub加速下载代理」（gh-proxy.com，图片 logo 深色主题自动反色）。
- 侧边栏左下角新增版本号 `v0.9.4.20`（来自新增的 `src-renderer/src/version.ts`，selfcheck 锁定与 package.json 同步）。

### 卡片数字千分位

仪表盘统计卡 / 账户列表 / 账户详情任务卡的大数字统一按三位一组加逗号（toLocaleString en-US，不随系统 locale 变化）。

### 验证

- 门禁：tsc 0 错；selfcheck **294/294**（新增：渲染层 version.ts 版本同步、软件设置选项卡接线、侧栏版本号走 DISPLAY_VERSION；「Sidebar 指示器按 DOM 位置量取」守卫随重构改指 activeKey）。
- UI 实测（playwright-core + msedge + vite dev mock）：软件设置选项卡 10/10——选项卡渲染、点击定位、scroll-spy 双向联动、返回恢复主导航、版本号显示。
- 构建：vite build 通过；buildNumber 19 → 20。

---

## 0.9.4.19

发布日期：2026-09-21

### 设置页拆分：任务全局设置 / 软件设置

按「只留任务相关」原则重构导航：

- **「全局设置」→「任务全局设置」**：图标由齿轮改为「任务书」，页面只保留与积分任务执行有关的配置（任务开关 / 数量 / 区域 / 搜索 / 日志 / 推送 / 积分目标等）。
- **新增「软件设置」标签页**：把「个性化」「启动与托盘」「浏览器」「安全」四类移入，按大类分区展示（桌面端专属的启动与托盘在 Web/Docker 版自动隐藏）。

### 默认启用环境拟真浏览器

`browser.fingerprint.enable` 默认值由 `false` 改为 `true`：首次运行检测到未安装且已启用时，后台自动下载环境拟真浏览器（约 181MB，走 gh-proxy 镜像链，不阻塞 UI、不打断登录流程）。未安装或下载失败时仍静默回落普通 Chromium。

### 补充 fingerprint-chromium 许可声明

按上游作者许可要求，在 `THIRD_PARTY_NOTICES.md` 与关于页新增 fingerprint-chromium（adryfish，基于 Ungoogled Chromium，BSD 3-Clause）条目，含仓库链接、用途与完整版权声明。

### 验证

- 门禁：tsc 0 错；selfcheck **291 项全绿**（「软件设置页挂载环境拟真浏览器面板」断言由原「设置页」改写指向新页面）。
- 构建：渲染层 vite build 通过。

---

## 0.9.4.18

发布日期：2026-09-21

### 下载卡死自动换源（环境拟真浏览器 181MB 下载）

用户实测反馈下载会卡在某个进度不动弹。此前只有 30 秒「空闲超时」（一个字节都不来才触发），抓不到「还在来但慢到不可用」的涓流卡死（实测 10.9KB/s，181MB 要下 4 个多小时）。本版补了两道防线：

- **连接阶段超时**：fetch 发出后 20 秒内拿不到响应头就换源。镜像节点半死时 TCP 连得上但首字节永远等不到，空闲超时管不到这一段。用 `AbortController` 计时、拿到响应头即撤表——**刻意不用 `AbortSignal.timeout`**，后者在超时后会连 body 读取一起 abort，导致「头拿到了但 body 慢」的正常下载也被误杀。
- **低速熔断**：连续 20 秒滑动窗口内的均速低于 32KB/s 就判定该源「卡住」，立刻中断换下一个镜像。阈值取值依据：实测最慢可用节点 axisnow 也有 ~30KB/s 量级突发，真正卡死的通常是个位数 KB/s；取 32KB/s 既能砍掉涓流又不误伤慢节点（误伤的代价只是换源，分片保留、下一源续传，不丢数据）。

### 「检查更新」改为只查询、不下载

此前设置页「检查更新」按钮直连 `install(force=true)`，点一下就把 181MB 重新下一遍。现改为纯查询：`checkUpdate()` 只调 `latestVersion()` 对比「最新版 / 已装版本 / 项目钉死版本」，返回 `{updateAvailable, reinstallAvailable}` 供面板 toast 展示，不再触碰下载/安装链路。

### 验证

- 门禁：tsc 0 错；selfcheck **291 项全绿**（新增下载熔断 / 连接超时 / checkUpdate 纯查询等守卫）；反例验证 **19 场景全红**（含「熔断被注释」「连接超时退回 AbortSignal.timeout」「checkUpdate 混入 install」「按钮改回 onInstall(true)」）。

---

## 0.9.4.17

发布日期：2026-09-21

### 环境拟真浏览器可选链路（fingerprint-chromium）

- 新增 `src/fingerprint-browser.js`：接入 **fingerprint-chromium**（adryfish 基于 Ungoogled Chromium 的 patch 版，BSD-3，钉死 148.0.7778.215）作为可选的浏览器档位。它 patch 源码层统一改 `navigator.userAgent` / `navigator.userAgentData` / **Client Hints**——正好补上我们实测证明「应用层够不到」的那一层（`sec-ch-ua` 请求头 setExtraHTTPHeaders / page.route 均改不动）。
- **来源优先级**：显式 env > 环境拟真浏览器（设置页启用 + 已安装）> 系统 Chrome > 自带 Chromium，未装静默回落。
- **种子化环境特征**：种子 = FNV-1a(账户 ID)，`--fingerprint=<seed> --fingerprint-platform --fingerprint-brand --timezone=Asia/Shanghai --accept-lang`。同一账号长期稳定、不同账号各不相同；刻意**不设 UA / 不盖 accept-language**，让种子统一生成，避免回到「UA 说 X、CH 说 Y」的自相矛盾。
- **与 stealth.js 互斥**：拟真模式下 initScript 前置 `window.__MSR_FP=1`，stealth 据此让出 languages / plugins / CPU（GPU 环境特征上游仅 Linux 生成，Windows 仍靠 stealth WebGL 兜底）。
- **WebGL 成对替换**：修掉 0.9.4.16 发现的负优化——原 patch 只替换命中 SwiftShader 的 vendor，拼出一对现实中不存在的 vendor/renderer 组合（比不打补丁更可疑），现改为先探测软渲染、命中则 vendor/renderer 成对替换。
- **端到端实测**：Playwright 成功驱动 Ungoogled Chromium；headless 下 HTTP UA == JS UA == Chrome/148、CH 头 == JS brands、webdriver=false、plugins=5 → 环境特征自洽，当初引入它的全部理由落地。

### 下载（gh-proxy 多节点 + 完整性验收）

- 镜像链按实测吞吐排序：gh-proxy.com > v4.gh-proxy.org > cdn.gh-proxy.org > gh-proxy.org > axisnow > v6 > 直连兜底。181MB 实测约 41 秒（4.8MB/s）。
- 两个实测坑：① **Range 是对压缩后的流切片**（22KB README 被当 6092B 切），断点续传必产坏文件、自报长度自洽、普通校验抓不到 → 用 HEAD + Releases API 资产 size 当权威总长，Content-Range 自报不符立即放弃续传整体重下；② 掉速会僵到 fetch 不报错 → 30 秒空闲超时。
- 解压用系统自有工具（Windows 下 bsdtar + PowerShell Expand-Archive），不依赖 extract-zip/yauzl（lockfile 里 dev=true，打包会被剪掉）。

### 设置页面板

新增 FingerprintBrowserPanel：开关 / 品牌 / 种子 / 核数 / 下载 / 检查更新 / 删除，进度走 install-progress 通道。

### 验证

- tsc 0 错；selfcheck 285 项；反例 13 场景全红；打桩 36/36；e2e 8/9（唯一 FAIL 是测试脚本品牌对照写太糙，非缺陷）；verify-pack 40/40。

---

## 0.9.4.16

发布日期：2026-09-21

### 活动上报兜底（quiz）

- `src/tasks.js` 新增 `reportActivityFallback()`，taskDaily / taskPromos 交卷后各补发两条参考脚本在用的上报：① quiz 专报 `POST msrewards/api/v1/ReportActivity`（PartnerId=BingTrivia）；② 旧版 `POST api/reportactivity`（需先提 `__RequestVerificationToken`）。一律 try/catch + warn，token 取不到就跳过，绝不影响任务完成判定与积分统计。

### 浏览器去自动化补丁（stealth.js）

- 新增 `src/stealth.js`：抹 `navigator.webdriver`、补 `window.chrome.runtime`、languages/plugins/mimeTypes、platform 对齐 UA（Win32）、WebGL SwiftShader/Mesa 替换等。
- `src/browser.js` 装配：覆盖 UA（裸 headless 是 HeadlessChrome，最致命）、addInitScript、`--exclude-switches=enable-automation`。
- 实测对照 12/12：裸 headless 全部自曝（UA 带 HeadlessChrome / webdriver=true / plugins=0 / SwiftShader），打补丁后回到正常浏览器水平。

### 参考脚本致谢

「关于」页新增「灵感来源与致谢」：潘钜森（原始作者）、SDSmalin、DuskLight、withfeel。网名用真机抓取（ScriptCat 有自动化防护，WebFetch / agent-browser 拿不到）。

### 验证

- tsc 0 错；selfcheck **254 项**（+23 条）；反例 9 场景全红；打桩 11/11；环境特征实测 12/12；verify-pack 新增 5 项。

---

## 0.9.4

发布日期：2026-09-18

### 调整

- **任务开关每个都加了介绍小字**：鼠标悬停或开关下方可看到每个任务的功能说明（如「自动阅读 MSN 文章，每篇 3 分，满额 30 分」），不再只有光秃秃的开关名。
- **每日活动默认启用**：0.9.3 里该开关默认关闭，现改为默认开启（与签入、阅读、网页浏览、搜索一致），用户无需手动打开即可自动完成首页每日三格活动。
- **IP 检测方法默认改为 Bing**：0.9.3 里默认 auto（ip.sb 优先），现改为默认 **Bing 首页判定**（`RevIpCC`，与MS Rewards 服务端同源 IP 库，判定一致性最好）。ip.sb 降为备用选项；自动选择模式仍保留（ip.sb → 太平洋 → ipinfo → ip-api → Bing 兜底）。
- 自检【14】默认值断言同步更新（daily: true / ipProvider: "bing"），selfcheck 163 项不变。

---

## 0.9.3

发布日期：2026-09-18

### 环境拟真与执行节奏

- **单次执行数量可分别配置（阅读 / 活动）**：此前每轮会把当天剩余的阅读篇数、活动个数一次做完，一轮清空的节奏很容易被识别。现在「任务开关」下方新增「单次执行数量」区块：
  - 「阅读文章每次篇数」「网页浏览每次个数」各自独立设置，`0` 表示不限制（保持旧行为，一次做完）；
  - 受限制时本轮只做设定数量，**剩余部分留待下一轮**，且不写入「今日已完成」标记 —— 今日汇总与自动循环会如实显示还有多少没做完；
  - 没有读完/做完的轮次返回 `partial` 状态，日志中会写明「剩余 N 篇/个留待下轮」。
- **随机波动开关**：打开后，在设定数量上随机 ±（2–4）个。三条保护规则确保怎么随机都不会出问题：
  1. 随机结果 **不得等于或超过任务总数** —— 否则会把剩余任务一次性做完；命中则取消本次随机，保持设定值；
  2. 随机结果 **不得小于 1** —— 否则变成「一个都不做」；命中同样取消随机；
  3. 做减法时设定值必须大于随机数，**减不动就放弃随机**（例如设定 4 个、随机到 4，直接保持 4 个）。
  另外兜底保护：最终数量始终夹在 `[0, 任务总数]` 区间内，既不会超发也不会变成负数。规则实现于 `src/task-limit.js`（纯函数）。
- **定时任务随机启动延迟**：定时触发后不再立即开跑，而是先随机等待一段时间（默认 **20 秒 ~ 5 分钟**，可在「自动运行」里改区间或关闭），避免每次都精确卡在整点/固定间隔上，弱化定时器特征。多账号时每个账号各等一次；等待期间点「停止任务」可立即打断，等待结束前若检测到用户已手动开跑则本轮自动跳过。
- 自检新增【13】「单次执行数量与随机启动延迟」44 项：需求原例逐条断言、`13×15×36` 组合穷举验证「数量恒在 [0, 总数]、随机生效时恒在 1..总数-1」、脏数据（负数 / `NaN` / 缺字段）与边界保护、任务侧接入与配置三处默认值同步守卫，selfcheck 72 → 116 项。

### 任务开关与区域检测（0.9.3 初版，0.9.4 调整默认值）

- **任务开关新增两项**：
  - **每日活动**：原「活动交卷」会把首页每日三格（dashboard 的 dailySet）和 earn 页更多活动混在一起抓。现将每日三格拆成独立任务 `daily`，单独开关、单独统计积分（`dailyPoint`）、单独标记当日完成；原任务更名为 **网页浏览**（`promos`），只处理 earn 页更多活动，仍受「单次执行数量 · 网页浏览每次个数」限流。账户详情页在开启时显示「每日活动」卡片。
  - **定期收取积分**：此前「领取待领取积分」是每轮都执行（内部 7 天节流）的隐藏流程，现改为由 `claim` 开关控制；开启后每周自动点一次「领取」。因每周仅一次，该任务**不纳入「今日全部完成」判定**，避免一周里 6 天永远显示未完成、自动循环无法收工。
- **IP 归属地查询支持多家服务、可手动切换**（设置 → 区域设置 → 「IP 归属地查询服务」）：
  - 可选 **Bing 首页判定 / ip.sb / 太平洋 IP 库 / ipinfo.io / ip-api.com / 自动选择**。
  - 0.9.4 起默认使用 **Bing 首页判定**（与MS Rewards 同源 IP 库，判定一致性最好）；ip.sb 作为备用（全球 CDN、标准国家码）。自动选择模式以 ip.sb 优先，失败依次降级太平洋 → ipinfo → ip-api，全挂再由 Bing 兜底。
  - 各家响应解析抽为纯函数（`src/ip-lookup.js`），统一输出 `{ip, countryCode, mainland(三态)}`；国家码缺失时返回「无法判定」而非武断拦截。
- 自检新增【14】「每日活动 / 定期收取积分开关 与 IP 多服务商」47 项：开关默认值三处同步、四家服务境内/境外/缺国家码解析、auto 降级顺序、`evaluateDayDone` 纳入 daily 但排除 claim、主进程与渲染层接线静态守卫，selfcheck 116 → 163 项。

### 新增

- **「关于」页面**（侧栏「其它」分组）：集中展示版本信息、第三方开源组件清单与友情链接。
  - **第三方开源组件**：按「直接依赖 / 间接依赖 / 构建工具」三组列出关键库及其版本与许可证，版本号取自 `package-lock.json` 实测（非手写）。同时说明构建工具链不随安装包分发。
  - **友情链接**：AkileCloud（AI 网关）与 WorkBuddy（AI 助手）两张卡片，各带品牌标识、「前往注册」与「复制链接」按钮。两个标识均采用各自的**官方矢量图形**（内联 SVG，任意缩放与高 DPI 下锐利）。复制采用 `navigator.clipboard` 并保留 `execCommand` 降级方案，非安全上下文同样可用。
  - 外链一律 `target="_blank"`，由主进程既有的 `setWindowOpenHandler` 交由系统默认浏览器打开，无需新增 IPC 通道。
  - 页面声明本软件为个人开源项目、非MS官方产品。

---

## 0.9.2

发布日期：2026-09-16

### 修复

- **修复覆盖安装后老用户被拉进向导、卡死在「创建保险库」页（严重）**：0.8.6 之前的版本没有 `setup.json`，覆盖升级后向导状态为未完成，首次启动向导会把已有保险库的老用户重新拉进「创建保险库」页；点创建只会得到「保险库已配置，请勿重复设置」，用户被卡死在向导里无法进入主界面。现做两层修复：
  1. 主进程 `setup:get` 检测到 `vault.json` 已存在时自动补写向导完成状态，老用户直接进保险库锁屏（桌面版与 Web/SSE 版共用此迁移）；
  2. 向导加密页对已配置保险库渲染「已就绪」分支（可直接下一步），不再显示创建表单，双保险兜底。
- **修复设置页开关在窗口缩放时错位、积分目标行文字被挤成竖排**：
  - 「积分目标」每行实际有 5 个元素（名称 / 比较对象 / 目标值 / 显示在仪表盘开关 / 删除按钮），样式却只声明了 4 列，多出来的开关落进 32px 的窄格 → 中文被逐字折成竖排、开关溢出到卡片之外。改为可折行的弹性布局，窗口窄时整行折到下一行。
  - 任务开关等网格内的开关原本用 `space-between` 贴到列右缘，列宽随窗口伸缩 → 开关与标签的间距在 126–296px 之间来回跳。改为紧跟标签（间距恒定），并禁止标签逐字折行、开关不被压扁。
- 自检新增「向导升级兼容」守卫，selfcheck 36 → 38 项。

### 新增 / 调整

- **忘记密码自救（安全菜单 + 锁屏页）**：新增「忘记密码？」面板，给出两条退路：
  1. **有恢复密钥 → 重置密码**：可直接粘贴恢复密钥，或**上传**建库时下载的密钥 txt（自动从文件里解析出密钥）；设好新密码即可继续使用，账户数据一条不丢，旧恢复密钥依然有效。锁屏页的「用恢复密钥解锁」同样支持上传密钥文件，不必手抄 44 位密钥。
  2. **密钥与密码都没有 → 清空账号数据**：保险库已无法解开时，一次性清空全部账号（登录态、任务进度、历史日志）与保险库本身，让软件回到可用状态；**个性化设置（主题、壁纸、玻璃效果）、启动与托盘、推送等业务配置全部保留**，其中壁纸 API 密钥属于第三方凭据，会一并清除。执行前有红色二次确认（取消在左、确认在右）。
     - 清空后账号与保险库都不复存在，**向导状态会被重置**，软件重新进入首次启动向导，由用户重新创建加密保险库（不再停在没有账号的空壳主界面）。
  - 入口同时挂在「全局设置 → 安全」与**保险库锁屏页**：忘记密码的人多半正被挡在锁屏，只放在设置页里等于没有退路。
  - 自检新增重置密码、清空数据（含保留项 / 清除项 / 向导重置）、锁屏上传文件与设置页布局守卫，selfcheck 38 → 63 项。

### 壁纸

- **修复随机美图「换一张」点了没反应**：随机图源每次下载到同一个缓存文件 → 返回的 `file://` 路径字符串不变 → React 认为状态没变不重渲染。修复：下载完成后给返回地址追加时间戳参数，强制浏览器重新加载图片。
- **壁纸切换进度气泡**：点「换一张」或自动轮换拉取随机图时，页面底部正中弹出气泡「正在切换壁纸，已下载 xx%」，下载完成自动淡出消失。主进程改为流式下载并每 5% 推送一次进度（`bg-progress` 事件），桌面版走 IPC、Web/SSE 版走 `emit("bg-progress")`。
- **默认壁纸**：安装后默认启用内置壁纸（`build/default-wallpaper.jpg`，经 `extraResources` 打包到 `resources/`），不再是无背景。开发环境自动回落项目 `build/` 目录。

### 液态玻璃与交互

- **液态玻璃表面默认开启**（`appearance.glass` 默认 `true`）：此前默认关闭会走库的 fallback 分支，玻璃滤镜实际不生效。
- **修复鼠标指针光晕完全不显示**：这是三个缺陷叠加，逐一修掉：
  1. 库把光晕坐标更新逻辑绑在 `mousemove`，而玻璃元素只挂了 `pointermove`，Chromium 下不触发 → `--lg-pointer-x/y` 永远停在初始 `50%/0%`。改为在渲染层监听 `pointermove` 直接写回坐标（新增 `useLiquidGlassHalo.ts`，`MutationObserver` 覆盖弹窗/向导等动态元素，`pointerleave` 复位）。
  2. 库的高光层只在元素带 `data-interactive` 时才给可见颜色，项目所有玻璃组件都没传 → 高光恒为 `transparent`。补上该属性（库 JS 不读它，纯 CSS 开关）。
  3. 库的 `radial-gradient` 未指定半径（默认 farthest-corner），细长侧栏上光斑被摊开数百像素而不可见。改在玻璃本体叠加固定半径的集中柔光斑（现为 200px，深色 0.3 / 浅色 0.16 强度），引用同一对坐标变量，跟随鼠标。
- **光晕改为独立开关**：新增「个性化 → 鼠标指针光晕」，可单独关闭（默认开启），关闭时清掉所有面板上的光晕样式；与「液态玻璃表面」解耦，关掉玻璃时光晕仍有效。
- **修复设置页滑动条拖不动**：三条滑动条（高斯模糊 / 背景暗化 / 面板不透明度）只监听了松手事件（`onChangeEnd`），拖动中滑块是冻结的。改为拖动中实时更新数值、松手才提交配置。

### 自动运行

- **未登录的账户不再空跑**：刚添加的账号从未运行过（`lastAutoRunAt = 0`），间隔判定为无限久，会被守护立刻拉起来跑一轮——结果全部任务判未授权，还会在未登录的帮助页上点一堆无效入口。现在调度层先查登录态：既无认证 Cookie 又无 refreshToken 的账户直接跳过，界面也不再显示误导性的「下次运行时间」，授权登录一次后自动恢复。
- **运行前检测到未登录即收工**：此前 Cookie 同步得到的登录状态只赋值未使用，后续任务照跑不误。现在明确判定未登录时立即结束本轮（不执行任何任务、不发推送通知），状态栏提示「未登录：请先在账户里点「授权登录」」。Cookie **同步失败**（而非判定未登录）时沿用旧行为继续跑，避免偶发失败导致任务完全无法运行。
- 自检新增「登录守卫」6 项（未登录不调度 / 不空跑 / 授权后恢复），selfcheck 63 → 69 项。

---

## 0.9.1

发布日期：2026-09-15

本版本在 0.9.0（已撤回）的基础上修复了若干问题，并补充了交互细节。

### 修复

- **修复向导建库白屏（严重）**：`SetupWizard` 的 `PageVault` 中，`useEffect` 与 `evaluatePassword` 原本写在 `if (recovery) return` 之后，导致「建库成功、显示恢复密钥」那一次渲染少调一个 Hook，React 直接卸载整棵树白屏。桌面版同样中招。已将 Hook 与函数提到所有 early return 之上（源码含注释说明）。该问题接口测试无法暴露（HTTP 全 200），只有真实浏览器跑界面才会复现。

### 新增 / 调整

- **向导加密密码框小眼睛**：「加密密码」「确认密码」两处新增显隐切换按钮，便于确认输入是否输对。
- **搜索词来源默认改为 `hot.nntool.cc`**：设置项将该来源排到第一位并作为默认值（替代原 `offline`）。
- **Web 全屏向导适配**：Web/SSE 版向导页铺满视口，避免内容被截断。

> 注：向导「密码提示」placeholder 文案调整属于细节打磨，不计入本版本变更说明。

---

## 0.9.0（已撤回，内容并入 0.9.1）

发布日期：2026-09-15

本版本开始把运行编排逻辑抽离为**纯 Node 共用核心**，为 Electron 桌面版与未来的 Web/SSE 版（无桌面环境的 Docker / 服务器部署）统一行为打基础。

### 架构

- **新增共用编排核心 `src/app-core.js`**：独立模块收口「全局运行态 / 单账号状态 / 批次串行」逻辑，通过 EventEmitter 暴露 `running` / `accounts` / `account-status` / `account-log` 事件。Web/SSE 版（`src/web-api.js`）已接入该核心做事件转发，桌面主进程后续也将迁移至此核心，避免两个版本行为漂移。
- **Web/SSE 版配套**：新增 `src/web-api.js`（把 app-core 与 logger 的事件转为 SSE 流）、`src-renderer/src/api/web.ts`（Web 版 API 适配）、`src-renderer/vite.web.config.ts`（Web 版独立构建配置），并增加 `build:web:docker` 脚本产出 Web 版前端。

### 构建 / 清理

- 前端产物 `gui-react` 基于当前 `src-renderer` 源码重新构建（hash 刷新），orphan bundle 由 `scripts/clean-assets.js` 清理。
- `package.json` 版本 0.8.10 → 0.9.0。

### 验证

- `tsc --noEmit` 零错误；`npm test` 自检 36/36 通过。

---

## 0.8.10

发布日期：2026-09-15

本版本聚焦「数据准确性 + 任务可用性 + 安全加固」三大方向，集中修复了一批实战中暴露的问题，并补充了测试基建。

### 修复

- **总积分显示错误（核心）**：
  此前积分查询把 earn 页的 `pointsCounters.totalPoints`（**今日积分，约 82**）误当作账户总积分，
  导致界面总积分与官网差距巨大。现改为优先读取 earn 页独立的 `balance` /
  `availablePoints` 字段（**可用/总积分，约 582**），回退链为 `availablePoints` → `pc.totalPoints`；
  「今日积分」单独取自 `pc.totalPoints`。
- **账号日志为空**：
  刷新状态 / 同步 / 登录产生的日志此前未正确归属账号（`logger.setContext` 未调用），
  导致账户详情页日志一片空白。现 `account:sync` / `account:login` handler 在运行前
  `setContext(id, name)`、结束后 `clearContext()`，日志正确落入对应账号环形缓冲。
- **每日活动任务失效**：
  旧的 `taskPromos()` 走 `next-action` POST 交卷接口，该接口已失效，活动永远显示未完成。
  真实机制是访问每日活动卡片内的 3 条带 `rnoreward=1` / `Gamification_DailySet`
  追踪参数的 Bing 奖励搜索链接。现改为「先访问链接 → 再 POST 兜底」。

### 新增

- **每周可领取积分**：新增 `taskClaimRewards()`，自动点击「可领取 / 待领取」卡片领取积分，
  由 `state.lastClaimDate` 做 7 天节流，避免重复领取。
- **加密密码强度体系**：
  - 复杂度要求：大小写字母 + 数字 + 特殊字符，且长度 ≥ 8 位。
  - 五段分色强度条，达到第 3 段才视为合规。
  - 弱密码检测（生日 / 年月日 / 连续数字 / 重复 / 常见弱密码）静默多出一行红色小字提醒，**但不禁止**。
  - 取消密码开关时弹出风险确认窗：左侧红色「确定取消」（5 秒倒计时防误触）、右侧蓝色「启用密码」（无倒计时）。
  - 恢复密钥支持导出为 **txt 文件**到本地（弹窗让用户选择保存位置）。
  - 向导 `SetupWizard` 与设置页 `VaultPanel` 全链路一致接入，堵住「向导跳过 → 设置设弱密码」的绕过。
- **仪表盘交互增强**：
  - 点击账号区域任意位置直达账户详情页。
  - 账号首次创建完成后，状态列显示「去登录」按钮（直接调用登录），不再只是静态标签。
- **恢复密钥 txt 导出 IPC**：主进程新增 `app:saveTextFile`，由 `dialog.showSaveDialog` 让用户决定保存位置。
- **构建产物自清理**：新增 `scripts/clean-assets.js`，在 `build:web` 阶段比对 `gui-react/index.html` 引用，
  精准删除 vite `emptyOutDir:false` 残留的孤儿 bundle（已清掉约 778KB 旧产物）。
- **自检脚本**：`scripts/selfcheck.js`（接入 `npm test`），覆盖密码强度、每日活动解析、领取节流，
  23 → 24 项断言全过。

### 安全 / 清理

- 删除本地调试产生的 `scrape-out/`（含真实账号页面 HTML / 截图 / 积分数据）与 `scrape-profile/`（含真实登录 Cookie）。
- 自检改用净化版固定样本 `selfcheck-fixtures/home.json`（搜索会话 sid 替换为固定假值，**无任何凭据**），
  密码强度测试的 esbuild 临时产物改写到系统临时目录，彻底切断测试对敏感数据的依赖。

---

## 0.8.9

发布日期：2026-09-14

### 修复

- **修复积分统计对不上**：
  搜索任务此前只记录 PC/移动搜索进度，没有记录搜索得分，导致搜索卡片只能显示「60/60 已完成」
  却看不到分数，且本地「今日合计」兜底计算漏掉搜索分。
  - 新增 `state.searchPoint`，搜索进度变化/完成/最终校验时同步更新。
  - 本地兜底「今日合计」现在包含 `signPoint + readPoint + promosPoint + searchPoint`。
  - 账户详情页搜索卡片现在会显示「已完成 · N 分」。

---

## 0.8.8

发布日期：2026-09-14

### 修复

- **修复全新数据目录下 `mkdtemp` 报 `ENOENT`**：
  打开浏览器前会先确保 `storage/tmp` 目录存在，否则 `fs.mkdtempSync` 会因为父目录不存在而失败。
  这导致部分用户在 Administrator 账户或全新安装后无法登录/同步（日志反复出现
  `ENOENT: no such file or directory, mkdtemp ... prof-XXXXXX`）。
- **修复 Chromium 安装完成后侧边栏仍显示「缺失 Chromium」**：
  后台或手动安装完成后，主进程现在会主动推送 `chromium-status` 事件，前端订阅后即时刷新徽标，
  不再需要手动刷新或重启应用。
- **Docker / 外部 Chromium 兼容**：`browser.js` 支持通过环境变量
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定外部 Chromium，并支持 `MS_REWARDS_CHROMIUM_ARGS`
  注入额外启动参数。
- **非 Windows 平台安装回落**：`ensure-deps.js` 在 Linux/Docker 环境下直接跳过 chocolatey fallback，
  避免无意义等待。

---

## 0.8.7

发布日期：2026-09-13

### 重大更新：登录态端到端加密（保险库 Vault）

这是本版本最重要的变化。在此之前，账户的 Cookie 与令牌以**明文 JSON** 存盘，且 Playwright 的持久化
浏览器目录 `profile/` 里还留着一份明文 Cookie 数据库——即使加密了 `state.json`，攻击者也只需拷贝
`profile/` 就能拿到完整登录态（"假加密"）。0.8.7 彻底解决了这个问题。

- **加密存储**：账户的 Cookie / refreshToken / accessToken 统一加密为密文 blob 存入 `state.json` 的
  `secrets` 字段。磁盘上不再有明文凭据。
- **消除 profile 后门**：浏览器不再使用持久化 `profile/` 目录，改为每次运行时创建临时 profile，
  登录/同步完成后把 Cookie 读回加密存储，随即删除临时目录。
- **密钥体系**：scrypt 派生 + AES-256-GCM 加密。随机主密钥 VK 由「密码」和「恢复密钥」分别加密一份
  保存，密码本身不落盘。修改密码不需要重新加密数据（VK 不变）。
- **日常免密**：主密钥可缓存到系统钥匙串（Windows 下为 DPAPI），日常重启自动解锁，**不需要每次输密码**。
- **恢复密钥**：首次设置密码时生成并展示，是忘记密码时唯一的解锁途径。
- **一键迁移**：旧版本的明文数据会在解锁时自动加密迁移，并清理遗留的 `profile/` 目录。
- **锁屏闸门**：锁定状态下所有涉及登录态的操作（登录 / 同步 / 运行任务）都会被拒绝。
- **纯 Node 实现**：加密核心不依赖 Electron，为将来的 Docker 版预留了通道——无桌面环境时可通过
  环境变量 `MS_REWARDS_VAULT_PASSWORD` 或 `MS_REWARDS_VAULT_KEY` 解锁。

### 新增

- **关闭主窗口行为三选一**：设置 → 启动与托盘，点击 × 时可设为「每次询问 / 退出到托盘 / 完全退出」。
  选择「每次询问」时会弹出确认框，并可记住本次选择。旧的「关闭时最小化到托盘」开关会自动迁移。
- **安装界面中文化**：Windows 安装向导改为简体中文（此前为英文）。
- **加密向导页**：首次启动向导新增第 4 页，引导设置加密密码并保存恢复密钥（可跳过）。
- **锁屏与设置页安全卡片**：新增 `VaultLock` 锁屏（支持密码 / 恢复密钥解锁）和设置页「安全」卡片。
- **自检脚本**：`scripts/vault-selfcheck.js`，纯 Node 运行，26 条断言覆盖加密逻辑，`--disk` 模式可扫描
  真实数据目录确认无明文泄漏。

### 修复

- 桌面快捷方式图标为 Electron 默认图标：原因是 `signAndEditExecutable: false` 会让 electron-builder 跳过
  rcedit 步骤，改为通过 `afterPack` 钩子在打包后手动写入图标。
- 向导加密页选项卡片样式缺失导致说明文字被卡片遮挡。
- 仪表盘目标卡片进度文字被截断显示不全，改为自动换行且不再溢出卡片。
- 设置页「积分目标」移除多余的「奖品名称」输入框及其 label。

### 文案调整

- 目标卡片进度文案「已完成 N 还差 M 积分」改为「已获得 N 还差 M 积分」。

### 验证情况

- 加密逻辑：纯 Node 自检脚本 26/26 断言通过。
- 磁盘无明文：在真实数据目录上扫描确认，账户密文完好、无明文泄漏。
- 重启免密解锁：Windows 真机验证通过，系统钥匙串（DPAPI）接管成功，重启不弹密码框。

---

## 0.8.6-beta

- 支持打包为 Windows 安装程序（NSIS），运行时自动补全 Playwright / Chromium 依赖。
- 打包后数据目录迁移到 `userData`，避免安装目录写入权限问题。
- 通过 `afterPack` 钩子修复 exe 图标未写入的问题。

---

## 关于升级

从 0.8.6-beta 及更早版本升级时：

1. 启动后会自动把已有的明文登录态加密迁移，无需手动操作。
2. 首次使用时需要设置一个加密密码（可跳过，但不建议）。
3. 升级不会自动删除旧数据，但残留的明文 `profile/` 目录会在迁移时被清理。
