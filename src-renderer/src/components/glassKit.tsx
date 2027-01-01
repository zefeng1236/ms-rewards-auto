/**
 * 液态玻璃接入层（2026-12-15 起；2026-12-31 增加 opaque → Astryx 双模分流）。
 *
 * - `normal`（液态玻璃）预设：全部玻璃控件由 bilalgursen/liquid-glass 渲染
 *   （`components/liquid-glass/` 原样安装，禁止编辑）。
 * - `opaque`（不透明）预设：全部控件改为渲染 `@astryxdesign/core` 实心组件，
 *   DOM 中不挂载任何 `[data-glass-host]` 或 WebGL2 `<canvas>`。
 *
 * 业务代码沿用现有组件名与 props（variant / controlSize / onCheckedChange 等），
 * 避免 30+ 个业务文件返工。
 *
 * 兼容类名（lg-surface / lg-material-view / lg-switch-track）在玻璃模式下仍要带：
 * useLiquidGlassHalo.ts 的 HALO_SELECTOR 与 global.css 的开关色覆写靠它们定位。
 */
import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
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
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { ButtonGroup as AstryxButtonGroup } from "@astryxdesign/core/ButtonGroup";
import { Switch as AstryxSwitch } from "@astryxdesign/core/Switch";
import { Slider as AstryxSlider } from "@astryxdesign/core/Slider";
import {
  SegmentedControl as AstryxSegmentedControl,
  SegmentedControlItem as AstryxSegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl";
import { Selector as AstryxSelector } from "@astryxdesign/core/Selector";
import { TextInput as AstryxTextInput } from "@astryxdesign/core/TextInput";
import { Badge as AstryxBadge } from "@astryxdesign/core/Badge";
import { Card as AstryxCard } from "@astryxdesign/core/Card";
import { extractTextLabel, useOpaquePreset } from "./presetContext";

function joinClass(...values: Array<string | undefined | false>): string {
  return values.filter(Boolean).join(" ");
}

/** 仅透传 aria-* / data-* 属性，避免将 title/spellCheck/defaultValue 等 BaseProps 禁止项传给 Astryx */
function pickAriaAndData(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (key.startsWith("aria-") || key.startsWith("data-")) {
      out[key] = obj[key];
    }
  }
  return out;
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

const ASTRYX_BUTTON_VARIANTS: Record<
  LegacyButtonVariant,
  "primary" | "secondary" | "ghost" | "destructive"
> = {
  plain: "ghost",
  glass: "secondary",
  glassProminent: "primary",
  destructive: "ghost",
  destructiveProminent: "destructive",
  panel: "secondary",
};

const ASTRYX_BUTTON_SIZES: Record<string, "sm" | "md" | "lg"> = {
  small: "sm",
  sm: "sm",
  medium: "md",
  md: "md",
  large: "lg",
  lg: "lg",
  xl: "lg",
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
  reveal: _reveal,
  ...rest
}: GlassButtonProps) {
  void _reveal;
  const isOpaque = useOpaquePreset();
  const pending = loading === true || busy === true;

  if (isOpaque) {
    const label = extractTextLabel(children, rest["aria-label"] || rest.title || "操作");
    const resolvedSize = ASTRYX_BUTTON_SIZES[String(size || controlSize || "small")] || "sm";
    const ariaData = pickAriaAndData(rest as Record<string, unknown>);
    return (
      <AstryxButton
        {...ariaData}
        id={rest.id}
        name={rest.name}
        value={rest.value}
        form={rest.form}
        tabIndex={rest.tabIndex}
        type={rest.type || "button"}
        variant={ASTRYX_BUTTON_VARIANTS[variant] || "secondary"}
        size={resolvedSize}
        label={label}
        tooltip={rest.title}
        isLoading={pending}
        isDisabled={disabled}
        icon={iconPosition === "end" ? undefined : icon}
        endContent={iconPosition === "end" ? icon : undefined}
        onClick={onClick as React.MouseEventHandler<HTMLButtonElement> | undefined}
        onMouseEnter={rest.onMouseEnter as React.MouseEventHandler<HTMLButtonElement> | undefined}
        onMouseLeave={rest.onMouseLeave as React.MouseEventHandler<HTMLButtonElement> | undefined}
        onFocus={rest.onFocus as React.FocusEventHandler<HTMLButtonElement> | undefined}
        onBlur={rest.onBlur as React.FocusEventHandler<HTMLButtonElement> | undefined}
        className={joinClass(
          "astryx-opaque-btn",
          variant === "destructive" && "astryx-btn-destructive-ghost",
          className
        )}
        style={radius != null ? { borderRadius: radius, ...style } : style}
      >
        {children}
      </AstryxButton>
    );
  }

  const look = BUTTON_VARIANTS[variant] || BUTTON_VARIANTS.glass;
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
// ActionButton（运行选中 / 行内运行）
// ---------------------------------------------------------------------------

export type GlassActionButtonProps = ComponentProps<typeof KitGlassActionButton>;

function AstryxActionButton({
  children,
  onAction,
  onActionError,
  pendingLabel,
  successLabel,
  errorLabel,
  resetAfter = 0,
  resetKey,
  icon,
  size = "sm",
  disabled,
  className,
  title,
  id,
  name,
  value,
  form,
  type = "button",
  ...rest
}: GlassActionButtonProps) {
  const [phase, setPhase] = useState<"idle" | "pending" | "success" | "error">("idle");
  const timerRef = useRef<number | null>(null);
  const seqRef = useRef(0);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    seqRef.current += 1;
    clearTimer();
    setPhase("idle");
  }, [resetKey]);

  useEffect(() => () => {
    seqRef.current += 1;
    clearTimer();
  }, []);

  const handleClick = () => {
    if (disabled || phase === "pending") return;
    clearTimer();
    const mySeq = ++seqRef.current;
    setPhase("pending");
    let result: unknown;
    try {
      result = onAction();
    } catch (err) {
      if (seqRef.current === mySeq) setPhase("error");
      onActionError?.(err);
      return;
    }
    const settleSuccess = () => {
      if (seqRef.current !== mySeq) return;
      setPhase("success");
      if (resetAfter > 0) {
        timerRef.current = window.setTimeout(() => {
          if (seqRef.current === mySeq) setPhase("idle");
        }, resetAfter);
      }
    };
    const settleError = (err: unknown) => {
      if (seqRef.current !== mySeq) return;
      setPhase("error");
      onActionError?.(err);
    };
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      Promise.resolve(result).then(settleSuccess, settleError);
    } else {
      settleSuccess();
    }
  };

  const currentContent =
    phase === "pending"
      ? (pendingLabel ?? children)
      : phase === "success"
        ? (successLabel ?? children)
        : phase === "error"
          ? (errorLabel ?? children)
          : children;
  const accessibleLabel = extractTextLabel(children, extractTextLabel(currentContent, title || "运行"));
  const ariaData = pickAriaAndData(rest as Record<string, unknown>);

  return (
    <AstryxButton
      {...ariaData}
      id={id}
      name={name}
      value={value}
      form={form}
      type={type}
      variant={phase === "error" ? "destructive" : "primary"}
      size={size}
      isLoading={phase === "pending"}
      isDisabled={disabled}
      tooltip={title}
      label={accessibleLabel}
      icon={phase === "pending" ? undefined : phase === "success" ? <span aria-hidden="true">✓</span> : icon}
      onClick={handleClick}
      className={joinClass(
        "astryx-opaque-btn",
        "astryx-opaque-action-btn",
        phase === "success" && "is-success",
        phase === "error" && "is-error",
        className
      )}
    >
      {currentContent}
    </AstryxButton>
  );
}

export function GlassActionButton(props: GlassActionButtonProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) return <AstryxActionButton {...props} />;
  return <KitGlassActionButton {...props} />;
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
  const isOpaque = useOpaquePreset();
  const wrapRef = useRef<HTMLSpanElement>(null);
  // 上游 KitSwitch 未透传 aria-label prop 到内部 button，而传 label="" 时会隐藏文本；
  // 通过 DOM 同步给真正的 switch 按钮补齐可访问名称，不修改上游原样文件。
  useEffect(() => {
    if (isOpaque) return;
    const btn = wrapRef.current?.querySelector('button[role="switch"], button');
    if (!btn) return;
    if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
    else btn.removeAttribute("aria-label");
  }, [ariaLabel, isOpaque]);

  if (isOpaque) {
    return (
      <AstryxSwitch
        label={ariaLabel || "开关"}
        isLabelHidden
        value={!!checked}
        onChange={(next) => onCheckedChange?.(next)}
        isDisabled={disabled}
        size="sm"
        className={joinClass("astryx-opaque-switch", className)}
      />
    );
  }

  return (
    <span ref={wrapRef} className={joinClass("lg-switch-track", className)}>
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
  disabled?: boolean;
  onValueChange?: (value: number) => void;
  onValueCommit?: (value: number) => void;
  formatValue?: (value: number) => string;
  "aria-label"?: string;
}

export function GlassSlider({
  value,
  min,
  max,
  step,
  disabled,
  onValueChange,
  onValueCommit,
  formatValue,
  "aria-label": ariaLabel,
}: GlassSliderProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    return (
      <span className="astryx-opaque-slider">
        <AstryxSlider
          label={ariaLabel || "滑块"}
          isLabelHidden
          value={value ?? min ?? 0}
          min={min}
          max={max}
          step={step}
          isDisabled={disabled}
          formatValue={formatValue}
          valueDisplay="none"
          onChange={(v: number) => onValueChange?.(v)}
          onChangeEnd={(v: number) => onValueCommit?.(v)}
        />
      </span>
    );
  }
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
// Segmented control → GlassTabs / Astryx SegmentedControl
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
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    return (
      <AstryxSegmentedControl
        value={value}
        onChange={(v) => onValueChange?.(v as T)}
        label={ariaLabel || "选项"}
        size="sm"
        className="astryx-opaque-segmented"
      >
        {items.map((i) => (
          <AstryxSegmentedControlItem
            key={i.value}
            value={i.value}
            label={extractTextLabel(i.label, i.value)}
          />
        ))}
      </AstryxSegmentedControl>
    );
  }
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
// ButtonGroup（工具栏：一个体里放 2–5 个相关动作）
// ---------------------------------------------------------------------------

export type GlassButtonGroupProps = ComponentProps<typeof KitGlassButtonGroup>;
export type GlassButtonGroupItemProps = ComponentProps<typeof KitGlassButtonGroupItem>;

export function GlassButtonGroup(props: GlassButtonGroupProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    const ariaData = pickAriaAndData(props as Record<string, unknown>);
    return (
      <AstryxButtonGroup
        {...ariaData}
        label={props["aria-label"] || "操作组"}
        orientation={props.orientation || "horizontal"}
        size={props.size || "sm"}
        isDisabled={props.disabled}
        className={joinClass("astryx-opaque-btn-group", props.className)}
      >
        {props.children}
      </AstryxButtonGroup>
    );
  }
  return <KitGlassButtonGroup {...props} />;
}

export function GlassButtonGroupItem(props: GlassButtonGroupItemProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    const isDanger = Boolean(props.className && /danger/i.test(props.className));
    const ariaData = pickAriaAndData(props as Record<string, unknown>);
    const isBusy = props["aria-busy"] === true || props["aria-busy"] === "true";
    return (
      <AstryxButton
        {...ariaData}
        id={props.id}
        name={props.name}
        value={props.value}
        form={props.form}
        type={props.type || "button"}
        variant={isDanger ? "destructive" : "secondary"}
        size="sm"
        isDisabled={props.disabled}
        isLoading={isBusy}
        tooltip={props.title}
        label={extractTextLabel(props.children, props["aria-label"] || props.title || "操作")}
        onClick={props.onClick as React.MouseEventHandler<HTMLButtonElement> | undefined}
        className={joinClass("astryx-opaque-btn", "astryx-opaque-btn-group-item", props.className)}
      >
        {props.children}
      </AstryxButton>
    );
  }
  return <KitGlassButtonGroupItem {...props} />;
}

// ---------------------------------------------------------------------------
// Badge / Select / Input
// ---------------------------------------------------------------------------

export type GlassBadgeProps = ComponentProps<typeof KitGlassBadge>;
export type GlassSelectProps = ComponentProps<typeof KitGlassSelect>;
export type GlassInputProps = ComponentProps<typeof KitGlassInput>;

export function GlassBadge(props: GlassBadgeProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    return (
      <span className={joinClass("astryx-opaque-badge-wrap", props.className)}>
        <AstryxBadge variant="info" label={props.children} />
      </span>
    );
  }
  return <KitGlassBadge {...props} />;
}

export function GlassSelect(props: GlassSelectProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    const isCompact = Boolean(props.className?.includes("glass-select-compact"));
    return (
      <div className={joinClass("astryx-opaque-select", props.className)}>
        {!isCompact && <span className="field-label">{props.label}</span>}
        <AstryxSelector
          label={extractTextLabel(props.label, "选择")}
          isLabelHidden
          options={props.options.map((o) => ({
            value: o.value,
            label: extractTextLabel(o.label, o.value),
            disabled: o.disabled,
          }))}
          value={props.value ?? props.defaultValue ?? undefined}
          onChange={(v) => props.onValueChange?.(v ?? null)}
          placeholder={props.placeholder}
          isDisabled={props.disabled}
          htmlName={props.name}
          size="sm"
          width="100%"
        />
      </div>
    );
  }
  return <KitGlassSelect {...props} />;
}

const ASTRYX_TEXT_TYPES = new Set(["text", "password", "email", "search", "tel", "url"]);

function AstryxOpaqueInput({
  size = "sm",
  start,
  end,
  clearable = true,
  clearLabel,
  shake: _shake,
  material: _material,
  tint: _tint,
  blur: _blur,
  optics: _optics,
  className,
  inputClassName: _inputClassName,
  value,
  defaultValue,
  onValueChange,
  onChange,
  onKeyDown,
  onBlur,
  onFocus,
  type,
  placeholder,
  disabled,
  readOnly,
  name,
  id,
  autoComplete,
  spellCheck,
  inputMode,
  step,
  required,
  ...rest
}: GlassInputProps) {
  void _shake;
  void _material;
  void _tint;
  void _blur;
  void _optics;
  void _inputClassName;

  const isControlled = value !== undefined;
  const [uncontrolled, setUncontrolled] = useState(
    defaultValue == null ? "" : String(defaultValue)
  );
  const currentValue = isControlled ? (value == null ? "" : String(value)) : uncontrolled;
  const rawType = typeof type === "string" ? type : "text";
  const safeType = (ASTRYX_TEXT_TYPES.has(rawType) ? rawType : "text") as
    | "text"
    | "password"
    | "email"
    | "search"
    | "tel"
    | "url";
  const resolvedInputMode =
    inputMode ??
    (rawType === "number"
      ? step === 1 || step === "1"
        ? "numeric"
        : "decimal"
      : undefined);
  const invalid = rest["aria-invalid"] === true || rest["aria-invalid"] === "true";
  const label = String(rest["aria-label"] || placeholder || "输入");

  const inputEl = (
    <AstryxTextInput
      id={id}
      htmlName={name}
      type={safeType}
      inputMode={resolvedInputMode}
      label={label}
      isLabelHidden
      value={currentValue}
      placeholder={placeholder}
      size={size}
      isDisabled={disabled}
      isReadOnly={readOnly}
      isRequired={required}
      hasClear={clearable !== false && !end}
      autoComplete={autoComplete}
      hasSpellCheck={typeof spellCheck === "boolean" ? spellCheck : spellCheck === "true" ? true : spellCheck === "false" ? false : undefined}
      status={invalid ? { type: "error" } : undefined}
      containerClassName={joinClass("astryx-opaque-input-field", !start && !end ? className : undefined)}
      onChange={(next, e) => {
        if (!isControlled) setUncontrolled(next);
        onValueChange?.(next, { reason: "input-change", event: e.nativeEvent } as never);
        onChange?.(e);
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onFocus={onFocus}
      aria-label={rest["aria-label"] || label}
      aria-describedby={rest["aria-describedby"]}
      aria-labelledby={rest["aria-labelledby"]}
      data-clear-label={clearLabel}
    />
  );

  if (start || end) {
    return (
      <span className={joinClass("astryx-opaque-input-wrap", className)}>
        {start && <span className="astryx-input-affix is-start">{start}</span>}
        <span className="astryx-opaque-input-inner">{inputEl}</span>
        {end && <span className="astryx-input-affix is-end">{end}</span>}
      </span>
    );
  }
  return inputEl;
}

export function GlassInput(props: GlassInputProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) return <AstryxOpaqueInput {...props} />;
  return <KitGlassInput {...props} />;
}

// 下拉菜单：玻璃模式由接入层透传，不透明模式在 fields.tsx 的 GlassChoiceMenu 分流至 Astryx DropdownMenu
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

export interface GlassCardProps extends HTMLAttributes<HTMLDivElement> {
  ref?: Ref<HTMLDivElement>;
  radius?: number;
  tint?: number;
  blur?: number;
  live?: boolean;
  children?: ReactNode;
}

export function GlassCard({
  ref,
  radius = 14,
  tint,
  blur,
  live,
  className,
  style,
  children,
  title,
  ...rest
}: GlassCardProps) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    const ariaData = pickAriaAndData(rest as Record<string, unknown>);
    return (
      <AstryxCard
        {...ariaData}
        ref={ref}
        id={rest.id}
        role={rest.role}
        variant="default"
        elevation="low"
        padding={0}
        aria-label={rest["aria-label"] || title}
        className={joinClass("astryx-opaque-card", className)}
        style={radius != null ? { borderRadius: radius, ...style } : style}
      >
        {children}
      </AstryxCard>
    );
  }
  return (
    <KitGlassCard
      {...rest}
      {...({ ref } as Record<string, unknown>)}
      title={title}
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
// Surface / MaterialView（布局盒 —— 普通面板，不是玻璃）
// ---------------------------------------------------------------------------

export interface GlassSurfaceProps extends HTMLAttributes<HTMLDivElement> {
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
// Provider
// ---------------------------------------------------------------------------

export interface GlassProviderProps {
  transparency?: string;
  theme?: string;
  children?: ReactNode;
  style?: CSSProperties;
}

export function GlassProvider({ children, theme }: GlassProviderProps) {
  return (
    <div data-glass-theme={theme} style={{ display: "contents" }}>
      {children}
    </div>
  );
}
