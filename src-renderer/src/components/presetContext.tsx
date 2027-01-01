import { createContext, isValidElement, useContext, type ReactNode } from "react";

export const OpaquePresetContext = createContext<boolean>(false);

export function useOpaquePreset(): boolean {
  return useContext(OpaquePresetContext);
}

/**
 * 从 ReactNode 中提取纯文本标签（供 Astryx 必填 label: string 使用）。
 * 无法提取非空文本时回退到 fallback。
 */
export function extractTextLabel(node: ReactNode, fallback: string): string {
  const parts: string[] = [];
  const visit = (n: ReactNode) => {
    if (n == null || typeof n === "boolean") return;
    if (typeof n === "string" || typeof n === "number") {
      parts.push(String(n));
      return;
    }
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    if (isValidElement<{ children?: ReactNode }>(n)) {
      visit(n.props.children);
    }
  };
  visit(node);
  const text = parts.join("").replace(/\s+/g, " ").trim();
  return text || fallback;
}
