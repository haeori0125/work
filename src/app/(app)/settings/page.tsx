import { getDb } from '@/db';
import { getPrefs } from '@/lib/prefs';
import { isSlackLinked } from '@/lib/slack-link';
import { requireUser } from '@/server/session';
import { SettingsView } from './SettingsView';
import { SlackPanel } from './SlackPanel';

export default async function SettingsPage() {
  const user = await requireUser();
  const db = await getDb();
  const [prefs, linked] = await Promise.all([getPrefs(db, user.id), isSlackLinked(db, user.id)]);
  return <SettingsView initial={prefs} name={user.name} extra={<SlackPanel linked={linked} />} />;
}
