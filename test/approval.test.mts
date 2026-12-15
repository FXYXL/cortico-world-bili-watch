import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConversationBrief } from '../src/core/types.ts';
import type { BiliWatchWorld } from '../src/world.ts';
import {
  approveBrief,
  checkBriefApproval,
  newBriefApproval,
  pendingBriefs,
  rejectBrief,
} from '../src/world/approval.ts';

function makeWorld(requireApproval = true) {
  const rows = new Map<string, ConversationBrief>();
  const world = {
    cfg: () => ({ posting: { requireApproval } }),
    id: 'bili-watch',
    host: null,
    log: () => {},
    store: {
      brief: (id: string) => {
        const b = rows.get(id);
        return b ? structuredClone(b) : undefined;
      },
      briefs: () => [...rows.values()].map((b) => structuredClone(b)),
      saveBrief: (b: ConversationBrief) => {
        rows.set(b.id, structuredClone(b));
      },
    },
  };
  return { world: world as unknown as BiliWatchWorld, rows };
}

function makeBrief(approval = newBriefApproval(makeWorld().world)) {
  return {
    id: 'brief-1',
    accountId: 'test',
    target: { oid: '1', type: 1, root: '0', parent: '0' },
    createdAt: new Date().toISOString(),
    purpose: 'test',
    draft: '草稿',
    approval,
    nearby: [],
    recentOwn: [],
    advice: [],
    guidance: [],
  } as ConversationBrief;
}

test('pending 草稿不能直接发送', () => {
  const { world, rows } = makeWorld();
  const brief = makeBrief();
  rows.set(brief.id, brief);
  assert.equal(brief.approval?.status, 'pending');
  const check = checkBriefApproval(world, brief.id, brief.draft);
  assert.equal(check.ok, false);
  assert.match(check.ok ? '' : check.error, /等主人批准/);
});

test('批准后可以发送，改正文会退回待批', () => {
  const { world, rows } = makeWorld();
  const brief = makeBrief();
  rows.set(brief.id, brief);
  assert.equal(approveBrief(world, brief.id).ok, true);
  assert.equal(checkBriefApproval(world, brief.id, brief.draft).ok, true);
  const changed = checkBriefApproval(world, brief.id, '改过的正文');
  assert.equal(changed.ok, false);
  assert.match(changed.ok ? '' : changed.error, /退回待批/);
  assert.equal(rows.get(brief.id)?.approval?.status, 'pending');
});

test('拒绝后不能发送，且不再出现在待批列表', () => {
  const { world, rows } = makeWorld();
  const brief = makeBrief();
  rows.set(brief.id, brief);
  assert.equal(pendingBriefs(world).length, 1);
  assert.equal(rejectBrief(world, brief.id).ok, true);
  assert.equal(checkBriefApproval(world, brief.id, brief.draft).ok, false);
  assert.equal(pendingBriefs(world).length, 0);
});

test('关闭草稿门时直接生成 approved', () => {
  const { world } = makeWorld(false);
  const approval = newBriefApproval(world);
  assert.equal(approval?.status, 'approved');
});
