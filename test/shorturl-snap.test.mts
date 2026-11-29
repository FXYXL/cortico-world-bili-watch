import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BiliClient, isBiliInput, isBiliShortUrl, parseBangumiId } from '../src/core/client.ts';
import { Gallery } from '../src/social/gallery.ts';

test('识别短链、番剧与常规 B 站视频输入', () => {
  assert.equal(isBiliShortUrl('https://b23.tv/AbCdEf1'), true);
  assert.equal(isBiliShortUrl('【猫猫做饭】 https://b23.tv/xyz123'), true);
  assert.equal(isBiliShortUrl('https://example.com/abc'), false);

  assert.deepEqual(parseBangumiId('ep123456'), { kind: 'ep', id: '123456' });
  assert.deepEqual(parseBangumiId('https://www.bilibili.com/bangumi/play/ss98765'), {
    kind: 'ss',
    id: '98765',
  });
  assert.equal(parseBangumiId('BV1x4Jf6tEWC'), null);

  assert.equal(isBiliInput('https://b23.tv/abc123'), true);
  assert.equal(isBiliInput('ep12345'), true);
  assert.equal(isBiliInput('BV1x4Jf6tEWC'), true);
  assert.equal(isBiliInput('https://youtube.com/watch?v=1'), false);
});

test('resolveShortUrl 受控展开并拦截非 B 站跳转目标', async () => {
  const okClient = new BiliClient({
    cookie: () => '',
    fetcher: (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://www.bilibili.com/video/BV1x4Jf6tEWC?spm=1' },
      })) as typeof fetch,
  });
  const expanded = await okClient.resolveShortUrl('快看这个 https://b23.tv/demo123');
  assert.equal(expanded, 'https://www.bilibili.com/video/BV1x4Jf6tEWC?spm=1');

  const evilClient = new BiliClient({
    cookie: () => '',
    fetcher: (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/phish' },
      })) as typeof fetch,
  });
  await assert.rejects(
    () => evilClient.resolveShortUrl('https://b23.tv/bad123'),
    /不属于 B 站域名/,
  );
});

test('resolveVideoInput 支持短链 -> 番剧 ep 链式解析，普通 BV 零请求', async () => {
  let calls = 0;
  const client = new BiliClient({
    cookie: () => '',
    fetcher: (async (url: string | URL) => {
      calls += 1;
      const href = String(url);
      if (href.startsWith('https://b23.tv/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.bilibili.com/bangumi/play/ep777' },
        });
      }
      if (href.includes('/pgc/view/web/season')) {
        return new Response(
          JSON.stringify({
            code: 0,
            message: 'success',
            result: {
              title: '示例番剧',
              episodes: [
                { id: 776, bvid: 'BV1111111111', aid: 1001, long_title: '第1集' },
                { id: 777, bvid: 'BV1x4Jf6tEWC', aid: 1002, long_title: '第2集' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${href}`);
    }) as typeof fetch,
  });

  // 普通 BV 零请求
  assert.equal(await client.resolveVideoInput('BV1x4Jf6tEWC'), 'BV1x4Jf6tEWC');
  assert.equal(calls, 0);

  // 短链 -> ep777 -> BV1x4Jf6tEWC
  const resolved = await client.resolveVideoInput('【番剧】 https://b23.tv/epShort');
  assert.equal(resolved, 'BV1x4Jf6tEWC');
  assert.equal(calls, 2);
});

test('Gallery 支持名场面 snap 类型与配文/时间戳持久化', () => {
  const dir = join(tmpdir(), `bili-watch-snap-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const g = new Gallery(dir);
    g.record([{ bytes: Buffer.from('fake-watch'), mime: 'image/jpeg' }], {
      kind: 'watch',
      watchId: 'w-snap',
      label: '观察帧 0:30',
    });
    const saved = g.record([{ bytes: Buffer.from('fake-snap'), mime: 'image/jpeg' }], {
      kind: 'snap',
      watchId: 'w-snap',
      bvid: 'BV1x4Jf6tEWC',
      title: '猫猫神操作',
      label: '名场面 1:23',
      caption: '这里笑死我了',
      frameAt: 83.4,
      tool: 'bili_watch',
    });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].kind, 'snap');
    assert.equal(saved[0].caption, '这里笑死我了');
    assert.equal(saved[0].frameAt, 83);

    // 重建实例后仍能按 snap 筛选且配文完整
    const g2 = new Gallery(dir);
    const onlySnap = g2.list({ watchId: 'w-snap', kind: 'snap' });
    assert.equal(onlySnap.total, 1);
    assert.equal(onlySnap.items[0].caption, '这里笑死我了');
    assert.equal(onlySnap.items[0].frameAt, 83);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
