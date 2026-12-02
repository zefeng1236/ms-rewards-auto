"use strict";

/**
 * 应用更新下载状态（主进程唯一真源）。
 * 弹窗关闭不会停止下载；重开/重试通过 app:getUpdateDownloadState 接管同一会话。
 * 纯 reducer 便于离线验证 start → progress → finish(success/error/cancel) 全链路。
 */
function createUpdateDownloadState() {
  return { active: false, progress: null, result: null, error: null };
}

function reduceUpdateDownloadState(state, event) {
  const prev = state || createUpdateDownloadState();
  switch (event && event.type) {
    case "start":
      return { active: true, progress: null, result: null, error: null };
    case "progress":
      return prev.active ? { ...prev, progress: event.progress || null } : prev;
    case "finish": {
      const result = event.result || { ok: false, error: "下载失败" };
      return {
        active: false,
        progress: prev.progress,
        result,
        error: result.ok ? null : result.canceled ? null : (result.error || "下载失败"),
      };
    }
    default:
      return prev;
  }
}

module.exports = { createUpdateDownloadState, reduceUpdateDownloadState };
