import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { mergeConfig } from '../src/config.ts';
import { countDynamicPostsToday } from '../src/core/dynamic-types.ts';
import { BiliService } from '../src/social/service.ts';
import { SocialStore } from '../src/social/store.ts';
import { buildTimeline } from '../src/webui/data.ts';

test('PR #5: world.ts 与 src/world/ 中所有 pushEvent 调用均携带 ts 时间戳', () => {
  // world.ts 拆分后 pushEvent 分散在 src/world/*.ts 里，一起扫
  const files = [
    new URL('../src/world.ts', import.meta.url),
    ...readdirSync(new URL('../src/world/', import.meta.url))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => new URL(`../src/world/${f}`, import.meta.url)),
  ];
  let total = 0;
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*\/\//.test(line) || /^\s*\*/.test(line)) continue;
      if (!line.includes('.pushEvent(')) continue;
      total += 1;
      const windowText = lines.slice(i, i + 15).join('\n');
      assert.match(
        windowText,
        /\bts:\s*new Date\(\)\.toISOString\(\)/,
        `${file.pathname.split('/').pop()} 第 ${i + 1} 行附近的 pushEvent 缺少 ts`,
      );
    }
  }
  assert.ok(total >= 7, `预期至少 7 处 pushEvent，实际 ${total}`);
});

test('Issue #3: countDynamicPostsToday 按目标时区只统计当天非 rejected 且已尝试的动态', () => {
  const now = Date.parse('2026-12-02T11:00:00Z'); // Asia/Shanghai 2026-12-02 19:00
  const posts = [
    // 前两天历史记录（绝不能算进今天）
    { attemptedAt: '2026-11-30T08:00:00Z', status: 'sent' as const },
    { attemptedAt: '2026-12-01T07:42:00Z', status: 'sent' as const },
    // 2026-12-01 23:30 Asia/Shanghai = 2026-12-01 15:30Z（昨天）
    { attemptedAt: '2026-12-01T15:30:00Z', status: 'sent' as const },
    // 2026-12-02 00:30 Asia/Shanghai = 2026-12-01 16:30Z（上海时间已是今天！）
    { attemptedAt: '2026-12-01T16:30:00Z', status: 'sent' as const },
    // 今天第 2 条
    { attemptedAt: '2026-12-02T07:01:00Z', status: 'sent' as const },
    // 今天被拒的不计入
    { attemptedAt: '2026-12-02T08:00:00Z', status: 'rejected' as const },
    // 未尝试的草稿不计入
    { status: 'prepared' as const },
  ];
  assert.equal(countDynamicPostsToday(posts, 'Asia/Shanghai', now), 2);
});

test('Issue #2: 浏览器通道发 type=11 动态评论时从缓存反查 dynamicUrl 并透传到第 6 参', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-watch-dyn-url-'));
  try {
    const store = new SocialStore(dir);
    const accId = '10001';
    // 动态 id 与评论 oid 不同（type=11 典型特征）
    store.rememberDynamics(accId, [
      {
        id: '1277043482542735363',
        url: 'https://t.bilibili.com/1277043482542735363',
        author: '测试UP',
        authorId: '20002',
        text: '测试文字动态正文',
        target: { platform: 'bilibili', type: 11, oid: '99887766', root: '0', parent: '0' },
      } as any,
    ]);

    const cfg = mergeConfig({
      enabled: true,
      posting: { enabled: true, transport: 'browser', minIntervalSec: 0 },
    });
    const captured: Array<{ target: any; text: string; acc?: string; mention?: any; dynamicUrl?: string }> = [];

    const service = new BiliService({
      cfg,
      store,
      timezone: 'Asia/Shanghai',
      secret: () => 'SESSDATA=ok; bili_jct=csrf; DedeUserID=10001',
      client: () =>
        ({
          account: async () => ({ id: accId, name: '测试号' }),
          api: async () => ({ replies: [] }),
          getAccountId: () => accId,
        }) as any,
      browser: {
        send: async (target, text, _sig, expectedAccountId, mention, dynamicUrl) => {
          captured.push({ target, text, acc: expectedAccountId, mention, dynamicUrl });
          return { receiptId: '555666', transport: 'browser' };
        },
      },
    });

    await service.connect();
    const target = { platform: 'bilibili' as const, type: 11, oid: '99887766', root: '0', parent: '0' };
    const record = await service.publish({
      target,
      requestId: 'test-dyn-comment-1',
      text: '这段写得挺有意思的',
    });

    assert.equal(record.status, 'sent');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].dynamicUrl, 'https://t.bilibili.com/1277043482542735363');
    assert.equal(captured[0].mention, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #4: buildTimeline 透传今日动态账本与最近动态记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-watch-ui-dyn-'));
  try {
    const store = new SocialStore(dir);
    const snap = buildTimeline(store, {
      usage: {
        pending: 0,
        sentToday: 1,
        sentLimit: 80,
        roamToday: 1,
        roamLimit: 5,
        repliesToday: 1,
        repliesLimit: 80,
        proactiveToday: 0,
        proactiveLimit: 80,
        dynamicsToday: 2,
        dynamicsLimit: 3,
        dynamicsUnknown: 0,
        dynamicsPublishing: true,
      },
      state: {
        login: true,
        account: '测试号',
        monitor: true,
        lastError: null,
        lastPollAt: null,
        posting: true,
        transport: 'browser',
        roaming: true,
        roamingActive: null,
      },
      roamingRecent: [],
      dynamicsRecent: [
        {
          id: 'd1',
          at: '2026-12-02T07:01:00Z',
          status: 'sent',
          text: '今天发的一条动态',
          autonomous: true,
          url: 'https://t.bilibili.com/1277136588815466499',
        },
      ],
    });
    assert.equal(snap.usage.dynamicsToday, 2);
    assert.equal(snap.usage.dynamicsLimit, 3);
    assert.equal(snap.dynamicsRecent?.length, 1);
    assert.equal(snap.dynamicsRecent?.[0].url, 'https://t.bilibili.com/1277136588815466499');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #1: package.json 已按 Cortico 词表声明 cortico.tags', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const tags: string[] = pkg.cortico?.tags ?? [];
  assert.ok(tags.includes('video'));
  assert.ok(tags.includes('browser'));
  assert.ok(tags.includes('unofficial-api'));
  assert.ok(tags.includes('streaming'));
  assert.ok(tags.includes('internet'));
});
