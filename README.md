# Atoms Mini

Atoms Mini 把自然语言需求变成可直接试用的网页应用。它提供对话、运行预览、代码下载、两路比较、版本恢复和作品发布。项目与应用数据先保存到浏览器，在线时同步至匿名工作区的云备份。

打开 [Atoms Mini 在线工作区](https://atoms-mini.ljx94nb.workers.dev/)，点击「试用示例」即可操作。真实生成的可用状态和当前模型以页面显示为准。

## 体验路径

1. 在首页选择一条需求或输入自己的想法，点击「开始生成」。真实生成使用当前配置的火山方舟模型。
2. 在右侧试用应用。提交第二条需求继续修改，也可以在「版本历史」试用旧产物或将其恢复为新版本。
3. 选择「两路赛马」，用同一需求比较两个生成方向。两个候选可独立操作，采用后加载正式项目的数据。
4. 点击「查看代码」或「下载 HTML」。下载的文件可以直接打开，并通过文件所在浏览器支持的存储保存本地数据。
5. 在当前作品的工具栏点击「发布」，确认将作品源码和当前业务数据生成公开快照，再复制链接。访客无需登录即可打开，后续修改会保留旧链接的内容。
6. 在侧栏点击项目行旁的删除按钮并确认，会清理本机项目及私有云备份。离线时会在下次联网或打开时补删。已发布的作品链接继续可访问。
7. 「试用示例」会打开明确标注的预生成待办，支持添加、完成、筛选、删除和刷新恢复。真实生成关闭或页面加载后断网时也可使用。回放与真实项目分别保存。

## 本地运行

需要 Node.js 22.12+。

```bash
npm ci
npm run build
npm run dev -- --local --ip 127.0.0.1 --port 48214
```

打开浏览器访问 `http://127.0.0.1:48214`。默认配置可直接运行示例。要在本地使用方舟真实生成，将 `.dev.vars.example` 复制为 `.dev.vars` 并填入自己的密钥，启用 `GENERATION_ENABLED`。重启 Worker 后访问 `/api/health` 检查状态。

启用本地云备份和作品发布时，运行带独立写入开关的本地 Worker。

```bash
npm run dev -- --local --ip 127.0.0.1 --port 48214 \
  --var WORKSPACE_SYNC_ENABLED:true --var PUBLISHING_ENABLED:true
```

## 发布到 Cloudflare Workers

### 首次部署公开示例

```bash
npx wrangler login
npm run deploy
```

仓库配置默认关闭真实生成，首次部署即可体验示例。

### 启用作品发布、云备份和真实生成

首次启用前，运行 `npx wrangler secret put LLM_API_KEY` 将方舟密钥写入 Cloudflare Secret。后续更新生产版本时显式指定生成开关和当前模型角色。

```bash
npm run build
npx wrangler deploy --var GENERATION_ENABLED:true --var GENERATION_MODEL_ROLE:primary \
  --var WORKSPACE_SYNC_ENABLED:true --var PUBLISHING_ENABLED:true
```

主模型为豆包 Seed 2.1 Lite（`doubao-seed-2-1-lite-260915`），备用模型为 DeepSeek V4.1 Flash Economy（`deepseek-v4-1-flash-economy-261017`）。二者共用同一个方舟账号、密钥与北京端点，对应 `wrangler.jsonc` 的 `LLM_MODEL` 和 `LLM_BACKUP_MODEL`。在方舟账号开通备用模型后，可显式切换。

```bash
npm run build
npx wrangler deploy --var GENERATION_ENABLED:true --var GENERATION_MODEL_ROLE:backup \
  --var WORKSPACE_SYNC_ENABLED:true --var PUBLISHING_ENABLED:true
```

恢复主模型时，重新执行主模型部署命令。每次生成只调用部署时选定的模型。使用 `/api/health` 核对生成启停、模型名和赛马模式。如果需要顺序执行赛马，在所选模型的部署命令中追加 `--var COMPARISON_SEQUENTIAL:true`，保留 `GENERATION_ENABLED:true`。方舟账号总额度耗尽时，沿用现有部署参数并将 `GENERATION_ENABLED` 改为 `false` 即可暂停真实生成，继续体验示例回放。

公开生成按 Cloudflare 接入地点和客户端 IP 分别近似限流，每分钟约四次。每次请求有输入、输出与时间上限。一次产品操作最多发起两个候选和一次有诊断的修复。账户侧的调用量通过模型平台额度和 Worker 开关管理。 [Cloudflare 限流文档](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

需要暂停云写入时，保持线上生成开关、当前模型角色和两个 SQLite 绑定，分别将 `WORKSPACE_SYNC_ENABLED` 或 `PUBLISHING_ENABLED` 改为 `false` 后重新部署。读取已有项目备份和公开作品仍可使用。维护者可运行 `npx wrangler secret put PUBLISHED_WORKS_BLOCKED_IDS` 维护公开作品屏蔽名单。按提示输入用逗号分隔的全部待屏蔽作品 ID。同一次提交会替换已有名单。后续部署继续沿用 Worker Secret，屏蔽作品的读取应保持 404。

回滚代码时使用支持 `atoms-mini` IndexedDB v3 且能识别云端项目删除标记的版本，并保留 SQLite 绑定和公开、私有读取入口。仍打开旧版工作区的标签页需要刷新。旧客户端无法打开已升级的本地项目数据库。

## 验证

```bash
npm test
npm run typecheck
npm run build
npx playwright install chromium
npm run test:browser
```

浏览器回归脚本默认连接 `127.0.0.1:48214`，可通过 `ATOMS_TEST_URL` 复用其他环境。脚本拦截生成 API，覆盖两轮修改、恢复、两个候选隔离、一路失败、两个项目独立恢复待保存版本、HTML 文件直接打开、离线回放和 390px 响应式。该脚本验证界面和交互状态。Worker 单测使用模拟的上游响应，生产模型需要使用公开工作区独立实测。

人工快速走查可从以下路径开始。

- 待办应用能添加、完成、筛选、删除，页面刷新后重新读到修改结果。
- 分摊应用输入 ¥120 和 3 人，显示每人 ¥40，并可保存记录。
- 活动邀请页可筛选议程并切换报名状态。
- 在待办中留一条记录，再两次追加修改，核对已有数据和历史恢复。
- 赛马试用方案 A 后打开方案 B，再采用 B，确认正式视图没有候选的试用数据。
- 发布一个带测试数据的作品，用无痕窗口打开链接，核对初始数据与可操作性。访客操作只在当前页面生效，刷新读取发布时的数据。
- 项目显示「已同步」后，保留 `atoms-mini-identity` 仅清除 `atoms-mini` IndexedDB，再打开工作区，核对项目、版本和数据恢复。新浏览器的私有工作区独立。
- 断网编辑并重新连接，核对本机数据仍可使用且随后完成同步。

## 运行边界

- 生成源码先通过 HTML 结构、JavaScript 语法及启动检查，然后进入仅授予脚本权限的 iframe。CSP 约束主要资源加载和网络请求，宿主拒绝来自旧实例或其他窗口的存储消息。浏览器对 iframe 自身导航的防护能力因版本而异，宿主在预览实例离开时断开桥接。
- 正式项目的业务数据通过有限 JSON 消息保存在 IndexedDB，线上通过独立匿名凭证备份至 Cloudflare。每项目云同步请求最大 4 MiB，超限时本机保留全部内容。浏览器身份凭证清除后，新的浏览器身份无法自动认领原备份。候选和历史预览使用临时数据副本。独立 HTML 导出包含存储适配器和应用代码，业务数据在文件里重新初始化。浏览器无法写入文件存储时，本次打开仍可操作。
- 模型服务收到需求和迭代所用的应用源码。修复请求另附预定义的失败类别。业务记录保存在本机和私有云备份。只有在发布确认时选择的作品快照及其业务数据会随公开链接分享。方舟凭证仅由 Worker 请求方舟时使用。
