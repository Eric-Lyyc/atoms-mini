import { spawnSync } from 'node:child_process';

// 从部署脚本自己的工作树读取分支，避免继承调用目录中的 Git 分支。
const branch = spawnSync('git', ['branch', '--show-current'], {
  cwd: new URL('..', import.meta.url),
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
});

if (branch.status !== 0 || branch.stdout.trim() !== 'main') {
  console.error('生产部署只能从 main 分支执行。请切换并同步 main 后再执行 npm run deploy。');
  process.exitCode = 1;
}
