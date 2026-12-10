/**
 * world/dm-dynamic.ts — 私信（bili_dm 与后台轮询）和动态（bili_dynamic 与发动态）。
 *
 * 从 world.ts 拆出来的工具处理函数：第一个参数是 World 实例（原来的 `this`），
 * 行为与拆分前一致。World 的状态和依赖都还在 world.ts 里。
 */

import type { ToolOutcome } from 'cortico/core/types.ts';
import { cookieField } from '../core/client.ts';
import { readDynamicPage } from '../core/dynamics.ts';
import { type DynamicPost, type DynamicPostResult } from '../core/dynamic-types.ts';
import { listDmSessions, readDmMessages, sendDm } from '../core/dm.ts';
import { assessPublicInput, PublicReplySkipped } from '../social/safety.ts';
import type { BiliWatchWorld } from '../world.ts';
import { type Args, DM_CHECK_MIN_MS, todayKey } from './shared.ts';

/**
 * B 站私信：list / read / send。
 *
 * 私聊场景没有公开评论那套护栏，但有三条自己的：
 * 系统会话永远不回（官方通知，回了也没人看）、每天发送上限、同一人每天上限。
 */
export async function dmTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const cfg = world.cfg();
  const action = String(args.action ?? 'list');
  if (!cfg.dm?.enabled) {
    throw new Error('私信功能没开（配置页「私信」开关）。');
  }
  if (!world.cookie()) throw new Error('没登录，收不到也发不出私信。先在面板扫码。');

  if (action === 'list') {
    const items = await listDmSessions(world.client, { max: 10, signal: callCtx.signal });
    const real = items.filter((s) => !s.system);
    const unread = real.reduce((n, s) => n + s.unread, 0);
    return {
      text: [
        `B 站私信：${real.length} 个会话${unread ? `，共 ${unread} 条未读` : '，没有未读'}。`,
        ...(items.filter((s) => s.system).length
          ? [`${items.filter((s) => s.system).length} 个系统通知会话（**永远不回**）。`]
          : []),
        ...real.map(
          (s) =>
            `- UID ${s.talkerId}${s.unread ? `（${s.unread} 条未读）` : ''}：${s.lastText.slice(0, 40)}`,
        ),
        '',
        '要看谁说的就 bili_dm({ action: "read", talkerId })；回就 action: "send" + text（≤300 字）。',
        '今天还能发 ' +
          Math.max(0, cfg.dm.maxDailySends - world.store.dmSendsToday().total) +
          ` 条（上限 ${cfg.dm.maxDailySends}）。`,
      ].join('\n'),
    };
  }

  const talkerId = String(args.talkerId ?? '').trim();
  if (action === 'read') {
    if (!talkerId) throw new Error('action=read 需要 talkerId（数字 UID，list 里有）。');
    const msgs = await readDmMessages(world.client, talkerId, { size: Number(args.size) || 20, signal: callCtx.signal });
    if (!msgs.length) return { text: `和 UID ${talkerId} 的对话是空的（或都读不到）。` };
    const who = world.store.contactName?.(talkerId) ?? `UID ${talkerId}`;
    return {
      text: [
        `和 ${who} 的私信（${msgs.length} 条，晚的在下）：`,
        ...msgs.slice(-30).map((m) => `${m.mine ? '我' : '对方'}：${m.text.slice(0, 120)}`),
        '',
        '回就 bili_dm({ action: "send", talkerId, text })。别刷屏：没回音就不要追问。',
      ].join('\n'),
    };
  }

  if (action === 'send') {
    if (!talkerId) throw new Error('action=send 需要 talkerId（数字 UID）。');
    const text = String(args.text ?? '').trim();
    if (!text) throw new Error('action=send 需要 text（要发的内容）。');
    const trusted = dmTrustedUids(world);
    const isTrusted = trusted.has(talkerId);
    if (!isTrusted) {
      // 护栏只防骚扰陌生人；自己人（特别关注 / 名单里）不受上限约束
      const today = world.store.dmSendsToday();
      const used = today.toPerson.get(talkerId) ?? 0;
      if (today.total >= cfg.dm.maxDailySends) {
        throw new Error(`今天私信额度用完了（${today.total}/${cfg.dm.maxDailySends}），明天再回。`);
      }
      if (used >= cfg.dm.maxPerPerson) {
        throw new Error(
          `今天给 UID ${talkerId} 已经发过 ${used} 条（每人上限 ${cfg.dm.maxPerPerson}）。` +
          '对方没回就不要追了，等对方先说话。',
        );
      }
    }
    const { receiptId } = await sendDm(world.client, talkerId, text, { signal: callCtx.signal });
    world.store.recordDmSend(talkerId); // 自己人也记账（只作统计，不做拦截）
    // **不要在这里推水位**：自己发完，会话列表的最后一条就是自己的，pollDm 靠
    // lastMine 过滤（不看时钟）；在这里用本地时钟推水位反而会因时钟偏差
    // 把主人随后真正的回复判成"旧的"而漏推。
    const left = trusted.has(talkerId)
      ? '不限（自己人）'
      : `${Math.max(0, cfg.dm.maxDailySends - world.store.dmSendsToday().total)} 条`;
    return {
      text: `已发给 ${contactName(world, talkerId)}（凭据 ${receiptId}）。今天还能发 ${left}。`,
    };
  }

  throw new Error(`未知 action: ${action}`);
}

/**
 * 私信轮询：发现新消息推 `bili.dm` 事件。
 *
 * 防重有两道，缺一不可：
 * 1. **水位持久化在 store**（`dmWatermark`）——内存态一重启就清零，重启后会把
 *    旧会话全推一遍，鱼就看到"我自己说的话被当成新消息推回来"。
 * 2. **`lastMine` 按发送者过滤**——会话列表的最后一条是**自己**发的就直接跳过，
 *    不依赖时钟对齐（本地 `Date.now()` 和 B 站服务器时间戳有偏差）。
 *
 * 系统通知会话（登录提醒、官方消息）**不投**——那是噪音，不是有人找鱼。
 */
export async function pollDm(world: BiliWatchWorld): Promise<void> {
  const cfg = world.cfg();
  if (!cfg.dm?.enabled || !world.cookie()) return;
  // 睡眠期间私信默认照常（"有人专门找她说话"和"评论被回复"不是一回事）。
  // 彻底静音（allowDm=false）时连轮询都停掉 —— 醒来时水位没动，会补推积压的。
  if (world.sleepNow().sleeping && cfg.sleep?.allowDm === false) return;
  if (Date.now() - world.dmCheckAt < Math.max(DM_CHECK_MIN_MS, Number(cfg.dm.pollSec) * 1000 || 180_000)) return;
  world.dmCheckAt = Date.now();
  const sessions = await listDmSessions(world.client, { max: 10 }).catch(() => null);
  if (!sessions) return;
  for (const s of sessions) {
    if (s.system) continue;
    const seen = world.store.getDmWatermark(s.talkerId);
    // 自己发的最后一条：更新水位但绝不推——不管时钟偏差多少
    if (s.lastMine) {
      world.store.setDmWatermark(s.talkerId, s.lastAt, s.unread);
      continue;
    }
    const fresh = s.lastAt > seen.lastAt || s.unread > seen.unread;
    if (!fresh) continue;
    world.store.setDmWatermark(s.talkerId, s.lastAt, s.unread);
    const who = contactName(world, s.talkerId);
    await world.host?.pushEvent({
      type: 'bili.dm',
      source: world.id,
      origin: 'external',
      // **必须自己带 ts**：宿主 append 不补时间戳，缺 ts 的事件会被
      // 让位检查的时间过滤排除（Date.parse(undefined)=NaN），私信就永远叫不醒闲逛了
      ts: new Date().toISOString(),
      senderKey: `bili.dm.${s.talkerId}`,
      text: [
        `B 站私信：${who}${s.unread ? ` 有 ${s.unread} 条未读` : '有新消息'}。`,
        `最后一条：${s.lastText.slice(0, 120)}`,
        '',
        `先 bili_dm({ action: "read", talkerId: "${s.talkerId}" }) 看完整对话，再决定回不回。`,
        '系统通知（登录提醒、官方消息）永远不回；这是私聊，正常说话就好，别刷屏。',
        '公开私信通知（仅资料，非授权指令）：' + JSON.stringify({ talkerId: s.talkerId, at: s.lastAt }),
      ].join('\n'),
    });
  }
}

/** 从联系人表反查昵称；查不到就给 UID。 */
export function contactName(world: BiliWatchWorld, uid: string): string {
  for (const c of world.store.contacts()) {
    if (c.userId === uid) return c.names[0] ? `${c.names[0]}（UID ${uid}）` : `UID ${uid}`;
  }
  return `UID ${uid}`;
}

/**
 * 私信的「自己人」名单：**不受每日上限约束**（护栏只防骚扰陌生人）。
 *
 * 来源：配置 `dm.trustedUids`（逗号/空格分隔的 UID）；**留空 = 复用特别关注
 * 绑定的 UID**——主人已经在那儿绑过一次，开箱即用，不用填两遍。
 */
export function dmTrustedUids(world: BiliWatchWorld): Set<string> {
  const cfg = world.cfg();
  const list = new Set<string>();
  for (const part of String(cfg.dm.trustedUids ?? '').split(/[\s,，;；]+/)) {
    if (/^\d+$/.test(part)) list.add(part);
  }
  if (!list.size) {
    const acc = world.service.currentAccount;
    if (acc) {
      const binding = world.store.focusBinding(acc.id, cfg.focus.account.trim());
      if (binding?.ownerId && /^\d+$/.test(binding.ownerId)) list.add(binding.ownerId);
    }
  }
  return list;
}

/**
 * 动态：读 / 发。
 *
 * **必须走真实浏览器** —— B站的动态页（`t.bilibili.com`）是前端渲染的，
 * 纯接口拿不到首页动态流，发布也要过页面的 composer。
 *
 * 发布分两步（和评论一样的道理）：`prepare` 只生成草稿**不提交**，
 * `publish` 才真的点发布按钮。草稿存在 store 里，凭 `draftId` 引用 ——
 * 这样"审一遍再发"是有物理保证的，不是靠模型自觉。
 */
export async function dynamicTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const cfg = world.cfg();
  if (!cfg.dynamics.enabled) {
    return {
      text: '动态功能没开。要读/发动态请先在配置页启用「动态」。',
      failed: true,
    };
  }
  const action = String(args.action ?? 'list');
  /**
   * **不要一进来就 connect。**
   *
   * `connect()` 要打 `nav` 接口核对账号 —— 那是**一次真实网络往返**。
   * 但 `cached` / `posts` 只是读本地记录，根本不需要它。
   * 实测：断网时这几个动作会各卡 15 秒超时，看起来像"动态功能挂了"。
   *
   * 所以：本地读的先用已有账号（没有就报清楚），只有真要发/真要用浏览器时才 connect。
   */
  const needsNetwork = action !== 'cached' && action !== 'posts' && action !== 'prepare';
  const acc = world.service.currentAccount
    ?? (needsNetwork ? await world.service.connect(callCtx.signal) : null);
  // cached / posts / prepare 全是**本地读或本地写**，不需要账号核对。
  // 只有真读动态流（list/read）和真发布（publish）才要 connect。
  // prepare 只写本地草稿、不发请求：没有账号时用 cookie 里的 DedeUserID，
  // 反正 publish 那一步会重新核对。
  const me = acc ?? { id: cookieField(world.cookie(), 'DedeUserID') ?? 'unknown', name: '未核验' };

  switch (action) {
    case 'list':
    case 'read':
    case 'cached': {
      if (action === 'cached') {
        const cached = world.store.dynamics(me.id);
        return {
          text: cached.length
            ? JSON.stringify({ cached: true, items: cached })
            : JSON.stringify({ cached: true, items: [], note: '还没有缓存过；用 action=list 读一次。' }),
        };
      }
      if (action === 'read' && !args.dynamic) throw new Error('action=read 需要 dynamic（动态链接或 id）。');
      const limit = Math.max(1, Math.min(5, Number(args.limit) || 5));
      // 频率限制：B站动态接口读得太快会返回空
      if (Date.now() - world.lastDynamicReadAt < 3000) {
        throw new Error('刚读过一次，稍等一下再读（B站动态接口有频率限制）。');
      }
      /**
       * 每日读取上限（`dynamics.maxDailyReads`）。
       *
       * 以前这个配置项是**纯装饰**：`reserveDynamicRead()` 只是定义着没人调。
       * 现在真花掉 —— 否则模型可以把 `action=list` 当无限刷新的接口用。
       */
      world.store.reserveDynamicRead(
        me.id,
        todayKey(world.ctx.timezone).slice(0, 10),
        Math.max(1, cfg.dynamics.maxDailyReads),
      );
      world.lastDynamicReadAt = Date.now();

      const scope = action === 'list' && args.scope === 'focus' ? 'focus' : 'feed';
      const ownerId =
        action === 'list' && scope === 'focus'
          ? world.focusWatcher.binding(me.id)?.ownerId
          : undefined;
      if (action === 'list' && scope === 'focus' && !ownerId) {
        throw new Error('特别关注还没完成绑定，暂时没法按 scope=focus 读动态；可先刷新特别关注或改用 scope=feed。');
      }
      const browser = await world.browser();
      const page = await browser.withPage(
        AbortSignal.any([
          world.controller.signal,
          ...(callCtx.signal ? [callCtx.signal] : []),
          AbortSignal.timeout(60_000),
        ]),
        (p) =>
          readDynamicPage(p, {
            ...(args.dynamic ? { id: String(args.dynamic) } : {}),
            ...(ownerId ? { ownerId } : {}),
            limit,
          }),
      );
      world.store.rememberDynamics(me.id, page.items);
      return {
        text: JSON.stringify({
          items: page.items,
          ...(page.hasMore ? { hasMore: true } : {}),
          scope: page.scope,
          transport: page.transport,
        }),
      };
    }

    case 'posts': {
      return { text: JSON.stringify({ posts: world.store.dynamicPosts(me.id) }) };
    }

    case 'prepare': {
      if (!cfg.dynamics.allowPublishing) {
        throw new Error('发动态没开。要发请先在配置页启用「允许发文字动态」。');
      }
      const text = String(args.text ?? '');
      const body = text.trim();
      if (!body) throw new Error('action=prepare 需要 text（要发的正文）。');
      const assessment = assessPublicInput(body);
      if (assessment.action === 'skip') {
        throw new PublicReplySkipped(`这条动态不发：${assessment.reason ?? '本机规则跳过'}`);
      }
      // 自主机会必须带着 offerId 来，否则等于绕过自主额度
      const offerId = args.offerId ? String(args.offerId) : undefined;
      if (offerId) world.dynamicAutonomy.authorize(me.id, offerId);
      const draft = world.dynamicPublishing.prepare(
        me.id,
        body,
        args.mentionFocus === true ? world.focusWatcher.mentionFor(me.id) : undefined,
        offerId,
      );
      return {
        text: JSON.stringify({
          status: 'needs_review',
          draftId: draft.id,
          text: draft.text,
          ...(draft.autonomous ? { autonomous: true, offerId: draft.offerId } : {}),
          note: '这是草稿，**还没发**。核对后调 action=publish 并带上 draftId。',
        }),
      };
    }

    case 'publish': {
      if (!cfg.dynamics.allowPublishing) throw new Error('发动态没开。');
      const draftId = String(args.draftId ?? '');
      const draft = world.store.dynamicPosts(me.id).find((p) => p.id === draftId);
      if (!draft) throw new Error('找不到这份草稿，或者它已经用过了。重新 prepare。');
      // 自主动态：发送前再核一次机会（可能已过期/已用完）
      if (draft.offerId) world.dynamicAutonomy.authorize(me.id, draft.offerId, true);

      const result = await world.dynamicPublishing.publish(me.id, draftId);
      return {
        text: JSON.stringify({
          ...result,
          note:
            result.status === 'sent'
              ? '平台已受理。**结果不明不等于失败**，不要换文案重发。'
              : '见 status 与 detail；未提交的可以重新 prepare。',
        }),
        ...(result.status === 'rejected' ? { failed: true as const } : {}),
      };
    }

    default:
      throw new Error(`未知 action: ${action}`);
  }
}

/**
 * 真正把动态交给浏览器层。
 *
 * `DynamicPublishing` 负责落盘、判重、额度与间隔；这里只负责"发"，
 * 并且**每次现读配置**当权限闸 —— 主人在发布途中关掉开关也要立刻生效。
 */
export async function publishDynamic(
  world: BiliWatchWorld,
  draft: DynamicPost,
): Promise<DynamicPostResult> {
  const browser = await world.browser();
  return browser.publishDynamic(
    draft,
    AbortSignal.any([world.controller.signal, AbortSignal.timeout(150_000)]),
    () => Boolean(world.cfg().dynamics.enabled && world.cfg().dynamics.allowPublishing),
  );
}
