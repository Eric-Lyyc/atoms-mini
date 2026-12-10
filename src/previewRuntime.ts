import { parse as parseScript } from 'acorn';
import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';

export type DataValue = null | boolean | number | string | DataValue[] | { [key: string]: DataValue };

export enum PreviewStage {
  Html = 'HTML',
  Script = 'Script',
  Boot = 'Boot',
}

export class PreviewValidationError extends Error {
  readonly stage: PreviewStage;

  constructor(stage: PreviewStage, message: string) {
    super(`[${stage}] ${message}`);
    this.name = 'PreviewValidationError';
    this.stage = stage;
  }
}

export enum BridgeMessage {
  Load = 'load',
  Save = 'save',
  Ready = 'ready',
  Error = 'error',
  Result = 'result',
  Invalidate = 'invalidate',
}

export const BRIDGE_NAMESPACE = 'atoms-mini-preview';
export const DATA_LIMIT = 64 * 1024;
const HTML_LIMIT = 512 * 1024;
const encoder = new TextEncoder();
const blockedTags = new Set([
  'applet', 'base', 'embed', 'frame', 'frameset', 'iframe', 'link', 'object', 'portal', 'fencedframe',
  'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set',
]);
const urlAttributes = new Set([
  'action', 'archive', 'background', 'cite', 'classid', 'codebase', 'data', 'formaction', 'href',
  'icon', 'longdesc', 'manifest', 'ping', 'poster', 'profile', 'src', 'srcdoc', 'srcset', 'usemap',
]);
const svgCssAttributes = new Set([
  'clip-path', 'fill', 'filter', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'mask', 'stroke',
]);
const blockedScriptNames = new Set([
  'localStorage', 'sessionStorage', 'indexedDB', 'fetch', 'XMLHttpRequest', 'WebSocket',
  'EventSource', 'Worker', 'SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'eval', 'Function', 'postMessage',
]);
const imageData = /^data:image\/(?:avif|bmp|gif|jpeg|png|webp|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;[^,]*)?,/i;
const fragmentUrl = /^#[^\s]*$/;

type Element = DefaultTreeAdapterTypes.Element;

function rejectHtml(message: string): never {
  throw new PreviewValidationError(PreviewStage.Html, message);
}

function checkCss(css: string) {
  // CSS 转义与注释可改变关键字的实际含义，先按浏览器规则还原再检查资源地址。
  const decoded = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(
    /\\(?:([\da-f]{1,6})\s?|([\s\S]))/gi,
    (_match, hex: string | undefined, escaped: string | undefined) =>
      hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff)) : escaped ?? '',
  );
  if (/@import\b|\b(?:-webkit-)?image-set\s*\(/i.test(decoded)) {
    rejectHtml('Styles must embed their resources. Remove @import and image-set().');
  }
  for (const match of decoded.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3]).trim();
    if (!fragmentUrl.test(value) && !imageData.test(value)) {
      rejectHtml('CSS url() must use an in-document fragment or an embedded image.');
    }
  }
}

interface ScriptNode {
  type?: string;
  name?: string;
  value?: unknown;
  key?: ScriptNode;
  property?: ScriptNode;
  object?: ScriptNode;
  computed?: boolean;
  [key: string]: unknown;
}

function checkJavaScript(source: string, description: string) {
  try {
    const ast = parseScript(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
    }) as unknown as ScriptNode;
    const pending: Array<{ node: ScriptNode; parent?: ScriptNode; field?: string }> = [{ node: ast }];
    while (pending.length) {
      const { node, parent, field } = pending.pop()!;
      if (node.type === 'ImportExpression') throw new Error('Dynamic imports are unavailable.');
      if (node.type === 'Identifier') {
        const objectProperty = (parent?.type === 'Property' && field === 'key' && !parent.computed)
          || (parent?.type === 'MemberExpression' && field === 'property' && !parent.computed);
        if (!objectProperty && node.name === 'location') {
          throw new Error('Document navigation is unavailable. Change the displayed view in place.');
        }
        if (!objectProperty && node.name && blockedScriptNames.has(node.name)) {
          throw new Error(`${node.name} is unavailable. Store business data with window.AtomsData.`);
        }
      }
      if (node.type === 'MemberExpression') {
        const rootName = node.object?.name;
        const property = node.computed ? node.property?.value : node.property?.name;
        if (rootName && ['window', 'globalThis', 'self', 'document', 'top', 'parent', 'navigator'].includes(rootName)) {
          if (typeof property === 'string' && ['location', 'navigation', 'open', 'sendBeacon', 'cookie', 'opener', 'parent', 'top', 'write', 'writeln'].includes(property)) {
            throw new Error('Document navigation and external requests are unavailable.');
          }
          if (typeof property === 'string' && blockedScriptNames.has(property)) {
            throw new Error(`${property} is unavailable. Store business data with window.AtomsData.`);
          }
        }
      }
      for (const [key, child] of Object.entries(node)) {
        if (Array.isArray(child)) {
          for (const part of child) if (part?.type) pending.push({ node: part, parent: node, field: key });
        } else if (child && typeof child === 'object' && 'type' in child) {
          pending.push({ node: child as ScriptNode, parent: node, field: key });
        }
      }
    }
  } catch (error) {
    throw new PreviewValidationError(PreviewStage.Script, `${description}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkElement(element: Element) {
  const tag = element.tagName.toLowerCase();
  if (blockedTags.has(tag)) rejectHtml(`Remove <${tag}>. The app must be self-contained.`);
  if (tag === 'meta' && element.attrs.some((attr) => attr.name === 'http-equiv')) {
    rejectHtml('Remove <meta http-equiv>. The runtime controls the document policy.');
  }
  const source = () => element.childNodes.map((child) => child.nodeName === '#text' && 'value' in child ? child.value : '').join('');
  if (tag === 'script') {
    const type = element.attrs.find((attr) => attr.name === 'type')?.value.trim().toLowerCase();
    if (type && type !== 'text/javascript' && type !== 'application/javascript' && type !== 'application/json') {
      rejectHtml('Use classic inline scripts. Module scripts and import maps are unavailable.');
    }
    if (type !== 'application/json') checkJavaScript(source(), 'Inline script');
  }
  if (tag === 'style') checkCss(source());
  for (const { name, value } of element.attrs) {
    if (name === 'is' || name === 'target' || name === 'formtarget' || name === 'download') {
      rejectHtml(`Remove the ${name} attribute. The app stays inside its document.`);
    }
    if (name.startsWith('on')) rejectHtml(`Replace the ${name} attribute with addEventListener in a classic inline script.`);
    if (name === 'style' || svgCssAttributes.has(name)) checkCss(value);
    if (!urlAttributes.has(name)) continue;
    const url = value.trim();
    if (['href', 'usemap', 'action', 'formaction'].includes(name) && fragmentUrl.test(url)) continue;
    if ((['img', 'image', 'input', 'video'].includes(tag)) && (['src', 'href', 'poster'].includes(name)) && imageData.test(url)) continue;
    rejectHtml(`<${tag}> with ${name} must use an in-document fragment or an embedded image.`);
  }
}

export function validateSource(html: string): void {
  if (!html.trim()) rejectHtml('The generated app is empty.');
  if (html.length > HTML_LIMIT || encoder.encode(html).byteLength > HTML_LIMIT) {
    rejectHtml('The generated HTML exceeds 512 KiB.');
  }
  let parseError = '';
  const doc = parse(html, {
    onParseError: (error) => {
      if (!parseError && error.code !== 'missing-doctype') {
        parseError = `${error.code} at line ${error.startLine}, column ${error.startCol}`;
      }
    },
  });
  if (parseError) rejectHtml(`Invalid markup: ${parseError}.`);
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [...doc.childNodes];
  let hasContent = false;
  while (pending.length) {
    const node = pending.pop()!;
    if (!('tagName' in node)) continue;
    checkElement(node);
    if (node.tagName === 'body') {
      hasContent = node.childNodes.some((child) =>
        ('tagName' in child && !['script', 'style', 'template', 'meta'].includes(child.tagName))
        || ('value' in child && Boolean(child.value.trim())));
    }
    pending.push(...node.childNodes);
    // 模板中的节点可以在运行时被实例化，校验范围与普通 DOM 一致。
    if (node.tagName === 'template' && 'content' in node) {
      pending.push(...(node as DefaultTreeAdapterTypes.Template).content.childNodes);
    }
  }
  if (!hasContent) rejectHtml('The generated app has no body content.');
}

// 此函数的源码也运行在 iframe 及离线文件中，必须完整封装，不能引用模块级变量。
export function encodeData(value: unknown, limit: number): string {
  const visiting = new Set<object>();
  let approximateSize = 0;
  const tree = {
    verify(next: unknown, depth: number): void {
      approximateSize += 1;
      if (depth > 64 || approximateSize > limit) throw new Error('Business data exceeds its size or nesting limit.');
      if (next === null || typeof next === 'boolean') return;
      if (typeof next === 'number' && Number.isFinite(next)) return;
      if (typeof next === 'string') {
        approximateSize += next.length;
        if (approximateSize > limit) throw new Error('Business data exceeds 64 KiB.');
        return;
      }
      if (typeof next !== 'object' || next === null || visiting.has(next)) {
        throw new Error('Business data must contain finite JSON values.');
      }
      const array = Array.isArray(next);
      if (!array && Object.getPrototypeOf(next) !== Object.prototype && Object.getPrototypeOf(next) !== null) {
        throw new Error('Business data must contain plain JSON objects.');
      }
      if (Object.getOwnPropertySymbols(next).length) throw new Error('Business data must contain finite JSON values.');
      visiting.add(next);
      const keys = array ? Object.keys(next) : Object.getOwnPropertyNames(next);
      if (array && next.length !== keys.length) throw new Error('Business data arrays cannot contain empty slots.');
      for (const key of keys) {
        const entry = Object.getOwnPropertyDescriptor(next, key);
        if (!entry || !('value' in entry) || !entry.enumerable
          || (array && (!/^\d+$/.test(key) || String(Number(key)) !== key || Number(key) >= next.length))) {
          throw new Error('Business data must contain finite JSON values.');
        }
        if (!array) approximateSize += key.length;
        tree.verify(entry.value, depth + 1);
      }
      visiting.delete(next);
    },
  };
  tree.verify(value, 0);
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > limit) throw new Error('Business data exceeds 64 KiB.');
  return json;
}

export function decodeData(value: unknown): DataValue {
  if (typeof value !== 'string' || value.length > DATA_LIMIT || encoder.encode(value).byteLength > DATA_LIMIT) {
    throw new Error('Business data exceeds 64 KiB.');
  }
  const data: unknown = JSON.parse(value);
  encodeData(data, DATA_LIMIT);
  return data as DataValue;
}

const policy = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function assembleHtml(html: string, bootstrap: string): string {
  // 使用无 DOM 的解析器组装，避免把不可信资源插入宿主文档或让浏览器预加载它们。
  const doc = parse(html);
  const root = doc.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'html')!;
  const head = root.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'head')!;
  const trusted = parse(`<!doctype html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><script>${bootstrap}</script></head>`);
  const trustedRoot = trusted.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'html')!;
  const trustedHead = trustedRoot.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'head')!;
  head.childNodes.unshift(...trustedHead.childNodes);
  const output = serialize(doc);
  return output.startsWith('<!DOCTYPE html>') ? output : `<!DOCTYPE html>\n${output}`;
}
