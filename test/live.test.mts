import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BILI_WATCH_DEFAULTS, mergeConfig } from '../src/config.ts';
import { BiliClient, isBiliInput, parseLiveRoomId } from '../src/core/client.ts';
import {
  detectNewlyLive,
  fetchLiveDanmakuHistory,
  fetchLiveStatuses,
  parseLiveUidList,
  resolveRealRoomId,
} from '../src/core/live.ts';
import { SocialStore } from '../src/social/store.ts';

test('parseLiveRoomId 与 parseLiveUidList 识别直播间和主播 UID 列表', () => {
  assert.equal(parseLiveRoomId('live:22637261'), '22637261');
  assert.equal(parseLiveRoomId('https://live.bilibili.com/22637261?broadcast_type=0'), '22637261');
  assert.equal(parseLiveRoomId('https://live.bilibili.com/h5/12345'), '12345');
  assert.equal(parseLiveRoomId('BV1x4Jf6tEWC'), null);
  assert.equal(isBiliInput('live:22637261'), true);

  assert.deepEqual(parseLiveUidList('111, 222，333 111', '999'), ['111', '222', '333']);
  assert.deepEqual(parseLiveUidList('', '999'), ['999']);
  assert.deepEqual(parseLiveUidList('', ''), []);
});

test('mergeConfig 补齐 focus.notifyLive / liveUids / livePollSec 默认值', () => {
  assert.equal(BILI_WATCH_DEFAULTS.focus.notifyLive, false);
  const merged = mergeConfig({ focus: { enabled: true, account: '12345' } as any });
  assert.equal(merged.focus.notifyLive, false);
  assert.equal(merged.focus.liveUids, '');
  assert.equal(merged.focus.livePollSec, 180);
});

test('fetchLiveStatuses 批量解析开播状态，detectNewlyLive 同一场不重推、下播再开重新推', async () => {
  const client = new BiliClient({
    cookie: () => '',
    fetcher: (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      assert.ok(href.startsWith('https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids'));
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.deepEqual(body.uids, [1001, 1002]);
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            '1001': {
              uid: 1001,
              uname: '猫猫主播',
              room_id: 777888,
              title: '深夜写代码',
              area_v2_name: '科技',
              live_status: 1,
              live_time: 1764400000,
            },
            '1002': {
              uid: 1002,
              uname: '摸鱼主播',
              room_id: 999000,
              title: '摸鱼中',
              area_v2_name: '日常',
              live_status: 0,
              live_time: 0,
            },
          },
        }),
      );
    }) as typeof fetch,
  });

  const rooms = await fetchLiveStatuses(client, ['1001', '1002']);
  assert.equal(rooms.length, 2);
  const liveOne = rooms.find((r) => r.uid === '1001')!;
  assert.equal(liveOne.liveStatus, 1);
  assert.equal(liveOne.url, 'https://live.bilibili.com/777888');

  const dir = join(tmpdir(), `bili-watch-live-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const store = new SocialStore(dir);
    // 第一次开播 → 触发提醒
    const first = detectNewlyLive(
      rooms,
      (u) => store.getLiveSeen(u),
      (u, t) => store.setLiveSeen(u, t),
    );
    assert.equal(first.length, 1);
    assert.equal(first[0].uid, '1001');

    // 同一场再次轮询（甚至重启重建 store）→ 不重复推
    const store2 = new SocialStore(dir);
    const second = detectNewlyLive(
      rooms,
      (u) => store2.getLiveSeen(u),
      (u, t) => store2.setLiveSeen(u, t),
    );
    assert.equal(second.length, 0);

    // 下播 → 水位归零
    const offline = rooms.map((r) => (r.uid === '1001' ? { ...r, liveStatus: 0 as const, liveTime: 0 } : r));
    assert.equal(
      detectNewlyLive(offline, (u) => store2.getLiveSeen(u), (u, t) => store2.setLiveSeen(u, t)).length,
      0,
    );
    assert.equal(store2.getLiveSeen('1001'), 0);

    // 下一场再开播 → 重新触发
    const nextLive = rooms.map((r) => (r.uid === '1001' ? { ...r, liveTime: 1764499999 } : r));
    const third = detectNewlyLive(
      nextLive,
      (u) => store2.getLiveSeen(u),
      (u, t) => store2.setLiveSeen(u, t),
    );
    assert.equal(third.length, 1);
    assert.equal(third[0].liveTime, 1764499999);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveRealRoomId 解析短房号，fetchLiveDanmakuHistory 提取并去重直播弹幕', async () => {
  const client = new BiliClient({
    cookie: () => '',
    fetcher: (async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/room/v1/Room/room_init')) {
        return new Response(JSON.stringify({ code: 0, data: { room_id: 22637261, short_id: 6 } }));
      }
      if (href.includes('/xlive/web-room/v1/dM/gethistory')) {
        assert.ok(href.includes('roomid=22637261'));
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              room: [
                { id_str: 'dm-1', nickname: '观众甲', text: '哈哈哈穿模了', timeline: '2026-11-29 13:28:01' },
                { id_str: 'dm-1', nickname: '观众甲', text: '哈哈哈穿模了', timeline: '2026-11-29 13:28:01' },
                { id_str: 'dm-2', user: { base: { name: '观众乙' } }, text: '66666', timeline: '2026-11-29 13:28:05' },
              ],
            },
          }),
        );
      }
      throw new Error(`unexpected ${href}`);
    }) as typeof fetch,
  });

  const realId = await resolveRealRoomId(client, '6');
  assert.equal(realId, '22637261');

  const dms = await fetchLiveDanmakuHistory(client, realId);
  assert.equal(dms.length, 2);
  assert.equal(dms[0].author, '观众甲');
  assert.equal(dms[0].content, '哈哈哈穿模了');
  assert.equal(dms[1].author, '观众乙');
});
