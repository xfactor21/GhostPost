import type { Metadata } from "next";
import "../src/styles.css";
export const metadata: Metadata = {
  title: "GhostPost by planet.X",
  description: "Your private publishing workspace and Buffer companion.",
  robots: { index: false, follow: false },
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
