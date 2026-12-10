import { spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url);

function git(args) {
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      SSH_ASKPASS_REQUIRE: 'never',
    },
    timeout: 15_000,
  });
}

function stop(message) {
  console.error(message);
  process.exit(1);
}

// 先核对部署脚本所在工作树，再查询远端，避免使用可能落后的本地远端跟踪引用。
const branch = git(['branch', '--show-current']);
if (branch.status !== 0 || branch.stdout.trim() !== 'main') {
  stop('生产部署只能从 main 分支执行。请切换到 main 后重试。');
}

const status = git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
if (status.status !== 0 || status.stdout.length > 0) {
  stop('生产部署需要干净的工作树。请处理 main 上的修改、暂存与未跟踪文件。');
}

const head = git(['rev-parse', '--verify', 'HEAD']);
if (head.status !== 0) {
  stop('无法确认本地 main 的提交。请检查工作树后重试。');
}

const remote = git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main']);
const match = remote.status === 0
  && /^([0-9a-f]{40}|[0-9a-f]{64})\s+refs\/heads\/main$/.exec(remote.stdout.trim());
if (!match) {
  stop('无法确认远端 main。请检查 Git 连接后重试。');
}

if (head.stdout.trim() !== match[1]) {
  stop('本地提交与远端 main 不一致。请将已验收的改动合入 GitHub main，并同步本地 main 后重试。');
}
