import {
  assembleHtml, BRIDGE_NAMESPACE, BridgeMessage, DATA_LIMIT, decodeData, encodeData,
  PreviewStage, PreviewValidationError, validateSource, type DataValue,
} from './previewRuntime';

export { PreviewStage, PreviewValidationError, type DataValue } from './previewRuntime';

const READY_TIMEOUT = 3500;
const VALIDATION_TIMEOUT = 5000;

interface RuntimeConfig {
  namespace: string;
  id: string;
  storageKey: string | null;
  limit: number;
  names: typeof BridgeMessage;
  requireReady: boolean;
}

interface PreviewMessage {
  namespace: string;
  instanceId: string;
  messageId: number;
  type: BridgeMessage;
  payload?: unknown;
  error?: string;
}

interface PreviewOptions {
  html: string;
  initialData: DataValue;
  title: string;
  onSave?: (next: DataValue) => Promise<void>;
  onReady?: () => void;
  onError?: (message: string) => void;
  requireReady?: boolean;
}

interface AtomsDataApi {
  load(): Promise<DataValue>;
  save(value: DataValue): Promise<void>;
  ready(): void;
}

interface FrameNavigationEvent extends Event {
  destination?: { sameDocument?: boolean };
}

function installRuntime(config: RuntimeConfig, encode: typeof encodeData) {
  const { namespace, id, storageKey, names, limit } = config;
  const publish = window.parent.postMessage.bind(window.parent);
  const pending = new Map<number, {
    resolve: (data: DataValue) => void;
    reject: (error: Error) => void;
    timer: number;
  }>();
  let memoryValue = 'null';
  let lastId = 0;
  let memoryOnly = false;
  let appReady = false;
  let bridgeReady = false;
  let sentReady = false;

  // 运行层可序列化到同一份 HTML 中。方法写法也避免编译器为内部函数注入外部名称助手。
  const bridge = {
    ready() {
      if (storageKey !== null || !bridgeReady || sentReady || (config.requireReady && !appReady)) return;
      sentReady = true;
      // 支持运行中上报的同步错误与已排队的 Promise rejection，再通知宿主启动完成。
      window.setTimeout(() => bridge.send(names.Ready, ++lastId), 0);
    },
    send(type: BridgeMessage, messageId: number, payload?: unknown) {
      publish({ namespace, instanceId: id, messageId, type, payload }, '*');
    },
    request(type: BridgeMessage, payload?: string): Promise<DataValue> {
      if (pending.size >= 32) return Promise.reject(new Error('Too many pending storage requests.'));
      return new Promise((resolve, reject) => {
        const messageId = ++lastId;
        const timer = window.setTimeout(() => {
          pending.delete(messageId);
          reject(new Error('The application storage did not respond.'));
        }, 3000);
        pending.set(messageId, { resolve, reject, timer });
        bridge.send(type, messageId, payload);
      });
    },
    report(error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      bridge.send(names.Error, ++lastId, message.slice(0, 700));
    },
    submit(form: HTMLFormElement, button: HTMLButtonElement | HTMLInputElement | null) {
      if (!form.noValidate && !button?.formNoValidate && !form.reportValidity()) return;
      form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: button }));
    },
  };

  const atomsData: AtomsDataApi = {
    ready() {
      appReady = true;
      bridge.ready();
    },
    async load() {
      if (storageKey === null) return bridge.request(names.Load);
      if (memoryOnly) return JSON.parse(memoryValue) as DataValue;
      try {
        const stored = localStorage.getItem(storageKey);
        if (stored !== null && stored.length <= limit) {
          memoryValue = encode(JSON.parse(stored), limit);
        }
      } catch {
        // 某些浏览器会阻止 file: 访问 localStorage，仍允许此次打开后的完整操作。
        memoryOnly = true;
      }
      return JSON.parse(memoryValue) as DataValue;
    },
    async save(value) {
      const serialized = encode(value, limit);
      if (storageKey === null) {
        await bridge.request(names.Save, serialized);
        return;
      }
      memoryValue = serialized;
      if (memoryOnly) return;
      try {
        localStorage.setItem(storageKey, serialized);
      } catch {
        // 写入不可用时，后续读取也走同一份内存，避免旧的持久化值覆盖刚保存的数据。
        memoryOnly = true;
      }
    },
  };
  Object.defineProperty(window, 'AtomsData', { value: Object.freeze(atomsData), enumerable: true });
  if (storageKey !== null) return;

  window.addEventListener('message', (event: MessageEvent<PreviewMessage>) => {
    const reply = event.data;
    if (event.source !== window.parent || reply?.namespace !== namespace || reply.instanceId !== id || reply.type !== names.Result) return;
    const entry = pending.get(reply.messageId);
    if (!entry) return;
    pending.delete(reply.messageId);
    window.clearTimeout(entry.timer);
    if (reply.error) {
      entry.reject(new Error(reply.error));
      return;
    }
    try {
      entry.resolve(typeof reply.payload === 'string' ? JSON.parse(reply.payload) as DataValue : null);
    } catch {
      entry.reject(new Error('The application storage response was invalid.'));
    }
  });
  window.addEventListener('error', (event) => {
    if (event instanceof ErrorEvent) bridge.report(event.error ?? event.message);
  });
  window.addEventListener('unhandledrejection', (event) => bridge.report(event.reason));
  window.addEventListener('securitypolicyviolation', (event) => {
    bridge.report(`The browser blocked a resource by ${event.violatedDirective}.`);
  });
  window.addEventListener('pagehide', () => bridge.send(names.Invalidate, ++lastId), { once: true });

  // 禁止应用连向另一个文档。缺少 Navigation API 的浏览器仍由 sandbox、CSP 和宿主加载事件收口。
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener('navigate', (event) => {
    if (!(event as FrameNavigationEvent).destination?.sameDocument && event.cancelable) {
      event.preventDefault();
      bridge.report('The app tried to leave its own document.');
    }
  });
  window.addEventListener('click', (event) => {
    for (const target of event.composedPath()) {
      if (!(target instanceof Element) || !['a', 'area'].includes(target.localName)) continue;
      const href = target.getAttribute('href') ?? target.getAttribute('xlink:href');
      if (href !== null && !href.startsWith('#')) event.preventDefault();
      break;
    }
  }, true);
  // Chromium 的表单沙箱会在原生 submit 事件之前拦截。只转发页内事件，实际提交仍由沙箱禁止。
  window.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    const button = event.composedPath().find((target): target is HTMLButtonElement | HTMLInputElement =>
      (target instanceof HTMLButtonElement && target.type === 'submit')
      || (target instanceof HTMLInputElement && ['submit', 'image'].includes(target.type)));
    if (button?.form && !button.disabled) {
      event.preventDefault();
      bridge.submit(button.form, button);
    }
  });
  const implicitInputTypes = ['text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number'];
  window.addEventListener('keydown', (event) => {
    const field = event.target;
    if (event.defaultPrevented || event.isComposing || event.key !== 'Enter' || !(field instanceof HTMLInputElement)
      || !implicitInputTypes.includes(field.type) || !field.form) return;
    const controls = Array.from(field.form.elements);
    const hasSubmitButton = controls.some((control) =>
      (control instanceof HTMLButtonElement && control.type === 'submit')
      || (control instanceof HTMLInputElement && ['submit', 'image'].includes(control.type)));
    const fieldCount = controls.filter((control) => control instanceof HTMLInputElement && implicitInputTypes.includes(control.type)).length;
    if (!hasSubmitButton && fieldCount === 1) {
      event.preventDefault();
      bridge.submit(field.form, null);
    }
  });
  // CSP 不覆盖所有浏览器的 WebRTC 网络通道。
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    if (name in window) Object.defineProperty(window, name, { value: undefined });
  }
  window.addEventListener('load', () => {
    // 新模型产物必须在自己的业务初始化完成后握手。兼容性的回放版本只验证文档启动和桥读。
    void atomsData.load().then(() => {
      bridgeReady = true;
      if (config.requireReady) bridge.ready();
      else window.setTimeout(bridge.ready, 120);
    }, bridge.report);
  }, { once: true });
}

function inline(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function runtimeHtml(html: string, instanceId: string, storageKey: string | null, requireReady = false): string {
  const config: RuntimeConfig = {
    namespace: BRIDGE_NAMESPACE,
    id: instanceId,
    storageKey,
    limit: DATA_LIMIT,
    names: BridgeMessage,
    requireReady,
  };
  return assembleHtml(html, `(${installRuntime.toString()})(${inline(config)}, (${encodeData.toString()}));`);
}

export function standaloneHtml(html: string, identity: string): string {
  validateSource(html);
  return runtimeHtml(html, '', `atoms-mini-export:${identity}`);
}

export async function validateHtml(html: string, background = true): Promise<void> {
  if (!background || typeof Worker === 'undefined') return validateSource(html);
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./validate.worker.ts', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => finish(new PreviewValidationError(PreviewStage.Html, 'The source check timed out.')), VALIDATION_TIMEOUT);
    function finish(error?: Error) {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error);
      else resolve();
    }
    worker.onmessage = ({ data }: MessageEvent<{ stage?: PreviewStage; message?: string }>) => {
      if (data.stage && data.message) finish(new PreviewValidationError(data.stage, data.message));
      else finish();
    };
    worker.onerror = () => finish(new PreviewValidationError(PreviewStage.Html, 'The source checker could not start.'));
    worker.postMessage(html);
  });
}

function describe(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 700);
}

export function mountPreview(host: HTMLElement, options: PreviewOptions): () => void {
  validateSource(options.html);
  const frame = document.createElement('iframe');
  frame.title = options.title;
  frame.className = 'preview-frame';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  const instanceId = crypto.randomUUID();
  frame.srcdoc = runtimeHtml(options.html, instanceId, null, options.requireReady);

  let saved = encodeData(options.initialData, DATA_LIMIT);
  let active = true;
  let ready = false;
  let loaded = false;
  let hasLoadedData = false;
  let lastId = 0;
  let queued = 0;
  let queue = Promise.resolve();
  const readyTimer = window.setTimeout(() => fail('The app did not finish starting.'), READY_TIMEOUT);

  function dispose() {
    active = false;
    window.clearTimeout(readyTimer);
    window.removeEventListener('message', receive);
    frame.removeEventListener('load', onFrameLoad);
    frame.remove();
  }

  function fail(message: string) {
    if (!active) return;
    dispose();
    options.onError?.(message);
  }

  function onFrameLoad() {
    if (loaded) {
      fail('The app left its initial document.');
      return;
    }
    loaded = true;
  }

  function reply(messageId: number, payload: string, error?: string) {
    if (!active) return;
    frame.contentWindow?.postMessage({
      namespace: BRIDGE_NAMESPACE,
      instanceId,
      messageId,
      type: BridgeMessage.Result,
      payload,
      error,
    }, '*');
  }

  function receive(event: MessageEvent<PreviewMessage>) {
    // srcdoc 使用不透明源。窗口、随机实例 ID 和递增消息序号共同限制写入通道。
    if (!active || event.source !== frame.contentWindow || event.origin !== 'null') return;
    const message = event.data;
    if (message?.namespace !== BRIDGE_NAMESPACE || message.instanceId !== instanceId
      || !Number.isSafeInteger(message.messageId) || message.messageId <= lastId) return;
    lastId = message.messageId;
    if (message.type === BridgeMessage.Invalidate) {
      fail('The app left its initial document.');
      return;
    }
    if (message.type === BridgeMessage.Error && typeof message.payload === 'string') {
      const error = message.payload.slice(0, 700);
      if (!ready) fail(error);
      else options.onError?.(error);
      return;
    }
    if (message.type === BridgeMessage.Ready && hasLoadedData && loaded && !ready) {
      ready = true;
      window.clearTimeout(readyTimer);
      options.onReady?.();
      return;
    }
    if (message.type !== BridgeMessage.Load && message.type !== BridgeMessage.Save) return;
    if (queued >= 32) {
      reply(message.messageId, 'null', 'Too many pending storage requests.');
      return;
    }

    // 写入与后续读取按接收顺序完成，已切换的实例不会继续处理排队请求。
    let value: DataValue;
    if (message.type === BridgeMessage.Save) {
      try {
        value = decodeData(message.payload);
      } catch (error) {
        reply(message.messageId, 'null', describe(error));
        return;
      }
    }
    queued += 1;
    queue = queue.then(async () => {
      try {
        if (!active) return;
        if (message.type === BridgeMessage.Load) {
          hasLoadedData = true;
          reply(message.messageId, saved);
          return;
        }
        await options.onSave?.(value);
        saved = encodeData(value, DATA_LIMIT);
        reply(message.messageId, 'null');
      } catch (error) {
        reply(message.messageId, 'null', describe(error));
      } finally {
        queued -= 1;
      }
    });
  }

  frame.addEventListener('load', onFrameLoad);
  window.addEventListener('message', receive);
  host.append(frame);
  return dispose;
}

export async function checkBoot(html: string, initialData: DataValue, signal?: AbortSignal, requireReady = true): Promise<void> {
  signal?.throwIfAborted();
  const host = document.createElement('div');
  // 保持独立的可布局文档，使响应式应用在启动检查时仍取得有效的视口尺寸。
  host.style.cssText = 'position:fixed;left:-200vw;top:0;width:900px;height:650px;pointer-events:none';
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('inert', '');
  document.body.append(host);
  let dispose: (() => void) | undefined;
  let abort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      dispose = mountPreview(host, {
        html,
        initialData,
        title: 'Application boot check',
        requireReady,
        onReady: resolve,
        onError: (message) => reject(new PreviewValidationError(PreviewStage.Boot, message)),
      });
      if (signal?.aborted) abort();
    });
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    dispose?.();
    host.remove();
  }
}
