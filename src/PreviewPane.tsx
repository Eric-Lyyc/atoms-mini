import { useEffect, useRef } from 'react';
import { mountPreview, type DataValue } from './preview';

interface PreviewPaneProps {
  html: string;
  initialData: DataValue;
  onSave?: (next: DataValue) => Promise<void>;
  onReady?: () => void;
  onError?: (message: string) => void;
  title: string;
  className?: string;
}

export function PreviewPane(props: PreviewPaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const { html, title, className } = props;

  useEffect(() => {
    if (!host.current) return;
    const { initialData } = latest.current;
    let dispose: (() => void) | undefined;
    try {
      dispose = mountPreview(host.current, {
        html,
        initialData,
        title,
        onSave: async (next) => { await latest.current.onSave?.(next); },
        onReady: () => latest.current.onReady?.(),
        onError: (message) => latest.current.onError?.(message),
      });
    } catch (error) {
      latest.current.onError?.(error instanceof Error ? error.message : String(error));
    }
    // 正式数据写入会更新上层状态。保留同一帧的焦点与交互，版本和重载由 React key 切换。
    return dispose;
  }, [html, title]);

  return <div className={className ? `preview-pane ${className}` : 'preview-pane'} ref={host} />;
}
