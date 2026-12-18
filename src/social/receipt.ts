/**
 * social/receipt.ts — 工具回执的**精简版**。只回答"我还要做什么"，不复述已知信息。
 *
 * ## 为什么需要
 *
 * `bili_publish` 原来直接把整条 `SendRecord` 序列化返回：包含 operationId、
 * requestId、accountId、target、createdAt、transport，以及 **`preparation` 里
 * prepare 刚刚给过的 advice 和 judgment** —— 实测 1195 字符，其中约 600 是
 * "三十秒前刚读过一遍"的内容。
 *
 * 她真正需要的只有四件事：**发出去了没 / 回执号 / 是不是只有自己看得见 / 要不要重试**。
 *
 * ## 原则
 *
 * - 状态词用平台语义（sent / unknown / rejected），不要自造"成功"
 * - 每种状态给**一句**下一步，不铺开解释（详细规则在 ENV_PROMPT 里）
 * - 拒绝原因保留，但截断：原因太长会挤掉别的东西
 */

import type { SendRecord } from '../core/types.ts';

export interface CompactReceipt {
  status: SendRecord['status'];
  /** 楼层号：她之后复查、引用、定位都靠它。 */
  receiptId?: string;
  visibility?: string;
  /** 文案相对草稿润色过（内容判断已按新文案重跑）。 */
  revised?: boolean;
  /** 一句话说清下一步。 */
  next: string;
  /** 失败/被拒的原因（截断）。 */
  detail?: string;
  delivery?: string;
}

const pick = (s: unknown, max = 160): string | undefined => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : undefined;
};

/**
 * publish 的回执。**不接受 preparation** —— 那是 prepare 的输入，不该回传。
 */
export function publishReceipt(
  record: SendRecord,
  delivery?: { state?: string; summary?: string } | null,
): CompactReceipt {
  const visibility = record.visibility?.status;
  const detail = pick(record.detail ?? (record as { reason?: string }).reason);

  let next: string;
  if (record.status === 'sent') {
    // 未核实公开与否是常态（审核中/分页没覆盖），别让她误以为失败去重发
    next =
      visibility === 'self-only'
        ? '已发出但仅自己可见（被限流）：**不要重发同一句**。'
        : visibility === 'public'
          ? '已发出，访客可见。'
          : '已受理（公开与否待核实）：**不要重发**。';
  } else if (record.status === 'queued') {
    next = '已进入主人草稿审批队列，等待主人在面板批准后发出；不要重复提交。';
  } else if (record.status === 'unknown') {
    next = '结果未知：用**同一个 briefId** 重试，别换文案、别换编号。';
  } else if (record.status === 'sending') {
    next = '正在提交：先别动，等这一次的结果。';
  } else {
    next = '没发出去：先看 detail，别把同一句换个编号重发。';
  }

  return {
    status: record.status,
    ...(record.receiptId ? { receiptId: String(record.receiptId) } : {}),
    ...(visibility ? { visibility } : {}),
    ...(record.revised ? { revised: true } : {}),
    next,
    ...(record.status !== 'sent' && detail ? { detail } : {}),
    ...(delivery?.state ? { delivery: String(delivery.state) } : {}),
  };
}

/** 构造草稿门审批结果（批准 / 改字批准 / 驳回）的内部提醒文案，不含第三方内容。 */
export function formatApprovalNotice(input: {
  action: 'approved' | 'rejected';
  targetRef: string;
  originalText: string;
  finalText?: string;
  status?: SendRecord['status'];
  visibility?: string;
  detail?: string;
}): string {
  const orig = pick(input.originalText, 120) ?? '';
  const final = pick(input.finalText ?? input.originalText, 120) ?? orig;
  const edited = input.action === 'approved' && final !== orig;

  if (input.action === 'rejected') {
    const why = pick(input.detail, 80) ?? '主人在面板驳回';
    return `[草稿审批提醒] 主人驳回了你在 ${input.targetRef} 下的评论草稿：「${orig}」（${why}）。本条不发，无需重试。`;
  }

  if (input.status === 'rejected') {
    const why = pick(input.detail, 100) ?? '平台未通过';
    return `[草稿审批提醒] 主人尝试批准发送你在 ${input.targetRef} 下的评论草稿${edited ? '（已修改文案）' : ''}，但平台未通过：${why}。`;
  }
  if (input.status === 'unknown') {
    return `[草稿审批提醒] 主人已批准发送你在 ${input.targetRef} 下的评论草稿${edited ? '（已修改文案）' : ''}，发送结果待核实，请勿重发。`;
  }

  const visText =
    input.visibility === 'public'
      ? '访客可见'
      : input.visibility === 'self-only'
        ? '仅自己可见'
        : '平台已受理';
  if (edited) {
    return (
      `[草稿审批提醒] 主人修改并批准发送了你在 ${input.targetRef} 下的评论草稿：\n` +
      `原稿：「${orig}」\n` +
      `改后发出：「${final}」（${visText}）。无需重发。`
    );
  }
  return `[草稿审批提醒] 主人已批准并发送了你在 ${input.targetRef} 下的评论草稿：「${final}」（${visText}）。无需重发。`;
}
