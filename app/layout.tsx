import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Roost · Personal assistant workspace",
  description: "A shared workspace where agents research, manage files and schedule tasks. Follow their progress and collect the results.",
  applicationName: "Roost",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en-GB">
      <body>{children}</body>
    </html>
  );
}
