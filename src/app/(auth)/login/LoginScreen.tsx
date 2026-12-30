import { kstDate, kstWeekday } from '@/lib/time';
import { isXmasSeason } from '@/lib/season';
import { Snow } from '@/app/_ui/Snow';
import { LoginForm } from './LoginForm';

/** 로그인 화면. /login 과, 로그인 전에 다른 주소로 들어왔을 때(넘기지 않고 그 주소에서 바로) 쓴다 */
export function LoginScreen({ notice = null }: { notice?: string | null }) {
  const d = kstDate(new Date());
  const stamp = { date: `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`, day: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'][kstWeekday(d)] };
  const xmas = isXmasSeason(d);
  return (
    <main className="auth-page">
      {xmas && <Snow />}
      <div className="auth-col">
        <LoginForm stamp={stamp} notice={notice} />
      </div>
    </main>
  );
}
