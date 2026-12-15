import { Suspense } from "react";
import { I18nProvider } from "@/hooks/useI18n";
import { LoginForm } from "./LoginForm";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  return (
    <I18nProvider>
      <Suspense>
        <LoginForm />
      </Suspense>
    </I18nProvider>
  );
}
