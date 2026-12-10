import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { PreviewStage, PreviewValidationError, standaloneHtml, validateHtml } from './preview';
import { DATA_LIMIT, decodeData, encodeData } from './previewRuntime';

const page = (body: string, head = '') =>
  `<!doctype html><html><head><title>Example</title>${head}</head><body>${body}</body></html>`;

test('checks classic HTML and reports the stage and actionable source error', async () => {
  await validateHtml(page('<form><input required><button>Add</button></form><script>document.querySelector("form").addEventListener("submit", event => event.preventDefault());</script>'));
  await assert.rejects(validateHtml(page('<main>App</main><script>const x = ;</script>')),
    (error: unknown) => error instanceof PreviewValidationError && error.stage === PreviewStage.Script && /Inline script/.test(error.message));
  await assert.rejects(validateHtml(page('<script type="module">export {};</script><main>App</main>')), /classic inline scripts/);
  await assert.rejects(validateHtml(page('<button onclick="start()">Start</button>')), /addEventListener/);
});

test('validates resource references after parsing HTML and CSS', async () => {
  await validateHtml(page('<a href="#view">View</a><img alt="" src="data:image/png;base64,eA=="><div id="view">View</div>'));
  await assert.rejects(validateHtml(page('<template><img alt="" src="https://example.test/picture.png"></template><p>App</p>')), /embedded image/);
  await assert.rejects(validateHtml(page('<a href="&#104;ttps://example.test">Leave</a>')), /in-document fragment/);
  await assert.rejects(validateHtml(page('<main>App</main>', '<style>@import "https://example.test/style.css";</style>')), /@import/);
  await assert.rejects(validateHtml(page('<form action="https://example.test/submit"><button>Submit</button></form>')), /in-document fragment/);
});

test('bounds nested business data as finite JSON measured in UTF-8', () => {
  assert.equal(encodeData('a'.repeat(DATA_LIMIT - 2), DATA_LIMIT).length, DATA_LIMIT);
  assert.throws(() => encodeData('表'.repeat(DATA_LIMIT / 2), DATA_LIMIT), /64 KiB/);
  assert.throws(() => encodeData({ count: NaN }, DATA_LIMIT), /finite JSON/);
  assert.throws(() => encodeData({ count: undefined }, DATA_LIMIT), /finite JSON/);
  assert.throws(() => encodeData(Array(1), DATA_LIMIT), /empty slots/);
  assert.throws(() => decodeData('[[1e309]]'), /finite JSON/);
  assert.deepEqual(decodeData('{"tasks":[{"done":false}]}'), { tasks: [{ done: false }] });
});

test('standalone export inserts a single policy and keeps app data in memory if file writes fail', async () => {
  const exported = standaloneHtml(page('<main>App</main><script>window.AtomsData.load();</script>'), 'project-a');
  assert.equal(exported, standaloneHtml(page('<main>App</main><script>window.AtomsData.load();</script>'), 'project-a'));
  assert.equal(exported.match(/Content-Security-Policy/g)?.length, 1);
  assert.match(exported, /form-action 'none'/);
  assert.ok(exported.indexOf('Content-Security-Policy') < exported.indexOf('window.AtomsData.load();'));

  const window = { parent: { postMessage() {} } };
  const localStorage = {
    getItem() { return '{"count":1}'; },
    setItem() { throw new Error('File storage is read-only'); },
  };
  const context = createContext({ window, localStorage, TextEncoder });
  const bootstrap = exported.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(bootstrap);
  runInContext(bootstrap, context);
  assert.equal(await runInContext('window.AtomsData.load().then(JSON.stringify)', context), '{"count":1}');
  await runInContext('window.AtomsData.save({ count: 2 })', context);
  assert.equal(await runInContext('window.AtomsData.load().then(JSON.stringify)', context), '{"count":2}');
});
