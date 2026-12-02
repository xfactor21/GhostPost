import type { Metadata, Viewport } from "next";
import "../src/styles.css";
export const metadata: Metadata = {
  title: "GhostPost by planet.X",
  description: "Your private publishing workspace and Buffer companion.",
  robots: { index: false, follow: false },
  // PWA: installable manifest (display fullscreen) + iOS home-screen
  // standalone mode. The PNG apple-touch-icon is deliberately NOT linked:
  // there is no shippable PNG yet (binary assets cannot ride the snapshot
  // push route), so iOS falls back to a page screenshot as the home-screen
  // icon until the PNGs land — see PWA-VERIFICATION.md.
  manifest: "/manifest.webmanifest",
  // Next.js does not emit apple-mobile-web-app-capable from appleWebApp
  // any more; the brief requires it for iOS standalone launch, so it is
  // set explicitly here (modern iOS also honours manifest display).
  other: { "apple-mobile-web-app-capable": "yes" },
  appleWebApp: {
    capable: true,
    title: "GhostPost",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: "/icon.svg",
  },
};
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // viewport-fit=cover lets the installed fullscreen app draw under the
  // notch/home indicator; the CSS safe-area rules keep the topbar and dock
  // clear of them.
  viewportFit: "cover",
  // Dark default; applyTheme() in src/main.ts updates this meta live when
  // the user switches to the light theme.
  themeColor: "#100b18",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    // data-theme="dark" is the default before the client script runs; the
    // app's applyTheme() then takes over from the stored preference.
    <html lang="en" data-theme="dark">
      <body>{children}</body>
    </html>
  );
}
