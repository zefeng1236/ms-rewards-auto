import { useEffect, useMemo, useRef, useState } from "react";
import { GlassActionButton, GlassButton, GlassInput, GlassSwitch } from "../components/glassKit";
import { AstryxCheckbox, AstryxSpinner } from "../components/astryxKit";
import { AppCard, Empty, Table, Tag, toast, type TableColumn } from "../components/liquidGlassCompat";
import { api, IS_WEB } from "../api/ipc";
import { useAppState } from "../hooks/useAppState";
import { AskTextModal } from "../components/AskTextModal";
import { WebLoginModal } from "../components/WebLoginModal";
import type { Account, AccountRunStatus, ClusterRuntimeState } from "../types";

/** 千分位格式化（仪表盘大数字每三位加逗号；强制 en-US 分组，不随系统 locale 变化） */
const fmtNum = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");

/** 最近执行：20260831 → 08-31 */
function fmtLastRun(a: Account): string {
  const s = String(a.state?.lastRunDate || 0);
  return s.length === 8 ? `${s.slice(4, 6)}-${s.slice(6, 8)}` : "—";
}

/** 自动运行状态短文案 */
function schedText(a: Account): { text: string; color: "success" | "warning" | "default" } {
  const sd = a.state?.sched || {};
  if (sd.enable === false) return { text: "未启用", color: "default" };
  if (sd.dayDone) return { text: `已收工 ${sd.rounds || 0} 轮`, color: "success" };
  if (sd.mode === "daily") return { text: "每日定时", color: "default" };
  if (sd.mode === "windows") return { text: "时间段循环", color: "default" };
  return { text: `每 ${sd.intervalMinutes || 45} 分钟`, color: "default" };
}

/** 账号运行态指示：running 转圈 / waiting 排队；橙/红徽标在名字下方单独渲染 */
function NameIndicator({ status }: { status: AccountRunStatus | null }) {
  if (!status) return null;
  if (status.status === "running") {
    return (
      <span className="acc-working" title="正在工作">
        <AstryxSpinner size="sm" aria-label="正在工作" />
      </span>
    );
  }
  if (status.status === "waiting") {
    return (
      <span className="acc-waiting" title="排队等待中">
        <span className="acc-wait-dot" />
        排队
      </span>
    );
  }
  return null;
}

/** 名字下方的问题徽标：橙色「需要注意」/ 红色「发生错误」，空闲不渲染
 *
 *  reason 直接显示出来，不再只挂在 title 上：
 *  「需要注意」四个字不告诉用户到底缺了什么，必须一眼看到具体是哪一项。
 */
function IssueBadge({ status }: { status: AccountRunStatus | null }) {
  if (!status) return null;
  const reason = (status.reason || "").trim();
  if (status.status === "warning") {
    return (
      <div className="acc-issue acc-issue-warn" title={reason || "需要注意"}>
        <span className="acc-issue-icon">!</span>需要注意
        {reason ? <span className="acc-issue-reason">{reason}</span> : null}
      </div>
    );
  }
  if (status.status === "error") {
    return (
      <div className="acc-issue acc-issue-err" title={reason || "发生错误"}>
        <span className="acc-issue-icon">✕</span>发生错误
        {reason ? <span className="acc-issue-reason">{reason}</span> : null}
      </div>
    );
  }
  return null;
}

export function Dashboard({ onOpenAccount }: { onOpenAccount?: (id: string) => void }) {
  const { accounts, stats, refreshAccounts, running, getAccountStatus } = useAppState();
  const [kw, setKw] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  /** 勾选要批量运行的账号 id */
  const [selected, setSelected] = useState<Set<string>>(new Set());

  /**
   * 跨客户端汇总状态（用户 2026-10-11 要求：启用时在仪表盘显示）。
   *
   * 只在 role !== off 时拉 —— 关着的时候仪表盘不该出现这块，
   * 否则所有人都会看到一个跟自己无关的「跨客户端」卡片。
   * 每 30 秒回读一次：在线状态和最后上报时间是会变的，不刷新就成了摆设。
   */
  const [cluster, setCluster] = useState<ClusterRuntimeState | null>(null);
  const clusterSeqRef = useRef(0);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const seq = ++clusterSeqRef.current;
      try {
        const r = await api.clusterState?.();
        if (!alive || seq !== clusterSeqRef.current) return;
        const role = r?.state?.role;
        setCluster(r?.ok && role && role !== "off" ? r.state || null : null);
      } catch {
        if (!alive || seq !== clusterSeqRef.current) return;
        setCluster(null);
      }
    };
    void load();
    const t = setInterval(() => void load(), 30000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const rows = useMemo(() => {
    const k = kw.trim().toLowerCase();
    return k ? accounts.filter((a) => a.name.toLowerCase().includes(k)) : accounts;
  }, [accounts, kw]);

  const allChecked = rows.length > 0 && rows.every((a) => selected.has(a.id));
  const someChecked = rows.some((a) => selected.has(a.id));

  const toggleOne = (id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleAll = (on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const a of rows) {
        if (on) next.add(a.id);
        else next.delete(a.id);
      }
      return next;
    });
  };

  // 2026-12-20：任务运行按钮（运行选中 / 行内 ▶）改官方 Action Button。
  // 失败时抛错让按钮进 error 态；自己发起的那一轮不传 disabled，避免 running 一置位
  // 就把 pending 动效压成 40% 透明度。
  const [selfRunningId, setSelfRunningId] = useState<string | null>(null);
  const [selfSelRunning, setSelfSelRunning] = useState(false);
  const inFlightRunRef = useRef(false);

  const onRun = async (id: string) => {
    if (inFlightRunRef.current || running) {
      toast.info("已有任务正在运行，请稍候");
      throw new Error("已有任务正在运行");
    }
    inFlightRunRef.current = true;
    setSelfRunningId(id);
    try {
      const r = await api.run(id);
      if (!r.ok) {
        toast.error(r.error || "运行失败");
        await refreshAccounts();
        throw new Error(r.error || "运行失败");
      }
      toast.success("运行完成");
      await refreshAccounts();
    } finally {
      inFlightRunRef.current = false;
      setSelfRunningId(null);
    }
  };

  const onRunSelected = async () => {
    if (inFlightRunRef.current || running) {
      toast.info("已有任务正在运行，请稍候");
      throw new Error("已有任务正在运行");
    }
    const ids = accounts.filter((a) => selected.has(a.id)).map((a) => a.id);
    if (ids.length === 0) {
      toast.error("请先勾选要运行的账号");
      throw new Error("请先勾选要运行的账号");
    }
    inFlightRunRef.current = true;
    setSelfSelRunning(true);
    try {
      const r = await api.runSelected(ids);
      if (!r.ok && !(r as { aborted?: boolean }).aborted) {
        toast.error(r.error || "运行失败");
        await refreshAccounts();
        throw new Error(r.error || "运行失败");
      } else if ((r as { aborted?: boolean }).aborted) {
        toast.info("任务已停止");
        await refreshAccounts();
        throw new Error("任务已停止");
      } else {
        toast.success("所选账号已全部运行完成");
      }
      await refreshAccounts();
    } finally {
      inFlightRunRef.current = false;
      setSelfSelRunning(false);
    }
  };

  const onToggle = async (a: Account, v: boolean) => {
    await api.setAccountEnabled(a.id, v);
    await refreshAccounts();
  };

  // 状态列「去登录」
  const [loggingInId, setLoggingInId] = useState<string | null>(null);
  // Web 模式下先弹窗确认 noVNC 操作步骤，再真正发起登录
  const [loginConfirm, setLoginConfirm] = useState<Account | null>(null);

  const doLogin = async (a: Account) => {
    setLoggingInId(a.id);
    try {
      const r = await api.login(a.id);
      if (!r.ok) {
        toast.error(r.error || r.message || "登录失败");
        await refreshAccounts();
        return;
      }
      // 首次登录成功后自动同步一次账户信息（Cookie→积分→阅读进度），免去手动点「刷新状态」
      toast.success("登录成功，正在同步账户信息…");
      const rs = await api.sync(a.id);
      if (!rs.ok) toast.info(rs.error || "自动同步失败，可手动点「刷新状态」重试");
      else toast.success(rs.message || "账户信息已同步");
      await refreshAccounts();
    } catch (e) {
      toast.error((e as Error)?.message || "登录失败");
    } finally {
      setLoggingInId(null);
    }
  };

  const onLogin = (a: Account) => {
    if (IS_WEB) {
      setLoginConfirm(a);
    } else {
      void doLogin(a);
    }
  };

  const onLoginConfirm = () => {
    const a = loginConfirm;
    setLoginConfirm(null);
    if (!a) return;
    const novncUrl = `${location.protocol}//${location.hostname}:6080/vnc.html`;
    window.open(novncUrl, "_blank");
    void doLogin(a);
  };

  const onAdd = async (name: string) => {
    const r = await api.createAccount(name);
    if (r.error) {
      toast.error(r.error);
      return;
    }
    toast.success(`已创建账户「${name}」`);
    await refreshAccounts();
  };

  // 列直接每次渲染计算：复选框/全选依赖最新的过滤结果，useMemo 反而易闭包过期
  const columns: TableColumn<Account>[] = [
      {
        key: "select",
        title: (
          // 2026-12-19：自绘 <input type=checkbox> 统一换成 Astryx CheckboxInput
          // （半选态用 value="indeterminate"，不再手动写 ref.indeterminate）
          <AstryxCheckbox
            label="全选当前账号"
            isLabelHidden
            checked={allChecked}
            indeterminate={!allChecked && someChecked}
            onChange={(c) => toggleAll(c)}
          />
        ),
        width: 44,
        render: (a) => (
          <AstryxCheckbox
            label={`选择账号 ${a.name}`}
            isLabelHidden
            checked={selected.has(a.id)}
            onChange={(c) => toggleOne(a.id, c)}
          />
        ),
      },
      {
        key: "name",
        title: "账号",
        render: (a) => {
          const st = getAccountStatus(a.id);
          return (
            <div
              onClick={() => onOpenAccount?.(a.id)}
              style={{ display: "flex", alignItems: "flex-start", gap: 9, minWidth: 0, cursor: "pointer" }}
              title="打开账号详情"
              role="button"
            >
              {/* 头像与行内其它控件同用 32px 一档（去登录/操作按钮/开关轨道都是 32 高），
                  不再单独压小 + marginTop 错位 */}
              <span className="nav-logo" style={{ flex: "0 0 auto" }}>
                {a.name.slice(0, 1).toUpperCase()}
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 500 }}>
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</span>
                  <NameIndicator status={st} />
                </div>
                <div className="hint">
                  {a.id.slice(0, 8)} · {a.useGlobal ? "遵循全局" : "独立设置"}
                </div>
                <IssueBadge status={st} />
              </div>
            </div>
          );
        },
      },
      {
        key: "loggedIn",
        title: "状态",
        width: 96,
        render: (a) => {
          const s = a.state || {};
          if (s.loggedIn) {
            return (
              <Tag color="success" size="sm">
                已登录
              </Tag>
            );
          }
          // 首次创建、从未登录过：状态位直接给「去登录」按钮
          if (!s.hasRefreshToken) {
            return (
              <GlassButton variant="glassProminent" controlSize="small"
                onClick={() => void onLogin(a)}
                disabled={running || loggingInId === a.id}
                title="弹出浏览器完成MS授权登录"
              >
                {loggingInId === a.id ? "登录中…" : "去登录"}
              </GlassButton>
            );
          }
          // 授权过但 Cookie 待同步：保持原来的「未登录」提示（详情页可点 ⟳ 刷新状态）
          return (
            <Tag color="warning" size="sm">
              未登录
            </Tag>
          );
        },
      },
      {
        key: "todayPoints",
        title: "今日积分",
        width: 86,
        align: "right",
        sortable: true,
        sorter: (x, y) => (x.state?.todayPoints || 0) - (y.state?.todayPoints || 0),
        render: (a) => <span className="num">{fmtNum(a.state?.todayPoints)}</span>,
      },
      {
        key: "balance",
        title: "总积分",
        width: 92,
        align: "right",
        sortable: true,
        sorter: (x, y) => (x.state?.lastBalance || 0) - (y.state?.lastBalance || 0),
        render: (a) => <span className="num">{fmtNum(a.state?.lastBalance)}</span>,
      },
      {
        key: "pending",
        title: "待办任务",
        render: (a) => {
          const pending = a.state?.sched?.pending;
          if (Array.isArray(pending) && pending.length) {
            return (
              <Tag color="warning" size="sm">
                {pending.join("、")}
              </Tag>
            );
          }
          return (
            <Tag color="success" size="sm">
              全部完成
            </Tag>
          );
        },
      },
      {
        key: "sched",
        title: "自动运行",
        width: 118,
        render: (a) => {
          const s = schedText(a);
          return (
            <Tag color={s.color} size="sm">
              {s.text}
            </Tag>
          );
        },
      },
      {
        key: "lastRun",
        title: "最近执行",
        width: 88,
        render: (a) => <span className="dim num">{fmtLastRun(a)}</span>,
      },
      {
        key: "act",
        title: "操作",
        width: 180,
        align: "right",
        render: (a) => (
          <div className="account-actions">
            {/* 2026-12-20：行内 ▶ 改官方 Action Button（水滴融进按钮体 → 运行中转圈 → 成功打勾，3 秒后恢复） */}
            <GlassActionButton
              size="sm"
              tint={0.32}
              className="text-white acc-run-action"
              pendingLabel="运行中"
              successLabel="完成"
              errorLabel="失败"
              resetAfter={3000}
              onAction={() => onRun(a.id)}
              disabled={running && selfRunningId !== a.id}
              title="运行此账号"
            >
              运行
            </GlassActionButton>
            <GlassButton variant="glass" controlSize="small" radius={9}
              onClick={() => onOpenAccount?.(a.id)}
              title="查看详情"
            >
              ⋯
            </GlassButton>
            <GlassSwitch
              className="account-enabled-switch"
              checked={a.enabled}
              onCheckedChange={(v) => void onToggle(a, v)}
              aria-label="启用或停用此账户"
            />
          </div>
        ),
      },
  ];

  return (
    <>
      <div className="stat-row">
        <AppCard className="stat-inner" padding={14} radius={16}>
          <div className="stat-label">账号数量</div>
          <div className="stat-value">{stats?.total ?? 0}</div>
          <div className="stat-hint">已启用 {stats?.enabled ?? 0} 个</div>
        </AppCard>
        <AppCard className="stat-inner" padding={14} radius={16}>
          <div className="stat-label">已登录</div>
          <div className="stat-value">{stats?.loggedIn ?? 0}</div>
          <div className="stat-hint">Cookie 有效的账号</div>
        </AppCard>
        <AppCard className="stat-inner" padding={14} radius={16}>
          <div className="stat-label">今日积分</div>
          <div className="stat-value">{fmtNum(stats?.todayPoints)}</div>
          <div className="stat-hint">所有账号今日合计</div>
        </AppCard>
        <AppCard className="stat-inner" padding={14} radius={16}>
          <div className="stat-label">今日进度</div>
          <div className="stat-value">
            {stats?.dayDone ?? 0}/{stats?.enabled ?? 0}
          </div>
          <div className="stat-hint">已收工 / 已启用账号</div>
        </AppCard>
      </div>

      {/* 跨客户端汇总：启用时才显示（role=off 时 cluster 为 null，整块不渲染）。
          只放「谁在线 / 谁没做完 / 最近一次报告成没成」这三件最要紧的事，
          详细配置在「软件设置 → 跨客户端汇总」，这里不重复一份表单。 */}
      {cluster && (
        <div className="block">
          <div className="block-head">
            <div>
              <div className="block-title">跨客户端汇总</div>
              <div className="block-sub">
                {cluster.role === "hub" ? "本机为汇总机" : "本机为客户端"}
                {cluster.lastReportAt
                  ? ` · 最近报告 ${new Date(cluster.lastReportAt).toLocaleString("zh-CN", { hour12: false })}`
                  : ""}
                {cluster.role === "client" && cluster.lastPushAt
                  ? ` · 最近上报 ${new Date(cluster.lastPushAt).toLocaleString("zh-CN", { hour12: false })}`
                  : ""}
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {cluster.role === "hub" && (
                <GlassButton
                  variant="glass"
                  controlSize="small"
                  onClick={() => {
                    void (async () => {
                      const r = await api.clusterReportNow?.();
                      if (r?.ok) toast.success("汇总报告已发送");
                      else toast.error(r?.error || "生成报告失败");
                    })();
                  }}
                >
                  立即生成报告
                </GlassButton>
              )}
              {cluster.role === "client" && (
                <GlassButton
                  variant="glass"
                  controlSize="small"
                  onClick={() => {
                    void (async () => {
                      const r = await api.clusterPushNow?.();
                      if (r?.ok) toast.success("已上报");
                      else toast.error(r?.error || "上报失败");
                    })();
                  }}
                >
                  立即上报
                </GlassButton>
              )}
            </div>
          </div>

          <AppCard padding={16} radius={16}>
            {/* 报告/上报的成败必须显示出来：静默失败的话用户会一直以为在汇总 */}
            {cluster.lastReportAt && !cluster.lastReportOk && (
              <div className="hint" style={{ color: "var(--danger, #ff6b6b)", marginBottom: 6 }}>
                最近一次报告失败：{cluster.lastReportError || "未知错误"}
              </div>
            )}
            {cluster.role === "client" && cluster.lastPushAt && !cluster.lastPushOk && (
              <div className="hint" style={{ color: "var(--danger, #ff6b6b)", marginBottom: 6 }}>
                最近一次上报失败：{cluster.lastPushError || "未知错误"}
              </div>
            )}
            {cluster.view?.clients?.length ? (
              cluster.view.clients.map((c) => {
                const accs = c.payload?.accounts || [];
                const doneN = accs.filter((a) => a.done).length;
                return (
                  <div
                    key={c.clientId}
                    className="hint"
                    style={{ display: "flex", gap: 10, alignItems: "center", padding: "3px 0" }}
                  >
                    <span>{c.online ? "🟢" : "🔴"}</span>
                    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {c.host || c.clientId.slice(0, 12)}
                    </span>
                    <span>{c.isMe ? "（本机）" : ""}</span>
                    <span>
                      {accs.length ? `${doneN}/${accs.length} 已完成` : "无账号数据"}
                    </span>
                    <span style={{ marginLeft: "auto" }}>
                      {c.at ? new Date(c.at).toLocaleTimeString("zh-CN", { hour12: false }) : "从未上报"}
                    </span>
                  </div>
                );
              })
            ) : (
              <div className="hint">还没有任何客户端上报</div>
            )}
          </AppCard>
        </div>
      )}

      <div className="block">
        <div className="block-head">
          <div>
            <div className="block-title">账户列表</div>
            <div className="block-sub">勾选账号可批量串行运行，账号间随机间隔 20–60 秒</div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {/* 官方 GlassInput（type）：这个框是「边打字边过滤表格」的单值输入，
                用 32px 的 sm 档；GlassSearch（find）是多层结果面板的命令面板式检索，
                换成它会把实时过滤改成结果点选，属交互退化。 */}
            <GlassInput
              size="sm"
              placeholder="搜索账号名称…"
              value={kw}
              onValueChange={setKw}
              clearLabel="清空搜索"
              className="!w-40"
              aria-label="搜索账号"
            />
            {/* 2026-12-20：运行选中改官方 Action Button（运行中 → 已完成 → 3 秒恢复） */}
            <GlassActionButton
              size="sm"
              tint={0.32}
              className="text-white"
              pendingLabel="运行中"
              successLabel="已完成"
              errorLabel="未完成"
              resetAfter={3000}
              onAction={onRunSelected}
              disabled={selected.size === 0 || (running && !selfSelRunning)}
              title={selected.size === 0 ? "先勾选要运行的账号" : "串行运行勾选账号"}
            >
              {`运行选中${selected.size > 0 ? ` (${selected.size})` : ""}`}
            </GlassActionButton>
            <GlassButton variant="glass" controlSize="small" onClick={() => setAddOpen(true)}>
              ＋ 新增账号
            </GlassButton>
          </div>
        </div>

        {/* 账户列表与统计卡共用内容材质，文字不受控制层折射干扰。 */}
        <AppCard className="account-list-card" padding={16} radius={16}>
          <Table
            columns={columns}
            data={rows}
            rowKey="id"
            size="sm"
            emptyText={
              accounts.length === 0 ? (
                <Empty
                  image="🛰️"
                  title="还没有账户"
                  description="点击「＋ 新增账号」创建第一个，每个账号拥有独立的登录状态与浏览器环境"
                />
              ) : (
                "没有匹配的账户"
              )
            }
          />
        </AppCard>
      </div>

      <AskTextModal
        open={addOpen}
        title="新增账号"
        label="给这个账号起个名字，便于区分（可随时重命名）"
        placeholder="例如：主账号"
        okText="创建"
        onOk={onAdd}
        onClose={() => setAddOpen(false)}
      />

      <WebLoginModal
        open={!!loginConfirm}
        accountName={loginConfirm?.name}
        onCancel={() => setLoginConfirm(null)}
        onConfirm={onLoginConfirm}
      />
    </>
  );
}
