import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { mergeConfig } from '../src/config.ts';
import { formatApprovalNotice, publishReceipt } from '../src/social/receipt.ts';
import { BiliService } from '../src/social/service.ts';
import { SocialStore } from '../src/social/store.ts';
import { buildTimeline } from '../src/webui/data.ts';

function makeService(dir: string, cfgPatch: Record<string, unknown> = {}) {
  const store = new SocialStore(dir);
  const accId = '10001';
  const sentCalls: Array<{ target: any; text: string; mention?: any }> = [];
  const cfg = mergeConfig({
    enabled: true,
    posting: { enabled: true, transport: 'browser', minIntervalSec: 60, ...cfgPatch },
  });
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
      send: async (target, text, _sig, _acc, mention) => {
        sentCalls.push({ target, text, mention });
        return { receiptId: String(900000 + sentCalls.length), transport: 'browser' };
      },
    },
  });
  return { store, service, sentCalls, accId };
}

test('草稿门默认关闭；开启后 publish 入队 queued 不外发，且连拟多条不卡最小间隔', async () => {
  assert.equal(mergeConfig({}).posting.requireApproval, false);

  const dir = mkdtempSync(join(tmpdir(), 'bili-watch-draft-gate-'));
  try {
    const { service, sentCalls } = makeService(dir, { requireApproval: true });
    await service.connect();

    const r1 = await service.publish({
      target: { platform: 'bilibili', type: 1, oid: '11111', root: '0', parent: '0' },
      requestId: 'req-1',
      text: '这个运镜好丝滑呀',
    });
    const r2 = await service.publish({
      target: { platform: 'bilibili', type: 1, oid: '22222', root: '0', parent: '0' },
      requestId: 'req-2',
      text: '第二条也能紧接着草拟，不被 60 秒最小间隔拦住',
    });

    assert.equal(r1.status, 'queued');
    assert.equal(r2.status, 'queued');
    assert.equal(r1.submittedThisCall, false);
    assert.equal(r1.delivery?.state, 'queued');
    assert.equal(sentCalls.length, 0, '未批准前绝不能真的发给 B 站');
    assert.equal(service.status().queuedDrafts, 2);
    assert.equal(service.status().sentToday, 0, '待批准草稿不计入今日已发');

    const receipt = publishReceipt(r1 as any, r1.delivery);
    assert.equal(receipt.status, 'queued');
    assert.match(receipt.next, /待批准|审批队列/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('草稿门批准发送支持主人微调文案，且二次批准被防连点拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-watch-draft-approve-'));
  try {
    const { store, service, sentCalls } = makeService(dir, { requireApproval: true });
    await service.connect();

    const queued = await service.publish({
      target: { platform: 'bilibili', type: 1, oid: '33333', root: '0', parent: '0' },
      requestId: 'req-edit-1',
      text: '原草稿文案，稍微有点生硬',
    });
    assert.equal(queued.status, 'queued');

    const approved = await service.approveDraft(queued.id!, '顺手改两字，更像人话啦');
    assert.equal(approved.status, 'sent');
    assert.equal(approved.revised, true);
    assert.equal(approved.text, '顺手改两字，更像人话啦');
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].text, '顺手改两字，更像人话啦');
    assert.equal(service.status().queuedDrafts, 0);
    assert.equal(service.status().sentToday, 1);

    // 二次点击批准必须拒绝，防止重复提交
    await assert.rejects(() => service.approveDraft(queued.id!, '再点一次'), /已处理过/);
    assert.equal(sentCalls.length, 1);
    assert.equal(store.getSend(queued.id!)?.text, '顺手改两字，更像人话啦');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('草稿门驳回会标为 rejected 并同步更新关联通知，同时 buildTimeline 精准区分待批准与已发出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-watch-draft-reject-'));
  try {
    const { store, service, sentCalls, accId } = makeService(dir, { requireApproval: true });
    await service.connect();

    store.addInbox({
      id: 'in-1',
      platform: 'bilibili',
      accountId: accId,
      authorId: '20002',
      author: '路人甲',
      text: '这个梗太好笑了',
      target: { platform: 'bilibili', type: 1, oid: '44444', root: '888', parent: '888' },
      occurredAt: Math.floor(Date.now() / 1000),
      status: 'pending',
      notificationType: 'reply',
    });

    const queued = await service.publish({
      inboxId: 'in-1',
      requestId: 'req-in-1',
      text: '哈哈确实笑死我了',
    });
    assert.equal(queued.status, 'queued');

    // buildTimeline 筛选隔离验证
    const snapQueued = buildTimeline(store, {
      filter: 'queued',
      usage: { pending: 0, queued: 1, requireApproval: true, sentToday: 0, sentLimit: 80, roamToday: 0, roamLimit: 8, repliesToday: 0, repliesLimit: 80, proactiveToday: 0, proactiveLimit: 80 },
      state: { login: true, account: '测试号', monitor: true, lastError: null, lastPollAt: null, posting: true, transport: 'browser', roaming: false, roamingActive: null },
      roamingRecent: [],
    });
    assert.equal(snapQueued.cards.length, 1);
    assert.equal(snapQueued.cards[0].counts.queued, 1);
    assert.equal(snapQueued.cards[0].counts.sent, 0);

    const snapSent = buildTimeline(store, {
      filter: 'sent',
      usage: snapQueued.usage,
      state: snapQueued.state,
      roamingRecent: [],
    });
    assert.equal(snapSent.cards.length, 0, '待批准草稿不应混进「已发出」筛选');

    // 驳回
    const rejected = service.rejectDraft(queued.id!, '语气不太合适');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.detail, '语气不太合适');
    assert.equal(sentCalls.length, 0);
    assert.equal(store.getInbox('in-1')?.handling?.kind, 'skip');
    assert.equal(service.status().queuedDrafts, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('草稿审批结果提醒开关默认关闭，formatApprovalNotice 准确区分批准、修改并批准、发送失败与驳回', () => {
  assert.equal(mergeConfig({}).posting.notifyApprovalOutcome, false);

  const ok = formatApprovalNotice({
    action: 'approved',
    targetRef: 'BV1xx411c7mD',
    originalText: '这段剪辑好流畅',
    finalText: '这段剪辑好流畅',
    status: 'sent',
    visibility: 'public',
  });
  assert.match(ok, /主人已批准并发送/);
  assert.match(ok, /BV1xx411c7mD/);
  assert.match(ok, /访客可见/);

  const edited = formatApprovalNotice({
    action: 'approved',
    targetRef: 'BV1xx411c7mD',
    originalText: '这段剪辑好流畅',
    finalText: '这段剪辑太丝滑了',
    status: 'sent',
    visibility: 'unconfirmed',
  });
  assert.match(edited, /主人修改并批准发送/);
  assert.match(edited, /原稿：「这段剪辑好流畅」/);
  assert.match(edited, /改后发出：「这段剪辑太丝滑了」/);

  const failed = formatApprovalNotice({
    action: 'approved',
    targetRef: 'av12345',
    originalText: '试试发一条',
    finalText: '试试发一条',
    status: 'rejected',
    detail: '账号风控拦截',
  });
  assert.match(failed, /平台未通过/);
  assert.match(failed, /账号风控拦截/);

  const rej = formatApprovalNotice({
    action: 'rejected',
    targetRef: 'BV1xx411c7mD',
    originalText: '这句可能有点冒犯',
    detail: '主人在面板驳回',
  });
  assert.match(rej, /主人驳回了/);
  assert.match(rej, /本条不发，无需重试/);
});
