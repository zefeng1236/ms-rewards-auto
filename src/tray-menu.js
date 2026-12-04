"use strict";

/**
 * 系统托盘右键菜单模板（纯数据，不依赖 Electron）。
 *
 * 为什么单独抽出来：主进程 electron-main.js 直接 require 会拉起 Electron，
 * 没法在 Node 里跑单测；菜单又是「状态一变就要重建」的动态结构，
 * 放成纯函数后可以离线验证开始/停止互斥、状态行与回调绑定。
 *
 * ⚠️ 状态判据是 `taskRunning`（账户任务批次），不是 `running`：
 * 登录 / 同步 / 内核下载也会把 `running` 置 true，但那不算「任务在运行」，
 * 托盘不该因此禁用「开始任务」或显示「停止任务」。
 * 参见 electron-main.js:tryCommitFingerprintStaged 的同源注释。
 *
 * @param {object} state
 * @param {boolean} state.taskRunning 是否有账户任务批次正在执行
 * @param {object} state.actions
 * @param {Function} state.actions.showWindow 显示主窗口
 * @param {Function} state.actions.startTasks 开始全部已启用账号
 * @param {Function} state.actions.stopTasks 停止当前任务
 * @param {Function} state.actions.quit 真正退出（需置 forceQuit）
 * @returns {Array<object>} 可直接交给 Menu.buildFromTemplate 的模板
 */
function buildTrayMenuTemplate({ taskRunning, actions }) {
  const busy = !!taskRunning;
  return [
    { label: "显示主窗口", click: actions.showWindow },
    { type: "separator" },
    // 只读状态行：不看菜单也知道当前有没有在跑
    { label: busy ? "● 正在运行任务" : "○ 空闲", enabled: false },
    // 开始 / 停止互斥：避免用户在空闲时点停止、或在运行时重复点开始
    { label: "开始任务", enabled: !busy, click: actions.startTasks },
    { label: "停止任务", enabled: busy, click: actions.stopTasks },
    { type: "separator" },
    { label: "退出", click: actions.quit },
  ];
}

/** 托盘悬停提示：点「开始任务」后不弹窗，靠 tooltip 给一个轻量反馈 */
function trayToolTip(taskRunning) {
  return taskRunning ? "MS Rewards 自动任务 · 正在运行" : "MS Rewards 自动任务";
}

module.exports = { buildTrayMenuTemplate, trayToolTip };
