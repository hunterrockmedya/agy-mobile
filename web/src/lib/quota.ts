import type { Locale } from './i18n';

export function formatQuotaReset(iso?: string, locale: Locale = 'tr'): string {
  if (!iso) return '';
  const target = new Date(iso);
  const diff = target.getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return '';

  const totalMins = Math.floor(diff / 60000);
  const days = Math.floor(totalMins / 1440);
  const hrs = Math.floor((totalMins % 1440) / 60);
  const mins = Math.max(1, totalMins % 60);

  let duration: string;
  if (locale === 'tr') {
    if (days > 0) duration = `${days}g ${hrs}s`;
    else if (hrs > 0) duration = `${hrs}s ${totalMins % 60}dk`;
    else duration = `${mins}dk`;
  } else {
    if (days > 0) duration = `${days}d ${hrs}h`;
    else if (hrs > 0) duration = `${hrs}h ${totalMins % 60}m`;
    else duration = `${mins}m`;
  }

  const now = new Date();
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();

  const langTag = locale === 'tr' ? 'tr-TR' : 'en-US';
  try {
    const clock = target.toLocaleTimeString(langTag, { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `${duration} (${clock})`;
    const dateStr = target.toLocaleDateString(langTag, { day: 'numeric', month: 'short' });
    return `${duration} (${dateStr} ${clock})`;
  } catch {
    return duration;
  }
}
