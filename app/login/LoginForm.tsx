"use client";

import { FormEvent, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useI18n } from "@/hooks/useI18n";
import { EyeIcon, EyeOffIcon } from "@/components/PasswordIcons";
import { getSafeInternalPath } from "@/lib/web-auth-redirect";
import styles from "./login.module.css";

export function LoginForm() {
  const { t } = useI18n();
  const searchParams = useSearchParams();
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    // Read the live fields before disabling them. Typing before hydration and
    // password-manager fills can both happen without a React change event.
    const fields = new FormData(event.currentTarget);
    const username = fields.get("username");
    const password = fields.get("password");
    const remember = fields.has("remember");
    setError("");
    setSubmitting(true);
    try {
      const response = await fetch("/api/web-auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, remember }),
      });
      const result = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        setError(result?.error ?? "登录失败，请重试");
        return;
      }
      window.location.replace(getSafeInternalPath(searchParams.get("next")));
    } catch {
      setError("无法连接登录服务，请检查网络后重试");
    } finally {
      setSubmitting(false);
    }
  }

  const visibilityLabel = showPassword ? t("auth.hidePassword") : t("auth.showPassword");

  return (
    <main className={styles.page}>
      <div className={styles.ambient} aria-hidden="true" />
      <section className={styles.panel} aria-labelledby="login-title">
        <div className={styles.brandMark} aria-hidden="true">π</div>
        <header className={styles.header}>
          <h1 id="login-title">登录 Pi Web</h1>
          <p>验证身份后继续访问工作区</p>
        </header>

        <form className={styles.form} onSubmit={handleSubmit}>
          <div className={styles.field}>
            <label htmlFor="username">用户名</label>
            <input
              id="username"
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              required
              maxLength={64}
              disabled={submitting}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="password">密码</label>
            <div className={styles.passwordControl}>
              <input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                required
                maxLength={256}
                onChange={(event) => {
                  if (!event.target.value) setShowPassword(false);
                }}
                disabled={submitting}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "login-error" : undefined}
              />
              <button
                type="button"
                className={styles.passwordReveal}
                aria-label={visibilityLabel}
                title={visibilityLabel}
                aria-controls="password"
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                {showPassword ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
              </button>
            </div>
          </div>

          <div className={styles.formMeta}>
            <label className={styles.remember}>
              <input
                type="checkbox"
                name="remember"
                defaultChecked
                disabled={submitting}
              />
              <span>保持登录 30 天</span>
            </label>
            <span className={styles.secureNote}>仅限受信任设备</span>
          </div>

          <div className={styles.feedback} aria-live="polite">
            {error && <span id="login-error" role="alert">{error}</span>}
          </div>

          <button type="submit" disabled={submitting}>
            {submitting ? "正在登录…" : "登录"}
          </button>
        </form>

        <footer className={styles.footer}>
          <span aria-hidden="true" />
          <p>Private workspace</p>
          <span aria-hidden="true" />
        </footer>
      </section>
    </main>
  );
}
