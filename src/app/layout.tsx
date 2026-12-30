import type { Metadata, Viewport } from 'next';
import { getDb } from '@/db';
import { themeVars } from '@/lib/color';
import { DEFAULT_PREFS, getPrefs } from '@/lib/prefs';
import { cookies } from 'next/headers';
import { getCurrentUser } from '@/server/session';
import { decodeThemeCookie, THEME_COOKIE } from '@/lib/theme-cookie';
import { ToastProvider } from './_ui/Toast';
import './globals.css';

// 링크를 붙이거나 멘션할 때(노션·슬랙·카톡 미리보기) 이름·설명·그림이 보이게 Open Graph도 같이
const SITE = process.env.SITE_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:3000');
export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: 'Team Task',
  description: '함께 쓰는 업무 체크리스트',
  applicationName: 'Team Task',
  openGraph: { type: 'website', siteName: 'Team Task', title: 'Team Task', description: '함께 쓰는 업무 체크리스트', url: '/', locale: 'ko_KR', images: [{ url: '/icon.png', width: 256, height: 256, alt: 'Team Task' }] },
  twitter: { card: 'summary', title: 'Team Task', description: '함께 쓰는 업무 체크리스트', images: ['/icon.png'] },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  // 로그인 전이면 이 기기에서 마지막으로 쓴 테마 색(쿠키), 없으면 기본 색
  const prefs = user ? await getPrefs(await getDb(), user.id)
    : decodeThemeCookie((await cookies()).get(THEME_COOKIE)?.value) ?? DEFAULT_PREFS;
  return (
    <html lang="ko" style={themeVars(prefs) as React.CSSProperties}>
      <head>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/fonts/pretendard/pretendardvariable-dynamic-subset.css" />
      </head>
      <body><ToastProvider>{children}</ToastProvider></body>
    </html>
  );
}
