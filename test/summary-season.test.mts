import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BiliClient } from '../src/core/client.ts';
import { parseSeason, seasonLine } from '../src/core/season.ts';
import { fetchAiSummary, formatAiSummary, parseAiSummary } from '../src/core/summary.ts';
import { getVideo } from '../src/core/video.ts';
import { Watchlist } from '../src/social/watchlist.ts';

const BV = (n: number) => `BV1aa4y1${String(n).padStart(3, '0')}x`;

test('parseAiSummary 解析总述与分段提纲，没总结（code≠0 / 空）返回 null', () => {
  const s = parseAiSummary({
    code: 0,
    model_result: {
      result_type: 2,
      summary: '  UP 主测评了三款<em>耳机</em>。 ',
      outline: [
        { title: '开箱', timestamp: 0, part_outline: [{ timestamp: 12.4, content: '外观对比' }] },
        { title: '音质', timestamp: 95, part_outline: [] },
      ],
    },
  });
  assert.deepEqual(s, {
    summary: 'UP 主测评了三款耳机。',
    outline: [
      { title: '开箱', at: 0, points: [{ at: 12, text: '外观对比' }] },
      { title: '音质', at: 95, points: [] },
    ],
  });
  assert.equal(parseAiSummary({ code: 1, model_result: { summary: 'x' } }), null);
  assert.equal(parseAiSummary({ code: 0, model_result: { summary: '', outline: [] } }), null);
  assert.equal(parseAiSummary({ code: 0, model_result: '{"summary":"字符串形式也认"}' })?.summary, '字符串形式也认');
});

test('formatAiSummary 标明是站点模型生成，且有长度上限', () => {
  const text = formatAiSummary({
    summary: '总述',
    outline: [{ title: '第一段', at: 65, points: [{ at: 70, text: '要点' }] }],
  });
  assert.match(text, /站点模型生成、可能不准/);
  assert.match(text, /1:05 第一段 — 1:10 要点/);
  const long = formatAiSummary({ summary: 'x'.repeat(5000), outline: [] }, 200);
  assert.equal(long.length, 200);
});

test('fetchAiSummary 走 WBI 签名、带 bvid/cid/up_mid，任何失败都返回 null', async () => {
  const seen: URL[] = [];
  const client = new BiliClient({
    cookie: () => 'SESSDATA=s;bili_jct=j',
    fetcher: (async (url: string) => {
      const u = new URL(url);
      seen.push(u);
      if (u.pathname === '/x/web-interface/nav') {
        return Response.json({
          code: -101,
          data: { wbi_img: { img_url: `https://i0.hdslb.com/${'a'.repeat(32)}.png`, sub_url: `https://i0.hdslb.com/${'b'.repeat(32)}.png` } },
        });
      }
      return Response.json({ code: 0, data: { code: 0, model_result: { summary: '有总结', outline: [] } } });
    }) as typeof fetch,
  });
  const s = await fetchAiSummary(client, { id: BV(1), cid: '99', ownerId: '7' });
  assert.equal(s?.summary, '有总结');
  const call = seen.find((u) => u.pathname.endsWith('/conclusion/get'))!;
  assert.equal(call.searchParams.get('bvid'), BV(1));
  assert.equal(call.searchParams.get('cid'), '99');
  assert.equal(call.searchParams.get('up_mid'), '7');
  assert.ok(call.searchParams.get('w_rid'));

  const broken = new BiliClient({
    cookie: () => 'SESSDATA=s;bili_jct=j',
    fetcher: (async () => Response.json({ code: -352, message: 'risk' })) as typeof fetch,
  });
  assert.equal(await fetchAiSummary(broken, { id: BV(1), cid: '1', ownerId: '7' }), null);
  assert.equal(await fetchAiSummary(broken, { id: BV(1), cid: '1', ownerId: '' }), null);

  // 接口要登录：匿名时根本不发请求
  const anonymous = new BiliClient({
    cookie: () => '',
    fetcher: (async () => {
      throw new Error('不该发请求');
    }) as typeof fetch,
  });
  assert.equal(await fetchAiSummary(anonymous, { id: BV(1), cid: '1', ownerId: '7' }), null);
});

const SEASON = {
  id: 555,
  title: '我的系列',
  sections: [
    { episodes: [{ bvid: BV(1), aid: 1, title: '第一集' }, { bvid: BV(2), aid: 2, title: '第二集' }] },
    { episodes: [{ bvid: BV(3), aid: 3, title: '第三集' }] },
  ],
};

test('parseSeason 跨小节连续编号，给出前后一集；不在合集里返回 undefined', () => {
  assert.deepEqual(parseSeason(SEASON, BV(2)), {
    id: '555',
    title: '我的系列',
    index: 2,
    total: 3,
    prev: { bvid: BV(1), aid: '1', title: '第一集' },
    next: { bvid: BV(3), aid: '3', title: '第三集' },
  });
  const last = parseSeason(SEASON, BV(3))!;
  assert.equal(last.next, undefined);
  assert.match(seasonLine(last), /第 3\/3 集 · 这是目前最后一集/);
  assert.equal(parseSeason(SEASON, BV(9)), undefined);
  assert.equal(parseSeason(undefined, BV(1)), undefined);
});

test('getVideo 把 ugc_season 解析进 Video.season', async () => {
  const client = new BiliClient({
    cookie: () => '',
    fetcher: (async () =>
      Response.json({
        code: 0,
        data: {
          bvid: BV(1),
          aid: 1,
          title: '第一集',
          owner: { mid: 7, name: 'UP' },
          duration: 60,
          pages: [{ cid: 11, page: 1, part: 'p1', duration: 60 }],
          ugc_season: SEASON,
        },
      })) as typeof fetch,
  });
  const v = await getVideo(client, BV(1));
  assert.equal(v.season?.index, 1);
  assert.equal(v.season?.next?.bvid, BV(2));
});

test('Watchlist 记下合集位置和总 P 数，find 不改状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-wl-'));
  try {
    const wl = new Watchlist(dir);
    wl.upsert({ bvid: BV(1), title: '第一集', totalParts: 3, season: { id: '555', title: '我的系列', index: 1, total: 3 } });
    // 不合法的合集位置直接丢掉
    wl.upsert({ bvid: BV(2), title: '第二集', season: { id: '555', title: 'x', index: 5, total: 3 } });
    const reloaded = new Watchlist(dir);
    assert.deepEqual(reloaded.find(BV(1))?.season, { id: '555', title: '我的系列', index: 1, total: 3 });
    assert.equal(reloaded.find(BV(1))?.totalParts, 3);
    assert.equal(reloaded.find(BV(2))?.season, undefined);
    assert.equal(reloaded.find(BV(1))?.status, 'todo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
