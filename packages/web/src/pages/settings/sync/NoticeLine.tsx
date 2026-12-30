import type { Notice } from './useSync.js';

export function NoticeLine({ notice }: { notice: Notice | undefined }) {
  if (!notice) return null;
  return (
    <span
      className={notice.error ? 'tv-settings__hint tv-settings__hint--error' : 'tv-settings__hint'}
      role={notice.error ? 'alert' : 'status'}
    >
      {notice.text}
    </span>
  );
}
