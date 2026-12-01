import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ALLOWLIST } from '../upgrade.mjs';

// 桌面包由 work/package-backend.cjs 按固定清单复制，升级只替换 upgrade.mjs 白名单里的名字。
// 这里核对：后端各入口实际引用到的每个本地模块，都在打包清单和升级白名单里。新增模块只加一边时这里会失败。
const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packager = readFileSync(path.join(backend, '..', '..', 'package-backend.cjs'), 'utf8');
const files = JSON.parse(packager.match(/const files=(\[[^\]]*\])/)[1].replace(/'/g, '"'));
const folders = [...packager.matchAll(/fs\.cpSync\(path\.join\(source,'([^']+)'\)/g)].map(match => match[1]);
const topLevel = file => path.relative(backend, file).split(path.sep)[0];

function reachable(starts) {
  const seen = new Set(), queue = starts.map(file => path.join(backend, file));
  while (queue.length) {
    const file = queue.shift(); if (seen.has(file)) continue; seen.add(file);
    const text = readFileSync(file, 'utf8');
    const specifiers = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map(match => match[1]);
    for (const specifier of specifiers) {
      const target = path.resolve(path.dirname(file), specifier);
      if (!/\.m?js$/.test(target) || !existsSync(target) || !statSync(target).isFile()) continue;
      queue.push(target);
    }
  }
  return seen;
}

test('every local module the backend loads is packaged and upgradable', () => {
  assert(files.includes('documents.mjs') && folders.includes('documents'), 'the document parser ships with the desktop package');
  const modules = reachable(files.filter(file => file.endsWith('.mjs')));
  assert(modules.size > 10, 'the import walk found the backend: ' + modules.size);
  const names = new Set([...modules].map(topLevel));
  for (const name of names) {
    assert(files.includes(name) || folders.includes(name), `${name} is loaded but not copied by package-backend.cjs`);
    assert(DEFAULT_ALLOWLIST.includes(name), `${name} is loaded but not in the upgrade allowlist`);
  }
  // 解析子进程由 documents.mjs 按路径启动，不经过 import；它和它引用的模块也必须在 documents 目录里。
  const worker = reachable([path.join('documents', 'document-worker.mjs')]);
  for (const file of worker) assert.equal(topLevel(file), 'documents', path.relative(backend, file));
  assert(existsSync(path.join(backend, 'documents', 'cmaps', 'UniGB-UTF16-H.bcmap')), 'the Chinese CMap files are vendored');
});

test('everything the packager copies from the backend is also in the upgrade allowlist', () => {
  for (const name of [...files, ...folders.filter(name => name !== 'node_modules')]) assert(DEFAULT_ALLOWLIST.includes(name), `${name} is packaged but an upgrade would not replace it`);
});
