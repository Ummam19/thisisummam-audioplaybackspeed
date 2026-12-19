import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { AuthProvider } from "@/lib/auth/provider";
import { PreviewHostBridge } from "@/components/preview-host-bridge";
import appCss from "../styles.css?url";
import { useEffect } from "react";

function ClickSound() {
  useEffect(() => {
    const audio = new Audio(`${import.meta.env.BASE_URL}click.mp3`);
    audio.preload = "auto";

    const handleClick = () => {
      const sound = audio.cloneNode(true) as HTMLAudioElement;
      sound.volume = audio.volume;
      sound.play().catch(() => {});
    };

    document.addEventListener("click", handleClick, true);
    return () => document.removeEventListener("click", handleClick, true);
  }, []);

  return null;
}

const APP_NAME = "UmmamAudioConversion";

const THEME_BOOT = `try{if(localStorage.getItem("uac-theme")==="light")document.documentElement.classList.add("light")}catch(e){}`;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "thisisummam" },
      {
        name: "description",
        content:
          "Change audio playback speed from -5.0x to +5.0x and download a WAV. Runs in the browser, including offline.",
      },
      { name: "theme-color", content: "#0c1022" },
    ],
    links: [
      { rel: "icon", type: "image/svg", href: "/audioplaybackspeed/favicon.svg" },
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/audioplaybackspeed/__grok/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/audioplaybackspeed/__grok/icon-180.png" },
    ],
  }),
  component: () => (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
        <HeadContent />
      </head>
ini ditaruh di mana, jelaskan rinci ya.

<body>
  <ClickSound />
  <PreviewHostBridge />
  <AuthProvider>
    <Outlet />
  </AuthProvider>
  <Scripts />
</body>
    </html>
  ),
});
