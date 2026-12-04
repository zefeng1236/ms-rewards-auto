const fs = require("fs");
const sp = require("./storage-path");
const logger = require("./logger");

/**
 * 启动与托盘设置（launch.json）
 *
 * 跟外观（appearance.json）、账户业务配置分开存：这是「这台机器上这个用户
 * 的启动偏好」，跟具体账户无关。文件落在 storage 根目录（打包后即在
 * userData/storage 下，见 storage-path.js）。
 *
 * 字段：
 *   autoLaunch     是否注册到系统登录项（开机自启动）
 *   launchToTray   开机自启后是否驻留托盘（不弹主窗口，后台静默运行）
 *   launchDelay    开机自启延迟（秒），仅 autoLaunch 生效，用于错峰启动
 *   closeAction    点击 × 关闭主窗口的行为：ask=每次询问 / tray=退出到托盘 / exit=完全退出。
 *                  同时向后兼容写出 minimizeToTray（tray/ask=true，exit=false），
 *                  老版本读到该字段也不会错乱
 *   preventSleep   是否阻止计算机休眠（powerSaveBlocker / prevent-app-suspension）
 *   preventSleepOnlyOnAc  「仅在插电时生效」：有电池的设备上，用电池时不阻止休眠
 *
 * ⚠️ 新增字段一律用 `=== true` 规范化：老 launch.json 缺字段时默认关闭，
 * 不能因为 deepMerge 补默认值把用户「关闭」的意图复活。
 */

const FILE = sp.resolve("launch.json");

const DEFAULTS = {
  autoLaunch: false,
  launchToTray: false,
  launchDelay: 10,
  closeAction: "ask",
  preventSleep: false,
  preventSleepOnlyOnAc: false,
};

const CLOSE_ACTIONS = ["ask", "tray", "exit"];

function clampDelay(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULTS.launchDelay;
  return Math.min(600, Math.max(0, Math.round(n)));
}

function normCloseAction(v) {
  const s = String(v == null ? "" : v);
  return CLOSE_ACTIONS.indexOf(s) >= 0 ? s : DEFAULTS.closeAction;
}

/** 老配置迁移：旧版只有 minimizeToTray 开关（默认 true），显式关闭过则视为「完全退出」 */
function migrateCloseAction(raw) {
  if (raw.closeAction !== undefined) return normCloseAction(raw.closeAction);
  return raw.minimizeToTray === false ? "exit" : DEFAULTS.closeAction;
}

/** 读取并规范化。文件损坏时退回默认值，不抛错 */
function get() {
  let raw = {};
  try {
    if (fs.existsSync(FILE)) raw = JSON.parse(fs.readFileSync(FILE, "utf8")) || {};
  } catch {
    raw = {};
  }
  const closeAction = migrateCloseAction(raw);
  return {
    autoLaunch: raw.autoLaunch === true,
    launchToTray: raw.launchToTray === true,
    launchDelay: clampDelay(raw.launchDelay === undefined ? DEFAULTS.launchDelay : raw.launchDelay),
    closeAction,
    // 向后兼容字段：只由 closeAction 推导，不接受直接写入
    minimizeToTray: closeAction !== "exit",
    preventSleep: raw.preventSleep === true,
    preventSleepOnlyOnAc: raw.preventSleepOnlyOnAc === true,
  };
}

/** 增量保存，返回规范化后的完整值 */
function set(patch) {
  const cur = get();
  const merged = { ...cur, ...(patch || {}) };
  const out = {
    autoLaunch: merged.autoLaunch === true,
    launchToTray: merged.launchToTray === true,
    launchDelay: clampDelay(merged.launchDelay),
    closeAction: normCloseAction(merged.closeAction),
    minimizeToTray: normCloseAction(merged.closeAction) !== "exit",
    preventSleep: merged.preventSleep === true,
    preventSleepOnlyOnAc: merged.preventSleepOnlyOnAc === true,
  };
  try {
    fs.writeFileSync(FILE, JSON.stringify(out, null, 2), "utf8");
  } catch (e) {
    logger.warn(`保存启动设置失败: ${e.message}`);
  }
  return out;
}

/**
 * 把设置同步到系统登录项（开机自启）。
 *
 * - autoLaunch 关：移除登录项。
 * - autoLaunch 开：注册登录项；launchToTray 时一并请求「以隐藏方式启动」。
 *   Windows 上 openAsHidden 不生效，改用 --hidden 启动参数，由主进程识别后驻留托盘。
 *
 * 仅在打包后写入 path/args，避免开发模式下注册出无法正确加载项目的登录项。
 */
function syncLoginItems(app, cfg) {
  try {
    if (!cfg.autoLaunch) {
      app.setLoginItemSettings({ openAtLogin: false });
      return;
    }
    const settings = { openAtLogin: true, openAsHidden: cfg.launchToTray };
    if (app.isPackaged) {
      settings.path = process.execPath;
      settings.args = cfg.launchToTray ? ["--hidden"] : [];
    }
    app.setLoginItemSettings(settings);
  } catch (e) {
    logger.warn(`设置开机自启失败: ${e.message}`);
  }
}

module.exports = { get, set, syncLoginItems, DEFAULTS, FILE };
