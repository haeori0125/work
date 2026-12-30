import { getDb } from '@/db';
import { getToday } from '@/lib/attendance';
import { listPendingRequests } from '@/lib/requests';
import { getAvatarMap, getPrefs } from '@/lib/prefs';
import { AvatarProvider } from '@/app/_ui/AvatarContext';
import { formatKstTime, kstDate } from '@/lib/time';
import { cookies } from 'next/headers';
import { getPastOccurrences, isMineToFinish } from '@/lib/tasks';
import { toOccurrenceView } from '@/lib/view';
import { getCurrentUser, PAST_ALERT_COOKIE } from '@/server/session';
import { LoginScreen } from '../(auth)/login/LoginScreen';
import { PastAlert } from './_components/PastAlert';
import { RefreshOnFocus } from './_components/RefreshOnFocus';
import { ShiftBar } from './_components/ShiftBar';
import { IndexTabs } from './_components/IndexTabs';
import { TopBar } from './_components/TopBar';
import { RememberTheme } from './_components/RememberTheme';
import { encodeThemeCookie } from '@/lib/theme-cookie';

const WD = ['일', '월', '화', '수', '목', '금', '토'];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // 로그인 전이면 다른 주소로 넘기지 않고 이 주소에서 바로 로그인 화면(노션·슬랙 링크 미리보기가 이름을 읽을 수 있게)
  const user = await getCurrentUser();
  if (!user) return <LoginScreen />;
  const now = new Date();
  const db = await getDb();
  // 로그인 직후면 내가 맡은 지난 업무(담당이거나, 아직 안 끝난 파트를 맡은 것)
  const justIn = (await cookies()).get(PAST_ALERT_COOKIE)?.value === '1';
  const pastMine = justIn
    ? (await getPastOccurrences(db, kstDate(now))).filter((o) => isMineToFinish(o, user.id)).map((o) => toOccurrenceView(o, kstDate(now)))
    : [];
  const [today, prefs, avatars, requests] = await Promise.all([
    getToday(db, user.id, now), getPrefs(db, user.id), getAvatarMap(db),
    user.role === 'admin' ? listPendingRequests(db) : Promise.resolve([]),
  ]);
  const d = kstDate(now);
  const dateLabel = `${Number(d.slice(5, 7))}월 ${Number(d.slice(8))}일 (${WD[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
  return (
    <AvatarProvider map={avatars}>
    <div className="shell">
      <ShiftBar
        name={user.name}
        dateLabel={dateLabel}
        firstIn={today ? formatKstTime(today.firstIn) : null}
        working={today?.state === 'working'}
      />
      <div className="frame">
        <TopBar name={user.name} avatar={prefs.avatar} working={today?.state === 'working'}
          tabs={<IndexTabs isAdmin={user.role === 'admin'} pendingRequests={requests.length} />} />
        <div className="content">{children}</div>
      </div>
      {justIn && <PastAlert items={pastMine} me={{ id: user.id, role: user.role }} />}
      <RefreshOnFocus />
      <RememberTheme value={encodeThemeCookie(prefs)} />
    </div>
    </AvatarProvider>
  );
}
