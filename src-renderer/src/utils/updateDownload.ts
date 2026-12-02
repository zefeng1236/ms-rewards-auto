import type { UpdateDownloadState } from "../types";

/** 更新弹窗阶段（与 UpdateDialog.tsx 的 Phase 保持一致） */
export type UpdateDialogPhase = "checking" | "result" | "downloading" | "downloaded" | "dl-error";

/**
 * 主进程下载快照 → 弹窗阶段。
 * 返回 null 表示没有可恢复的下载会话，按正常「检查更新」流程走。
 * 关键：active 必须优先于 result/error，避免重开时把仍在下载的会话显示成失败。
 */
export function phaseFromUpdateDownloadState(st: UpdateDownloadState | null | undefined): UpdateDialogPhase | null {
  if (!st) return null;
  if (st.active) return "downloading";
  if (st.result && st.result.ok) return "downloaded";
  if (st.error) return "dl-error";
  return null;
}
