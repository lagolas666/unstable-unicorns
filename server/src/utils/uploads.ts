import fs from 'fs';
import path from 'path';

// Ищем пакет сервера от расположения модуля, а не от рабочего каталога процесса.
function findServerDir(): string {
  let dir = __dirname;
  while (true) {
    const packageFile = path.join(dir, 'package.json');
    if (fs.existsSync(packageFile)) {
      const packageData = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { name?: string };
      if (packageData.name === 'uu-server') return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Не найден каталог пакета сервера');
    dir = parent;
  }
}

const serverDir = findServerDir();
export const uploadsDir = path.join(serverDir, 'uploads');
export const legacyUploadsDir = path.join(path.dirname(serverDir), 'uploads');
