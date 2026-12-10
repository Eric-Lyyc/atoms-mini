import { createRoot } from 'react-dom/client';
import { App } from './App';
import { PublishedWorkPage } from './PublishedWorkPage';
import './styles.css';

const container = document.getElementById('root');
const path = location.pathname;
const shared = /^\/p(?:\/|$)/.test(path);
const workId = /^\/p\/([^/]+)$/.exec(path)?.[1] ?? '';
if (container) createRoot(container).render(shared ? <PublishedWorkPage id={workId}/> : <App/>);
