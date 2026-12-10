import { useEffect, useState } from 'react';
import { ArrowUpRight, Globe2, Sparkles } from 'lucide-react';
import { UUID_PATTERN, type WorkSnapshot } from './cloudProtocol';
import { cloudJson, CloudErrorCode, CloudRequestError } from './cloudWorkspace';
import { t } from './copy';
import { PreviewPane } from './PreviewPane';

enum LoadState {
  Pending = 'pending',
  Ready = 'ready',
  Missing = 'missing',
  Failed = 'failed',
}

export function PublishedWorkPage({ id }: { id: string }) {
  const [state, setState] = useState(LoadState.Pending);
  const [work, setWork] = useState<WorkSnapshot>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!UUID_PATTERN.test(id)) {
      setState(LoadState.Missing);
      return;
    }
    const request = new AbortController();
    setState(LoadState.Pending);
    void cloudJson<WorkSnapshot>('/api/works/' + id, { method: 'GET' }, request.signal).then((entry) => {
      if (request.signal.aborted) return;
      if (typeof entry.title !== 'string' || typeof entry.html !== 'string' || !Object.hasOwn(entry, 'data')) {
        throw new Error();
      }
      setWork(entry);
      setState(LoadState.Ready);
    }).catch((error) => {
      if (!request.signal.aborted) {
        setState(error instanceof CloudRequestError && error.code === CloudErrorCode.NotFound ? LoadState.Missing : LoadState.Failed);
      }
    });
    return () => request.abort();
  }, [id, attempt]);

  useEffect(() => {
    if (work) document.title = work.title + ' · Atoms Mini';
  }, [work]);

  return <div className="published-shell">
    <header className="masthead">
      <a className="brand" href="/">
        <span className="logo"><Sparkles size={19} strokeWidth={1.8}/></span><b>Atoms Mini</b>
      </a>
      {state === LoadState.Ready && work && <h1 className="published-title">{work.title}</h1>}
      <div className="header-right"><span className="small-tag">{t('sharedWork')}</span></div>
    </header>
    <main className="published-canvas canvas">
      {state === LoadState.Ready && work ? <div className="app-window published-window">
        <PreviewPane key={attempt} html={work.html} title={work.title} initialData={work.data}
          onError={() => setState(LoadState.Failed)}/>
      </div> : <div className="empty-stage" role={state === LoadState.Pending ? 'status' : undefined}>
        <span>{state === LoadState.Pending ? <i className="spinner"/> : <Globe2 size={25}/>}</span>
        <h1>{state === LoadState.Pending ? t('sharedLoading') : state === LoadState.Missing ? t('sharedMissing') : t('sharedFailed')}</h1>
        {state === LoadState.Failed && <button type="button" className="button primary" onClick={() => setAttempt((value) => value + 1)}>{t('retry')}</button>}
        {state === LoadState.Missing && <a className="button soft" href="/">{t('sharedBack')}<ArrowUpRight size={15}/></a>}
      </div>}
    </main>
  </div>;
}
