import assert from 'node:assert/strict';
import test from 'node:test';

import { BiliClient } from '../src/core/client.ts';
import {
  fetchFavFolders,
  fetchFavVideos,
  fetchFeed,
  fetchPopular,
  fetchRelated,
  fetchToView,
  formatDiscoverList,
} from '../src/core/discover.ts';

function makeClient(cookie: string, handler: (url: string) => any): BiliClient {
  return new BiliClient({
    cookie: () => cookie,
    fetcher: (async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              isLogin: Boolean(cookie),
              mid: 12345,
              uname: '测试号',
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200 },
        );
      }
      const payload = handler(href);
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch,
  });
}

test('fetchFeed 过滤广告与非视频卡并保留真实投稿', async () => {
  const client = makeClient('', (href) => {
    assert.ok(href.includes('/x/web-interface/wbi/index/top/feed/rcmd'));
    assert.ok(href.includes('w_rid='));
    return {
      code: 0,
      data: {
        item: [
          { goto: 'ad', title: '推广广告', bvid: '' },
          { goto: 'live', title: '直播推广', bvid: '' },
          {
            goto: 'av',
            bvid: 'BV1x4Jf6tEWC',
            id: 1001,
            title: '猫猫学做饭',
            owner: { name: '小厨猫', mid: 99 },
            duration: 185,
            stat: { view: 54321 },
            rcmd_reason: { content: '百万播放' },
          },
        ],
      },
    };
  });

  const items = await fetchFeed(client, { limit: 5 });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'BV1x4Jf6tEWC');
  assert.equal(items[0].author, '小厨猫');
  assert.equal(items[0].reason, '百万播放');
  const txt = formatDiscoverList('首页推荐', items);
  assert.match(txt, /BV1x4Jf6tEWC｜猫猫学做饭 — 小厨猫/);
  assert.match(txt, /5\.4万播/);
});

test('fetchPopular 与 fetchRelated 返回紧凑视频列表', async () => {
  const client = makeClient('', (href) => {
    if (href.includes('/x/web-interface/popular')) {
      return {
        code: 0,
        data: {
          list: [
            { bvid: 'BV1a11111111', aid: 2001, title: '热门一号', owner: { name: 'UP1' }, duration: 60, stat: { view: 200000 } },
          ],
        },
      };
    }
    if (href.includes('/x/web-interface/archive/related')) {
      assert.ok(href.includes('bvid=BV1x4Jf6tEWC'));
      return {
        code: 0,
        data: [
          { bvid: 'BV1b22222222', aid: 2002, title: '相关推荐一号', owner: { name: 'UP2' }, duration: 95, tname: '知识' },
        ],
      };
    }
    throw new Error(`unexpected ${href}`);
  });

  const pop = await fetchPopular(client, { limit: 5 });
  assert.equal(pop[0].id, 'BV1a11111111');
  const rel = await fetchRelated(client, 'BV1x4Jf6tEWC', { limit: 5 });
  assert.equal(rel[0].id, 'BV1b22222222');
  assert.equal(rel[0].tname, '知识');
});

test('fetchToView 未登录拒绝，登录后正常返回', async () => {
  const guest = makeClient('', () => ({ code: 0, data: { list: [] } }));
  await assert.rejects(() => fetchToView(guest), /需要先登录/);

  const authed = makeClient('SESSDATA=abc;bili_jct=def;DedeUserID=12345', (href) => {
    assert.ok(href.includes('/x/v2/history/toview/web'));
    return {
      code: 0,
      data: {
        list: [
          { bvid: 'BV1c33333333', aid: 3001, title: '稍后再看一号', owner: { name: 'UP3' }, duration: 420 },
        ],
      },
    };
  });
  const list = await fetchToView(authed);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '稍后再看一号');
});

test('fetchFavFolders 与 fetchFavVideos 过滤已失效视频并保护大整数 ID', async () => {
  const client = makeClient('SESSDATA=abc;bili_jct=def;DedeUserID=12345', (href) => {
    if (href.includes('/x/v3/fav/folder/created/list-all')) {
      assert.ok(href.includes('up_mid=12345'));
      return {
        code: 0,
        data: {
          list: [
            { id: '9007199254740999', title: '默认收藏夹', media_count: 12 },
            { id: '9007199254741001', title: '下饭合集', media_count: 5 },
          ],
        },
      };
    }
    if (href.includes('/x/v3/fav/resource/list')) {
      return {
        code: 0,
        data: {
          info: { title: '下饭合集', media_count: 2 },
          medias: [
            { type: 2, attr: 9, bvid: 'BV1dead00000', title: '已失效视频' },
            { type: 2, attr: 0, bvid: 'BV1d44444444', id: 4001, title: '真香教程', upper: { name: '大厨' }, duration: 300, cnt_info: { play: 8800 } },
          ],
        },
      };
    }
    throw new Error(`unexpected ${href}`);
  });

  const folders = await fetchFavFolders(client);
  assert.equal(folders.length, 2);
  assert.equal(folders[0].id, '9007199254740999');
  assert.equal(folders[0].isDefault, true);

  const fav = await fetchFavVideos(client, '9007199254741001');
  assert.equal(fav.title, '下饭合集');
  assert.equal(fav.items.length, 1);
  assert.equal(fav.items[0].id, 'BV1d44444444');
});
