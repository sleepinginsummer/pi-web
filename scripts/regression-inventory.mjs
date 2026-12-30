// 只读清点本地 Git 引用。历史测试文件的名字只作线索，不能证明当前仍有对应断言。
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const cwd = fileURLToPath(new URL('../', import.meta.url));
function git(...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).trimEnd();
}
const revisions = (...refs) => new Set(git('rev-list', ...refs).split('\n'));
const fork = revisions('HEAD');
const upstream = revisions('v0.26.1');
const rows = git('log', '--all', 'HEAD', '--format=%x1e%H%x00%s%x00', '--name-only', '-z', '--no-renames')
  .split(/\x1e(?=[a-f0-9]{40}\0)/).slice(1).map(record => {
    const [id, title, ...paths] = record.split('\0');
    const files = paths.map(path => path.replace(/^\n/, '')).filter(Boolean);
    const scope = fork.has(id) ? 'fork' : upstream.has(id) ? 'upstream' : 'other';
    const candidate = /\b(?:fix(?:es|ed|ing)?|bugs?|bugfix|regressions?|revert|hotfix)\b|修复|修正|纠正|避免|防止|回归|解决|修补/i.test(title);
    return { id, title, scope, candidate, files, testsChanged: files.filter(f => /\.test\.[cm]?[jt]sx?$|^e2e\/.*\.mjs$/.test(f)), properties: [] };
  });
if (rows.length !== revisions('--all', 'HEAD').size) throw new Error('历史清单不完整，检查 Git 日志格式');
// 对照历史新增的命名测试和当前工作树。只读取文本，不运行旧版本代码。
const currentTests = new Map();
const testName = /^\s*(?:test|it)\(\s*(["'`])(.+?)\1\s*,/;
for (const file of globSync('{app,lib,hooks,components,public}/**/*.test.mjs', { cwd })) {
  const source = readFileSync(join(cwd, file), 'utf8');
  const names = source.split('\n').map(line => line.match(testName)?.[2]).filter(Boolean);
  currentTests.set(file.replaceAll('\\', '/'), new Set(names));
}
const byId = new Map(rows.map(row => [row.id, row]));
const patches = git('log', '--all', 'HEAD', '--format=%x1e%H', '--no-renames', '--no-ext-diff', '--no-textconv', '-U0', '--', '*.test.mjs');
let row;
let path;
for (const line of patches.split('\n')) {
  if (line.startsWith('\x1e')) {
    row = byId.get(line.slice(1));
    path = undefined;
  } else if (line.startsWith('diff --git ')) path = undefined;
  else if (line.startsWith('+++ b/')) path = line.slice(6);
  else if (row && path && line.startsWith('+')) {
    const name = line.slice(1).match(testName)?.[2];
    if (name && currentTests.get(path)?.has(name)) (row.sameNameTests ??= []).push({ file: path, name });
  }
}
// 只统计测试标题中显式标注的提交。标签代表有相关性质，不能表示一个提交里的全部缺陷已覆盖。
for (const [file, names] of currentTests) {
  if (!file.endsWith('.property.test.mjs')) continue;
  for (const title of names) {
    for (const [hash] of title.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
      const matches = rows.filter(row => row.id.startsWith(hash));
      if (matches.length !== 1) throw new Error(`${file} 提交号不存在或不唯一 ${hash}`);
      matches[0].properties.push({ file, title });
    }
  }
}
const args = process.argv.slice(2);
if (args.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2));
} else if (args.includes('--pending')) {
  for (const row of rows) if (row.candidate && !row.properties.length) console.log(row.scope, row.id, row.title);
} else {
  console.log('浅克隆', git('rev-parse', '--is-shallow-repository'));
  for (const scope of ['fork', 'upstream', 'other']) {
    const group = rows.filter(row => row.scope === scope);
    const candidates = group.filter(row => row.candidate);
    console.log(scope, { commits: group.length, candidates: candidates.length,
      changedTests: candidates.filter(row => row.testsChanged.length).length,
      sameNameTests: candidates.filter(row => row.sameNameTests?.length).length,
      linkedCandidates: candidates.filter(row => row.properties.length).length,
      linkedCommits: group.filter(row => row.properties.length).length });
  }
}
