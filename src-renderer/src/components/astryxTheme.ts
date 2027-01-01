import { defineTheme } from "@astryxdesign/core/theme";

/**
 * 「不透明」预设的 Astryx 暗色主题。
 * 保持静态对象避免切换主题色色板时反复注入 style 标签；
 * 动态 --accent 通过 global.css 的 html[data-preset="opaque"] 变量桥接。
 */
export const OPAQUE_ASTRYX_THEME = defineTheme({
  name: "rewards-opaque",
  tokens: {
    "--color-accent": "#3b82f6",
    "--color-accent-muted": "rgba(59, 130, 246, 0.22)",
    "--color-on-accent": "#ffffff",
    "--color-background-body": "#0b0e13",
    "--color-background-surface": "#12161f",
    "--color-background-card": "#141923",
    "--color-background-popover": "#1a1f2b",
    "--color-background-muted": "#1a1f2b",
    "--color-text-primary": "#e9edf5",
    "--color-text-secondary": "#b6bfcf",
    "--color-text-disabled": "#6d778a",
    "--color-border": "#232b39",
    "--color-border-emphasized": "#2e3849",
    "--color-border-control": "#354055",
    "--radius-element": "8px",
    "--radius-container": "12px",
  },
});
