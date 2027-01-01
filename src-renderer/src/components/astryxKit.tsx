/**
 * Astryx 补位层（2026-12-17 用户定）：
 * **液态玻璃组件库原生没有的组件与元素，统一用 Astryx**，不再自己写一套 CSS 轮子。
 *
 * 分工边界：
 *   - bilalgursen/liquid-glass：玻璃控件（Button / Tabs / ButtonGroup / Switch / Slider）
 *   - Astryx：非玻璃的通用控件（ProgressBar / Spinner / …）
 *   - liquidGlassCompat.tsx：项目专属内容层（Table / Modal / Tag / toast / Select…），
 *     这些有已实证的语义约束，暂不动（见该文件头部逐条理由）。
 *
 * 版本与 SETUP 见 src/main.tsx 的样式导入；组件 API 用 `npx astryx component <Name>` 查，
 * 不要凭记忆猜 props（Astryx 用 label / isXxx / hasXxx，与本项目旧约定不同）。
 */
import { TimeInput } from "@astryxdesign/core/TimeInput";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { createISOTimeString } from "@astryxdesign/core/utils";
import type { CSSProperties } from "react";
import { GlassLayer } from "./liquid-glass";
import { useOpaquePreset } from "./presetContext";

export { ProgressBar as AstryxProgressBar } from "@astryxdesign/core/ProgressBar";
export { Spinner as AstryxSpinner } from "@astryxdesign/core/Spinner";

/**
 * 复选框（2026-12-19）：用户截图「记住我的选择」还是自绘方块 + ✓ 字符，
 * 要求统一用 Astryx `CheckboxInput`。液态玻璃库没有 Checkbox，按分工归 Astryx。
 *
 * 封装点：
 *   - `value` 支持 `'indeterminate'`（账号表头全选半选态），外层用 boolean 表达更直观；
 *   - `onChange` 直接回传 boolean（官方签名是 (checked, event)）；
 *   - 尺寸默认 `sm`（20px 方块 / 28px 行高），贴合本项目 13px 密集界面。
 */
export function AstryxCheckbox({
  label,
  checked,
  indeterminate,
  onChange,
  isLabelHidden,
  disabled,
  size = "sm",
  className,
  style,
}: {
  label: string;
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  isLabelHidden?: boolean;
  disabled?: boolean;
  size?: "sm" | "md";
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <CheckboxInput
      label={label}
      isLabelHidden={isLabelHidden}
      value={indeterminate ? "indeterminate" : checked}
      onChange={(next) => onChange(next)}
      isDisabled={disabled}
      size={size}
      className={className}
      style={style}
    />
  );
}

/**
 * 时间选择器（2026-12-17；2026-12-18 加弹出选择）：按「液态玻璃库没有的组件用 Astryx」
 * 的分工，用 Astryx `TimeInput` 替掉原生 `<input type=time>`。
 *
 * 配置文件存的是 "HH:mm" 字符串，正好是 Astryx 的 ISOTimeString 值域，
 * 因此只在边界做 `createISOTimeString` 校验/回收，无需 Date 对象往返。
 * `presentation="bottom-sheet"`：官方的时间轮弹出选择（点击输入框 / 时钟图标即弹出），
 * 不再让用户只能盲敲两段数字（用户 2026-12-18 要求「要有弹出的选择」）。
 */
export function AstryxTimeInput({
  value,
  onChange,
  label,
  isLabelHidden,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  isLabelHidden?: boolean;
}) {
  const isOpaque = useOpaquePreset();
  if (isOpaque) {
    return (
      <TimeInput
        label={label}
        isLabelHidden={isLabelHidden}
        hourFormat="24h"
        presentation="bottom-sheet"
        size="sm"
        value={createISOTimeString(value) ?? undefined}
        onChange={(v) => onChange(v ?? "")}
        containerClassName="astryx-time-field astryx-time-opaque"
      />
    );
  }
  return (
    // 2026-12-19：Astryx 的 .astryx-time-input 自带实色深底 + 描边（用户截图那条黑条），
    // 不是液态玻璃。用官方 GlassLayer 包一层宿主外壳，再把内层底色/描边抹掉（见 global.css
    // 的 .astryx-time-glass），让玻璃层画布透出来。tint 与 compat 的 GlassInput 同档（0.42）。
    <div className="astryx-time-glass" data-glass-host="">
      <GlassLayer material="clear" tint={0.42} blur={3} swell={false} />
      <TimeInput
        label={label}
        isLabelHidden={isLabelHidden}
        hourFormat="24h"
        presentation="bottom-sheet"
        size="sm"
        value={createISOTimeString(value) ?? undefined}
        onChange={(v) => onChange(v ?? "")}
        containerClassName="astryx-time-field"
      />
    </div>
  );
}
