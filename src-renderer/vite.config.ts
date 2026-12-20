import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  // Electron 用 file:// 加载产物，必须是相对路径，不能用默认的 /
  base: "./",
  // Tailwind v4 只提供 utilities（不引 Tailwind preflight）：新液态玻璃组件用 bg-* /
  // text-* / size-* 描述颜色与尺寸，已有 global.css 全靠自定义选择器。
  // ⚠️ 2026-12-17 补：UI SDK / Astryx 的裸 <button> 假设存在 preflight，缺了会保留
  // 系统 ButtonFace（白底黑字）。重置由 main.tsx 导入的 @astryxdesign/core/reset.css
  // 提供，它位于最低优先级的 @layer reset，unlayered 的 global.css 仍能压过它；
  // 这里仍不引 Tailwind preflight，避免两套同层重置互相覆盖。
  plugins: [react(), tailwindcss()],
  // ⚠️ 必须显式 dedupe react/react-dom（2026-10-07 黑屏根因）。
  //
  // 现象：打包产物打开是**纯黑窗口**（CSS 背景色生效了，但 React 组件树为空），
  //       控制台报 `TypeError: Cannot read properties of null (reading 'useState')`。
  //
  // 根因：产物里出现了**两份 React 命名空间**（`e` 与 `r`），各自持有一份
  //       `__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE`。
  //       渲染时组件从其中一份取 dispatcher，而 hook 调用走的是另一份 —— 后者的
  //       dispatcher 恒为 null，于是useState 返回 null，React 直接抛错、整棵树不渲染。
  //这是 vite 8（rolldown 内核）在 tree-shaking 阶段把 React 拆成多份的已知形态。
  //
  // dedupe 让所有对 react / react-dom / react/jsx-runtime 的引用**强制解析到同一份**，
  // 从根上消除「两份 internals 不同步」。
  resolve: {
    dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
    // 新液态玻璃组件按 shadcn 约定从 "@/components/liquid-glass/..." 自引用；
    // tsconfig 已有 paths，这里必须给 Vite 一份等价别名，否则打包期解析不到。
    alias: [{ find: /^@\//, replacement: resolve(here, "src") + "/" }],
  },
  build: {
    // 产物输出到项目根的 gui-react/，供electron-main.js loadFile
    outDir: resolve(here, "../gui-react"),
    // 不自动清空，避免沙箱安全删除守护对大量文件拦截
    emptyOutDir: false,
    // 便于排查产物体积
    reportCompressedSize: true,
    // 单一 chunk（默认值）：拆包会显著提高「同一份依赖被打进多个chunk」
    // 的概率，是duplicate React 的诱因之一。
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
