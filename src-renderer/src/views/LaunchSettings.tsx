import { useEffect, useState } from "react";
import { GlassButton } from "../components/glassKit";
import { AppCard, InputNumber, toast } from "../components/liquidGlassCompat";
import { api, IS_WEB } from "../api/ipc";
import { SwitchField } from "../components/fields";
import type { CloseAction, LaunchConfig } from "../types";

/** 点 × 关闭主窗口的三种行为，顺序即分段控件中的展示顺序 */
const CLOSE_OPTIONS: { key: CloseAction; label: string; desc: string }[] = [
  { key: "ask", label: "每次询问", desc: "每次点 × 都弹出选项卡，由你选择去托盘还是退出" },
  { key: "tray", label: "退出到托盘", desc: "窗口隐藏，任务和定时调度继续在后台运行；托盘「退出」才真正关闭" },
  { key: "exit", label: "完全退出", desc: "直接结束进程，所有任务与定时调度停止" },
];

export function LaunchSettings() {
  const [cfg, setCfg] = useState<LaunchConfig | null>(null);
  /** 是否检测到电池（笔记本）：只有笔记本才显示「仅在插电时生效」 */
  const [hasBattery, setHasBattery] = useState(false);

  useEffect(() => {
    api
      .getLaunch()
      .then(setCfg)
      .catch(() => setCfg(null));
    api
      .hasBattery()
      .then(setHasBattery)
      .catch(() => setHasBattery(false));
  }, []);

  const onChange = async (patch: Partial<LaunchConfig>) => {
    const next = await api.setLaunch(patch);
    setCfg(next);
    // 开机自启开关会改变系统登录项注册，给出可感知反馈
    if (patch.autoLaunch !== undefined) {
      toast.success(patch.autoLaunch ? "已开启开机自启动" : "已关闭开机自启动");
    }
    if (patch.preventSleep !== undefined) {
      toast.success(patch.preventSleep ? "已开启「阻止计算机休眠」" : "已关闭「阻止计算机休眠」");
    }
  };

  if (!cfg) return <div className="hint">加载中…</div>;

  return (
    <div className="block">
      <div className="block-head">
        <div>
          <div className="block-title">启动与托盘</div>
          <div className="block-sub">
            控制软件是否随系统开机自启、启动后是否驻留托盘、开机启动延迟，以及是否阻止计算机休眠
          </div>
        </div>
      </div>

      <AppCard padding={16}>
        <SwitchField
          label="开机自动启动"
          hint="把本软件注册到系统登录项，开机后自动运行"
          checked={cfg.autoLaunch}
          onChange={(v) => void onChange({ autoLaunch: v })}
        />

        <SwitchField
          label="开机后驻留到托盘"
          hint={
            cfg.autoLaunch
              ? "开机自启后不弹主窗口，仅在托盘区后台运行；点击托盘图标再唤出"
              : "需先开启上方「开机自动启动」，才会在开机时生效"
          }
          checked={cfg.launchToTray}
          disabled={!cfg.autoLaunch}
          onChange={(v) => void onChange({ launchToTray: v })}
        />

        <div className="field-row" style={{ marginTop: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div>开机启动延迟</div>
            <div className="hint">
              {cfg.autoLaunch
                ? "仅开机自启时生效；0 表示立即启动，错峰避免开机时抢占系统资源"
                : "仅开机自启时生效"}
            </div>
          </div>
          <div className="range-field is-compact">
            <InputNumber
              value={cfg.launchDelay}
              min={0}
              max={600}
              step={1}
              size="sm"
              style={{ width: 96 }}
              onChange={(v) => void onChange({ launchDelay: Number(v) || 0 })}
            />
            <span className="rng-val">秒</span>
          </div>
        </div>

        <div className="field-row" style={{ marginTop: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div>点击 × 关闭主窗口时</div>
            <div className="hint">{CLOSE_OPTIONS.find((o) => o.key === cfg.closeAction)?.desc}</div>
          </div>
          <div className="close-action-group">
            {CLOSE_OPTIONS.map((o) => (
              <GlassButton
                key={o.key} controlSize="small"
                variant={cfg.closeAction === o.key ? "glassProminent" : "glass"}
                onClick={() => void onChange({ closeAction: o.key })}
              >
                {o.label}
              </GlassButton>
            ))}
          </div>
        </div>

        {/* 电源设置是桌面端语义：Docker / 浏览器版由宿主机电源策略负责，隐藏避免误导 */}
        {!IS_WEB && (
          <>
            <div className="hint" style={{ marginTop: 16, marginBottom: 2 }}>电源</div>
            <SwitchField
              label="阻止计算机休眠"
              hint="开启后系统不会自动进入睡眠/挂起，适合长时间挂机跑任务；关闭后恢复系统原有电源策略（不阻止屏幕关闭）"
              checked={cfg.preventSleep}
              onChange={(v) => void onChange({ preventSleep: v })}
            />

            {hasBattery && (
              <SwitchField
                label="仅在插电时生效"
                hint={
                  cfg.preventSleep
                    ? "检测到本机有电池：用电池时自动放开阻止休眠、避免耗光电量，插回电源后自动恢复"
                    : "需先开启上方「阻止计算机休眠」，才会在插电时生效"
                }
                checked={cfg.preventSleepOnlyOnAc}
                disabled={!cfg.preventSleep}
                onChange={(v) => void onChange({ preventSleepOnlyOnAc: v })}
              />
            )}
          </>
        )}
      </AppCard>
    </div>
  );
}
