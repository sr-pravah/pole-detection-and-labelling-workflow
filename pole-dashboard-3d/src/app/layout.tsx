import type { Metadata } from "next";
import { Manrope, Sora } from "next/font/google";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pole Detection 3D Dashboard",
  description: "3D visualization of detected utility poles - UPPCL / Pravah",
};

const manrope = Manrope({
  subsets: ["latin"],
  weight: ["500", "600", "700", "800"],
  variable: "--font-manrope",
});

const sora = Sora({
  subsets: ["latin"],
  weight: ["600", "700"],
  variable: "--font-sora",
});

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${manrope.variable} ${sora.variable}`}>{children}</body>
    </html>
  );
}
