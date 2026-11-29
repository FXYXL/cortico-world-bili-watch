import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BILI_WATCH_DEFAULTS, mergeConfig } from '../src/config.ts';
import { BiliClient } from '../src/core/client.ts';
import { coinVideo, favVideo, likeComment, likeVideo } from '../src/core/engage.ts';
import { SocialStore } from '../src/social/store.ts';

test('mergeConfig 默认关闭轻互动与投币，并逐键补齐嵌套默认值', () => {
  assert.equal(BILI_WATCH_DEFAULTS.engage.enabled, false);
  assert.equal(BILI_WATCH_DEFAULTS.engage.allowCoin, false);
  const merged = mergeConfig({ engage: { enabled: true } as any });
  assert.equal(merged.engage.enabled, true);
  assert.equal(merged.engage.allowCoin, false);
  assert.equal(merged.engage.coinTransport, 'browser');
  assert.equal(merged.engage.maxDailyLikes, 30);
  assert.equal(merged.engage.maxDailyCoins, 2);
});

test('engage 写接口校验登录、携带 csrf、精确视频页 Referer 与正确 Origin', async () => {
  const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  const client = new BiliClient({
    cookie: () => 'SESSDATA=s1;bili_jct=csrf123;DedeUserID=88888;buvid3=B3TEST123;buvid4=B4TEST456',
    fetcher: (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      const body = String(init?.body ?? '');
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      calls.push({ url: href, body, headers });
      if (href.includes('/x/web-interface/archive/like')) {
        assert.equal(headers.origin, 'https://www.bilibili.com');
        if (body.includes('aid=111')) return new Response(JSON.stringify({ code: 65006, message: '已赞过' }));
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }
      if (href.includes('/x/web-interface/coin/add')) {
        assert.equal(headers.origin, 'https://www.bilibili.com');
        assert.equal(headers.referer, 'https://www.bilibili.com/video/BV1x4Jf6tEWC/');
        assert.ok(body.includes('multiply=1'));
        assert.ok(body.includes('cross_domain=true'));
        assert.ok(body.includes('source=web_normal'));
        assert.ok(body.includes('csrf=csrf123'));
        if (body.includes('aid=222')) return new Response(JSON.stringify({ code: 34005, message: '超过投币上限' }));
        if (body.includes('aid=403')) return new Response(JSON.stringify({ code: -403, message: '账号异常' }));
        return new Response(JSON.stringify({ code: 0, data: { like: true } }));
      }
      if (href.includes('/x/v3/fav/folder/created/list-all')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { list: [{ id: '99001', title: '默认收藏夹', media_count: 3 }] },
          }),
        );
      }
      if (href.includes('/x/v3/fav/resource/deal')) {
        assert.equal(headers.origin, 'https://www.bilibili.com');
        assert.ok(body.includes('add_media_ids=99001'));
        assert.ok(body.includes('csrf=csrf123'));
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }
      if (href.includes('/x/v2/reply/action')) {
        assert.equal(headers.origin, 'https://www.bilibili.com');
        assert.ok(body.includes('rpid=777'));
        assert.ok(body.includes('action=1'));
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }
      throw new Error(`unexpected ${href}`);
    }) as typeof fetch,
  });

  assert.deepEqual(await likeVideo(client, '100', undefined, 'BV1x4Jf6tEWC'), { already: false });
  assert.deepEqual(await likeVideo(client, '111'), { already: true });
  assert.deepEqual(await coinVideo(client, '200', { withLike: true, bvid: 'BV1x4Jf6tEWC' }), { already: false });
  assert.deepEqual(await coinVideo(client, '222', { bvid: 'BV1x4Jf6tEWC' }), { already: true });
  await assert.rejects(() => coinVideo(client, '403', { bvid: 'BV1x4Jf6tEWC' }), /风控拦截/);
  const fav = await favVideo(client, '300', { bvid: 'BV1x4Jf6tEWC' });
  assert.equal(fav.mediaId, '99001');
  assert.equal(fav.folderTitle, '默认收藏夹');
  await likeComment(client, { oid: '300', type: 1, rpid: '777' });
  assert.ok(calls.length >= 7);

  // 未登录必须拒绝
  const guest = new BiliClient({ cookie: () => '' });
  await assert.rejects(() => likeVideo(guest, '100'), /尚未登录/);
});

test('SocialStore 持久化轻互动防重与按日计数', () => {
  const dir = join(tmpdir(), `bili-watch-engage-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const store = new SocialStore(dir);
    store.recordEngagement({
      kind: 'like_video',
      targetKey: '1001',
      bvid: 'BV1x4Jf6tEWC',
      at: '2026-11-29T03:00:00.000Z',
      day: '2026-11-29',
    });
    store.recordEngagement({
      kind: 'like_comment',
      targetKey: '1:1001:555',
      at: '2026-11-29T03:01:00.000Z',
      day: '2026-11-29',
    });
    store.recordEngagement({
      kind: 'fav_video',
      targetKey: '1001',
      at: '2026-11-29T03:02:00.000Z',
      day: '2026-11-29',
    });
    store.recordEngagement({
      kind: 'coin_video',
      targetKey: '1001',
      at: '2026-11-29T03:03:00.000Z',
      day: '2026-11-29',
    });

    assert.ok(store.hasEngagement('like_video', '1001'));
    assert.equal(store.hasEngagement('like_video', '9999'), undefined);
    assert.deepEqual(store.engagementCountsForDay('2026-11-29'), { likes: 2, favs: 1, coins: 1 });
    assert.deepEqual(store.engagementCountsForDay('2026-11-28'), { likes: 0, favs: 0, coins: 0 });

    // 重建 store 后防重与计数不丢
    const store2 = new SocialStore(dir);
    assert.ok(store2.hasEngagement('coin_video', '1001'));
    assert.deepEqual(store2.engagementCountsForDay('2026-11-29'), { likes: 2, favs: 1, coins: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
