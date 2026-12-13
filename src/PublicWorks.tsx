import { useEffect, useState } from 'react';
import { ArrowUpRight, Globe2 } from 'lucide-react';
import type { PublicWorkList } from './cloudProtocol';
import { cloudJson, onProjectPublication } from './cloudWorkspace';
import { t } from './copy';

export function PublicWorks() {
  const [query, setQuery] = useState<{ cursor: string | null }>({ cursor: null });
  const [page, setPage] = useState<PublicWorkList>({ works: [], cursor: null });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  function load(cursor: string | null) {
    setFailed(false);
    setLoading(true);
    setQuery({ cursor });
  }

  useEffect(() => onProjectPublication(() => load(null)), []);
  useEffect(() => {
    const request = new AbortController();
    const suffix = query.cursor ? '?cursor=' + encodeURIComponent(query.cursor) : '';
    void cloudJson<PublicWorkList>('/api/works' + suffix, { method: 'GET' }, request.signal).then((result) => {
      if (request.signal.aborted) return;
      setPage((previous) => ({
        works: query.cursor ? [...previous.works, ...result.works] : result.works,
        cursor: result.cursor,
      }));
    }).catch(() => {
      if (!request.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => request.abort();
  }, [query]);

  return <section className="recent public-works" aria-labelledby="public-works-title" aria-busy={loading}>
    <h2 id="public-works-title">{t('sharedWork')}</h2>
    {page.works.length > 0 && <ul className="recent-grid">
      {page.works.map(({ id, title }) => <li key={id}>
        <a className="recent-item" href={'/p/' + id}><Globe2 size={17} aria-hidden="true"/>
          <span>{title}</span><ArrowUpRight size={14} aria-hidden="true"/>
        </a>
      </li>)}
    </ul>}
    {loading && <p className="public-work-message" role="status">{t('publicWorksLoading')}</p>}
    {failed ? <div className="public-work-message" role="status">{t('publicWorksFailed')}{' '}
      <button type="button" className="button soft" onClick={() => load(query.cursor)}>{t('retry')}</button>
    </div> : !loading && (page.cursor ? <button type="button" className="button soft public-work-more"
      onClick={() => load(page.cursor)}>{t('publicWorksMore')}</button>
      : page.works.length === 0 && <p className="public-work-message">{t('publicWorksEmpty')}</p>)}
  </section>;
}
