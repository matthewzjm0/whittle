import type { MetadataRoute } from "next";

// Installable app metadata so Edge/Chrome can offer "Install Whittle": a Start-menu entry,
// taskbar-pinnable window with this icon, and no browser chrome. Icons live in public/;
// app/icon.png mirrors the same mark for the browser tab favicon.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Whittle",
    short_name: "Whittle",
    description: "Local pipeline builder for bounded model workflows and agent tool loops.",
    id: "/",
    start_url: "/builder",
    scope: "/",
    display: "standalone",
    background_color: "#0b0b0c",
    theme_color: "#0b0b0c",
    icons: [
      { src: "/whittle-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/whittle-icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
