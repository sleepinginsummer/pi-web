import type { Metadata, Viewport } from "next";
import { Noto_Sans_Mono } from "next/font/google";
import Script from "next/script";
import { PwaRegistration } from "@/components/PwaRegistration";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { SESSION_BOOT_SCRIPT } from "@/lib/session-boot-script";
import "./globals.css";
import "./project-trust.css";
import "./sidebar-menu.css";
import "../components/MarkdownBody.css";

const notoSansMono = Noto_Sans_Mono({
  // 只预载当前界面需要的子集；其他字符仍可按 unicode-range 按需取字。
  subsets: ["latin"],
  variable: "--font-noto-mono",
  display: "swap",
});

const DEV_PWA_CLEANUP_SCRIPT = `(function(){
  if (!("serviceWorker" in navigator)) return;
  Promise.all([
    navigator.serviceWorker.getRegistrations().then(function(registrations){
      return Promise.all(registrations.map(function(registration){ return registration.unregister(); }));
    }),
    ("caches" in window) ? caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(key){ return key.indexOf("pi-web-") === 0; }).map(function(key){ return caches.delete(key); }));
    }) : Promise.resolve()
  ]).then(function(){
    if (navigator.serviceWorker.controller && !sessionStorage.getItem("pi-web-dev-sw-cleaned")) {
      sessionStorage.setItem("pi-web-dev-sw-cleaned", "1");
      location.reload();
    } else {
      sessionStorage.removeItem("pi-web-dev-sw-cleaned");
    }
  }).catch(function(error){ console.error("PWA 开发缓存清理失败", error); });
})();`;

export const metadata: Metadata = {
  title: "Pi Web",
  description: "Pi Web interface for the pi coding agent",
  applicationName: "Pi Web",
  icons: {
    icon: [
      {
        url: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
    ],
    apple: [
      {
        url: "/icons/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Pi Web",
  },
  formatDetection: {
    telephone: false,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1a1a1a" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN" translate="no" className={`${notoSansMono.variable} notranslate`} suppressHydrationWarning>
      <head>
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
        <meta name="google" content="notranslate" />
        <script dangerouslySetInnerHTML={{ __html: SESSION_BOOT_SCRIPT }} />
        <script
          dangerouslySetInnerHTML={{
            __html: THEME_INIT_SCRIPT,
          }}
        />
        {process.env.NODE_ENV !== "production" && (
          <Script id="dev-pwa-cleanup" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: DEV_PWA_CLEANUP_SCRIPT }} />
        )}
      </head>
      <body translate="no" className="notranslate" suppressHydrationWarning>
        {children}
        <PwaRegistration />
      </body>
    </html>
  );
}
