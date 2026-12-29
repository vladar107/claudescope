import { useEffect, useRef, useState } from 'react';
import { Copy, Download } from 'lucide-react';
import type { SessionDetailResponse, SessionMeta } from '@claudescope/shared';
import { sessionToMarkdown } from '@claudescope/shared';

type Work = 'idle' | 'working' | 'failed';

export function ExportMenu({ meta, load }: { meta: SessionMeta; load: () => Promise<SessionDetailResponse> }) {
  const [open, setOpen] = useState(false);
  const [redact, setRedact] = useState(false);
  const [copied, setCopied] = useState(false);
  const [work, setWork] = useState<Work>('idle');
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const filename = `${(meta.title || meta.id).replace(/[^\w.-]+/g, '-').slice(0, 60)}.md`;

  const markdown = async (): Promise<string> => sessionToMarkdown(await load(), { redact });

  const run = async (write: () => Promise<void>) => {
    setWork('working');
    try {
      await write();
      setWork('idle');
    } catch (err: unknown) {
      console.error('Session export failed', err);
      setWork('failed');
    }
  };

  const download = async () => {
    const md = await markdown();
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    setOpen(false);
  };

  const copy = async () => {
    // A write that starts after the session has loaded is no longer part of the click, and is refused.
    const text = markdown().then((md) => new Blob([md], { type: 'text/plain' }));
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <details ref={ref} className="tv-export" open={open}>
      <summary
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
      >
        <Download size={14} aria-hidden="true" /> Export
      </summary>
      <div className="tv-export__menu">
        <div className="tv-export__head">
          <Download size={16} aria-hidden="true" />
          <strong>Export session</strong>
          <span className="tv-chip tv-export__fmt">Markdown ·md</span>
        </div>

        <label className="tv-export__redact">
          <span className="tv-export__redact-top">
            <input
              type="checkbox"
              className="tv-switch__input"
              checked={redact}
              onChange={(e) => setRedact(e.target.checked)}
            />
            <span className="tv-switch" aria-hidden="true" />
            <strong>Redact paths &amp; secrets</strong>
          </span>
          <span className="tv-export__redact-desc">
            Replaces home-dir paths with <code>~</code> and masks likely tokens / keys before
            export. Best-effort — an unrecognized secret can still slip through.
          </span>
          <span className="tv-export__example tv-mono" aria-hidden="true">
            /Users/you/… → ~/… · sk-… → «redacted-key»
          </span>
        </label>

        <div className="tv-export__actions">
          <button type="button" className="tv-btn tv-btn--primary tv-export__download" disabled={work === 'working'} onClick={() => void run(download)}>
            <Download size={14} aria-hidden="true" /> {work === 'working' ? 'Preparing…' : 'Download .md'}
          </button>
          <button type="button" className="tv-btn tv-btn--secondary" disabled={work === 'working'} onClick={() => void run(copy)}>
            {copied ? (
              'Copied!'
            ) : (
              <>
                <Copy size={14} aria-hidden="true" /> Copy
              </>
            )}
          </button>
        </div>
        {work === 'failed' ? <p role="alert">The export failed. Try again.</p> : null}
      </div>
    </details>
  );
}
