import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { pruneMedia } from '../src/engine/storyboard/media-store.js';
import {
  JSON_BUDGET_BYTES,
  MIN_MEDIA_BYTES,
  STORAGE_BUDGET_BYTES,
  pruneStorage,
} from '../src/engine/storyboard/storage.js';

function makeFile(path: string, bytes: number, mtimeSec: number): void {
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
  const d = new Date(mtimeSec * 1000);
  utimesSync(path, d, d);
}

test('Issue #6: 共享预算常量满足 JSON 封顶且给媒体留足保底额度', () => {
  assert.equal(STORAGE_BUDGET_BYTES, 300 * 1024 * 1024);
  assert.equal(JSON_BUDGET_BYTES, 96 * 1024 * 1024);
  assert.equal(MIN_MEDIA_BYTES, 128 * 1024 * 1024);
  assert.ok(JSON_BUDGET_BYTES + MIN_MEDIA_BYTES <= STORAGE_BUDGET_BYTES);
});

test('Issue #6: pruneMedia 保护 keep 目录（含大小写/名称匹配），同时正常淘汰旧副本', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bili-watch-prune-media-'));
  try {
    const oldDir = join(root, 'aaaa1111');
    const midDir = join(root, 'bbbb2222');
    const curDir = join(root, 'cccc3333');
    mkdirSync(oldDir);
    mkdirSync(midDir);
    mkdirSync(curDir);

    makeFile(join(oldDir, 'video.mp4'), 6000, 1_700_000_100);
    makeFile(join(midDir, 'video.mp4'), 6000, 1_700_000_200);
    // 当前正在读的副本单条就超预算，也绝不能删
    makeFile(join(curDir, 'video.mp4'), 12000, 1_700_000_300);

    const keepArg = process.platform === 'win32' ? curDir.toUpperCase() : curDir;
    const res = await pruneMedia({ dir: root, maxBytes: 10000, keep: keepArg });

    assert.equal(existsSync(curDir), true, '正在读取的当前副本必须保留');
    assert.equal(existsSync(oldDir), false, '最旧副本应被淘汰');
    assert.equal(existsSync(midDir), false, '总占用计入受保护副本后，次旧副本也应被淘汰');
    assert.equal(res.removed, 2);
    assert.equal(res.bytes, 12000);

    // 传入纯目录名也能保护
    const resByName = await pruneMedia({ dir: root, maxBytes: 1, keep: 'cccc3333' });
    assert.equal(existsSync(curDir), true);
    assert.equal(resByName.removed, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #6: pruneStorage 先裁 JSON 再裁媒体，并保留 keepMedia 指定的当前视频', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bili-watch-prune-storage-'));
  try {
    const cache = join(root, 'cache');
    const media = join(root, 'media');
    mkdirSync(cache);
    mkdirSync(media);

    // 模拟 JSON 塞满预算
    makeFile(join(cache, 'old.json'), 8000, 1_700_000_100);
    makeFile(join(cache, 'new.json'), 8000, 1_700_000_200);

    const oldMedia = join(media, 'oldcopy');
    const curMedia = join(media, 'curcopy');
    mkdirSync(oldMedia);
    mkdirSync(curMedia);
    makeFile(join(oldMedia, 'video.mp4'), 7000, 1_700_000_100);
    makeFile(join(curMedia, 'video.mp4'), 7000, 1_700_000_300);

    const r = await pruneStorage({
      dir: cache,
      media,
      budgetBytes: 10000,
      keepMedia: curMedia,
    });

    assert.ok(r.removedJson >= 1, '应优先裁剪超限 JSON 缓存');
    assert.equal(existsSync(curMedia), true, '当前正在读的视频副本不得被删');
    assert.equal(existsSync(oldMedia), false, '旧视频副本应被正常清理');
    assert.equal(r.removedMedia, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
