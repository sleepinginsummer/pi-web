import type { ReactNode } from "react";

/**
 * 密码显示切换按钮使用的眼睛与带斜线眼睛图标。
 * 共用 24 网格，以 currentColor 描边，颜色由按钮决定；图标仅作装饰，
 * 可访问名称由按钮自身提供。
 */
function PasswordIcon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** 睁开的眼睛：密码当前隐藏，点击后显示。 */
export function EyeIcon({ size = 16 }: { size?: number }) {
  return (
    <PasswordIcon size={size}>
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12Z" />
      <circle cx="12" cy="12" r="3" />
    </PasswordIcon>
  );
}

/** 带斜线的眼睛：密码当前可见，点击后隐藏。 */
export function EyeOffIcon({ size = 16 }: { size?: number }) {
  return (
    <PasswordIcon size={size}>
      <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C7 20 2.73 16.89 1 12a18.45 18.45 0 0 1 5.06-6.94" />
      <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c5 0 9.27 3.11 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M14.12 14.12A3 3 0 0 1 9.88 9.88" />
      <path d="M1 1l22 22" />
    </PasswordIcon>
  );
}
