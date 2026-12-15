/**
 * world/approval.ts — 评论/回复草稿门。
 *
 * 模型只能 prepare；批准/拒绝只从宿主面板进来，模型没有 approve 工具。
 */
import type { ConversationBrief } from '../core/types.ts';
import type { BiliWatchWorld } from '../world.ts';

const APPROVAL_TTL_MS = 2 * 60 * 60 * 1000;

export function newBriefApproval(world: BiliWatchWorld): ConversationBrief['approval'] {
  const now = new Date();
  if (world.cfg().posting.requireApproval) {
    return {
      status: 'pending',
      requestedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
    };
  }
  return { status: 'approved', requestedAt: now.toISOString(), approvedAt: now.toISOString() };
}

export function pendingBriefs(world: BiliWatchWorld): Array<Record<string, unknown>> {
  const now = Date.now();
  return world.store.briefs()
    .filter((b): b is ConversationBrief => Boolean(b) && b.approval?.status === 'pending')
    .map((b) => ({
      id: b.id,
      draft: b.draft,
      purpose: b.purpose,
      createdAt: b.createdAt,
      expiresAt: b.approval?.expiresAt ?? null,
      videoTitle: b.videoTitle ?? null,
      target: { oid: b.target.oid, type: b.target.type, root: b.target.root, parent: b.target.parent },
      parent: b.parent ? { author: b.parent.author, text: b.parent.text } : null,
    }))
    .filter((b) => !b.expiresAt || Date.parse(String(b.expiresAt)) > now);
}

export function approveBrief(world: BiliWatchWorld, id: string): { ok: boolean; error?: string } {
  const b = world.store.brief(id) as ConversationBrief | undefined;
  if (!b) return { ok: false, error: '找不到这份草稿。' };
  const a = b.approval;
  if (!a || a.status !== 'pending') return { ok: false, error: '这份草稿不在待批状态。' };
  if (a.expiresAt && Date.parse(a.expiresAt) <= Date.now()) {
    a.status = 'expired';
    world.store.saveBrief(b);
    return { ok: false, error: '草稿已过期，请重新 prepare。' };
  }
  a.status = 'approved';
  a.approvedAt = new Date().toISOString();
  world.store.saveBrief(b);
  return { ok: true };
}

export function rejectBrief(world: BiliWatchWorld, id: string): { ok: boolean; error?: string } {
  const b = world.store.brief(id) as ConversationBrief | undefined;
  if (!b) return { ok: false, error: '找不到这份草稿。' };
  const a = b.approval;
  if (!a || a.status !== 'pending') return { ok: false, error: '这份草稿不在待批状态。' };
  a.status = 'rejected';
  a.rejectedAt = new Date().toISOString();
  world.store.saveBrief(b);
  return { ok: true };
}

export function checkBriefApproval(
  world: BiliWatchWorld,
  briefId: string,
  text: string,
): { ok: true; brief: ConversationBrief } | { ok: false; error: string } {
  const b = world.store.brief(briefId) as ConversationBrief | undefined;
  if (!b) return { ok: false, error: '找不到这份草稿，请重新 bili_prepare。' };
  const status = b.approval?.status;
  if (status === 'pending' && b.approval?.expiresAt && Date.parse(b.approval.expiresAt) <= Date.now()) {
    b.approval.status = 'expired';
    world.store.saveBrief(b);
    return { ok: false, error: '这份草稿已过期，不能发送；请重新 prepare 并等主人批准。' };
  }
  if (status !== 'approved') {
    const why = status === 'pending' ? '还在等主人批准' : status === 'rejected' ? '已被主人拒绝' : status === 'expired' ? '已过期' : '未经过批准';
    return { ok: false, error: `这份草稿${why}，不能发送。先把草稿给主人看，等面板批准。` };
  }
  if (text && text !== b.draft) {
    b.approval = {
      status: 'pending',
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
    };
    world.store.saveBrief(b);
    return { ok: false, error: '正文和批准的草稿不一致，已退回待批；请主人重新批准。' };
  }
  return { ok: true, brief: b };
}

export async function notifyBriefApproval(
  world: BiliWatchWorld,
  b: ConversationBrief,
  status: 'approved' | 'rejected',
): Promise<void> {
  if (!world.host) return;
  const verdict = status === 'approved' ? '主人已批准这份草稿，可以发送。' : '主人拒绝了这份草稿，不要发送。';
  try {
    await world.host.pushEvent({
      type: 'bili.approval',
      source: world.id,
      origin: 'internal',
      senderKey: 'bili-watch.approval',
      ts: new Date().toISOString(),
      text: [
        `【B站草稿审批】${verdict}`,
        `briefId: ${b.id}`,
        `草稿：${b.draft.slice(0, 500)}`,
        status === 'approved'
          ? `发送时用 bili_publish({ briefId: "${b.id}", text: ${JSON.stringify(b.draft)} })；不要改正文。`
          : '不要用这份 brief 发送；如果还要说，重新 bili_prepare。',
      ].join('\n'),
      meta: { briefId: b.id, status },
    });
    if (b.approval) {
      b.approval.notifiedAt = new Date().toISOString();
      world.store.saveBrief(b);
    }
  } catch (e) {
    world.log(`审批通知投递失败：${(e as Error).message}`);
  }
}

/** 补发未通知过的审批结果；用于面板刷新/进程重启。 */
export async function notifyUnannouncedApprovals(world: BiliWatchWorld): Promise<void> {
  const rows = world.store.briefs() as ConversationBrief[];
  for (const b of rows) {
    const status = b.approval?.status;
    if ((status !== 'approved' && status !== 'rejected') || b.approval?.notifiedAt) continue;
    await notifyBriefApproval(world, b, status);
  }
}
