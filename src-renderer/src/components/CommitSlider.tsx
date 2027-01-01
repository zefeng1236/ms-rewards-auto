import { useRef } from "react";
import { GlassSlider } from "./glassKit";
import { useOpaquePreset } from "./presetContext";

/**
 * 在 GlassSlider（新库原生滑动条 / Astryx Slider）之上补一层「提交语义」。
 *
 * 液态玻璃模式只提供 `onValueChange`（拖动过程中持续触发），用外层容器的
 * pointerup / keyup 判定提交时机；不透明 Astryx 模式直接使用原生 `onChangeEnd`，
 * 避免重复提交 IPC。
 */
export function CommitSlider({
  value,
  min,
  max,
  step,
  disabled,
  ariaLabel,
  formatValue,
  onValueChange,
  onCommit,
}: {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  ariaLabel: string;
  formatValue?: (value: number) => string;
  /** 拖动过程中的实时值（用于草稿态跟手） */
  onValueChange?: (value: number) => void;
  /** 松手 / 键盘操作结束后的最终值（用于落盘） */
  onCommit?: (value: number) => void;
}) {
  const isOpaque = useOpaquePreset();
  const latest = useRef(value);

  return (
    <span
      className="commit-slider"
      onPointerUp={!isOpaque && !disabled ? () => onCommit?.(latest.current) : undefined}
      onKeyUp={!isOpaque && !disabled ? () => onCommit?.(latest.current) : undefined}
    >
      <GlassSlider
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={value}
        aria-label={ariaLabel}
        formatValue={formatValue}
        onValueChange={(next) => {
          latest.current = next;
          onValueChange?.(next);
        }}
        onValueCommit={isOpaque ? onCommit : undefined}
      />
    </span>
  );
}
