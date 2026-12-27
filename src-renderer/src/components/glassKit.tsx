/**
 * 液态玻璃接入层（2026-12-15 起）。
 *
 * 所有玻璃控件现在都由 bilalgursen/liquid-glass 渲染：
 *   https://github.com/bilalgursen/liquid-glass
 * 布局盒（侧栏 / 内容卡 / 内嵌面板）按官方 layout 规则用普通元素，不套 GlassCard。
 * `components/liquid-glass/` 下的 38 个文件是从官方 registry 原样安装的，禁止编辑；
 * 本文件只做「旧名 → 新组件」的属性翻译，不含任何 shader、玻璃绘制或动效实现。
 *
 * 业务代码沿用旧的组件名与 props（variant / controlSize / onCheckedChange 等），
 * 一是避免 30+ 个文件的属性重写引入功能回归，二是 selfcheck 里有一批守卫按这些
 * 字面量锁定「确认弹窗主次按钮」「光晕挂载点」等已修过的真机缺陷。
 *
 * 兼容类名（lg-surface / lg-material-view / lg-switch-track）仍要带：
 * useLiquidGlassHalo.ts 的 HALO_SELECTOR 与 global.css 的开关色覆写靠它们定位。
 */
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, MouseEvent, ReactNode, Ref } from "react";
import {
  GlassButton as KitGlassButton,
  GlassButtonGroup as KitGlassButtonGroup,
  GlassButtonGroupItem as KitGlassButtonGroupItem,
  GlassActionButton as KitGlassActionButton,
  GlassBadge as KitGlassBadge,
  GlassCard as KitGlassCard,
  GlassTabs as KitGlassTabs,
} from "@/components/liquid-glass";
import { GlassSelect as KitGlassSelect } from "@/components/liquid-glass/glass-select";
import { GlassInput as KitGlassInput } from "@/components/liquid-glass/glass-input";
import { Switch as KitSwitch } from "@/components/liquid-glass/controls/Switch";
import { RangeSlider as KitRangeSlider } from "@/components/liquid-glass/controls/RangeSlider";

function joinClass(...values: Array<string | undefined | false>): string {
  return values.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Button
// ---------------------------------------------------------------------------

export type LegacyButtonVariant =
  | "plain"
  | "glass"
  | "glassProminent"
  | "destructive"
  | "destructiveProminent"
  | "panel";

export interface GlassButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "color"> {
  variant?: LegacyButtonVariant;
  controlSize?: "small" | "medium" | "large" | "sm" | "md" | "lg";
  loading?: boolean;
  busy?: boolean;
  onClick?: (event: MouseEvent<HTMLElement>) => unknown;
  icon?: ReactNode;
  iconPosition?: "start" | "end";
  material?: "clear" | "tinted";
  tint?: number;
  size?: "sm" | "md" | "lg" | "xl";
  radius?: number;
  pull?: boolean;
  reveal?: boolean;
  children?: ReactNode;
}

/** 旧变体的语义色 / 强调度 → 新库的 tint 强度与文本色 */
const BUTTON_VARIANTS: Record<LegacyButtonVariant, { tint: number; className: string }> = {
  plain: { tint: 0.04, className: "text-[var(--text-dim)]" },
  glass: { tint: 0.12, className: "" },
  glassProminent: { tint: 0.32, className: "text-white" },
  destructive: { tint: 0.12, className: "text-[var(--danger)]" },
  destructiveProminent: { tint: 0.32, className: "bg-red-500/25 text-white" },
  panel: { tint: 0.2, className: "" },
};

const BUTTON_SIZES: Record<string, "sm" | "md" | "lg" | "xl"> = {
  small: "sm",
  sm: "sm",
  medium: "md",
  md: "md",
  large: "lg",
  lg: "lg",
};

export function GlassButton({
  variant = "glass",
  controlSize,
  size,
  loading,
  busy,
  tint,
  radius,
  className,
  style,
  disabled,
  children,
  onClick,
  icon,
  iconPosition,
  material = "clear",
  pull,
  ...rest
}: GlassButtonProps) {
  const look = BUTTON_VARIANTS[variant] || BUTTON_VARIANTS.glass;
  const pending = loading === true || busy === true;
  return (
    <KitGlassButton
      {...rest}
      material={material}
      size={size || BUTTON_SIZES[String(controlSize || "small")] || "sm"}
      tint={tint ?? look.tint}
      icon={icon}
      iconPosition={iconPosition}
      pull={pull}
      className={joinClass(look.className, className)}
      style={radius != null ? { borderRadius: radius, ...style } : style}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      onClick={onClick}
    >
      {children}
    </KitGlassButton>
  );
}

// ---------------------------------------------------------------------------
// Switch
// ---------------------------------------------------------------------------

export interface GlassSwitchProps {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

export function GlassSwitch({
  checked,
  onCheckedChange,
  disabled,
  className,
  "aria-label": ariaLabel,
}: GlassSwitchProps) {
  return (
    <span className={joinClass("lg-switch-track", className)} aria-label={ariaLabel}>
      <KitSwitch checked={checked} onChange={onCheckedChange} disabled={disabled} size="sm" label="" />
    </span>
  );
}

// ---------------------------------------------------------------------------
// Slider
// ---------------------------------------------------------------------------

export interface GlassSliderProps {
  value?: number;
  min?: number;
  max?: number;
  step?: number;
  onValueChange?: (value: number) => void;
  formatValue?: (value: number) => string;
  "aria-label"?: string;
}

export function GlassSlider({
  value,
  min,
  max,
  step,
  onValueChange,
  formatValue,
  "aria-label": ariaLabel,
}: GlassSliderProps) {
  return (
    <KitRangeSlider
      value={value}
      min={min}
      max={max}
      step={step}
      label={ariaLabel}
      onChange={onValueChange}
      showValue={!!formatValue}
      size="sm"
    />
  );
}

// ---------------------------------------------------------------------------
// Segmented control → GlassTabs
// ---------------------------------------------------------------------------

export interface GlassSegmentedItem<T extends string = string> {
  label: ReactNode;
  value: T;
}

export interface GlassSegmentedControlProps<T extends string = string> {
  items: readonly GlassSegmentedItem<T>[];
  value: T;
  onValueChange?: (value: T) => void;
  "aria-label"?: string;
}

export function GlassSegmentedControl<T extends string>({
  items,
  value,
  onValueChange,
  "aria-label": ariaLabel,
}: GlassSegmentedControlProps<T>) {
  return (
    <KitGlassTabs<T>
      options={items.map((i) => ({ label: i.label, value: i.value }))}
      value={value}
      onValueChange={(v) => onValueChange?.(v)}
      aria-label={ariaLabel || "选项"}
      size="sm"
    />
  );
}

// ---------------------------------------------------------------------------
// ButtonGroup（工具栏：一个玻璃体里放 2–5 个相关动作）
// ---------------------------------------------------------------------------

/**
 * 直接透传官方组件：组内必须用 GlassButtonGroupItem，绝不能嵌 GlassButton
 * （官方文档 "Do not put a Button inside: a lens within a lens bends nothing"）。
 * aria-label 由调用方给（UI SDK 的 toolbar 语义要求可访问名称）。
 */
export const GlassButtonGroup = KitGlassButtonGroup;
export const GlassButtonGroupItem = KitGlassButtonGroupItem;

// 2026-12-17 补：用户要求下拉/徽标/搜索框也用官方组件。
// 这三个是「选一个值」「标识新版本」「输入一个词」的正确动词，由接入层统一透传，
// 业务文件不直接 import @/ 别名（离线回归用 Node 加载器解析不了别名）。
export const GlassBadge = KitGlassBadge;
export const GlassSelect = KitGlassSelect;
export const GlassInput = KitGlassInput;
// 2026-12-20：任务运行按钮（「运行选中」与行内 ▶）改用官方 Action Button：
// 箭头是独立水滴，按下融进按钮体、运行中转圈、成功打勾，resetAfter 后恢复。
export const GlassActionButton = KitGlassActionButton;

// 2026-12-18 补：下拉菜单按「长列表 → Select / 短列表 → DropdownMenu」分流
// （用户指定）。官方 DropdownMenu 的 UI/动效/键盘行为原样透传，业务只用接入层。
export {
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
} from "@/components/liquid-glass/glass-dropdown-menu";

// ---------------------------------------------------------------------------
// GlassCard（官方「小卡片」专用入口 —— 与布局盒严格区分）
// ---------------------------------------------------------------------------

/**
 * 2026-12-17 二次修正：上一轮为消除滚动条，把 Surface/MaterialView **全部**退回普通
 * div，连 132px 的统计小卡一起退了 —— 过度修正。官方 layout.md 说的是
 * 「GlassCard 是小卡片，绝不当布局盒」，并不是「不许用 GlassCard」。
 * 所以这里留一个专用入口给 `.card-inner` 这类小卡（Hold 动词），
 * `.sidenav` / `.app-material-card` 等布局盒仍走下面的普通面板。
 *
 * 圆角由 className 里的 rounded-[14px] 给：kit 检测到自定义 rounded-* 会让出默认值。
 * 只透传官方 props，不改写 shader / 光学常量。
 */
export interface GlassCardProps extends HTMLAttributes<HTMLDivElement> {
  ref?: Ref<HTMLDivElement>;
  radius?: number;
  tint?: number;
  blur?: number;
  live?: boolean;
  children?: ReactNode;
}

export function GlassCard({ radius = 14, tint, blur, live, className, style, children, ...rest }: GlassCardProps) {
  return (
    <KitGlassCard
      {...rest}
      tint={tint}
      blur={blur}
      live={live}
      className={joinClass("glass-card-host", className)}
      style={radius != null ? { borderRadius: radius, ...style } : style}
    >
      {children}
    </KitGlassCard>
  );
}

// ---------------------------------------------------------------------------
// Surface / MaterialView（布局盒 —— 官方规定必须是普通面板，不是玻璃）
// ---------------------------------------------------------------------------

/**
 * 2026-12-17 修正：官方 layout 文档明确写「GlassCard 是小卡片，绝不当布局盒；
 * 侧栏、检查器、时间轴要用普通元素」。上一版把这两个名字映射成 KitGlassCard，
 * 结果 224×900 的侧栏和整页内容卡都注入了 WebGL canvas，canvas 比宿主大 8–10px，
 * 在 `overflow-y:auto` 的容器上同时撑出横竖滚动条；kit 的
 * `[data-glass-host][data-glass-ready]` 还会用 !important 抹掉项目面板的背景/边框/阴影。
 * 现在退回普通 div：玻璃只留给按钮 / 开关 / 滑块 / Tabs / ButtonGroup 这些控件。
 * 保留 lg-surface / lg-material-view 类名，光晕 hook 靠它们定位。
 */

export interface GlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  /** React 19 起 ref 就是普通 prop；账户页目标卡片靠它量宽度 */
  ref?: Ref<HTMLDivElement>;
  radius?: number;
  material?: "clear" | "tinted" | "panel";
  refraction?: number;
  children?: ReactNode;
}

export function GlassSurface({
  radius,
  material,
  refraction,
  className,
  style,
  children,
  ...rest
}: GlassSurfaceProps) {
  // material / refraction 是旧库遗留 props，普通面板不再有玻璃强度概念，
  // 仍接收并忽略，避免 30+ 业务文件与 selfcheck 守卫的字面量一起返工。
  void material;
  void refraction;
  return (
    <div
      {...rest}
      className={joinClass("lg-surface", className)}
      style={radius != null ? { borderRadius: radius, ...style } : style}
    >
      {children}
    </div>
  );
}

export interface MaterialViewProps extends HTMLAttributes<HTMLDivElement> {
  thickness?: "thin" | "regular" | "thick";
  radius?: number;
  children?: ReactNode;
}

export function MaterialView({
  thickness = "thin",
  radius,
  className,
  style,
  children,
  ...rest
}: MaterialViewProps) {
  // data-thickness 让 compat CSS 的 .app-material-card[data-thickness=thin] 重新命中：
  // 「面板不透明度」滑块接在 --panel-opacity 上，靠它调节填充 alpha。
  return (
    <div
      {...rest}
      data-thickness={thickness}
      className={joinClass("lg-material-view", className)}
      style={radius != null ? { borderRadius: radius, ...style } : style}
    >
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider（新库从 CSS 与 backdrop 取色，不需要 Provider；保留名字以维持挂载结构）
// ---------------------------------------------------------------------------

export interface GlassProviderProps {
  transparency?: string;
  theme?: string;
  children?: ReactNode;
  style?: CSSProperties;
}

export function GlassProvider({ children, theme }: GlassProviderProps) {
  // data-lg-theme 由 LiquidGlassConfig 挂；这里再挂 data-glass-theme 便于未来按主题调 --glass-tint。
  return (
    <div data-glass-theme={theme} style={{ display: "contents" }}>
      {children}
    </div>
  );
}
