import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const rootDir = process.cwd();
const outDir = path.join(rootDir, 'build', 'appsail');

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, relPath), 'utf8'));
}

function writeJson(absPath, data) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function copyDir(srcAbs, destAbs) {
  fs.cpSync(srcAbs, destAbs, { recursive: true, dereference: true });
}

console.log('1. Generating Prisma Client & building server workspaces...');
execSync('npm run db:generate', { stdio: 'inherit', cwd: rootDir });
execSync('npm --workspace=@parking/shared run build', { stdio: 'inherit', cwd: rootDir });
execSync('npm --workspace=@parking/database run build', { stdio: 'inherit', cwd: rootDir });
execSync('npm --workspace=@parking/local-server run build', { stdio: 'inherit', cwd: rootDir });

console.log('2. Preparing AppSail bundle at build/appsail...');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

copyDir(path.join(rootDir, 'apps/local-server/dist'), path.join(outDir, 'dist'));
copyDir(path.join(rootDir, 'packages/shared/dist'), path.join(outDir, 'packages/shared/dist'));
copyDir(path.join(rootDir, 'packages/database/dist'), path.join(outDir, 'packages/database/dist'));
fs.mkdirSync(path.join(outDir, 'prisma'), { recursive: true });
fs.copyFileSync(
  path.join(rootDir, 'packages/database/prisma/schema.prisma'),
  path.join(outDir, 'prisma/schema.prisma')
);

const sharedPkg = readJson('packages/shared/package.json');
const dbPkg = readJson('packages/database/package.json');
const serverPkg = readJson('apps/local-server/package.json');

writeJson(path.join(outDir, 'packages/shared/package.json'), {
  name: sharedPkg.name,
  version: sharedPkg.version,
  private: true,
  type: 'module',
  main: './dist/index.js',
  exports: { '.': { default: './dist/index.js' } },
  dependencies: sharedPkg.dependencies ?? {},
});

const dbDeps = { ...(dbPkg.dependencies ?? {}) };
dbDeps['@parking/shared'] = 'file:../shared';

writeJson(path.join(outDir, 'packages/database/package.json'), {
  name: dbPkg.name,
  version: dbPkg.version,
  private: true,
  type: 'module',
  main: './dist/index.js',
  exports: { '.': { default: './dist/index.js' } },
  dependencies: dbDeps,
});

const mergedDeps = {
  ...(sharedPkg.dependencies ?? {}),
  ...(dbPkg.dependencies ?? {}),
  ...(serverPkg.dependencies ?? {}),
};
for (const key of Object.keys(mergedDeps)) {
  if (key.startsWith('@types/') || key === 'typescript' || key.startsWith('@parking/')) {
    delete mergedDeps[key];
  }
}
mergedDeps['@parking/shared'] = 'file:./packages/shared';
mergedDeps['@parking/database'] = 'file:./packages/database';

writeJson(path.join(outDir, 'package.json'), {
  name: 'parking-appsail-api',
  version: '1.0.0',
  private: true,
  type: 'module',
  main: './dist/index.js',
  engines: {
    node: '>=20.0.0',
  },
  scripts: {
    start: 'node dist/index.js',
  },
  dependencies: mergedDeps,
});

fs.writeFileSync(
  path.join(outDir, 'prisma.config.ts'),
  `export default {
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgresql://postgres:placeholder@127.0.0.1:5432/parking_local',
  },
};
`,
  'utf8'
);

console.log('3. Installing production dependencies into build/appsail/node_modules...');
execSync('npm install --omit=dev --no-audit --no-fund', { stdio: 'inherit', cwd: outDir });

// Replace Windows directory junctions for local workspace packages with real copies
// so Catalyst AppSail packaging preserves @parking/shared and @parking/database on Linux.
for (const pkgName of ['shared', 'database']) {
  const targetDir = path.join(outDir, 'node_modules', '@parking', pkgName);
  const srcDir = path.join(outDir, 'packages', pkgName);
  fs.rmSync(targetDir, { recursive: true, force: true });
  copyDir(srcDir, targetDir);
}

console.log('4. Copying generated Prisma Client into build/appsail/node_modules/.prisma...');
const rootDotPrisma = path.join(rootDir, 'node_modules', '.prisma');
const destDotPrisma = path.join(outDir, 'node_modules', '.prisma');
if (!fs.existsSync(rootDotPrisma)) {
  throw new Error('Root node_modules/.prisma was not generated. Run npm run db:generate first.');
}
copyDir(rootDotPrisma, destDotPrisma);

// Remove Windows-only native query engine DLL if present so the Linux bundle stays lean
const winEngine = path.join(destDotPrisma, 'client', 'query_engine-windows.dll.node');
if (fs.existsSync(winEngine)) {
  fs.rmSync(winEngine, { force: true });
}

fs.rmSync(path.join(outDir, 'prisma.config.ts'), { force: true });

console.log('Self-contained AppSail bundle ready at:', outDir);
