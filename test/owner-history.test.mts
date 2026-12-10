import assert from 'node:assert/strict';
import test from 'node:test';

import { parseHistoryPage } from '../src/core/history.ts';
import { OWNER_LOGGED_OUT, OwnerHistory, progressText } from '../src/social/owner-history.ts';

const BV = (n: number) => `BV1bb4y1${String(n).padStart(3, '0')}x`;
const OWNER_COOKIE = 'SESSDATA=o;bili_jct=oj;DedeUserID=777';

test('parseHistoryPage 只留视频，带回三元游标', () => {
  const r = parseHistoryPage({
    cursor: { max: 123, view_at: 1700000000, business: 'archive' },
    list: [
      { title: '视频一', author_name: 'UP1', progress: -1, duration: 300, view_at: 1700000100, history: { business: 'archive', bvid: BV(1), oid: 11, page: 2 } },
      { title: '直播', history: { business: 'live', oid: 5 } },
      { title: '番剧', history: { business: 'pgc', bvid: '', oid: 6 } },
      { title: '视频二', author_name: 'UP2', progress: 42, duration: 600, view_at: 1700000000, history: { business: 'archive', bvid: BV(2), oid: 22, page: 1 } },
    ],
  });
  assert.deepEqual(r.items.map((x) => x.bvid), [BV(1), BV(2)]);
  assert.equal(r.items[0].page, 2);
  assert.equal(r.items[1].page, undefined);
  assert.deepEqual(r.cursor, { max: '123', viewAt: 1700000000, business: 'archive' });
  assert.equal(parseHistoryPage({ list: [], cursor: { max: 0 } }).cursor, null);
});

test('progressText 区分看完 / 看到哪 / 只点开过', () => {
  assert.equal(progressText({ progress: -1, durationSec: 100 }), '看完了');
  assert.equal(progressText({ progress: 98, durationSec: 100 }), '看完了');
  assert.equal(progressText({ progress: 65, durationSec: 600 }), '看到 1:05 / 10:00');
  assert.equal(progressText({ progress: 0, durationSec: 600 }), '点开过');
});

function owner(over: { enabled?: boolean; uid?: string; mid?: number; cookie?: string } = {}) {
  const secrets = new Map<string, string>([['OWNER', over.cookie ?? OWNER_COOKIE]]);
  let historyCalls = 0;
  const h = new OwnerHistory({
    enabled: () => over.enabled ?? true,
    secretName: () => 'OWNER',
    expectedUid: () => over.uid ?? '777',
    secret: (n) => secrets.get(n) ?? '',
    storeSecret: (n, v) => secrets.set(n, v),
    fetcher: (async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      // 这份登录只许碰这几个接口
      assert.ok(
        ['/x/web-interface/nav', '/x/web-interface/history/cursor'].includes(u.pathname),
        `主人账号不该请求 ${u.pathname}`,
      );
      assert.match(new Headers(init.headers).get('cookie') ?? '', /SESSDATA=o/);
      if (u.pathname.endsWith('/nav')) {
        return Response.json({ code: 0, data: { isLogin: true, mid: over.mid ?? 777, uname: '主人' } });
      }
      historyCalls += 1;
      return Response.json({
        code: 0,
        data: {
          cursor: { max: 0 },
          list: [
            { title: '看完的', author_name: 'UP', progress: -1, duration: 60, view_at: 1, history: { business: 'archive', bvid: BV(1), oid: 11 } },
          ],
        },
      });
    }) as typeof fetch,
  });
  return { h, secrets, calls: () => historyCalls };
}

test('OwnerHistory 查到看过才返回命中，10 分钟内复用缓存', async () => {
  const o = owner();
  const hit = await o.h.watched({ aid: '11' });
  assert.equal(hit?.progressText, '看完了');
  assert.equal(await o.h.watched({ bvid: BV(9) }), null);
  assert.equal(o.calls(), 1);
});

test('OwnerHistory 扫错号（和要 @ 的 UID 不一致）拒绝读历史，watched 返回 null 不拦推荐', async () => {
  const o = owner({ mid: 888 });
  await assert.rejects(o.h.recent(10), /不是要 @ 的主人 UID 777/);
  assert.equal(await o.h.watched({ aid: '11' }), null);
  assert.equal(o.h.status().mismatch, true);
  assert.equal(o.calls(), 0);
});

test('OwnerHistory 没开 / 没登录 / 已退出都不发请求', async () => {
  const off = owner({ enabled: false });
  assert.equal(await off.h.watched({ aid: '11' }), null);
  await assert.rejects(off.h.recent(5), /没有开启/);

  const o = owner();
  o.h.logout();
  assert.equal(o.secrets.get('OWNER'), OWNER_LOGGED_OUT);
  assert.equal(o.h.status().loggedIn, false);
  assert.equal(await o.h.watched({ aid: '11' }), null);
  assert.equal(o.calls(), 0);
});
