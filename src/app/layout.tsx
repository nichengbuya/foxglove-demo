import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MCAP Example Project",
  description: "A small Next.js demo that generates and downloads a valid MCAP sample file.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
