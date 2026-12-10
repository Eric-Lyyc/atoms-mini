import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Copy, Globe2 } from 'lucide-react';
import { cloudJson, CloudErrorCode, CloudRequestError } from './cloudWorkspace';
import { UUID_PATTERN, type WorkSnapshot } from './cloudProtocol';
import { t } from './copy';
import { readProject, RunStatus } from './storage';

interface PublishProps {
  projectId: string;
  eligible: boolean;
  onError: (message: string) => void;
}

type Publication = { id: string; snapshot: WorkSnapshot };

export function PublishButton({ projectId, eligible, onError }: PublishProps) {
  const [publication, setPublication] = useState<Publication>();
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const capturing = useRef(false);
  const disposed = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
      pending.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (publication) dialog.current?.showModal();
  }, [publication]);

  async function open(): Promise<void> {
    if (!eligible || capturing.current) return;
    capturing.current = true;
    try {
      // 从同一份已提交记录冻结版本和业务数据，确认后编辑不会改变待发布内容。
      const project = await readProject(projectId);
      const current = project.versions.find((version) => version.id === project.currentId);
      const status = project.runs.at(-1)?.status;
      if (!current || status === RunStatus.Running || status === RunStatus.Comparing) throw new Error();
      if (disposed.current) return;
      setLink('');
      setCopied(false);
      setError('');
      setPublication({
        id: crypto.randomUUID(),
        snapshot: { title: current.artifact.title, html: current.artifact.html, data: project.data },
      });
    } catch {
      if (!disposed.current) onError(t('publishUnavailable'));
    } finally {
      capturing.current = false;
    }
  }

  async function publish(): Promise<void> {
    if (!publication || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError('');
    try {
      const { id } = await cloudJson<{ id: string }>('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': publication.id },
        body: JSON.stringify(publication.snapshot),
      }, request.signal);
      if (id !== publication.id || !UUID_PATTERN.test(id)) throw new Error();
      if (!request.signal.aborted) setLink(new URL('/p/' + id, location.origin).href);
    } catch (failure) {
      if (request.signal.aborted) return;
      const code = failure instanceof CloudRequestError ? failure.code : null;
      setError(code === CloudErrorCode.Disabled ? t('publishDisabled') :
        code === CloudErrorCode.TooLarge ? t('publishTooLarge') : t('publishFailed'));
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  async function copy(): Promise<void> {
    setError('');
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError(t('copyLinkFailed'));
    }
  }

  function close(): void {
    if (pending.current) return;
    setPublication(undefined);
  }

  return <>
    <button type="button" className="button primary publish-button" disabled={!eligible} onClick={() => void open()}>
      <Globe2 size={15}/>{t('publish')}
    </button>
    {publication && <dialog ref={dialog} className="publish-dialog" aria-labelledby="publish-title" onCancel={(event) => {
      event.preventDefault();
      close();
    }}>
      <div className="publish-content">
        <span className="sample-symbol"><Globe2 size={19}/></span>
        <h2 id="publish-title">{link ? t('publishDone') : t('publishTitle')}</h2>
        {link ? <input className="publish-link" aria-label={t('publishLink')} readOnly value={link}
          onFocus={(event) => event.currentTarget.select()}/>
          : <><strong className="publish-work-title">{publication.snapshot.title}</strong><p>{t('publishScope')}</p></>}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="publish-actions">
          <button type="button" className="button soft" disabled={saving} onClick={close}>{link ? t('back') : t('cancel')}</button>
          {link ? <>
            <a className="button soft" href={link} target="_blank" rel="noopener noreferrer">{t('openWork')}<ArrowUpRight size={15}/></a>
            <button type="button" className="button primary" onClick={() => void copy()}>
              {copied ? <Check size={15}/> : <Copy size={15}/>} {copied ? t('copied') : t('copyLink')}
            </button>
          </> : <button type="button" className="button primary" disabled={saving} onClick={() => void publish()}>
            {saving && <i className="spinner"/>}{saving ? t('publishing') : t('publishConfirm')}
          </button>}
        </div>
      </div>
    </dialog>}
  </>;
}
