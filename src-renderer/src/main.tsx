import { createRoot } from "react-dom/client";
// Astryx 是「液态玻璃组件库没有的组件」的组件源（ProgressBar / Spinner / …）。
// 这两行是 AGENTS.md 的 SETUP，缺了组件会裸渲染；reset.css 位于最低优先级的
// @layer reset，正好补上本项目刻意不引 Tailwind preflight 造成的缺口
// （UI SDK 的裸 <button> 会保留系统 ButtonFace 白底黑字，深色主题尤其刺眼）。
// 项目自身的 global.css 是 unlayered，优先级高于所有 Astryx 层，原样式不受挤压。
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
// Astryx 自带的多语言目录（2026-12-18）：TimeInput 弹出时间轮的「保存」等按钮
// 默认走内置英文；套上官方 InternationalizationProvider + zh-CN 语言包。
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import zhCN from "@astryxdesign/core/locales/zh-CN.json";
import "./styles/global.css";
import App from "./App";
import { IS_WEB } from "./api/ipc";

const el = document.getElementById("root");
if (!el) throw new Error("找不到 #root 挂载点");

// 浏览器（Docker 版）根节点标记：Web 专属样式钩子（0.13.4 起向导与桌面
// 统一为居中浮动玻璃卡片，仅个别 Web-only 微调仍用 [data-web] 区分）
if (IS_WEB) document.documentElement.setAttribute("data-web", "1");

createRoot(el).render(
  <InternationalizationProvider locale="zh-CN" messages={{ "zh-CN": zhCN }}>
    <App />
  </InternationalizationProvider>
);
