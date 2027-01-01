import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
  GlassSelect,
  GlassSwitch,
} from "./glassKit";
import { DropdownMenu as AstryxDropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { AstryxTimeInput } from "./astryxKit";
import { Input, InputNumber, SelectOption } from "./liquidGlassCompat";
import { extractTextLabel, useOpaquePreset } from "./presetContext";

function joinChoiceClass(...values: Array<string | false | undefined>): string {
  return values.filter(Boolean).join(" ");
}

/** 下拉选单分流阈值（用户 2026-12-18 定）：长列表 → GlassSelect，短列表 → GlassDropdownMenu */
export const GLASS_SELECT_MIN_OPTIONS = 5;

function ChevronDown() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/**
 * 短列表下拉（官方 GlassDropdownMenu 包装成表单字段）。
 * 触发区是官方玻璃按钮（圆角胶囊），菜单项是官方玻璃菜单；选中态右侧打勾。
 * compact 用于表格行 / 日志栏等紧凑位置（36px 高、不显示上方标签）。
 */
export function GlassChoiceMenu({
  label,
  value,
  options,
  onChange,
  disabled,
  compact,
  hideLabel,
  placeholder = "请选择",
}: {
  label: string;
  value?: string;
  options: SelectOption[];
  onChange: (v: string) => void;
  disabled?: boolean;
  compact?: boolean;
  hideLabel?: boolean;
  placeholder?: string;
}) {
  const isOpaque = useOpaquePreset();
  const current = options.find((o) => o.value === value);
  if (isOpaque) {
    return (
      <div className={compact ? "glass-choice-inline" : "glass-choice-field"}>
        {!hideLabel && <span className="field-label">{label}</span>}
        <AstryxDropdownMenu
          button={{
            label: current ? extractTextLabel(current.label, current.value) : placeholder,
            variant: "secondary",
            size: "sm",
            isDisabled: disabled,
            "aria-label": label,
            className: joinChoiceClass("astryx-opaque-choice-trigger", compact && "is-compact"),
          }}
          placement="below"
          alignment="start"
          items={options.map((opt) => ({
            id: opt.value,
            label: opt.label,
            isDisabled: opt.disabled,
            endContent:
              opt.value === value ? (
                <span className="glass-choice-check" aria-hidden="true">
                  ✓
                </span>
              ) : undefined,
            onClick: () => onChange(opt.value),
          }))}
        />
      </div>
    );
  }
  return (
    <div className={compact ? "glass-choice-inline" : "glass-choice-field"}>
      {!hideLabel && <span className="field-label">{label}</span>}
      <GlassDropdownMenu>
        <GlassDropdownMenuTrigger
          className={"glass-choice-trigger" + (compact ? " is-compact" : "")}
          aria-label={label}
          disabled={disabled}
        >
          <span className="glass-choice-value">{current ? current.label : placeholder}</span>
          <ChevronDown />
        </GlassDropdownMenuTrigger>
        <GlassDropdownMenuContent align="start" className="glass-choice-content">
          {options.map((opt) => (
            <GlassDropdownMenuItem
              key={opt.value}
              disabled={opt.disabled}
              onSelect={() => onChange(opt.value)}
            >
              <span className="glass-choice-item-label">{opt.label}</span>
              {opt.value === value && (
                <span className="glass-choice-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </GlassDropdownMenuItem>
          ))}
        </GlassDropdownMenuContent>
      </GlassDropdownMenu>
    </div>
  );
}

/** 带说明文字的开关行 */
export function SwitchField({
  label,
  hint,
  checked,
  onChange,
  disabled,
  badge,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  /** 标签右侧的小徽标（如「测试中 · 延迟上线」）。用于标记尚未开放的功能。 */
  badge?: string;
}) {
  return (
    <div className="field-row">
      <div style={{ minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{label}</span>
          {badge && (
            <span
              className="hint"
              style={{
                fontSize: 11,
                lineHeight: "16px",
                padding: "0 7px",
                borderRadius: 8,
                color: "var(--warn, #d97706)",
                background: "rgba(217, 119, 6, 0.12)",
                border: "1px solid rgba(217, 119, 6, 0.35)",
                whiteSpace: "nowrap",
              }}
            >
              {badge}
            </span>
          )}
        </div>
        {hint && <div className="hint">{hint}</div>}
      </div>
      <GlassSwitch aria-label="开关" checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </div>
  );
}

/** 数字输入 */
export function NumberField({
  label,
  hint,
  value,
  min,
  max,
  step,
  onChange,
  suffix,
  suffixHint,
}: {
  label: string;
  hint?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
  /**
   * 输入框内的单位（如「分」）。只显示一个裸数字时用户看不出单位 ——
   * 2026-11-04 用户原话「你不能就叫 300 啊，谁能看懂」。
   */
  suffix?: string;
  /**
   * 值有特殊含义时追加的说明（如阈值为 0 表示「关闭」）。
   * 与 hint 分开：hint 是固定说明，这句随当前值变化。
   */
  suffixHint?: string;
}) {
  return (
    <div className="field-block">
      <span className="field-label">{label}</span>
      <InputNumber
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(v) => onChange(v == null ? 0 : Number(v))}
        size="sm"
        suffix={suffix}
      />
      {hint && <div className="hint">{hint}</div>}
      {suffixHint && (
        <div className="hint" style={{ color: "var(--warn, #d97706)" }}>
          {suffixHint}
        </div>
      )}
    </div>
  );
}

/**
 * 下拉选择（2026-12-18 全面玻璃化，用户定）：
 *   选项 ≥5 项（长列表）→ 官方 GlassSelect（带滚动列表的 combobox）
 *   选项 ≤4 项（短列表）→ 官方 GlassDropdownMenu（选项少时菜单更轻）
 * 旧 `glass` 开关已不需要：分流由选项数自动决定，调用方不用逐处标记。
 */
export function SelectField({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: SelectOption[];
  onChange: (v: string) => void;
}) {
  const longList = options.length >= GLASS_SELECT_MIN_OPTIONS;
  return (
    <div className="field-block">
      {longList ? (
        <GlassSelect
          label={label}
          value={value}
          options={options}
          onValueChange={(v) => onChange(v ?? "")}
          className="glass-select-field"
        />
      ) : (
        <GlassChoiceMenu label={label} value={value} options={options} onChange={onChange} />
      )}
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

/** 文本输入 */
export function TextField({
  label,
  hint,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="field-block">
      <span className="field-label">{label}</span>
      <Input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        size="sm"
      />
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

/**
 * 时间输入（HH:mm）。
 * 旧库 TimePicker 走 Date 对象往返且已弃用；2026-12-17 起按「kit 缺件用 Astryx」
 * 的分工改走 Astryx TimeInput，值域仍是配置里的 "HH:mm" 字符串（ISOTimeString）。
 */
export function TimeField({
  label,
  hint,
  value,
  onChange,
}: {
  label?: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="field-block">
      {label && <span className="field-label">{label}</span>}
      <AstryxTimeInput
        value={value}
        onChange={onChange}
        label={label || "时间"}
        isLabelHidden={!!label}
      />
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

/** 分节标题（action = 标题行最右侧的操作区，如「编辑」按钮） */
export function Section({
  title,
  desc,
  action,
  children,
}: {
  title: string;
  desc?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="sec">
      <div className="sec-head">
        <div className="sec-title">{title}</div>
        {action}
      </div>
      {desc && <div className="hint" style={{ marginBottom: 8 }}>{desc}</div>}
      {children}
    </section>
  );
}
