import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Gallery } from '../src/social/gallery.ts';
import { SocialStore } from '../src/social/store.ts';
import { Watchlist } from '../src/social/watchlist.ts';
import { buildDigest } from '../src/webui/data.ts';

test('Watchlist 支持增删改查、同 BV 合并进度与持久化', () => {
  const dir = join(tmpdir(), `bili-watch-wl-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const wl = new Watchlist(dir);
    const a = wl.upsert({
      bvid: 'BV1x4Jf6tEWC',
      title: '超长纪录片',
      author: '纪录片UP',
      part: 1,
      atSec: 600,
      note: '看到第10分钟',
    });
    assert.equal(a.created, true);
    assert.equal(wl.todoCount(), 1);

    // 同一 BV 合并更新进度，不重复建条
    const b = wl.upsert({ bvid: 'BV1x4Jf6tEWC', part: 2, atSec: 125, note: '切到P2了' });
    assert.equal(b.created, false);
    assert.equal(wl.todoCount(), 1);
    assert.equal(b.item.part, 2);
    assert.equal(b.item.atSec, 125);
    assert.equal(b.item.note, '切到P2了');

    // 标为完成
    const done = wl.markDone('BV1x4Jf6tEWC');
    assert.equal(done?.status, 'done');
    assert.equal(wl.todoCount(), 0);

    // 重启后仍在
    const wl2 = new Watchlist(dir);
    assert.deepEqual(wl2.counts(), { todo: 0, done: 1, total: 1 });
    assert.equal(wl2.remove('BV1x4Jf6tEWC'), true);
    assert.deepEqual(wl2.counts(), { todo: 0, done: 0, total: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildDigest 按时间窗口聚合闲逛、互动、陪看、名场面与常看 UP 主', () => {
  const dir = join(tmpdir(), `bili-watch-digest-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const store = new SocialStore(join(dir, 'state'));
    const gallery = new Gallery(dir);
    const watchlist = new Watchlist(join(dir, 'state'));

    const nowMs = Date.parse('2026-11-29T12:00:00.000Z');
    const recentIso = '2026-11-28T10:00:00.000Z';
    const oldIso = '2026-10-01T10:00:00.000Z';

    store.saveRoam({
      id: 'r-recent',
      createdAt: recentIso,
      completedAt: recentIso,
      status: 'finished',
      searches: 1,
      videos: [{ id: 'BV1a', aid: '101', title: '近期视频', url: 'https://www.bilibili.com/video/BV1a', commentsRead: 5 }],
      summary: '好看',
    });
    store.saveRoam({
      id: 'r-old',
      createdAt: oldIso,
      completedAt: oldIso,
      status: 'finished',
      searches: 1,
      videos: [{ id: 'BV1old', aid: '102', title: '很久以前', url: 'https://www.bilibili.com/video/BV1old', commentsRead: 2 }],
      summary: '老片',
    });
    store.recordEngagement({
      kind: 'like_video',
      targetKey: '101',
      bvid: 'BV1a',
      at: recentIso,
      day: '2026-11-28',
    });
    store.recordEngagement({
      kind: 'coin_video',
      targetKey: '101',
      bvid: 'BV1a',
      at: recentIso,
      day: '2026-11-28',
    });
    store.saveWatch({
      id: 'w-1',
      title: '一起看的片',
      bvid: 'BV1a',
      duration: 600,
      startedAt: '2026-11-28T11:00:00.000Z',
      endedAt: '2026-11-28T11:15:00.000Z',
      frames: 10,
      end: 'exit',
    });
    gallery.record([{ bytes: Buffer.from('snap-bytes'), mime: 'image/jpeg' }], {
      kind: 'snap',
      watchId: 'w-1',
      label: '名场面 05:00',
      caption: '绝了',
      at: recentIso,
    });
    watchlist.upsert({ bvid: 'BV1next', title: '下次接着看', author: 'UP甲' });

    const d7 = buildDigest({ store, gallery, watchlist, days: 7, nowMs });
    assert.equal(d7.roams.rounds, 1);
    assert.equal(d7.roams.videosRead, 1);
    assert.equal(d7.engage.likeVideo, 1);
    assert.equal(d7.engage.coinVideo, 1);
    assert.equal(d7.watch.sessions, 1);
    assert.equal(d7.watch.totalMinutes, 15);
    assert.equal(d7.watch.snaps, 1);
    assert.equal(d7.watchlist.todo, 1);
    assert.equal(d7.recentSnaps[0]?.caption, '绝了');

    const dAll = buildDigest({ store, gallery, watchlist, days: 0, nowMs });
    assert.equal(dAll.roams.rounds, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
