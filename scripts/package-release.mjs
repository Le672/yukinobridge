import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version)) throw new Error('Invalid release version');
if (!process.env.npm_execpath) throw new Error('Run through npm run release:package');
const run = (file, args, cwd = root, capture = false) => execFileSync(file, args, {
  cwd, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8',
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 16 * 1024 * 1024,
});
const dirty = run('git', ['status', '--porcelain', '--untracked-files=normal'], root, true).trim();
if (dirty) throw new Error('Commit all source changes before packaging a release');
const commit = run('git', ['rev-parse', 'HEAD'], root, true).trim();
const output = join(root, 'artifacts', 'release', `v${pkg.version}`);
await mkdir(output, { recursive: true });
if ((await readdir(output)).length) throw new Error('Release output already exists; use a new version or move the existing output');
const tempRoot = process.platform === 'win32' ? join(tmpdir(), 'opencode') : tmpdir();
await mkdir(tempRoot, { recursive: true });
const staging = await mkdtemp(join(tempRoot, 'yukinobridge-release-'));
const folder = `yukinobridge-${pkg.version}`;
const runtime = join(staging, folder);
const artifacts = [];
try {
  await mkdir(runtime);
  for (const name of ['dist', 'web', 'docs', 'examples', 'README.md', 'yukinobridge.example.json']) {
    await cp(join(root, name), join(runtime, name), { recursive: true });
  }
  await mkdir(join(runtime, 'scripts'));
  await cp(join(root, 'scripts', 'smoke.mjs'), join(runtime, 'scripts', 'smoke.mjs'));
  await cp(join(root, 'docs', 'distribution.md'), join(runtime, 'START-HERE.md'));
  const { devDependencies: _dev, scripts: _scripts, ...runtimePackage } = pkg;
  runtimePackage.scripts = { start: 'node dist/cli.js', demo: 'node dist/cli.js --demo', smoke: 'node scripts/smoke.mjs' };
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  delete lock.packages[''].devDependencies;
  for (const [name, entry] of Object.entries(lock.packages)) if (name && entry.dev) delete lock.packages[name];
  await writeFile(join(runtime, 'package.json'), `${JSON.stringify(runtimePackage, null, 2)}\n`);
  await writeFile(join(runtime, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  await writeFile(join(runtime, 'BUILD-INFO.json'), `${JSON.stringify({ name: pkg.name, version: pkg.version,
    commit, nodeRequirement: pkg.engines.node, nodeBundled: false, productionDependenciesBundled: true }, null, 2)}\n`);
  run(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], runtime);
  const installed = await readdir(join(runtime, 'node_modules'));
  const allowed = new Set([...Object.keys(pkg.dependencies), '.package-lock.json', '.bin']);
  for (const name of installed) if (!allowed.has(name)) throw new Error(`Unexpected runtime dependency: ${name}`);
  run(process.execPath, ['scripts/smoke.mjs'], runtime);
  run(process.execPath, ['dist/cli.js', '--help'], runtime);

  const archive = async (name, create) => {
    const path = join(output, name); await create(path);
    artifacts.push({ name, bytes: (await stat(path)).size,
      sha256: createHash('sha256').update(await readFile(path)).digest('hex') });
  };
  await archive(`yukinobridge-${pkg.version}-runtime.zip`, path => {
    if (process.platform === 'win32') run('tar.exe', ['-a', '-c', '-f', path, '-C', staging, folder]);
    else run('zip', ['-q', '-r', path, folder], staging);
  });
  await archive(`yukinobridge-${pkg.version}-runtime.tar.gz`, path => {
    run('tar', ['-czf', path, '-C', staging, folder]);
  });
  await archive(`yukinobridge-${pkg.version}-source.zip`, path => {
    run('git', ['archive', '--format=zip', `--prefix=${folder}/`, `--output=${path}`, commit]);
  });
  const verify = join(staging, 'extracted'); await mkdir(verify);
  run('tar', ['-xzf', join(output, `yukinobridge-${pkg.version}-runtime.tar.gz`), '-C', verify]);
  const extracted = join(verify, folder);
  run(process.execPath, ['scripts/smoke.mjs'], extracted);
  const inventory = run('tar', ['-tzf', join(output, `yukinobridge-${pkg.version}-runtime.tar.gz`)], root, true).split(/\r?\n/).filter(Boolean);
  if (inventory.some(path => /(^|\/)(?:\.git|\.env[^/]*|data|yukinobridge\.json|test)(?:\/|$)/.test(path)))
    throw new Error('Private or development files found in runtime archive');
  const manifest = { name: pkg.name, version: pkg.version, tag: `v${pkg.version}`, commit,
    nodeRequirement: pkg.engines.node, nodeBundled: false, platforms: ['Windows', 'Linux', 'macOS'],
    verification: ['production dependency install', 'staged runtime smoke', 'compiled CLI help', 'extracted runtime smoke'],
    artifacts };
  const manifestPath = join(output, 'release-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const checksums = [...artifacts, { name: 'release-manifest.json',
    sha256: createHash('sha256').update(await readFile(manifestPath)).digest('hex') }];
  await writeFile(join(output, 'SHA256SUMS.txt'), `${checksums.map(a => `${a.sha256}  ${a.name}`).join('\n')}\n`);
  console.log(JSON.stringify({ output, commit, assets: [...artifacts.map(a => a.name), 'release-manifest.json', 'SHA256SUMS.txt'] }, null, 2));
} finally { await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
