import type { Metadata } from "next";
import { Archivo, IBM_Plex_Mono } from "next/font/google";
import "./globals.css";
import { Providers } from "@/lib/rings";
import { ClientLinks } from "@/components/ui";

const archivo = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-text" });
// nothing reads --font-mono, but turbopack keeps the family name, so these faces (every subset) are what the
// 'IBM Plex Mono' styles get
const plex = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-mono" });

// todo: still the desk's title and blurb. the curve and terminal layouts set their own, so only the 404 shows these
export const metadata: Metadata = {
  title: "Rings: sell the block, not the chart",
  description: "A private OTC desk on Solana. Independent; not affiliated with Helius.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${plex.variable}`}>
      <body>
        <Providers>
          <ClientLinks />
          <main>{children}</main>
        </Providers>
      </body>
    </html>
  );
}
