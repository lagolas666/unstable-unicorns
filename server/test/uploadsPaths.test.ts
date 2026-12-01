import path from 'path';
import { spawnSync } from 'child_process';

const serverDir = path.resolve(__dirname, '..');
const projectDir = path.resolve(serverDir, '..');

// Отдельный процесс позволяет проверить настоящий cwd без изменения cwd Jest.
const probe = `
  const path = require('path');
  const { uploadsDir } = require(path.join(process.env.SERVER_DIR, 'src/utils/uploads'));
  process.stdout.write(uploadsDir);
`;

describe('каталог загрузок', () => {
  it('остаётся одним и тем же при запуске из корня проекта и server', () => {
    const run = (cwd: string) => spawnSync(process.execPath, [
      '-r', path.join(serverDir, 'node_modules/ts-node/register/transpile-only'), '-e', probe,
    ], { cwd, env: { ...process.env, SERVER_DIR: serverDir, TS_NODE_PROJECT: path.join(serverDir, 'tsconfig.json') }, encoding: 'utf8' });
    const fromRoot = run(projectDir);
    const fromServer = run(serverDir);
    expect(fromRoot.status).toBe(0);
    expect(fromRoot.stderr).toBe('');
    expect(fromServer.status).toBe(0);
    expect(fromServer.stderr).toBe('');
    expect(fromRoot.stdout).toBe(path.join(serverDir, 'uploads'));
    expect(fromServer.stdout).toBe(fromRoot.stdout);
  });
});
