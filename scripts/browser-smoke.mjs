import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const service = process.env.ATOMS_TEST_URL ?? 'http://127.0.0.1:48214';
const screenshotDir = 'output/playwright';
const fixture = await readFile(new URL('../src/samples/studio.html', import.meta.url), 'utf8');
const browser = await chromium.launch({ executablePath: process.env.ATOMS_CHROMIUM_PATH });
const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, acceptDownloads: true });
const page = await context.newPage();
const requests = [];
const publications = new Map();
const raceModels = { a: 'browser-fixture-a', b: 'browser-fixture-b' };
const healthFixture = { ok: true, generationEnabled: true, planningEnabled: true, model: 'browser-fixture', raceModels };
const homeTitle = '用一句话，造一个应用。';
page.setDefaultTimeout(6000);
page.on('pageerror', (error) => console.error('Browser runtime:', error.message));
let turn = 0;
let mode = 'single';

function sandbox(which = 0) {
  return page.frameLocator('.stage-pane iframe.preview-frame').nth(which);
}

async function click(name) {
  await page.getByRole('button', { name, exact: true }).click();
}

async function goHome() {
  await click('Atoms Mini');
  await page.getByRole('heading', { name: homeTitle, exact: true }).waitFor();
}

async function send(prompt, action) {
  const field = page.getByRole('textbox', { name: '描述你想做的应用' });
  await field.fill(prompt);
  await click(action);
}

async function addTask(name, which = 0) {
  await sandbox(which).getByRole('textbox', { name: '新任务' }).fill(name);
  await sandbox(which).getByRole('button', { name: '添加任务' }).click();
  try {
    await sandbox(which).getByRole('checkbox', { name, exact: true }).waitFor();
  } catch (error) {
    const frames = await page.locator('iframe.preview-frame').evaluateAll((nodes) => nodes.map((node) => ({
      title: node.title, hiddenCheck: !!node.closest('[inert]'),
    })));
    const status = await sandbox(which).getByRole('status').allTextContents().catch(() => []);
    const workspaceAlerts = await page.getByRole('alert').allTextContents();
    console.error('Task save failed', { frames, status, workspaceAlerts });
    throw error;
  }
}

function modelOutput(req) {
  let heading = ['第一版任务板', '深色任务板', '带优先级任务板', '恢复后任务板'][turn];
  if (mode === 'pending-saves') heading = req.prompt;
  if (req.direction !== 'single') heading = '候选 ' + req.direction.toUpperCase();
  const color = turn === 1 ? '#24312e' : '#20453b';
  const preview = fixture.replace('今天，做点小事。', heading).replace('#20453b', color);
  const failedStartup = req.action === 'repair' ? '' : "throw new Error('Local startup fixture: ' + data.tasks.at(-1).text);";
  const html = mode === 'unready' ? preview.replace('window.AtomsData.ready();', failedStartup) : preview;
  return {
    title: heading,
    plan: ['创建任务与完成状态'],
    summary: '浏览器回归模拟的应用已生成。',
    html,
    limitations: [],
  };
}

function event(name, payload) {
  return 'event: ' + name + '\ndata: ' + JSON.stringify(payload) + '\n\n';
}

try {
  await mkdir(screenshotDir, { recursive: true });
  // 两个独立项目的第一次版本提交分别失败，重试应使用已收到的响应而不再发起生成。
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    const failed = new Set();
    let failedComparison = false;
    IDBObjectStore.prototype.put = function(value, ...argumentsAfterValue) {
      const title = value?.versions?.at(-1)?.artifact?.title;
      const run = value?.runs?.at(-1);
      const request = put.call(this, value, ...argumentsAfterValue);
      if (!failedComparison && run?.prompt === '两路比较' && run.status === 'comparing') {
        failedComparison = true;
        this.transaction.abort();
      }
      if (typeof title === 'string' && /^保存重试 [AB]$/.test(title) && !failed.has(title)) {
        failed.add(title);
        this.transaction.abort();
      }
      return request;
    };
  });
  // 仅拦截测试浏览器的请求。此脚本不会向生产模型发付费调用。
  await page.route('**/api/health', (route) => route.fulfill({ json: healthFixture }));
  await page.route('**/api/workspace/projects/*/publication', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    assert.match(route.request().headers().authorization, /^Bearer /);
    if (route.request().method() === 'PUT' && !publications.has(id)) {
      publications.set(id, { id: crypto.randomUUID(), ...route.request().postDataJSON() });
    }
    await route.fulfill({ json: { id: publications.get(id)?.id ?? null } });
  });
  await page.route('**/api/generate', async (route) => {
    const payload = route.request().postDataJSON();
    requests.push(payload);
    if (mode === 'a-fails' && payload.direction === 'a') {
      await route.fulfill({status: 429, json: {code: 'upstream_rate_limited'}});
      return;
    }
    const html = JSON.stringify(modelOutput(payload));
    await route.fulfill({
      contentType: 'text/event-stream',
      body: event('delta', {text: html}) +
        event('done', {model: raceModels[payload.direction] ?? healthFixture.model, elapsedMs: 125, finishReason: 'stop', usage: { input: 25, output: 30 }}),
    });
  });

  await page.goto(service);
  await page.getByRole('heading', { name: homeTitle, exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '新建项目', exact: true }).count(), 0);
  await page.getByText('真实生成', {exact: true}).first().waitFor();
  await page.getByText('当前模型 · browser-fixture', { exact: true }).waitFor();
  const field = page.getByRole('textbox', { name: '描述你想做的应用' });
  await field.fill('创建我的任务板');
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(requests.length, 0);
  await click('开始生成');
  await sandbox().getByRole('heading', { name: '第一版任务板' }).waitFor();
  await sandbox().getByRole('checkbox', { name: '整理本周项目清单' }).waitFor();
  const mainProject = new URL(page.url()).hash;
  await addTask('保留业务数据');

  await page.setViewportSize({ width: 2560, height: 1440 });
  const preview = await page.locator('.workspace-preview .preview-frame').evaluate((frame) => {
    const canvas = frame.closest('.canvas');
    const rect = frame.getBoundingClientRect();
    return { height: rect.height, gap: canvas.getBoundingClientRect().bottom - rect.bottom,
      expectedGap: parseFloat(getComputedStyle(canvas).paddingBottom) + 1 };
  });
  assert.ok(preview.height > 1100);
  assert.ok(Math.abs(preview.gap - preview.expectedGap) < 2);
  await page.setViewportSize({ width: 1280, height: 850 });

  await click('已发布');
  const work = publications.get(mainProject.split('/')[1]);
  assert.equal(work.title, '第一版任务板');
  assert.equal(work.data, null);
  const workLink = page.getByRole('textbox', { name: '作品链接' });
  await workLink.waitFor();
  const href = await workLink.inputValue();
  assert.equal(new URL(href).pathname, '/p/' + work.id);
  await click('返回正式预览');
  await page.reload();
  await click('已发布');
  assert.equal(await workLink.inputValue(), href);
  assert.equal(await page.getByRole('link', { name: '打开作品' }).getAttribute('href'), href);
  assert.equal(await page.getByRole('button', { name: '确认发布' }).count(), 0);
  await click('返回正式预览');
  assert.equal(publications.size, 1);

  turn = 1;
  await send('换成深色主题', '发送修改');
  await sandbox().getByRole('heading', { name: '深色任务板' }).waitFor();
  await sandbox().getByRole('checkbox', { name: '保留业务数据' }).waitFor();
  turn = 2;
  await send('添加优先级入口', '发送修改');
  await sandbox().getByRole('heading', { name: '带优先级任务板' }).waitFor();
  await sandbox().getByRole('checkbox', { name: '保留业务数据' }).waitFor();
  assert.deepEqual(requests.map((req) => req.action), ['create', 'iterate', 'iterate']);
  assert.match(requests[1].html, /第一版任务板/);
  assert.match(requests[2].html, /深色任务板/);

  await click('版本历史');
  await page.getByRole('button', { name: /版本 1/ }).click();
  await sandbox().getByRole('heading', { name: '第一版任务板' }).waitFor();
  await click('查看代码');
  assert.match(await page.locator('pre code').textContent(), /第一版任务板/);
  await click('预览');
  await sandbox().getByRole('heading', { name: '带优先级任务板' }).waitFor();
  await click('版本历史');
  await page.getByRole('button', { name: /版本 1/ }).click();
  await addTask('历史临时数据');
  await click('恢复为新版本');
  await sandbox().getByRole('heading', { name: '第一版任务板' }).waitFor();
  await page.getByText('当前产物', { exact: true }).waitFor();
  await sandbox().getByRole('checkbox', { name: '保留业务数据' }).waitFor();
  assert.equal(await sandbox().getByRole('checkbox', { name: '历史临时数据' }).count(), 0);
  assert.equal(requests.length, 3);

  // 两个成功产物可独立试用。采用 B 后只看到正式数据，刷新后仍是 B。
  await click('两路赛马');
  mode = 'both-succeed';
  await send('两路比较', '发送修改');
  // 第一次候选事务失败时保留正式应用。重新保存已有两路候选，不再调用上游。
  await page.getByRole('button', { name: '放弃未保存版本' }).waitFor();
  await sandbox().getByRole('heading', { name: '第一版任务板' }).waitFor();
  assert.equal(requests.length, 5);
  await click('重试');
  await sandbox().getByRole('heading', { name: '候选 A' }).waitFor();
  await sandbox(1).getByRole('heading', { name: '候选 B' }).waitFor();
  assert.equal(requests.length, 5);
  assert.equal(requests.find(({ direction }) => direction === 'a').expectedModel, raceModels.a);
  assert.equal(requests.find(({ direction }) => direction === 'b').expectedModel, raceModels.b);
  await page.getByText(raceModels.a, { exact: true }).waitFor();
  await page.getByText(raceModels.b, { exact: true }).waitFor();
  await addTask('A 的试用数据');
  assert.equal(await sandbox(1).getByRole('checkbox', { name: 'A 的试用数据' }).count(), 0);
  await page.getByRole('button', { name: '采用此版本' }).nth(1).click();
  await page.getByText('当前产物', { exact: true }).waitFor();
  await page.reload();
  await sandbox().getByRole('heading', { name: '候选 B' }).waitFor();
  await sandbox().getByRole('checkbox', { name: '保留业务数据' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '两路赛马', exact: true }).getAttribute('aria-pressed'), 'true');
  const modifyButton = page.getByRole('button', { name: '发送修改', exact: true });
  assert.equal(await modifyButton.textContent(), '');
  assert.equal(await modifyButton.getAttribute('title'), '发送修改');
  assert.equal(await sandbox().getByRole('checkbox', { name: 'A 的试用数据' }).count(), 0);

  mode = 'a-fails';
  await click('两路赛马');
  await send('验证部分失败', '发送修改');
  await page.locator('.candidate .error').filter({ hasText: '模型服务达到限额，请稍后重试。' }).waitFor();
  await click('采用此版本');
  await page.getByText('当前产物', { exact: true }).waitFor();
  assert.equal(requests.length, 7);
  const further = requests.slice(3);
  assert.deepEqual(further.map((req) => req.direction).sort(), ['a', 'a', 'b', 'b']);
  assert.equal(further[0].prompt, further[1].prompt);
  assert.equal(further[2].prompt, further[3].prompt);

  // 初次异常包含本地任务名称，修复稿缺少就绪握手。最多修复一次且只发送宿主分类。
  mode = 'unready';
  await click('单路生成');
  await send('验证启动握手', '发送修改');
  await page.getByRole('alert').filter({ hasText: '生成内容未通过运行检查' }).waitFor({ timeout: 14000 });
  assert.equal(requests.length, 9);
  assert.deepEqual(requests.slice(-2).map((req) => req.action), ['iterate', 'repair']);
  const repairRequest = requests.at(-1);
  assert.equal(repairRequest.diagnostic, 'app_startup_failed');
  assert.equal(JSON.stringify(repairRequest).includes('保留业务数据'), false);
  await sandbox().getByRole('heading', { name: '候选 B' }).waitFor();

  await click('查看代码');
  const source = await page.locator('pre code').textContent();
  assert.match(source, /候选 B/);
  const download = page.waitForEvent('download');
  await click('下载 HTML');
  const filename = join(screenshotDir, 'browser-smoke-export.html');
  await (await download).saveAs(filename);
  assert.equal(await readFile(filename, 'utf8'), source);
  const standalone = await context.newPage();
  await standalone.goto(pathToFileURL(filename).href);
  await standalone.getByRole('textbox', { name: '新任务' }).fill('独立 HTML 操作');
  await standalone.getByRole('button', { name: '添加任务' }).click();
  await standalone.getByRole('checkbox', { name: '独立 HTML 操作' }).waitFor();
  await standalone.close();

  // 全新上下文首次打开后即断网，避免已下载的校验 Worker 掩盖回放依赖。
  const offline = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mobile = await offline.newPage();
  await mobile.goto(service);
  await mobile.getByRole('heading', { name: homeTitle, exact: true }).waitFor();
  await offline.setOffline(true);
  await mobile.getByRole('button', { name: '试用示例' }).click();
  const offlineFrame = mobile.frameLocator('.stage-pane iframe.preview-frame');
  await offlineFrame.getByRole('textbox', { name: '新任务' }).fill('离线回放数据');
  await offlineFrame.getByRole('button', { name: '添加任务' }).click();
  await offlineFrame.getByRole('checkbox', { name: '离线回放数据' }).waitFor();
  await mobile.screenshot({ path: join(screenshotDir, 'browser-smoke-mobile.png') });
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
  await offline.close();
  assert.equal(requests.length, 9);
  mode = 'pending-saves';
  await goHome();
  await send('保存重试 A', '开始生成');
  await page.getByRole('button', { name: '放弃未保存版本' }).waitFor();
  const projectA = new URL(page.url()).hash;
  await goHome();
  await send('保存重试 B', '开始生成');
  await page.getByRole('button', { name: '放弃未保存版本' }).waitFor();
  const projectB = new URL(page.url()).hash;
  assert.notEqual(projectA, projectB);
  await page.evaluate((hash) => { location.hash = hash; }, projectA);
  await page.waitForURL((url) => url.hash === projectA);
  await click('重试');
  await sandbox().getByRole('heading', { name: '保存重试 A' }).waitFor();
  await page.evaluate((hash) => { location.hash = hash; }, projectB);
  await page.waitForURL((url) => url.hash === projectB);
  await click('放弃未保存版本');
  await page.getByRole('alert').filter({ hasText: '本轮生成已中断' }).waitFor();
  assert.equal(requests.length, 11);

  // 留住 A 的一次真实项目列表快照，等 B 显示后再交回 A 的读取结果。
  await page.evaluate((lateHash) => {
    const getAll = IDBObjectStore.prototype.getAll;
    const oncomplete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    IDBObjectStore.prototype.getAll = function(...args) {
      const request = getAll.apply(this, args);
      if (location.hash !== lateHash) return request;
      IDBObjectStore.prototype.getAll = getAll;
      Object.defineProperty(this.transaction, 'oncomplete', {
        set(handler) {
          oncomplete.set.call(this, function(event) {
            window.releaseProjectLoad = () => handler.call(this, event);
          });
        },
      });
      return request;
    };
  }, projectA);
  await page.evaluate((hash) => { location.hash = hash; }, projectA);
  await page.waitForFunction(() => typeof window.releaseProjectLoad === 'function');
  await page.evaluate((hash) => { location.hash = hash; }, mainProject);
  await sandbox().getByRole('heading', { name: '候选 B' }).waitFor();
  await page.evaluate(async () => {
    window.releaseProjectLoad();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(new URL(page.url()).hash, mainProject);
  assert.equal(await sandbox().getByRole('heading', { name: '候选 B' }).isVisible(), true);
  assert.equal(await page.getByRole('alert').filter({ hasText: '本轮生成已中断' }).count(), 0);

  const recovery = await browser.newContext();
  try {
    const recoveryPage = await recovery.newPage();
    const projectId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const cloudProject = {
      id: projectId, title: '云端恢复样例', kind: 'replay', updated: 1, currentId: versionId,
      data: { tasks: [{ id: 'from-cloud', text: '从云端恢复的任务', done: false }] }, dataRevision: 4,
      versions: [{
        id: versionId, created: 1, artifact: { title: '云端恢复样例', plan: [], summary: '', html: fixture, limitations: [] },
        metrics: { model: '', elapsedMs: 0, checks: 3 },
      }],
      runs: [], messages: [],
    };
    let unavailable = true;
    await recoveryPage.route('**/api/workspace/projects/' + projectId, (route) => unavailable
      ? route.fulfill({ status: 503, json: { code: 'service_unavailable' } })
      : route.fulfill({ json: { revision: 2, mutationId: crypto.randomUUID(), project: cloudProject } }));
    await recoveryPage.goto(service + '/#project/' + projectId);
    const failure = recoveryPage.getByText('暂时无法从云端恢复此项目。请检查网络后重试。');
    await failure.waitFor();
    assert.equal(await recoveryPage.getByText('未找到此项目。').count(), 0);
    unavailable = false;
    await recoveryPage.getByRole('button', { name: '重试同步' }).click();
    await recoveryPage.frameLocator('.stage-pane iframe.preview-frame').getByRole('checkbox', { name: '从云端恢复的任务' }).waitFor();
    assert.equal(await failure.count(), 0);
  } finally {
    await recovery.close();
  }

  const removal = await browser.newContext();
  try {
    let deleteRequests = 0;
    let deletionAvailable = false;
    await removal.route('**/api/workspace/projects/**', (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleteRequests += 1;
      return deletionAvailable ? route.fulfill({ json: { deleted: true } })
        : route.fulfill({ status: 503, json: { code: 'service_unavailable' } });
    });
    const owner = await removal.newPage();
    await owner.goto(service);
    await owner.getByRole('button', { name: '试用示例' }).click();
    await owner.frameLocator('.stage-pane iframe').getByRole('textbox', { name: '新任务' }).waitFor();
    const observer = await removal.newPage();
    await observer.goto(owner.url());
    await observer.frameLocator('.stage-pane iframe').getByRole('textbox', { name: '新任务' }).waitFor();

    const remove = owner.getByRole('button', { name: '删除项目 Studio 待办', exact: true });
    await remove.click();
    const confirmation = owner.getByRole('dialog', { name: '删除项目' });
    await confirmation.getByText(/已发布的作品链接仍可访问/).waitFor();
    await confirmation.getByRole('button', { name: '取消' }).click();
    await owner.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '删除项目 Studio 待办');
    assert.equal(deleteRequests, 0);

    await removal.setOffline(true);
    await remove.click();
    await confirmation.getByRole('button', { name: '确认删除' }).click();
    await owner.getByRole('heading', { name: homeTitle, exact: true }).waitFor();
    await observer.getByRole('heading', { name: homeTitle, exact: true }).waitFor();
    await owner.getByText('1 个项目待从云端删除').waitFor();
    assert.equal(await remove.count(), 0);
    assert.equal(deleteRequests, 0);

    await owner.close();
    await observer.close();
    await removal.setOffline(false);
    const reopened = await removal.newPage();
    const failedDelete = reopened.waitForResponse((response) => response.request().method() === 'DELETE' && response.status() === 503);
    await reopened.goto(service);
    await reopened.getByText('1 个项目待从云端删除').waitFor();
    await failedDelete;
    deletionAvailable = true;
    await reopened.getByRole('button', { name: '重试删除' }).click();
    await reopened.getByText('1 个项目待从云端删除').waitFor({ state: 'hidden' });
    assert.equal(await reopened.getByRole('button', { name: '删除项目 Studio 待办', exact: true }).count(), 0);
  } finally {
    await removal.close();
  }

  const planning = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const planner = await planning.newPage();
    planner.setDefaultTimeout(6000);
    const planRequests = [];
    const builds = [];
    const prompt = '做一个团队费用分摊工具';
    const questions = [
      { id: 'audience', kind: 'single', prompt: '谁会使用这个工具？', options: [
        { id: 'team', label: '项目团队', description: '用参与人列表核对并结算团队支出。' },
        { id: 'self', label: '个人使用', description: '记录个人支出并计算每次分摊金额。' },
      ] },
      { id: 'reports', kind: 'multiple', prompt: '需要哪些输出？', options: [{ id: 'summary', label: '分摊汇总' }, { id: 'reconcile', label: '待核账列表' }] },
      { id: 'color', kind: 'single', prompt: '希望采用哪个配色？', options: [{ id: 'calm', label: '浅色' }, { id: 'bold', label: '深色' }] },
    ];
    const proposal = {
      title: '项目费用分摊方案',
      overview: '让团队共同核对并结算支出。',
      decisions: ['每笔支出由参与人分摊'],
      steps: ['录入费用后生成小组汇总'],
      acceptance: ['每个人的余额可以核对'],
    };
    await planner.route('**/api/health', (route) => route.fulfill({ json: healthFixture }));
    await planner.route('**/api/plan', async (route) => {
      const input = route.request().postDataJSON();
      planRequests.push(input);
      if (input.action === 'discover') return route.fulfill({ json: { type: 'questions', questions } });
      if (planRequests.length === 2) return route.fulfill({ status: 503, json: { code: 'upstream_unavailable' } });
      return route.fulfill({ json: { type: 'plan', plan: proposal } });
    });
    await planner.route('**/api/generate', async (route) => {
      builds.push(route.request().postDataJSON());
      const html = fixture.replace('今天，做点小事。', '费用工作台');
      await route.fulfill({
        contentType: 'text/event-stream',
        body: event('delta', { text: JSON.stringify({ title: '费用工作台', plan: [], summary: '费用分摊计划已实现。', html, limitations: [] }) }) +
          event('done', { model: healthFixture.model, elapsedMs: 80, finishReason: 'stop' }),
      });
    });

    await planner.goto(service);
    const planButton = (name) => planner.getByRole('button', { name, exact: true });
    assert.equal(await planButton('构建').getAttribute('aria-pressed'), 'true');
    await planButton('两路赛马').click();
    await planButton('计划').click();
    await planner.getByRole('textbox', { name: '描述你想做的应用' }).fill(prompt);
    await planButton('开始计划').click();
    await planner.getByText('用参与人列表核对并结算团队支出。', { exact: true }).waitFor();
    await planner.getByRole('radio', { name: '项目团队', exact: true }).check();
    await planButton('下一题').click();
    await planner.getByRole('checkbox', { name: '分摊汇总' }).check();
    await planner.getByRole('checkbox', { name: '其他' }).check();
    await planner.getByRole('textbox', { name: '请输入其他想法' }).fill('月度账单');
    await planButton('上一题').click();
    assert.equal(await planner.getByRole('radio', { name: '项目团队' }).isChecked(), true);
    await planButton('下一题').click();
    await planner.getByRole('checkbox', { name: '分摊汇总' }).waitFor();
    await planner.reload();
    await planner.getByRole('checkbox', { name: '分摊汇总' }).waitFor();
    assert.equal(await planner.getByRole('checkbox', { name: '分摊汇总' }).isChecked(), true);
    assert.equal(await planner.getByRole('textbox', { name: '请输入其他想法' }).inputValue(), '月度账单');
    assert.equal(planRequests.length, 1);
    await planButton('下一题').click();
    await planButton('跳过').click();
    await planButton('重试计划').waitFor();
    await planner.reload();
    await planButton('重试计划').waitFor();
    assert.equal(planRequests.length, 2);
    assert.equal(builds.length, 0);
    await planButton('重试计划').click();
    await planner.getByRole('heading', { name: proposal.title }).waitFor();
    assert.equal(planRequests.length, 3);
    assert.equal(planRequests[2].prompt, prompt);
    assert.equal(planRequests[2].answers.find(({ questionId }) => questionId === 'reports').other, '月度账单');
    assert.equal(planRequests[2].answers.find(({ questionId }) => questionId === 'color').skipped, true);
    assert.equal(builds.length, 0);
    await planner.reload();
    await planButton('批准并构建').click();
    await planner.frameLocator('.stage-pane iframe.preview-frame').getByRole('heading', { name: '费用工作台' }).waitFor();
    assert.equal(builds.length, 1);
    assert.equal(builds[0].prompt, prompt);
    assert.match(builds[0].planBrief, /月度账单/);
    assert.deepEqual(JSON.parse(builds[0].planBrief).answers[0].selected, [
      { label: '项目团队', description: '用参与人列表核对并结算团队支出。' },
    ]);
    await planner.reload();
    await planner.frameLocator('.stage-pane iframe.preview-frame').getByRole('heading', { name: '费用工作台' }).waitFor();
    assert.equal(builds.length, 1);
    assert.equal(await planner.evaluate(() => document.documentElement.scrollWidth), 390);
    await planButton('对话').click();
    const projectComposer = planner.locator('.chat-pane .composer');
    assert.equal(await projectComposer.getByRole('button', { name: '计划', exact: true }).getAttribute('aria-pressed'), 'true');
    await projectComposer.getByRole('button', { name: '构建', exact: true }).click();
    const raceChoice = projectComposer.getByRole('button', { name: '两路赛马', exact: true });
    await raceChoice.waitFor();
    assert.equal(await raceChoice.getAttribute('aria-pressed'), 'true');
    assert.ok(await projectComposer.locator('.composer-foot').evaluate((foot) => {
      const { top, bottom, right, left } = foot.getBoundingClientRect();
      return [...foot.querySelectorAll('button')].every((button) => {
        const rect = button.getBoundingClientRect();
        return rect.top >= top && rect.bottom <= bottom && rect.left >= left && rect.right <= right;
      }) && bottom - top <= 36;
    }));
  } finally {
    await planning.close();
  }

  console.log('Browser smoke passed: input/IME, save, two iterations, restore, compare A+B and partial failure, private data stays out of model repair, comparison and project save retries, current project survives stale load, file export, offline replay, 390px layout, sidebar cleanup, deep-link cloud recovery, cross-tab offline deletion retries, and mobile Plan approval/recovery.');
} catch (error) {
  console.error('Browser smoke error:', {
    url: page.url(),
    actions: requests.map(({ action, direction }) => ({ action, direction })),
    visibleText: (await page.locator('main').innerText().catch(() => '')).slice(-1600),
  });
  await page.screenshot({ path: join(screenshotDir, 'browser-smoke-error.png') }).catch(() => undefined);
  throw error;
} finally {
  await browser.close();
}
