import { useEffect, useState } from "react";
import { GlassButton, GlassSwitch } from "./glassKit";
import { Input, InputNumber, Modal, SelectOption, toast } from "./liquidGlassCompat";
import { GlassChoiceMenu, NumberField, Section, SelectField, SwitchField, TextField, TimeField } from "./fields";
import { DesktopAppMissingDialog } from "./DesktopAppMissingDialog";
import { CloseGlyph } from "./CloseButton";
import { api } from "../api/ipc";
import type { AppConfig, DeepPartial, GoalItem, ScheduleWindow } from "../types";

const SEARCH_API_OPTIONS: SelectOption[] = [
  { label: "hot.nntool.cc", value: "hot.nntool.cc" },
  { label: "hot.baiwumm.com", value: "hot.baiwumm.com" },
  { label: "hot.cnxiaobai.com", value: "hot.cnxiaobai.com" },
  { label: "内置随机词", value: "offline" },
];

const MODE_OPTIONS: SelectOption[] = [
  { label: "循环间隔（推荐）", value: "interval" },
  { label: "指定时间段", value: "windows" },
  { label: "每天固定时刻一次", value: "daily" },
];

const SCOPE_OPTIONS: SelectOption[] = [{ label: "总积分余额", value: "balance" }];

/**
 * 一言的开关 / 位置 / 句子类型常量已迁去 src/views/Personalize.tsx（个性化菜单）。
 * 推送侧只留 hitokotoInPush 一个开关，参见下方「推送通知」Section。
 */

const TASK_LABELS: { key: keyof AppConfig["tasks"]; label: string; hint?: string }[] = [
  { key: "sign", label: "每日签入", hint: "每日打卡签到，获得固定积分奖励" },
  { key: "appCheckIn", label: "App 每日签到", hint: "提交必应 App 签到，累积「连续签到到必应用 7 天」升级活动；每天一次，已签过不重复计分" },
  { key: "read", label: "阅读文章", hint: "自动阅读 MSN 文章，每篇 3 分，满额 30 分" },
  { key: "daily", label: "每日活动", hint: "首页每日三格活动，访问活动链接即可完成" },
  { key: "promos", label: "积分活动", hint: "earn 页更多活动，浏览指定网页获取积分" },
  {
    key: "claim",
    label: "定期收取积分",
    // ⚠️ 不要再写死「每周」—— 节奏由下方 claimSchedule 决定（2026-10-06 支持自选）
    hint: "自动点击「领取」按钮，收取待领取的积分；频率在下方设置",
  },
  { key: "search", label: "搜索积分", hint: "自动使用 Bing 搜索，每次 3 分，满额为止" },
  {
    key: "desktopApp",
    label: "桌面应用专属任务",
    // 这类活动必须在微软自家 Rewards 桌面应用内「真实点击」才计分，
    // 用本软件自带浏览器会被服务端判为程序化访问而不给分，因此单独成一个开关。
    hint: "自动完成「必须在本应用内完成」类活动（每周专属、月度、联名 punchcard）；需已安装微软 Rewards 桌面应用",
  },
];

/**
 * 把用户输入的时间点收口成 "HH:MM"（2026-10-06）。
 *
 * 为什么要收口而不是原样存：`dailyAt` 会被主进程拿去与「今天该点的时间戳」比较，
 * 写成 "9:00am" / "25:00" / "" 这类值要么被正则拒掉（退回 interval）、
 * 要么算出离谱的时间点。渲染层先收口，用户改完立刻看到规范化后的值。
 *
 * 允许 9:00 → 09:00 的补零，但**不静默改时间点本身**（9:30 不会被挪成别的点）。
 */
function normalizeHHMM(input: unknown): string {
  const m = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(String(input == null ? "" : input).trim());
  if (!m) return "09:00";
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2])));
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

const CLAIM_MODE_OPTIONS: SelectOption[] = [
  // 2026-11-06 用户定：阈值模式为默认，选中时下方出现阈值输入框，选其它两项隐藏。
  { label: "遵循下方阈值执行(默认)", value: "threshold" },
  { label: "每隔 N 天", value: "interval" },
  { label: "每天定时（到点就跑一次）", value: "daily" },
];

// 桌面任务触发方式（2026-11-19 用户定三模式，默认先通知）。仅桌面版生效。
const DESKTOP_TASK_MODE_OPTIONS: SelectOption[] = [
  { label: "空闲时发通知，点通知授权执行（默认）", value: "notify" },
  { label: "空闲自动执行", value: "auto" },
  { label: "仅限手动执行（每天 1 次）", value: "manual" },
];

/** 网络出口代理模式（2026-12-15）：默认 auto 完全保持既有行为 */
const NETWORK_PROXY_MODE_OPTIONS: SelectOption[] = [
  { label: "跟随系统（默认）", value: "auto" },
  { label: "绕过代理执行任务", value: "direct" },
  { label: "只用指定代理", value: "proxy" },
];

const IP_PROVIDER_OPTIONS: SelectOption[] = [  { label: "Bing 首页判定（默认，与MS Rewards 同源）", value: "bing" },
  { label: "ip.sb（备用，全球 CDN、标准国家码）", value: "ipsb" },
  { label: "太平洋 IP 库（国内）", value: "pconline" },
  { label: "ipinfo.io", value: "ipinfo" },
  { label: "ip-api.com", value: "ipapi" },
  { label: "自动选择（ip.sb 优先，失败自动降级，全挂再用 Bing）", value: "auto" },
];

/**
 * 推送通道清单（顺序 = 弹窗左侧列表顺序）。
 * key 对应 notice 里的字段名：`${key}` 存配置值、`${key}Enabled` 是通道总开关。
 */
const PUSH_PROVIDERS = [
  { key: "wework", label: "企业微信", desc: "群机器人 Webhook；可切换纯文本 / Markdown 排版" },
  { key: "dingding", label: "钉钉", desc: "群机器人 Webhook；支持关键词 / 加签 / @人（可叠加）" },
  { key: "feishu", label: "飞书", desc: "群机器人 Webhook（卡片消息）" },
  { key: "pushme", label: "PushMe", desc: "push_key 推送到手机" },
  { key: "bark", label: "Bark", desc: "iOS 推送，填 Key 或完整 URL" },
] as const;

type PushProviderKey = (typeof PUSH_PROVIDERS)[number]["key"];

/** 通道是否已配置（填了 Webhook / Key）；只看值，不看开关 */
function pushConfigured(notice: AppConfig["notice"] | undefined, key: PushProviderKey): boolean {
  return !!String((notice && notice[key]) || "").trim();
}

/** 通道总开关；缺省（旧配置没有该字段）按开启处理，只有显式 false 才是停用 */
function pushEnabled(notice: AppConfig["notice"] | undefined, key: PushProviderKey): boolean {
  return notice?.[`${key}Enabled`] !== false;
}

/**
 * 通道状态点三色语义（2026-10-11 用户定）：
 *   未配置 = 红 · 已配置未启用 = 橙 · 已配置且启用 = 绿
 */
function pushDotClass(notice: AppConfig["notice"] | undefined, key: PushProviderKey): string {
  if (!pushConfigured(notice, key)) return "push-dot off";
  return pushEnabled(notice, key) ? "push-dot on" : "push-dot idle";
}

/** 标题行「编辑」按钮的铅笔图标（与侧边栏图标同一种笔法：24 视框 / 描边 / 圆角线帽） */
const PENCIL_ICON = (
  <svg
    viewBox="0 0 24 24"
    width={13}
    height={13}
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);

/**
 * 全局设置 / 账户独立设置共用的表单。
 *
 * 每次改动都通过 onChange 向上抛补丁，由调用方决定何时落盘
 * （全局设置立即写；账户设置要视 useGlobal 状态而定）。
 */
export function SettingsForm({
  value,
  onChange,
  onTestPush,
  showLogging = false,
}: {
  value: AppConfig;
  onChange: (patch: DeepPartial<AppConfig>) => void;
  onTestPush?: (notice: AppConfig["notice"]) => Promise<void>;
  /** 日志保留是应用级设置，仅全局设置页显示 */
  showLogging?: boolean;
}) {
  const [testing, setTesting] = useState(false);

  // 「桌面应用专属任务」开关：打开前先探测是否装了 Rewards 桌面应用。
  // 没装就弹引导（开关保持关闭），避免用户开了一个永远跑不起来的开关。
  const [deskChecking, setDeskChecking] = useState(false);
  const [deskMissing, setDeskMissing] = useState(false);
  const [storeBusy, setStoreBusy] = useState(false);
  /**
   * 「桌面应用专属任务」是否暂缓上线（2026-11-04）。
   *
   * 状态来自主进程的发布闸门，**不在渲染层写死常量** —— 否则界面灰着、主进程照跑，
   * 这种不一致极难自查。取不到时按「可用」处理（保守：宁可显示可用后被拦，
   * 也不要因为一次 IPC 失败就让所有人看到一个永远点不动的开关）。
   */
  const [deskDelayed, setDeskDelayed] = useState<{ delayed: boolean; note: string }>({
    delayed: false,
    note: "",
  });
  const [pushOpen, setPushOpen] = useState(false);
  // 收起态展示的「已启用通道」= 已配置且开关为开（只把真会收到推送的列出来）
  const activePushProviders = PUSH_PROVIDERS.filter(
    (p) => pushConfigured(value.notice, p.key) && pushEnabled(value.notice, p.key)
  );

  const patchSchedule = (p: Partial<AppConfig["schedule"]>) =>
    onChange({ schedule: p } as DeepPartial<AppConfig>);

  // 读发布闸门：闸门关闭时入口置灰 + 标「测试中」；开启时正常可用。
  // 2026-11-18 闸门已解除，note 为空，兜底文案也不能再写「暂缓上线」。
  useEffect(() => {
    let alive = true;
    api
      .featureGates()
      .then((g) => {
        if (!alive) return;
        setDeskDelayed({
          delayed: !g?.desktopApp?.allowed,
          note: g?.desktopApp?.note || "",
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  /**
   * 任务开关的统一入口。
   *
   * 只有「桌面应用专属任务」需要前置检查：它靠外部 Rewards 桌面应用完成，
   * 没装就开了也只是每轮报「未安装」。所以先探测，未安装就弹引导、开关保持关闭。
   * 其余开关一律直通（不要给别的开关加隐式副作用）。
   */
  const handleTaskToggle = async (key: keyof AppConfig["tasks"], v: boolean) => {
    if (key !== "desktopApp" || !v) {
      onChange({ tasks: { [key]: v } } as DeepPartial<AppConfig>);
      return;
    }
    setDeskChecking(true);
    try {
      const info = await api.detectDesktopApp();
      if (!info.installed) {
        setDeskMissing(true);
        return; // 开关保持关闭
      }
      // 检测到已安装 → 二次确认（2026-11-19 用户要求）：这是实验性功能，
      // 必须明确告知风险（含账号封禁）后才允许开启。取消则开关保持关闭。
      const ok = await Modal.confirm({
        title: "开启桌面应用专属任务（实验性功能）",
        content:
          "这是实验性功能，将自动驱动微软 Rewards 桌面应用完成「必须在本应用内完成」的活动。\n\n" +
          "可能的风险：\n" +
          "· 自动化操作可能违反微软服务条款，存在账号被限制甚至封禁的风险；\n" +
          "· 运行时会启动 / 重启 Rewards 应用，执行完成后自动关闭该进程；\n" +
          "· 默认只在您离开电脑（键鼠空闲）时触发，尽量避免打断工作。\n\n" +
          "请确认您已了解并愿意承担上述风险。确定要开启吗？",
        okText: "我了解风险，开启",
        cancelText: "取消",
        danger: true,
        locale: "zh-CN",
      });
      if (!ok) return; // 用户取消 → 开关保持关闭
      onChange({ tasks: { desktopApp: true } } as DeepPartial<AppConfig>);
    } catch {
      // 探测失败也按未安装处理：至少能让用户看到「去哪装」，比静默失败好
      setDeskMissing(true);
    } finally {
      setDeskChecking(false);
    }
  };

  const openDesktopStore = async () => {
    setStoreBusy(true);
    try {
      const r = await api.openDesktopStore() as unknown as { ok?: boolean; error?: string } | undefined;
      if (r && r.ok === false) {
        toast.error(r.error || "打开 Microsoft Store 失败，请手动搜索安装");
        return;
      }
      setDeskMissing(false);
    } catch (e) {
      toast.error(`打开 Microsoft Store 失败：${String((e as Error)?.message || e || "未知错误")}`);
    } finally {
      setStoreBusy(false);
    }
  };

  const windows = value.schedule?.windows ?? [];

  const setWindow = (i: number, p: Partial<ScheduleWindow>) => {
    const next = windows.map((w, idx) => (idx === i ? { ...w, ...p } : w));
    patchSchedule({ windows: next });
  };
  const addWindow = () => patchSchedule({ windows: [...windows, { start: "09:00", end: "23:00" }] });
  const delWindow = (i: number) => patchSchedule({ windows: windows.filter((_, idx) => idx !== i) });

  // 旧配置可能只有 goals.enable 而无 items（跨版本升级后的历史文件）。`??` 只在 goals
  // 整体缺失时兜底，遇到 { enable: true } 会得到 items === undefined，随后
  // goals.items.length 抛 TypeError → React 卸载整棵树 → 白屏（0.9.4 生产事故）。
  // 这里逐字段兜底，不信任外部数据形状：enable 缺省 true，items 缺省 []。
  const goals = {
    enable: value.goals?.enable !== false,
    items: Array.isArray(value.goals?.items) ? value.goals.items : [],
  };
  const setGoal = (i: number, p: Partial<GoalItem>) =>
    onChange({
      goals: { items: goals.items.map((g, idx) => (idx === i ? { ...g, ...p } : g)) },
    } as DeepPartial<AppConfig>);
  const addGoal = () =>
    onChange({
      goals: {
        items: [
          ...goals.items,
          { name: "新目标", scope: "balance", target: 100, rewardName: "", showDashboard: true },
        ],
      },
    } as DeepPartial<AppConfig>);
  const delGoal = (i: number) =>
    onChange({
      goals: { items: goals.items.filter((_, idx) => idx !== i) },
    } as DeepPartial<AppConfig>);

  const onTest = async () => {
    if (!onTestPush) return;
    setTesting(true);
    try {
      await onTestPush(value.notice);
    } finally {
      setTesting(false);
    }
  };

  const mode = value.schedule?.mode ?? "interval";
  // 一言三件套（开关 / 位置 / 句子类型）已迁去「个性化」菜单——见 appearance 对象。
  // 这里只留推送侧的 hitokotoInPush 开关；不再从 notice 里读 hitokoto/hitokotoPosition/hitokotoTypes。

  // 网络出口（2026-12-15）：旧配置缺 network 段时一律回落 auto，绝不静默改变代理行为
  const netMode: "auto" | "direct" | "proxy" =
    value.network?.proxyMode === "direct" || value.network?.proxyMode === "proxy"
      ? value.network.proxyMode
      : "auto";
  const netProxyUrl = String(value.network?.proxyUrl ?? "");

  // —— 定期收取积分的节奏（2026-10-06）——
  // ⚠️ 全部经收口后再用：旧配置文件没有 claimSchedule 段，值会是 undefined，
  // 直接进 Number()/正则会得到 NaN → 界面显示空白或 NaN。
  const sched = value.claimSchedule || {};
  // 三态：threshold（默认，按金额触发）/ interval（每隔 N 天）/ daily（每天定时）。
  // 旧配置没有这个字段时按默认的 threshold 处理 —— 与 config.js / global-config.js 一致。
  const claimMode: "threshold" | "interval" | "daily" =
    sched.mode === "daily" ? "daily" : sched.mode === "interval" ? "interval" : "threshold";
  const claimEveryDays = Math.min(30, Math.max(1, Math.floor(Number(sched.everyDays)) || 7));
  const claimDailyAt = normalizeHHMM(sched.dailyAt);
  /**
   * 阈值补领（2026-11-04）。
   *
   * ⚠️ 后端从 0.15.9 起就有这个能力（每天「首次运行」「收工」各读一次可领取金额，
   *    ≥ 阈值就立刻领掉），但**界面一直没给入口** —— 用户只看到「每隔 N 天」，
   *    自然会问「检测到 300 积分领取怎么没有」。配置读不到就是默认 300，
   *    用户既看不见、也改不了、更没法关掉。
   *
   * ⚠️ 收口**不能用 `|| 0`**：旧配置没有这个字段时 Number(undefined)=NaN，
   *    `NaN || 0` 会变成 0 —— 界面上显示「已关闭」，而主进程读到的也是 0，
   *    等于给存量用户**静默关掉了这个功能**。必须回落默认 300。
   * 显式的 0 才是「用户主动关闭」。
   */
  const claimThreshold = (() => {
    // 类型上 threshold 是 number，但运行时可能是 undefined / 空串（旧配置、手改文件），
    // 所以这里按 unknown 处理，别让 TS 把判空优化掉。
    const raw: unknown = sched.threshold;
    if (raw === undefined || raw === null || raw === "") return 300;
    const n = Number(raw);
    if (!Number.isFinite(n)) return 300;
    return Math.min(5000, Math.max(0, Math.floor(n)));
  })();

  // 桌面任务触发方式 / 空闲阈值（2026-11-19）。旧配置可能缺 desktopTask 段，逐字段兜底。
  // 默认 notify（用户定「默认先通知」）；显式 auto/manual 原样保留，其余（含非法值）回落 notify。
  const desktopTaskMode: "auto" | "notify" | "manual" =
    value.desktopTask?.mode === "auto" || value.desktopTask?.mode === "manual"
      ? value.desktopTask.mode
      : "notify";
  const desktopIdleMinutes = (() => {
    const raw: unknown = value.desktopTask?.idleMinutes;
    const n = Number(raw);
    if (raw === undefined || raw === null || raw === "" || !Number.isFinite(n)) return 5;
    return Math.min(480, Math.max(1, Math.floor(n)));
  })();
  // 2026-11-22：旧配置可能缺 missAutoRun 段，显式 false 才关，未定义一律回落默认「关闭」
  const desktopMissAutoRun = value.desktopTask?.missAutoRun === true;
  // 2026-12-14：自动运行时间段。旧配置缺字段 → 默认不启用，绝不给老用户静默加限制。
  const desktopWindowEnabled = value.desktopTask?.activeWindow?.enabled === true;
  const desktopWindowStart = normalizeHHMM(value.desktopTask?.activeWindow?.start || "09:00");
  const desktopWindowEnd = normalizeHHMM(value.desktopTask?.activeWindow?.end || "23:00");

  // 风控、拟人化节流、浏览器省流、诊断与新版活动（均做防御兜底以兼容旧配置文件）
  const humanizeEnabled = value.humanize?.enabled === true;
  const quietHours = Array.isArray(value.humanize?.quietHours) ? value.humanize.quietHours : [];
  const ALL_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const setQuietHour = (i: number, p: { start?: string; end?: string }) =>
    onChange({
      humanize: {
        quietHours: quietHours.map((r, idx) => (idx === i ? { ...r, ...p } : r)),
      },
    } as DeepPartial<AppConfig>);
  const addQuietHour = () =>
    onChange({
      humanize: {
        quietHours: [...quietHours, { days: ALL_DAYS, start: "00:00", end: "07:00" }],
      },
    } as DeepPartial<AppConfig>);
  const delQuietHour = (i: number) =>
    onChange({
      humanize: { quietHours: quietHours.filter((_, idx) => idx !== i) },
    } as DeepPartial<AppConfig>);
  const actAutoExecute = value.activities?.autoExecute === true;

  return (
    <div className="settings-form">
      <Section title="任务开关">
        <div className="form-grid">
          {TASK_LABELS.map(({ key, label, hint }) => (
            <SwitchField
              key={key}
              label={label}
              hint={
                key === "desktopApp" && deskDelayed.delayed
                  ? `${deskDelayed.note}（暂时无法开启）`
                  : key === "desktopApp" && deskChecking
                    ? "正在检测 Rewards 桌面应用…"
                    : hint
              }
              // 桌面任务恒挂徽标：闸门关闭时「测试中 · 延迟上线」，否则「实验性功能」
              // （2026-11-19 用户要求标注实验性）。不隐藏入口 —— 藏起来会让人以为没这功能。
              badge={
                key === "desktopApp"
                  ? deskDelayed.delayed
                    ? "测试中 · 延迟上线"
                    : "实验性功能"
                  : undefined
              }
              // 如实反映持久化配置值，仅在暂缓上线期间禁用并配合 Tag 提示暂不执行，
              // 避免用户分不清「自己没开」还是「已开但暂缓」。
              checked={!!value.tasks?.[key]}
              // 探测要跑一次 PowerShell（1~2 秒），期间禁用以防连点拨出两个状态
              disabled={(key === "desktopApp" && deskChecking) || (key === "desktopApp" && deskDelayed.delayed)}
              onChange={(v) => void handleTaskToggle(key, v)}
            />
          ))}
        </div>

        {/* —— 桌面任务触发方式（2026-11-19 用户定三模式，默认先通知）——
            仅在「桌面应用专属任务」开启且闸门放开时显示。驱动每做一项就重启一次
            Rewards 应用、必然弹窗，所以默认走「先通知」：空闲达标发系统通知、点通知
            授权后才跑；auto 空闲自动跑；manual 仅限手动（账户详情「执行桌面任务」
            按钮，每天 1 次）。三种模式执行完都关闭 Rewards 进程。仅桌面版生效。 */}
        {!!value.tasks?.desktopApp && !deskDelayed.delayed && (
          <div className="form-grid" style={{ marginTop: 8 }}>
            <SelectField
              label="桌面任务触发方式"
              hint={
                desktopTaskMode === "manual"
                  ? "仅限手动：不自动触发。到账户详情页点「执行桌面任务」按钮手动跑，每账号每天 1 次。执行完会自动关闭 Rewards 应用"
                  : "通知授权（默认）：空闲时发系统通知，您点通知打开软件确认后才跑；空闲自动执行：离开电脑达到时长就自动跑。两者执行完都会自动关闭 Rewards 应用"
              }
              value={desktopTaskMode}
              options={DESKTOP_TASK_MODE_OPTIONS}
              onChange={(v) =>
                onChange({
                  desktopTask: {
                    mode: v === "auto" || v === "manual" ? v : "notify",
                  },
                } as DeepPartial<AppConfig>)
              }
            />
            {desktopTaskMode !== "manual" && (
              <NumberField
                label="空闲多少分钟后触发"
                suffix="分钟"
                hint="键盘鼠标无操作达到这个时长才触发，避免打断您工作。默认 5，范围 1 分钟~8 小时（480 分钟）"
                suffixHint={`当前：离开电脑 ${desktopIdleMinutes} 分钟后触发`}
                value={desktopIdleMinutes}
                min={1}
                max={480}
                onChange={(v) =>
                  onChange({
                    desktopTask: {
                      idleMinutes: (() => {
                        const n = Number(v);
                        if (!Number.isFinite(n)) return 5;
                        return Math.min(480, Math.max(1, Math.floor(n)));
                      })(),
                    },
                  } as DeepPartial<AppConfig>)
                }
              />
            )}
            {/* 2026-11-22 用户定：1 小时内多次弹窗无人响应 → 2 小时停弹（可选自动运行）。
                只有 notify 模式会弹窗，auto / manual 没有「无响应弹窗」这回事，故隐藏。 */}
            {desktopTaskMode === "notify" && (
              <SwitchField
                label="1小时内多次未响应弹窗自动运行"
                hint="默认关闭。当日 1 小时内累计超过 3 次通知无人响应后，接下来 2 小时停止弹窗；开启则在触发时改为自动执行一次桌面任务（仍不弹窗），关闭则只静默跳过。另外检测到全屏且 CPU 或 GPU 任一占用过高、正在播放视频或系统处于勿扰状态时，也会自动跳过弹窗"
                badge="实验性功能"
                checked={desktopMissAutoRun}
                onChange={(v) =>
                  onChange({
                    desktopTask: { missAutoRun: v },
                  } as DeepPartial<AppConfig>)
                }
              />
            )}
            {/* 2026-12-14 用户定：仅在该时间段内允许「自动运行」，段外整条链路不启动。
                手动执行按钮不受限；开始晚于结束表示跨午夜（如 22:00–06:00）。 */}
            <SwitchField
              label="仅在设定时间段内自动运行"
              hint="默认关闭 = 全天允许。开启后只有在这个时间段内才会做闲置检测、发通知或自动执行桌面任务；段外整条链路不启动。账户详情页的「执行桌面任务」手动按钮不受限制"
              checked={desktopWindowEnabled}
              onChange={(v) =>
                onChange({
                  desktopTask: { activeWindow: { enabled: v } },
                } as DeepPartial<AppConfig>)
              }
            />
            {desktopWindowEnabled && (
              <>
                <TimeField
                  label="自动运行开始时刻"
                  hint="本地时区 24 小时制。含此时刻，到点才允许自动运行与闲置检测"
                  value={desktopWindowStart}
                  onChange={(v) =>
                    onChange({
                      desktopTask: { activeWindow: { start: normalizeHHMM(v) } },
                    } as DeepPartial<AppConfig>)
                  }
                />
                <TimeField
                  label="自动运行结束时刻"
                  hint="本地时区 24 小时制。不含此时刻，到点即停止所有自动运行与闲置检测。开始晚于结束表示跨午夜"
                  value={desktopWindowEnd}
                  onChange={(v) =>
                    onChange({
                      desktopTask: { activeWindow: { end: normalizeHHMM(v) } },
                    } as DeepPartial<AppConfig>)
                  }
                />
              </>
            )}
          </div>
        )}

        {/* —— 收取节奏（2026-11-06 用户定）——
            三种模式互斥，各自只显示自己需要的那个输入框：
              threshold（默认）→ 阈值输入框（默认 300）
              interval          → 间隔天数
              daily             → 每天几点
            选其它两项时阈值框**隐藏**（用户明确要求），所以阈值不再是独立常驻区块。

            ⚠️ 整块保持常驻可见，不受 tasks.claim 开关遮蔽：2026-11-04 用户报
              「检测到 300 积分领取怎么没有」，其中一个原因就是开关没开时连入口都看不到。
              开关只影响「生不生效」（hint 里说明），不该决定「看不看得见」。 */}
        <div className="form-grid" style={{ marginTop: 8 }}>
          <SelectField
            label="收取节奏"
            hint={
              value.tasks?.claim
                ? "「遵循下方阈值执行」按可领取金额触发；「每隔 N 天」按上次领取日算差值；「每天定时」到点跑一次"
                : "当前「定期收取积分」是关闭的，以下设置不会生效；打开上面那个开关后才开始工作"
            }
            value={claimMode}
            options={CLAIM_MODE_OPTIONS}
            onChange={(v) => onChange({ claimSchedule: { mode: v } } as DeepPartial<AppConfig>)}
          />
          {claimMode === "threshold" && (
            <NumberField
              label="攒够多少积分就立刻领"
              // 单位必须显示在框里：只给一个裸「300」，用户看不出是积分还是天数
              // （2026-11-04 用户原话「你不能就叫 300 啊，谁能看懂」）。
              suffix="分"
              hint="每天「首次运行」和「收工」各查一次可领取金额，攒到这个数就立刻领掉。默认 300，填 0 关闭"
              // 0 是特殊值（= 关闭），必须用文字说出来
              suffixHint={
                claimThreshold > 0
                  ? `当前：攒够 ${claimThreshold} 分就提前领；填 0 可关闭`
                  : "当前：已关闭（填 0 即关闭）。想恢复就填一个正数，例如 300"
              }
              value={claimThreshold}
              min={0}
              max={5000}
              onChange={(v) =>
                onChange({
                  claimSchedule: {
                    threshold: (() => {
                      const n = Number(v);
                      if (!Number.isFinite(n)) return 300;
                      return Math.min(5000, Math.max(0, Math.floor(n)));
                    })(),
                  },
                } as DeepPartial<AppConfig>)
              }
            />
          )}
          {claimMode === "interval" && (
            <NumberField
              label="间隔天数"
              hint="1 ~ 30 天。默认 7 天（与旧行为一致）"
              value={claimEveryDays}
              min={1}
              max={30}
              onChange={(v) =>
                onChange({
                  claimSchedule: {
                    everyDays: Math.min(30, Math.max(1, Math.floor(v) || 7)),
                  },
                } as DeepPartial<AppConfig>)
              }
            />
          )}
          {claimMode === "daily" && (
            <TimeField
              label="每天几点"
              hint="本地时区 24 小时制。到点后当天跑一次，当天已领过会自动跳过"
              value={claimDailyAt}
              onChange={(v) =>
                onChange({
                  claimSchedule: { dailyAt: normalizeHHMM(v) },
                } as DeepPartial<AppConfig>)
              }
            />
          )}
          <SwitchField
            label="用服务器接口领取（对照实验）"
            badge="实验性功能"
            hint="默认关闭。开启后改走 Rewards 的 Server Action 上报，不再点页面按钮；找不到接口或上报失败会自动回退页面点击。成败一律以服务器余额为准。仅用于 A/B 对照，普通使用请保持关闭"
            checked={sched.serverAction === true}
            onChange={(v) =>
              onChange({ claimSchedule: { serverAction: Boolean(v) } } as DeepPartial<AppConfig>)
            }
          />
        </div>
      </Section>

      <Section title="单次执行数量" desc="把当天的阅读与活动摊到多轮里做，避免一轮全部清空">
        <SwitchField
          label="随机波动"
          hint="在设定数量上随机 ±2–4 个；不会一次做完，也不会少到 0 个（不满足时自动放弃随机）"
          checked={value.limits?.random === true}
          onChange={(v) => onChange({ limits: { random: v } } as DeepPartial<AppConfig>)}
        />
        <SwitchField
          label="允许自定义数量超过剩余任务数"
          hint="开启后阅读会按设定篇数继续尝试；积分活动仅能执行当前实际存在的条目，搜索仍按服务器额度停止。一次性完成模式不受影响。"
          checked={value.limits?.allowExceed === true}
          onChange={(v) => onChange({ limits: { allowExceed: v } } as DeepPartial<AppConfig>)}
        />
        <div className="form-grid" style={{ marginTop: 12 }}>
          <NumberField
            label="阅读文章每次篇数"
            hint="0 = 不限制（一次读完）"
            value={value.limits?.read ?? 0}
            min={0}
            max={50}
            onChange={(v) => onChange({ limits: { read: Math.max(0, v) } } as DeepPartial<AppConfig>)}
          />
          <NumberField
            label="积分活动每次个数"
            hint="0 = 不限制（一次做完）"
            value={value.limits?.promos ?? 0}
            min={0}
            max={50}
            onChange={(v) => onChange({ limits: { promos: Math.max(0, v) } } as DeepPartial<AppConfig>)}
          />
          <NumberField
            label="搜索每次次数"
            hint="0 = 沿用内置随机节奏（普通 4–7，一次性完成 6–9）"
            value={value.limits?.search ?? 0}
            min={0}
            max={30}
            onChange={(v) => onChange({ limits: { search: Math.max(0, v) } } as DeepPartial<AppConfig>)}
          />
        </div>
      </Section>

      <Section title="区域设置">
        <SwitchField
          label="锁定国区"
          hint="开启后，检测到 IP 非中国大陆时停止任务"
          checked={value.region?.lock !== false}
          onChange={(v) => onChange({ region: { lock: v } })}
        />
        <div className="form-grid" style={{ marginTop: 12 }}>
          <SelectField
            label="IP 归属地查询服务"
            hint="自动模式下 ip.sb 优先，失败依次降级太平洋 / ipinfo / ip-api，全部不可用再用 Bing 判定。锁定国区时无论选哪家都会额外交叉验证 ipsb 境外 GeoIP，防止代理分流规则把检测和任务引导到不同出口"
            value={value.region?.ipProvider ?? "auto"}
            options={IP_PROVIDER_OPTIONS}
            onChange={(v) => onChange({ region: { ipProvider: v as AppConfig["region"]["ipProvider"] } })}
          />
        </div>
      </Section>

      <Section title="网络出口" desc="任务流量走哪条出口（参考 magpie 的代理决策与 TUN 识别）">
        <div className="form-grid">
          <SelectField
            label="代理模式"
            hint="跟随系统 = 保持默认；绕过代理 = 任务浏览器强制不走系统代理与环境变量代理；指定代理 = 只用右侧填的地址"
            value={netMode}
            options={NETWORK_PROXY_MODE_OPTIONS}
            onChange={(v) => onChange({ network: { proxyMode: v as AppConfig["network"]["proxyMode"] } })}
          />
          {netMode === "proxy" && (
            <TextField
              label="代理地址"
              hint="http://127.0.0.1:7890 或 socks5://…；不填 scheme 按 http 处理"
              value={netProxyUrl}
              placeholder="http://127.0.0.1:7890"
              onChange={(v) => onChange({ network: { proxyUrl: v } })}
            />
          )}
        </div>
        <SwitchField
          label="TUN 模式适配（实验性）"
          hint="识别 Clash / Mihomo 等 TUN 虚拟网卡与 fake-ip 段，并让下载链强制 IPv4。只做识别与适配，不改系统路由、不需要管理员权限。注意：TUN 在三层接管流量时，「绕过代理」只能绕开系统代理设置，不能保证绕开虚拟网卡出口，请用日志里的出口诊断确认"
          checked={value.network?.tunAware !== false}
          onChange={(v) => onChange({ network: { tunAware: v } })}
        />
      </Section>

      <Section title="搜索设置">
        <div className="form-grid">
          <NumberField
            label="搜索间隔（秒）"
            hint="实际间隔会在此值 ±15 秒间随机"
            value={value.search?.span ?? 30}
            min={5}
            max={300}
            onChange={(v) => onChange({ search: { span: v } })}
          />
          <SelectField
            label="搜索词来源"
            value={value.search?.api ?? "offline"}
            options={SEARCH_API_OPTIONS}
            onChange={(v) => onChange({ search: { api: v as AppConfig["search"]["api"] } })}
          />
        </div>
      </Section>

      <Section title="自动运行">
        <SwitchField
          label="启用自动运行"
          checked={value.schedule?.enable !== false}
          onChange={(v) => patchSchedule({ enable: v })}
        />

        <div className="form-grid" style={{ marginTop: 10 }}>
          <SelectField
            label="运行模式"
            value={mode}
            options={MODE_OPTIONS}
            onChange={(v) => patchSchedule({ mode: v as AppConfig["schedule"]["mode"] })}
          />
        </div>
        <div className="form-grid" style={{ marginTop: 12 }}>
          <TimeField
            label="每天开始时间"
            value={value.schedule?.startTime ?? "09:00"}
            onChange={(v) => patchSchedule({ startTime: v })}
          />
        </div>

        {mode === "interval" && (
          <div className="form-grid" style={{ marginTop: 12 }}>
            <NumberField
              label="每隔多少分钟跑一轮"
              value={value.schedule?.intervalMinutes ?? 45}
              min={5}
              max={720}
              onChange={(v) => patchSchedule({ intervalMinutes: v })}
            />
            <NumberField
              label="每天最多轮数"
              hint="0 表示不限"
              value={value.schedule?.maxRounds ?? 0}
              min={0}
              max={99}
              onChange={(v) => patchSchedule({ maxRounds: v })}
            />
            <SwitchField
              label="当天任务全部完成后停止循环"
              checked={value.schedule?.stopWhenDone !== false}
              onChange={(v) => patchSchedule({ stopWhenDone: v })}
            />
          </div>
        )}

        {mode === "windows" && (
          <div style={{ marginTop: 12 }}>
            <div className="hint" style={{ marginBottom: 8 }}>
              执行时间段（可添加多段，支持跨零点如 22:00–02:00）
            </div>
            {windows.map((w, i) => (
              <div className="win-row" key={i}>
                <TimeField value={w.start} onChange={(v) => setWindow(i, { start: v })} />
                <TimeField value={w.end} onChange={(v) => setWindow(i, { end: v })} />
                <GlassButton variant="destructive" controlSize="small" onClick={() => delWindow(i)}>
                  删除
                </GlassButton>
              </div>
            ))}
            <div className="form-grid" style={{ marginTop: 8 }}>
              <NumberField
                label="段内每隔多少分钟跑一轮"
                value={value.schedule?.intervalMinutes ?? 45}
                min={5}
                max={720}
                onChange={(v) => patchSchedule({ intervalMinutes: v })}
              />
              <NumberField
                label="每天最多轮数"
                hint="0 表示不限"
                value={value.schedule?.maxRounds ?? 0}
                min={0}
                max={99}
                onChange={(v) => patchSchedule({ maxRounds: v })}
              />
            </div>
            <div style={{ marginTop: 8 }}>
              <GlassButton variant="plain" controlSize="small" onClick={addWindow}>
                ＋ 添加时间段
              </GlassButton>
            </div>
          </div>
        )}

        {mode === "daily" && (
          <div className="form-grid" style={{ marginTop: 12 }}>
            <TimeField
              label="每天运行时刻"
              value={value.schedule?.time ?? "08:00"}
              onChange={(v) => patchSchedule({ time: v })}
            />
          </div>
        )}

        <div style={{ marginTop: 14 }}>
          <SwitchField
            label="随机延迟启动"
            hint="定时触发后先随机等待一段时间再开始，避免每次都卡在固定时刻"
            checked={value.schedule?.randomDelay !== false}
            onChange={(v) => patchSchedule({ randomDelay: v })}
          />
        </div>
        {value.schedule?.randomDelay !== false && (
          <div className="form-grid" style={{ marginTop: 10 }}>
            <NumberField
              label="最短等待（秒）"
              value={value.schedule?.randomDelayMin ?? 20}
              min={0}
              max={3600}
              onChange={(v) => {
                const nextMin = Math.min(3600, Math.max(0, v));
                const curMax = value.schedule?.randomDelayMax ?? 300;
                patchSchedule(nextMin > curMax ? { randomDelayMin: nextMin, randomDelayMax: nextMin } : { randomDelayMin: nextMin });
              }}
            />
            <NumberField
              label="最长等待（秒）"
              hint="默认 20 — 300 秒（5 分钟）"
              value={value.schedule?.randomDelayMax ?? 300}
              min={0}
              max={3600}
              onChange={(v) => {
                const nextMax = Math.min(3600, Math.max(0, v));
                const curMin = value.schedule?.randomDelayMin ?? 20;
                patchSchedule(nextMax < curMin ? { randomDelayMin: nextMax, randomDelayMax: nextMax } : { randomDelayMax: nextMax });
              }}
            />
          </div>
        )}
      </Section>

      {showLogging && (
        <Section title="日志设置" desc="账户历史日志按天保存，超过保留天数后自动清理">
          <div className="form-grid">
            <NumberField
              label="历史日志保留天数"
              hint="默认 7 天，可设置 1–365 天"
              value={value.logging?.retentionDays ?? 7}
              min={1}
              max={365}
              onChange={(v) => onChange({ logging: { retentionDays: Math.min(365, Math.max(1, v)) } })}
            />
          </div>
        </Section>
      )}

      <Section title="风控、拟人化与增强设置" desc="省流拦截、隐性风控保护、拟人化节流、新版活动与登录诊断">
        <div className="form-grid">
          <SwitchField
            label="登录后拦截图片与媒体"
            hint="自动放行微软登录与验证码页，登录后拦截图片/媒体资源以节省流量并加快加载"
            checked={value.browser?.blockMedia === true}
            onChange={(v) => onChange({ browser: { blockMedia: v } } as DeepPartial<AppConfig>)}
          />
          <SwitchField
            label="异常登录现场诊断包"
            hint="遇未知登录页或授权超时时，自动保存脱敏 HTML 与截图至 storage/diagnostics/（默认关闭）"
            checked={value.diagnostics?.errorCapture === true}
            onChange={(v) => onChange({ diagnostics: { errorCapture: v } } as DeepPartial<AppConfig>)}
          />
          <SwitchField
            label="隐性 Bot 风控自动暂停"
            hint="同时命中 rbs=1、评分更新且活动配额坍缩为 0 时提前暂停本轮，降低账号受限风险"
            checked={value.humanize?.pauseOnImplicitRisk !== false}
            onChange={(v) => onChange({ humanize: { pauseOnImplicitRisk: v } } as DeepPartial<AppConfig>)}
          />
          <SwitchField
            label="启用拟人化节流"
            hint="开启后启用按账号今日去重、按星期动态搜索比例与静默时段控制"
            checked={humanizeEnabled}
            onChange={(v) => onChange({ humanize: { enabled: v } } as DeepPartial<AppConfig>)}
          />
        </div>

        {humanizeEnabled && (
          <div style={{ marginTop: 10 }}>
            <div className="form-grid">
              <SwitchField
                label="同账号今日完成后跳过重复运行"
                hint="按账号独立记录，不会影响其他未完成账号"
                checked={value.humanize?.skipWhenCompletedToday !== false}
                onChange={(v) => onChange({ humanize: { skipWhenCompletedToday: v } } as DeepPartial<AppConfig>)}
              />
              <SwitchField
                label="按星期动态波动搜索比例"
                hint="工作日 85%–100%、周末 70%–95%，避免每天机械搜满"
                checked={value.humanize?.weekdayRatio !== false}
                onChange={(v) => onChange({ humanize: { weekdayRatio: v } } as DeepPartial<AppConfig>)}
              />
            </div>
            <div style={{ marginTop: 10 }}>
              <div className="hint" style={{ marginBottom: 8 }}>
                静默时段（命中时不触发自动运行，支持跨零点如 23:00–07:00）
              </div>
              {quietHours.map((r, i) => (
                <div className="win-row" key={i}>
                  <TimeField value={normalizeHHMM(r.start)} onChange={(v) => setQuietHour(i, { start: normalizeHHMM(v) })} />
                  <TimeField value={normalizeHHMM(r.end)} onChange={(v) => setQuietHour(i, { end: normalizeHHMM(v) })} />
                  <GlassButton variant="destructive" controlSize="small" onClick={() => delQuietHour(i)}>
                    删除
                  </GlassButton>
                </div>
              ))}
              <div style={{ marginTop: 8 }}>
                <GlassButton variant="plain" controlSize="small" onClick={addQuietHour}>
                  ＋ 添加静默时段
                </GlassButton>
              </div>
            </div>
          </div>
        )}

        <div className="form-grid" style={{ marginTop: 12 }}>
          <SwitchField
            label="自动执行新版活动"
            badge="实验性功能"
            hint="默认仅只读盘点；开启后经 6 道账号安全闸门执行（每轮最多 1 项、20 小时单活动冷却、10 分钟账号冷却）"
            checked={actAutoExecute}
            onChange={(v) => onChange({ activities: { autoExecute: v } } as DeepPartial<AppConfig>)}
          />
        </div>
        {actAutoExecute && (
          <div className="form-grid" style={{ marginTop: 8 }}>
            <SwitchField
              label="自动开启连击保护"
              hint="仅在未开启、符合资格且有剩余保护天数时触发"
              checked={value.activities?.ensureStreakProtection !== false}
              onChange={(v) => onChange({ activities: { ensureStreakProtection: v } } as DeepPartial<AppConfig>)}
            />
            <SwitchField
              label="自动激活搜索倍率加成"
              hint="识别 2x / 3x 搜索倍率活动并自动激活"
              checked={value.activities?.activateSearchPerk !== false}
              onChange={(v) => onChange({ activities: { activateSearchPerk: v } } as DeepPartial<AppConfig>)}
            />
            <SwitchField
              label="自动领取奖励积分"
              hint="自动领取非兑换类 bonus 奖励积分"
              checked={value.activities?.claimBonusPoints !== false}
              onChange={(v) => onChange({ activities: { claimBonusPoints: v } } as DeepPartial<AppConfig>)}
            />
            <SwitchField
              label="视觉搜索活动"
              hint="包含每日视觉搜索任务"
              checked={value.activities?.visualSearch !== false}
              onChange={(v) => onChange({ activities: { visualSearch: v } } as DeepPartial<AppConfig>)}
            />
          </div>
        )}
      </Section>

      <Section
        title="推送通知"
        desc="已启用的通道会接收任务运行推送与汇总报告"
        action={
          <button type="button" className="sec-edit-btn" onClick={() => setPushOpen(true)}>
            {PENCIL_ICON}
            编辑
          </button>
        }
      >
        {activePushProviders.length === 0 ? (
          <div className="hint">还没有启用任何推送通道 —— 点右上角「编辑」配置</div>
        ) : (
          <div className="push-chips">
            {activePushProviders.map((p) => (
              <span key={p.key} className="push-chip">
                <span className="push-dot on" />
                {p.label}
              </span>
            ))}
          </div>
        )}
      </Section>

      <PushSettingsModal
        open={pushOpen}
        onClose={() => setPushOpen(false)}
        value={value}
        onChange={onChange}
        onTest={onTestPush ? () => void onTest() : undefined}
        testing={testing}
      />

      <Section
        title="积分目标"
        desc="按总积分设置目标，可控制是否显示在个人详情页"
      >
        <SwitchField
          label="启用积分目标"
          checked={goals.enable !== false}
          onChange={(v) => onChange({ goals: { enable: v } } as DeepPartial<AppConfig>)}
        />

        {goals.enable !== false && (
          <div style={{ marginTop: 10 }}>
            {goals.items.length === 0 && <div className="hint">还没有目标，点下方按钮添加</div>}
            {goals.items.map((g, i) => (
              <div className="goal-row" key={i}>
                <div className="field-block">
                  <span className="field-label">名称</span>
                  <Input
                    size="sm"
                    value={g.name}
                    onChange={(e) => setGoal(i, { name: e.target.value })}
                  />
                </div>
                <div className="field-block">
                  <span className="field-label">比较对象</span>
                  <GlassChoiceMenu
                    label="比较对象"
                    hideLabel
                    compact
                    disabled
                    value="balance"
                    options={SCOPE_OPTIONS}
                    onChange={() => {}}
                  />
                </div>
                <div className="field-block">
                  <span className="field-label">目标值</span>
                  <InputNumber
                    size="sm"
                    value={g.target}
                    min={1}
                    onChange={(v) => setGoal(i, { target: Number(v) || 0 })}
                  />
                </div>
                <SwitchField
                  label="显示在仪表盘"
                  checked={g.showDashboard !== false}
                  onChange={(v) => setGoal(i, { showDashboard: v })}
                />
                <GlassButton variant="destructive" controlSize="small" onClick={() => delGoal(i)} title="删除此目标">
                  <CloseGlyph size={14} />
                </GlassButton>
              </div>
            ))}
            <GlassButton variant="plain" controlSize="small" onClick={addGoal}>
              ＋ 添加目标
            </GlassButton>
          </div>
        )}
      </Section>

      {/* 未安装引导：Modal 走 portal + 原生 <dialog>，放在表单内部也不会被布局裁掉 */}
      <DesktopAppMissingDialog
        open={deskMissing}
        busy={storeBusy}
        onCancel={() => setDeskMissing(false)}
        onOpenStore={() => void openDesktopStore()}
      />
    </div>
  );
}

/**
 * 推送设置弹窗：左侧通道列表（带三色状态点）+ 右侧选中通道的配置详情。
 *
 * 组件放在本文件（而不是新开组件文件）是有意的：既有多条守卫把
 * 「企业微信 Markdown 排版」「推送附加一言」锚定在 SettingsForm.tsx 上
 * （selfcheck 的 wmFormSrc / formSrc 段），把开关搬去别的文件会让守卫失锚。
 */
function PushSettingsModal({
  open,
  onClose,
  value,
  onChange,
  onTest,
  testing,
}: {
  open: boolean;
  onClose: () => void;
  value: AppConfig;
  onChange: (patch: DeepPartial<AppConfig>) => void;
  onTest?: () => void;
  testing?: boolean;
}) {
  const [sel, setSel] = useState<PushProviderKey | "hitokoto">("wework");
  const notice = value.notice;
  const setNotice = (patch: Partial<AppConfig["notice"]>) =>
    onChange({ notice: patch } as DeepPartial<AppConfig>);
  const meta = PUSH_PROVIDERS.find((p) => p.key === sel);

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="推送设置"
      size="lg"
      footer={
        <div style={{ display: "flex", alignItems: "center", gap: 10, width: "100%" }}>
          <span className="hint">测试会发送到所有已启用的通道</span>
          <div style={{ flex: 1 }} />
          {onTest && (
            <GlassButton variant="glassProminent" controlSize="small" onClick={onTest} loading={testing}>
              🔔 测试推送
            </GlassButton>
          )}
        </div>
      }
    >
      <div className="push-modal">
        <aside className="push-side">
          <div className="push-side-group">推送通道</div>
          {PUSH_PROVIDERS.map((p) => (
            <button
              key={p.key}
              type="button"
              className={"push-side-item" + (sel === p.key ? " is-active" : "")}
              onClick={() => setSel(p.key)}
            >
              <span>{p.label}</span>
              <span
                className={pushDotClass(notice, p.key)}
                title={
                  !pushConfigured(notice, p.key)
                    ? "未配置"
                    : pushEnabled(notice, p.key)
                      ? "已启用"
                      : "已配置，未启用"
                }
              />
            </button>
          ))}
          <div className="push-side-group">通用</div>
          <button
            type="button"
            className={"push-side-item" + (sel === "hitokoto" ? " is-active" : "")}
            onClick={() => setSel("hitokoto")}
          >
            <span>附加一言</span>
          </button>
        </aside>

        <div className="push-detail">
          {sel === "hitokoto" ? (
            <>
              <div className="push-detail-head">
                <div>
                  <div className="push-detail-name">附加一言</div>
                  <div className="hint">每条推送的末尾是否附加当天的一句一言</div>
                </div>
              </div>
              <SwitchField
                label="推送附加一言"
                hint="开启后，每条推送的末尾会自动追加当天的一句一言作为签名（位置 / 句子类型在「软件设置 → 个性化」里管）。界面显示开关不受影响，已迁去个性化菜单"
                checked={value.notice?.hitokotoInPush !== false}
                onChange={(v) => onChange({ notice: { hitokotoInPush: v } })}
              />
            </>
          ) : (
            <>
              <div className="push-detail-head">
                <div>
                  <div className="push-detail-name">{meta?.label}</div>
                  <div className="hint">{meta?.desc}</div>
                </div>
                <GlassSwitch
                  aria-label={`启用${meta?.label ?? ""}通道`}
                  checked={pushEnabled(notice, sel as PushProviderKey)}
                  onCheckedChange={(v) => setNotice({ [`${sel}Enabled`]: v } as Partial<AppConfig["notice"]>)}
                />
              </div>

              {sel === "wework" && (
                <>
                  <TextField
                    label="企业微信 Webhook"
                    placeholder="https://qyapi.weixin.qq.com/..."
                    value={value.notice?.wework ?? ""}
                    onChange={(v) => onChange({ notice: { wework: v } })}
                  />
                  <SwitchField
                    label="企业微信 Markdown 排版"
                    hint="开启后企业微信推送用 Markdown（标题加粗、字段等宽、列表排版）。如果这条消息会被转发到微信客户端，请关掉 —— 微信不支持 Markdown，会显示成带 ** 和 ` 的裸文本。只影响企业微信，钉钉/飞书不受影响"
                    checked={value.notice?.weworkMarkdown !== false}
                    onChange={(v) => onChange({ notice: { weworkMarkdown: v } })}
                  />
                </>
              )}

              {sel === "dingding" && (
                <>
                  <TextField
                    label="钉钉 Webhook"
                    placeholder="https://oapi.dingtalk.com/robot/send?access_token=..."
                    value={value.notice?.dingding ?? ""}
                    onChange={(v) => onChange({ notice: { dingding: v } })}
                  />
                  <TextField
                    label="钉钉关键词"
                    hint="留空表示未启用"
                    placeholder="如 # 或 Rewards"
                    value={value.notice?.dingdingKeyword ?? ""}
                    onChange={(v) => onChange({ notice: { dingdingKeyword: v } })}
                  />
                  <TextField
                    label="钉钉加签密钥"
                    hint="SEC 开头。关键词与加签可同时开，都填最稳；都留空则只靠 URL"
                    placeholder="SECxxxxxxxx"
                    value={value.notice?.dingdingSecret ?? ""}
                    onChange={(v) => onChange({ notice: { dingdingSecret: v } })}
                  />
                  <TextField
                    label="钉钉 @手机号"
                    hint="逗号/顿号/空格分隔，最多 20 个。留空不@人"
                    placeholder="如 13800138000,13900139000"
                    value={value.notice?.dingdingAtMobiles ?? ""}
                    onChange={(v) => onChange({ notice: { dingdingAtMobiles: v } })}
                  />
                </>
              )}

              {sel === "feishu" && (
                <TextField
                  label="飞书 Webhook"
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                  value={value.notice?.feishu ?? ""}
                  onChange={(v) => onChange({ notice: { feishu: v } })}
                />
              )}

              {sel === "pushme" && (
                <TextField
                  label="PushMe Key"
                  placeholder="push_key"
                  value={value.notice?.pushme ?? ""}
                  onChange={(v) => onChange({ notice: { pushme: v } })}
                />
              )}

              {sel === "bark" && (
                <TextField
                  label="Bark Key"
                  placeholder="https://api.day.app/XXXX"
                  value={value.notice?.bark ?? ""}
                  onChange={(v) => onChange({ notice: { bark: v } })}
                />
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
