"use strict";

const path = require("path");
const { execFile } = require("child_process");

/**
 * 「阻止计算机休眠」的判定与执行（2026-12-03）。
 *
 * 拆成三层，方便离线回归：
 *   shouldBlockSleep           纯判定（无 Electron 依赖）
 *   detectHasBattery           Windows 上查 Win32_Battery，判断是不是有电池的设备
 *   createPowerSaveController 实际启停 powerSaveBlocker，并跟随 AC/电池事件重算
 *
 * ⚠️「有没有电池」只影响 UI 要不要显示「仅在插电时生效」这个选项，
 * 不影响功能正确性：台式机 isOnBatteryPower() 恒 false，勾了「仅插电」也等价于一直生效。
 * 检测失败一律返回 false（不显示该选项），绝不能因为探测失败就把机器误判成笔记本。
 */

/**
 * 是否应当阻止休眠。
 * - 主开关没开 → 不阻止
 * - 勾了「仅在插电时生效」且当前正用电池 → 不阻止
 * @param {{preventSleep?:boolean, preventSleepOnlyOnAc?:boolean, onBatteryPower?:boolean}} s
 */
function shouldBlockSleep({ preventSleep, preventSleepOnlyOnAc, onBatteryPower } = {}) {
  if (preventSleep !== true) return false;
  if (preventSleepOnlyOnAc === true && onBatteryPower === true) return false;
  return true;
}

/** 查询是否存在电池（Win32_Battery）。CIM 不可用的老系统回退 WMI。 */
const HAS_BATTERY_PS =
  "$n = 0; " +
  "try { $n = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction Stop).Count } " +
  "catch { try { $n = @(Get-WmiObject -Class Win32_Battery -ErrorAction Stop).Count } catch {} }; " +
  "if ($n -gt 0) { 'yes' } else { 'no' }";

/**
 * @returns {Promise<boolean>} 是否有电池；非 Windows / 探测超时 / 命令失败均为 false
 */
function detectHasBattery() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve(false);
    const exe = process.env.WINDIR
      ? path.join(process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    execFile(
      exe,
      ["-NoProfile", "-NonInteractive", "-Command", HAS_BATTERY_PS],
      { windowsHide: true, timeout: 6000, maxBuffer: 8192 },
      (err, stdout) => {
        if (err) return resolve(false);
        resolve(String(stdout || "").trim() === "yes");
      }
    );
  });
}

/**
 * 电源守卫控制器：按配置与当前供电状态启停唯一一个 powerSaveBlocker。
 * 重复 sync 不会重复 start；AC/电池切换时自动重算；dispose 清理监听与 blocker。
 *
 * @param {object} deps
 * @param {object} deps.powerSaveBlocker Electron 的 powerSaveBlocker（注入便于打桩）
 * @param {object} deps.powerMonitor Electron 的 powerMonitor
 * @param {object} deps.logger 日志器
 * @param {Function} deps.isOnBatteryPower 当前是否电池供电
 */
function createPowerSaveController({ powerSaveBlocker, powerMonitor, logger, isOnBatteryPower }) {
  let blockerId = null;
  let latest = { preventSleep: false, preventSleepOnlyOnAc: false };

  const readBattery = () => {
    try {
      return !!isOnBatteryPower();
    } catch {
      return false;
    }
  };

  function sync(cfg) {
    latest = {
      preventSleep: !!cfg && cfg.preventSleep === true,
      preventSleepOnlyOnAc: !!cfg && cfg.preventSleepOnlyOnAc === true,
    };
    const want = shouldBlockSleep({ ...latest, onBatteryPower: readBattery() });
    if (want && blockerId === null) {
      try {
        // prevent-app-suspension：只阻止系统睡眠，不阻止屏幕关闭（后者更打扰用户）
        blockerId = powerSaveBlocker.start("prevent-app-suspension");
        if (logger && typeof logger.info === "function") logger.info("已开启「阻止计算机休眠」");
      } catch (e) {
        blockerId = null;
        if (logger && typeof logger.warn === "function") logger.warn(`阻止休眠启动失败: ${e.message}`);
      }
    } else if (!want && blockerId !== null) {
      try {
        powerSaveBlocker.stop(blockerId);
      } catch {
        /* 已停止或 id 失效，忽略 */
      }
      blockerId = null;
      if (logger && typeof logger.info === "function") logger.info("已关闭「阻止计算机休眠」");
    }
    return want;
  }

  const onAc = () => sync(latest);
  const onBattery = () => sync(latest);
  if (powerMonitor && typeof powerMonitor.on === "function") {
    powerMonitor.on("on-ac", onAc);
    powerMonitor.on("on-battery", onBattery);
  }

  return {
    sync,
    isStarted: () => blockerId !== null,
    dispose() {
      if (blockerId !== null) {
        try {
          powerSaveBlocker.stop(blockerId);
        } catch {
          /* ignore */
        }
        blockerId = null;
      }
      if (powerMonitor && typeof powerMonitor.removeListener === "function") {
        powerMonitor.removeListener("on-ac", onAc);
        powerMonitor.removeListener("on-battery", onBattery);
      }
    },
  };
}

module.exports = { shouldBlockSleep, detectHasBattery, createPowerSaveController, HAS_BATTERY_PS };
