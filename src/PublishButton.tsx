import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Copy, Globe2 } from 'lucide-react';
import { CloudErrorCode, CloudRequestError, onProjectPublication, projectPublication } from './cloudWorkspace';
import type { WorkSnapshot } from './cloudProtocol';
import { t } from './copy';
import { readProject, RunStatus } from './storage';

interface PublishProps {
  projectId: string;
  eligible: boolean;
  onError: (message: string) => void;
}

export function PublishButton({ projectId, eligible, onError }: PublishProps) {
  const [snapshot, setSnapshot] = useState<WorkSnapshot>();
  const [publishedId, setPublishedId] = useState<string>();
  const [showDialog, setShowDialog] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const opening = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const link = publishedId ? new URL('/p/' + publishedId, location.origin).href : '';

  useEffect(() => {
    const request = new AbortController();
    const unsubscribe = onProjectPublication(({ projectId: owner, workId }) => {
      if (owner === projectId) setPublishedId(workId);
    });
    void projectPublication(projectId, request.signal).then((id) => {
      if (id && !request.signal.aborted) setPublishedId(id);
    }).catch(() => undefined);
    return () => {
      unsubscribe();
      request.abort();
      opening.current?.abort();
      pending.current?.abort();
    };
  }, [projectId]);

  useEffect(() => {
    if (showDialog) dialog.current?.showModal();
  }, [showDialog]);

  async function open(): Promise<void> {
    if ((!eligible && !link) || opening.current) return;
    setCopied(false);
    setError('');
    if (link) {
      setShowDialog(true);
      return;
    }
    const request = new AbortController();
    opening.current = request;
    try {
      // 另一个标签页可能刚完成发布，展示确认前再读取一次当前项目的链接。
      const id = await projectPublication(projectId, request.signal);
      if (request.signal.aborted) return;
      if (id) {
        setPublishedId(id);
        setShowDialog(true);
        return;
      }
      // 从同一份已提交记录冻结版本和业务数据，确认后编辑不会改变待发布内容。
      const project = await readProject(projectId);
      const current = project.versions.find((version) => version.id === project.currentId);
      const status = project.runs.at(-1)?.status;
      if (!current || status === RunStatus.Running || status === RunStatus.Comparing) throw new Error();
      if (request.signal.aborted) return;
      setSnapshot({ title: current.artifact.title, html: current.artifact.html, data: project.data });
      setShowDialog(true);
    } catch {
      if (!request.signal.aborted) onError(t('publishUnavailable'));
    } finally {
      opening.current = null;
    }
  }

  async function publish(): Promise<void> {
    if (!snapshot || publishedId || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError('');
    try {
      const id = await projectPublication(projectId, request.signal, snapshot);
      if (id && !request.signal.aborted) setPublishedId(id);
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
    setSnapshot(undefined);
    setShowDialog(false);
  }

  return <>
    <button type="button" className={`button ${link ? 'soft' : 'primary'} publish-button`} disabled={!link && !eligible} onClick={() => void open()}>
      {link ? <Check size={15}/> : <Globe2 size={15}/>} {link ? t('published') : t('publish')}
    </button>
    {showDialog && <dialog ref={dialog} className="publish-dialog" aria-labelledby="publish-title" onCancel={(event) => {
      event.preventDefault();
      close();
    }}>
      <div className="publish-content">
        <span className="sample-symbol"><Globe2 size={19}/></span>
        <h2 id="publish-title">{link ? t('publishDone') : t('publishTitle')}</h2>
        {link ? <input className="publish-link" aria-label={t('publishLink')} readOnly value={link}
          onFocus={(event) => event.currentTarget.select()}/>
          : <><strong className="publish-work-title">{snapshot?.title}</strong><p>{t('publishScope')}</p></>}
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
