/**
 * world/panel.ts — 面板与状态：bili_status、扫码登录、配置读写、面板 invoke 与 webUi 声明。
 *
 * 从 world.ts 拆出来的工具处理函数：第一个参数是 World 实例（原来的 `this`），
 * 行为与拆分前一致。World 的状态和依赖都还在 world.ts 里。
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language, ToolOutcome, WorldWebUiDecl } from 'cortico/core/types.ts';
import { coerceGroupValues, setByPath } from 'cortico/core/config-schema.ts';
import { BILI_WATCH_CONFIG_GROUP } from '../config-group.ts';
import { activeToolNames } from '../tools.ts';
import { BiliClient, cookieField } from '../core/client.ts';
import { countDynamicPostsToday } from '../core/dynamic-types.ts';
import { formatApprovalNotice } from '../social/receipt.ts';
import { worldDirs } from '../paths.ts';
import { buildDigest, buildTimeline } from '../webui/data.ts';
import type { BiliWatchWorld } from '../world.ts';
import { type Args, todayKey, readUsage, dirSize, fileCount } from './shared.ts';
import { focusTool, recommendTool } from './social-tools.ts';

const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

export async function statusTool(
  world: BiliWatchWorld,
  args: Args = {},
  callCtx: { signal?: AbortSignal } = {},
): Promise<ToolOutcome> {
  if (args.focus === 'status' || args.focus === 'refresh') {
    return focusTool(world, { action: args.focus }, callCtx);
  }
  if (args.recommend === true) {
    return recommendTool(world, { action: 'status' }, callCtx);
  }
  const cfg = world.cfg();
  const dirs = worldDirs(world.ctx.dataDir);
  const usage = readUsage(dirs.state);
  const svc = world.service.status();
  const acc = world.service.currentAccount;
  return {
    text: JSON.stringify({
      world: world.id,
      enabled: cfg.enabled,
      // 睡眠中要说出来：否则她看到"没闲逛机会、没通知"，会以为插件坏了
      ...(() => {
        const sl = world.sleepNow();
        if (!cfg.sleep?.enabled) return {};
        return {
          sleep: sl.sleeping
            ? `睡眠时间中：${sl.until ?? '?'} 后恢复闲逛和评论提醒` +
              (cfg.sleep.allowDm === false ? '（连私信也不推）' : '（私信照常）')
            : `睡眠时间未到（${cfg.sleep.start}–${cfg.sleep.end}）`,
        };
      })(),
      login: {
        secret: cfg.cookieSecret,
        hasCookie: Boolean(world.cookie()),
        account: world.service.currentAccount,
        note: world.cookie()
          ? world.service.currentAccount
            ? `已登录并核验：${world.service.currentAccount.name}`
            : '有 cookie，但还没核验过账号（调用一次需要登录的工具，或读动态/发评时会自动核验）'
          : '未登录。**面板「视频与对话」页有二维码**，扫码即可；也可以把「登录来源」指到已有的环境变量。',
        autoRenew: (() => {
          const k = world.loginKeeper.status();
          return {
            available: k.hasToken,
            lastRefreshAt: k.lastRefreshAt,
            lastResult: k.lastResult,
            ...(k.needsRescan ? { needsRescan: true } : {}),
          };
        })(),
      },
      rateLimit: (() => {
        const r = world.client.rateGuard.state();
        return r.cooling
          ? {
              cooling: true,
              remainingMin: Math.ceil(r.remainingSec / 60),
              signal: r.lastSignal,
              note: '风控冷却中：所有 B 站接口暂停，到时自动恢复。这期间别调 B 站工具。',
            }
          : { cooling: false, ...(r.hits ? { recentHits: r.hits } : {}) };
      })(),
      monitor: { ...cfg.monitor, lastPollAt: svc.lastPollAt, lastError: svc.lastError },
      posting: {
        enabled: cfg.posting.enabled,
        requireApproval: Boolean(cfg.posting.requireApproval),
        transport: cfg.posting.transport,
        minIntervalSec: cfg.posting.minIntervalSec,
      },
      // 四本账分开报 —— 合成一个数就看不出"回复额度被主动发言吃掉了"
      quota: svc.quota
        ? {
            通知回复: `${svc.quota.repliesToday}/${svc.quota.repliesLimit}`,
            主动发言: `${svc.quota.proactiveToday}/${svc.quota.proactiveLimit}`,
            特别关注: `${svc.quota.focusToday}（不占上面两本）`,
            推荐给主人: acc
              ? `${world.service.recommendStatus(acc.id).usedToday}/${cfg.recommend.maxDaily}（独立账本）`
              : '未核验账号',
            同一人上限: svc.quota.perPersonLimit,
          }
        : null,
      pending: {
        replies: svc.pendingReplies,
        ...(svc.queuedDrafts > 0 ? { queuedDrafts: svc.queuedDrafts } : {}),
        unknownSends: svc.unknownSends,
        sentToday: svc.sentToday,
      },
      roaming: world.roaming.status(),
      focus: acc
        ? world.focusWatcher.status(acc.id)
        : { enabled: cfg.focus.enabled, binding: null, note: '未核验账号' },
      dynamics: (() => {
        const dyn = dynamicStatsToday(world, acc?.id);
        return {
          enabled: cfg.dynamics.enabled,
          allowPublishing: cfg.dynamics.allowPublishing,
          autonomous: cfg.dynamics.autonomousEnabled,
          readsToday: dyn.readsToday,
          readsLimit: cfg.dynamics.maxDailyReads,
          postsToday: dyn.postsToday,
          postsLimit: cfg.dynamics.maxDailyPosts,
          ...(dyn.unknownPosts > 0 ? { unknownPosts: dyn.unknownPosts } : {}),
        };
      })(),
      read: {
        todayCalls: usage.calls,
        limit: cfg.media.maxDailyCalls,
        deliveredMB: +(usage.deliveredBytes / 1048576).toFixed(1),
        limitMB: cfg.media.maxDeliveredMB,
      },
      engage: (() => {
        const c = world.store.engagementCountsForDay(todayKey(world.ctx.timezone).slice(0, 10));
        return {
          enabled: cfg.engage.enabled,
          allowCoin: cfg.engage.allowCoin,
          likesToday: `${c.likes}/${cfg.engage.maxDailyLikes}`,
          favsToday: `${c.favs}/${cfg.engage.maxDailyFavs}`,
          coinsToday: `${c.coins}/${cfg.engage.maxDailyCoins}`,
        };
      })(),
      ...(svc.storage ? { storageLimit: svc.storage } : {}),
      lastError: world.lastError,
    }),
  };
}

/**
 * 生成登录二维码。
 *
 * 二维码要**渲染成图片**才能扫 —— 用 `qrcode` 包转成 data URL，
 * 前端 `<img src>` 直接显示。返回的 `key` 是轮询凭据，**不要展示给用户**。
 *
 * 登录成功后 cookie 存进「登录凭据的变量名」指的那一个 secret。
 */
export async function qrStart(
  world: BiliWatchWorld,
  client: BiliClient = world.client,
): Promise<{ image: string; key: string; url: string }> {
  const { url, key } = await client.qrGenerate();
  let image = '';
  try {
    const mod: any = await import('qrcode');
    image = await (mod.default ?? mod).toDataURL(url, { margin: 1, width: 220 });
  } catch {
    // qrcode 没装：至少把链接给出来，用户可以用手机扫别的屏幕
    image = '';
  }
  return { image, key, url };
}

/** 轮询扫码结果；成功时把 cookie 存进配置指定的 secret。 */
export async function qrPoll(world: BiliWatchWorld, key: string): Promise<Record<string, unknown>> {
  if (!key) return { status: 'error', message: '缺少二维码凭据，请重新生成。' };
  const r = await world.client.qrPoll(key);
  if (r.status === 'success' && r.cookie) {
    const cfg = world.cfg();
    if (!cfg.cookieSecret?.trim()) {
      return {
        status: 'error',
        message:
          '登录成功了，但「登录凭据的变量名」是空的，没有地方存。' +
          '请先填成 BILI_WATCH_COOKIE，再扫一次。',
      };
    }
    try {
      world.ctx.storeSecret(cfg.cookieSecret, r.cookie);
      if (r.refreshToken) world.saveRefreshToken(r.refreshToken);
      world.service.disconnect();
    } catch (e) {
      return { status: 'error', message: `保存登录失败：${(e as Error).message}` };
    }
    // 立刻核验一次，让面板直接显示"已登录：某某"
    let name: string | null = null;
    try {
      name = (await world.service.connect()).name;
    } catch {
      /* 核验失败不影响登录本身 */
    }
    await world.pushState(`B站登录成功${name ? `：${name}` : ''}。`);
    return { status: 'success', account: name };
  }
  return { status: r.status };
}

/**
 * 配置页的读写面。
 *
 * 前端不硬编码任何字段：schema（`config-group.ts`）是唯一来源，
 * 这里只负责按全路径读出当前值 / 把提交值写回 `worlds.bili-watch`。
 */
export function configValues(world: BiliWatchWorld): Record<string, unknown> {
  const cfg = world.cfg();
  const out: Record<string, unknown> = {};
  for (const [path, prop] of Object.entries(BILI_WATCH_CONFIG_GROUP.schema.properties)) {
    const segs = path.slice('worlds.bili-watch.'.length).split('.');
    let cur: any = cfg;
    for (const s of segs) {
      if (cur === null || cur === undefined) break;
      cur = cur[s];
    }
    if (prop.type === 'boolean') out[path] = cur === true;
    else if (prop.type === 'integer') out[path] = Number(cur) || 0;
    else out[path] = cur === undefined || cur === null ? '' : String(cur);
  }
  return out;
}

/** 校验并写回（`ctx.setConfig` 不可用时前端会回落到这里）。 */
export function saveConfig(world: BiliWatchWorld, raw: unknown): { message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('设置格式无效');
  const checked = coerceGroupValues(BILI_WATCH_CONFIG_GROUP, raw as Record<string, unknown>, 'zh');
  if ('error' in checked) throw new Error(checked.error);
  const beforeTools = [...activeToolNames(world.cfg())].sort().join(',');
  const patch: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(checked.values)) {
    setByPath(patch, path.slice('worlds.bili-watch.'.length), value);
  }
  if (Object.keys(patch).length) world.ctx.persist(patch as never);
  const afterTools = [...activeToolNames(world.cfg())].sort().join(',');
  if (beforeTools !== afterTools) {
    return { message: '已保存；工具列表已变化，请重启本 World 或点顶部「重载系统前缀」生效' };
  }
  return { message: '已保存，即时生效' };
}

/** 统一计算今日动态读/发计数与最近动态记录（按当前时区过滤当天，bili_status 与面板共用）。 */
export function dynamicStatsToday(world: BiliWatchWorld, accountId?: string | null) {
  const id = accountId || cookieField(world.cookie(), 'DedeUserID') || '';
  const today = todayKey(world.ctx.timezone);
  const all = id ? world.store.dynamicPosts(id) : [];
  const postsToday = countDynamicPostsToday(all, world.ctx.timezone);
  const unknownPosts = all.filter((p) => p.status === 'unknown' || p.status === 'sending').length;
  const readsToday = id ? world.store.dynamicReadCount(id, today) : 0;
  const recentPosts = all
    .filter((p) => p.attemptedAt || p.status !== 'prepared')
    .slice(-10)
    .reverse()
    .map((p) => ({
      id: p.id,
      at: p.attemptedAt ?? p.createdAt,
      status: p.status,
      text: p.text,
      ...(p.autonomous ? { autonomous: true } : {}),
      ...(p.dynamicId ? { dynamicId: p.dynamicId } : {}),
      ...(p.url ? { url: p.url } : {}),
      ...(p.detail ? { detail: p.detail } : {}),
    }));
  return { today, readsToday, postsToday, unknownPosts, recentPosts };
}

/**
 * 自定义面板的数据面。
 *
 * 前端只摆数据、不做判断 —— 谁是待回应、哪条已发出，全在这里算。
 * 这样"界面上看到的"和"实际记录的"永远一致。
 */
export async function panelInvoke(
  world: BiliWatchWorld,
  method: string,
  args: unknown[],
): Promise<unknown> {
  // 配置保存无需前置计算全量面板统计，直接校验落盘并返回
  if (method === 'save') {
    return saveConfig(world, args[0]);
  }
  const cfg = world.cfg();
  const roaming = world.roaming.status();
  const acc = world.service.currentAccount;
  const svc = world.service.status();
  const dyn = dynamicStatsToday(world, acc?.id);

  const usage = {
    pending: svc.pendingReplies,
    queued: svc.queuedDrafts,
    requireApproval: Boolean(cfg.posting.requireApproval),
    // **今日**发出，不是全时段总数（之前每个记录都算进来，面板上永远显示 62/80）
    sentToday: svc.sentToday,
    sentLimit: cfg.posting.maxDailyComments,
    roamToday: roaming.usedToday,
    roamLimit: roaming.limits.maxDailySessions,
    repliesToday: svc.quota?.repliesToday ?? 0,
    repliesLimit: cfg.posting.maxDailyReplies,
    proactiveToday: svc.quota?.proactiveToday ?? 0,
    proactiveLimit: cfg.posting.maxDailyComments,
    dynamicsToday: dyn.postsToday,
    dynamicsLimit: cfg.dynamics.maxDailyPosts,
    dynamicsUnknown: dyn.unknownPosts,
    dynamicsPublishing: Boolean(cfg.dynamics.enabled && cfg.dynamics.allowPublishing),
  };

  const state = {
    login: Boolean(world.cookie()),
    /** 有 cookie 不等于能用：`verified` 表示这个账号已经过 nav 核验。 */
    verified: Boolean(acc),
    account: acc?.name ?? null,
    accountId: acc?.id ?? null,
    monitor: cfg.monitor.enabled,
    lastError: world.lastError ?? svc.lastError,
    lastPollAt: world.service.lastPoll,
    posting: cfg.posting.enabled,
    transport: cfg.posting.transport,
    roaming: roaming.enabled,
    roamingActive: roaming.active ? roaming.active.id : null,
    focus: cfg.focus.enabled ? world.focusWatcher.summary(acc?.id ?? '') : '未开启',
    dynamics: cfg.dynamics.enabled
      ? `今日读 ${dyn.readsToday}/${cfg.dynamics.maxDailyReads} · 发 ${
          cfg.dynamics.allowPublishing ? `${dyn.postsToday}/${cfg.dynamics.maxDailyPosts}` : '关'
        }`
      : '未开启',
    cookieSecret: cfg.cookieSecret,
    autoRenew: world.loginKeeper.status(),
    rateLimit: world.client.rateGuard.state(),
  };

  switch (method) {
    case 'timeline': {
      const o = (args[0] ?? {}) as { filter?: string; query?: string; limit?: number };
      return buildTimeline(world.store, {
        filter: (o.filter as any) ?? 'all',
        query: o.query ?? '',
        limit: Number(o.limit) || 40,
        usage,
        state,
        roamingRecent: roaming.recent,
        dynamicsRecent: dyn.recentPosts,
      });
    }
    case 'roams': {
      // 闲逛记录页：分页读全部轮次（最近在前）
      const o = (args[0] ?? {}) as { page?: number; pageSize?: number };
      const pageSize = Math.max(5, Math.min(50, Number(o.pageSize) || 20));
      const page = Math.max(1, Number(o.page) || 1);
      const all = world.store.roams().slice().reverse();
      return {
        total: all.length,
        page,
        pageSize,
        items: all.slice((page - 1) * pageSize, page * pageSize).map((r) => ({
          id: r.id,
          at: r.completedAt ?? r.createdAt,
          status: r.status,
          searches: r.searches,
          ...(r.summary ? { summary: r.summary } : {}),
          videos: (r.videos ?? []).map((v) => ({
            title: v.title,
            ...(v.url ? { url: v.url } : {}),
            commentsRead: v.commentsRead,
          })),
          // 这一轮她收到的图（分镜图/字幕长图），面板里点开能翻
          images: world.gallery.list({ roamId: r.id, limit: 1 }).total,
        })),
      };
    }
    case 'gallery': {
      // 画集：只给元数据（一次塞十几张 base64 会把面板卡住），图按需走 gallery-image
      const o = (args[0] ?? {}) as {
        watchId?: string;
        roamId?: string;
        oid?: string;
        kind?: string;
        limit?: number;
        offset?: number;
      };
      return world.gallery.list({
        ...(o.watchId ? { watchId: String(o.watchId) } : {}),
        ...(o.roamId ? { roamId: String(o.roamId) } : {}),
        ...(o.oid ? { oid: String(o.oid) } : {}),
        ...(o.kind ? { kind: o.kind as 'watch' | 'storyboard' | 'strip' | 'snap' | 'other' } : {}),
        limit: Number(o.limit) || 60,
        offset: Number(o.offset) || 0,
      });
    }
    case 'gallery-image': {
      const raw = args[0];
      const id = typeof raw === 'string' ? raw : String((raw as { id?: string })?.id ?? '');
      const r = world.gallery.read(id);
      return r
        ? {
          dataUrl: r.dataUrl,
          mime: r.mime,
          label: r.entry.label,
          at: r.entry.at,
          kind: r.entry.kind,
          ...(r.entry.caption ? { caption: r.entry.caption } : {}),
        }
        : { error: '这张图已经不在了（画集只保留最近的，或者文件被清过）' };
    }
    case 'watches': {
      // 陪看记录：每一场一条（标题/时长/帧数/总结/图片数）
      const o = (args[0] ?? {}) as { page?: number; pageSize?: number };
      const pageSize = Math.max(5, Math.min(50, Number(o.pageSize) || 20));
      const page = Math.max(1, Number(o.page) || 1);
      const all = world.store.watches().slice().reverse();
      return {
        total: all.length,
        page,
        pageSize,
        items: all.slice((page - 1) * pageSize, page * pageSize).map((w) => ({
          ...w,
          images: world.gallery.list({ watchId: w.id, limit: 1 }).total,
        })),
      };
    }
    case 'digest': {
      const o = (args[0] ?? {}) as { days?: number };
      return buildDigest({
        store: world.store,
        gallery: world.gallery,
        watchlist: world.watchlist,
        days: Number(o.days) || 0,
      });
    }
    case 'watchlist-remove': {
      const key = String((args[0] as { id?: string })?.id ?? args[0] ?? '').trim();
      return { ok: world.watchlist.remove(key) };
    }
    case 'status':
      return { usage, state, roaming };
    case 'config':
      // 配置页：schema 里的当前值 + 登录状态（登录卡要用）
      return { values: configValues(world), state };
    case 'save':
      return saveConfig(world, args[0]);
    case 'check-login': {
      // **等它出结果**再返回：前端点一下就该看到结论，而不是"几秒后自己刷"
      try {
        const acc = await world.service.connect();
        return { ok: true, account: acc.name, id: acc.id };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    case 'login-state': {
      // 面板一进来就问一次：有 cookie 但没核验时，前端能显示"核验中/需重扫"
      return {
        hasCookie: Boolean(world.cookie()),
        verified: Boolean(acc),
        account: acc ? { id: acc.id, name: acc.name } : null,
        secret: cfg.cookieSecret,
        autoRenew: world.loginKeeper.status(),
        rateLimit: world.client.rateGuard.state(),
      };
    }
    case 'owner-state': {
      const st = world.ownerHistory.status();
      // 有登录但还没核验过：顺手核一次，面板能直接显示是谁
      if (st.loggedIn && !st.account) {
        try {
          await world.ownerHistory.verify();
        } catch {
          /* 结果在 status() 里体现 */
        }
      }
      return { ...world.ownerHistory.status(), autoRenew: world.ownerKeeper.status() };
    }
    case 'owner-qr-start': {
      return qrStart(world, world.ownerHistory.client).catch((e) => ({ error: (e as Error).message }));
    }
    case 'owner-qr-poll': {
      const key = String(args[0] ?? '');
      if (!key) return { status: 'error', message: '缺少二维码凭据，请重新生成。' };
      try {
        const r = await world.ownerHistory.client.qrPoll(key);
        if (r.status !== 'success' || !r.cookie) return { status: r.status };
        world.ownerHistory.saveLogin(r.cookie);
        if (r.refreshToken && world.ownerRefreshSecretName()) {
          world.ctx.storeSecret(world.ownerRefreshSecretName(), r.refreshToken);
        }
        try {
          const acc = await world.ownerHistory.verify();
          return { status: 'success', account: acc.name };
        } catch (e) {
          return { status: 'error', message: (e as Error).message };
        }
      } catch (e) {
        return { status: 'error', message: (e as Error).message };
      }
    }
    case 'owner-logout': {
      try {
        world.ownerHistory.logout();
        return {
          ok: true,
          note: '已退出主人账号（本机不再保存可用的登录）。想彻底作废，再到 B 站 App「设置 → 安全隐私 → 登录设备」下线这台设备。',
        };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    case 'renew-login': {
      // 面板「立即续期」：等它出结果再返回
      await world.loginKeeper.tick(undefined, true);
      return world.loginKeeper.status();
    }
    case 'qr-start': {
      // 生成二维码。**返回 data URL**，前端直接 <img src> 显示，不需要额外路由。
      return qrStart(world).catch((e) => ({ error: (e as Error).message }));
    }
    case 'qr-poll': {
      const key = String(args[0] ?? '');
      return qrPoll(world, key).catch((e) => ({ error: (e as Error).message }));
    }
    case 'logout': {
      /**
       * 宿主不允许把密钥写成空值（`storeSecret` 会抛错），所以这里不能真的"清空"。
       * 与其静默失败，不如把能做的事说清楚：换号扫码会覆盖，或者把登录来源改空。
       */
      try {
        world.ctx.storeSecret(world.cfg().cookieSecret || 'BILI_WATCH_COOKIE', '');
        world.service.disconnect();
        return { ok: true, note: '已退出登录。' };
      } catch {
        world.service.disconnect();
        return {
          ok: false,
          error:
            '宿主不允许把密钥清空（只能覆盖）。要换号请直接点「重新扫码」；' +
            '要彻底停用，把「登录来源」改成空字符串并重启。当前已断开本次会话的账号缓存。',
        };
      }
    }
    case 'sync': {
      world.service
        .poll(undefined, true)
        .catch((e) => world.log(`manual sync failed: ${(e as Error).message}`));
      return { started: true, note: '正在同步通知。' };
    }
    case 'handled': {
      const id = String(args[0] ?? '');
      world.service.handleInbox(id);
      return { ok: true };
    }
    case 'defer': {
      const id = String(args[0] ?? '');
      const minutes = Number(args[1]) || 30;
      world.service.deferInbox(id, minutes);
      return { ok: true, minutes };
    }
    case 'verify': {
      const id = String(args[0] ?? '');
      return world.service
        .verify(id)
        .then((r) => ({ ok: Boolean(r), visibility: r?.visibility ?? null }));
    }
    case 'approve-draft': {
      const id = String(args[0] ?? '');
      const text = typeof args[1] === 'string' ? args[1] : undefined;
      const before = world.store.getSend(id);
      const r = await world.service.approveDraft(id, text);
      if (cfg.posting.notifyApprovalOutcome && before) {
        const v = world.store.video(before.target.oid) as { id?: string } | undefined;
        const targetRef =
          before.target.type === 1
            ? v?.id && /^BV[0-9A-Za-z]{10}$/.test(v.id)
              ? v.id
              : `av${before.target.oid}`
            : `动态 ${before.target.oid}`;
        await world.pushState(
          formatApprovalNotice({
            action: 'approved',
            targetRef,
            originalText: before.text,
            finalText: r.text ?? before.text,
            status: r.status,
            visibility: r.visibility?.status,
            detail: r.detail,
          }),
        );
      }
      return {
        ok: r.status !== 'rejected',
        status: r.status,
        receiptId: r.receiptId,
        visibility: r.visibility ?? null,
        detail: r.detail,
        ...(r.status === 'rejected' ? { error: r.detail ?? '平台未通过本次发送' } : {}),
      };
    }
    case 'reject-draft': {
      const id = String(args[0] ?? '');
      const reason = typeof args[1] === 'string' && args[1].trim() ? args[1].trim() : undefined;
      const before = world.store.getSend(id);
      const rejected = world.service.rejectDraft(id, reason);
      if (cfg.posting.notifyApprovalOutcome && before) {
        const v = world.store.video(before.target.oid) as { id?: string } | undefined;
        const targetRef =
          before.target.type === 1
            ? v?.id && /^BV[0-9A-Za-z]{10}$/.test(v.id)
              ? v.id
              : `av${before.target.oid}`
            : `动态 ${before.target.oid}`;
        await world.pushState(
          formatApprovalNotice({
            action: 'rejected',
            targetRef,
            originalText: before.text,
            detail: rejected.detail,
          }),
        );
      }
      return { ok: true };
    }
    case 'open': {
      const bvid = String(args[0] ?? '');
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return { ok: false, reason: '不是 BV 号' };
      return { ok: true, url: `https://www.bilibili.com/video/${bvid}` };
    }
    case 'clear-records': {
      rmSync(join(worldDirs(world.ctx.dataDir).state, 'state.json'), { force: true });
      return { ok: true };
    }
    default:
      throw new Error(`未知方法: ${method}`);
  }
}

export function buildWebUi(world: BiliWatchWorld, language: Language = 'zh'): WorldWebUiDecl {
  const en = language !== 'zh';
  const cfg = world.cfg();
  const dirs = worldDirs(world.ctx.dataDir);
  const usage = readUsage(dirs.state);
  const roaming = world.roaming.status();
  const pending = world.service.pendingReplies().length;
  // buildWebUi 会被宿主状态灯每 500ms 轮询一次，这里只做零克隆计数，绝不调重型 service.status()
  const queued = world.store.queuedCount();
  const verified = Boolean(world.service.currentAccount);

  return {
    label: en ? 'Bilibili companion' : 'B站伴侣',
    lamps: [
      {
        label: en ? 'Login' : '登录',
        state: !world.cookie() ? 'offline' : verified ? 'online' : 'loading',
        hint: world.service.currentAccount?.name
          ?? (world.cookie()
            ? (en ? 'cookie present, not verified' : '有 cookie，未核验')
            : (en ? 'not signed in — scan QR on the panel' : '未登录 —— 到面板页扫码')),
      },
      {
        label: en ? 'Notify' : '通知',
        state: cfg.monitor.enabled ? (world.lastError ? 'error' : 'online') : 'offline',
        hint: world.lastError ?? (en ? `every ${cfg.monitor.intervalSec}s` : `每 ${cfg.monitor.intervalSec} 秒`),
      },
      {
        label: en ? 'Roam' : '闲逛',
        state: roaming.enabled ? (roaming.active ? 'online' : 'loading') : 'offline',
        hint: roaming.enabled
          ? (roaming.active ? (en ? 'in a round' : '正在逛') : (en ? 'idle, waiting' : '已开启，等空闲'))
          : (en ? 'off, will not read on its own' : '未开启，鱼不会自己去看'),
      },
    ],
    badges: [
      { label: en ? 'Pending' : '待回应', value: pending, tone: pending > 0 ? 'on' : 'plain' },
      ...(queued > 0
        ? [{ label: en ? 'Drafts' : '待批准', value: queued, tone: 'on' as const }]
        : []),
      { label: en ? 'Roam today' : '今日闲逛', value: `${roaming.usedToday}/${roaming.limits.maxDailySessions}`, tone: 'plain' },
      { label: en ? 'Images' : '今日出图', value: `${usage.calls}/${cfg.media.maxDailyCalls}`, tone: 'plain' },
      ...(cfg.dynamics.enabled
        ? (() => {
            const dyn = dynamicStatsToday(world, world.service.currentAccount?.id);
            const val = cfg.dynamics.allowPublishing
              ? `${dyn.postsToday}/${cfg.dynamics.maxDailyPosts}${
                  dyn.unknownPosts > 0 ? (en ? ' (pending check)' : '（待核实）') : ''
                }`
              : en
                ? `read ${dyn.readsToday}/${cfg.dynamics.maxDailyReads}`
                : `读 ${dyn.readsToday}/${cfg.dynamics.maxDailyReads}`;
            return [
              {
                label: en ? 'Dynamics today' : '今日动态',
                value: val,
                tone: (dyn.unknownPosts > 0 ? 'on' : 'plain') as 'on' | 'plain',
              },
            ];
          })()
        : []),
      ...(cfg.focus.enabled
        ? [
            {
              label: en ? 'Focus' : '特别关注',
              value: verified ? world.focusWatcher.summary(world.service.currentAccount!.id) : '待登录',
              tone: 'plain' as const,
            },
          ]
        : []),
    ],
    /**
     * **不声明 `config`**：配置页由上面的 `settings` 面板自己画。
     * 两边都声明会让 World 页多出一个"自动生成的表单"，和自定义配置页重复。
     * 校验仍在服务端（`saveConfig` 用同一份 schema 走 `coerceGroupValues`）。
     */
    promptDocs: [
      {
        key: 'worlds.bili-watch.envPrompt',
        title: en ? 'Bilibili companion · environment' : 'B站伴侣 · 环境说明',
        description: en ? 'How to read video and how to take part in comments.' : '怎么看视频、怎么接话、闲逛的规则。',
        path: ENV_PROMPT_PATH,
        role: 'envPrompt',
        vars: [
          { name: 'biliWatch.login', description: '登录状态（是否已核验账号）。' },
          { name: 'biliWatch.state', description: '账号与待回应数。' },
          { name: 'biliWatch.roaming', description: '闲逛是否开启、今日用了几轮。' },
          { name: 'biliWatch.quota', description: '三本账与出图次数。' },
          { name: 'biliWatch.focus', description: '特别关注绑定情况。' },
          { name: 'biliWatch.dynamics', description: '动态读/发/自主三个开关。' },
        ],
      },
    ],
    panels: [
      {
        id: 'desk',
        title: en ? 'Videos & conversation' : '视频与对话',
        description: en
          ? 'Interactions grouped by video. Expand a card to read the thread.'
          : '按作品收好每一次互动。点开一条视频，看这里的完整交流。',
      },
      {
        id: 'settings',
        title: en ? 'Settings' : '配置',
        description: en
          ? 'Login, reading, posting, roaming, focus and dynamics.'
          : '登录、看视频、社交发言、闲逛、特别关注、动态。',
      },
      {
        id: 'roams',
        title: en ? 'Roaming log' : '闲逛记录',
        description: en
          ? 'Every autonomous browsing round, paged.'
          : '它自己去看视频的每一轮，分页翻全量记录。点一轮能看它当时的画集。',
      },
      {
        id: 'watches',
        title: en ? 'Co-watching log' : '陪看记录',
        description: en
          ? 'Every co-watching session: what was on, how long, the frames it saw, and its own note.'
          : '每一场一起看的记录：看的哪条、看了多久、留了哪些画面、她自己写的一句话。',
      },
      {
        id: 'digest',
        title: en ? 'Digest & watchlist' : '冲浪小结',
        description: en
          ? 'Local browsing stats, favorite UP authors, personal watchlist and bookmarked snaps.'
          : '纯本地冲浪与口味统计、常看 UP 主、待看小本本与名场面精选。',
      },
    ],
    invoke: (async (panel: string, method: string, args: unknown[]) => {
      if (
        panel !== 'desk' &&
        panel !== 'settings' &&
        panel !== 'roams' &&
        panel !== 'watches' &&
        panel !== 'digest'
      ) {
        throw new Error('面板不存在');
      }
      return await panelInvoke(world, method, args ?? []);
    }) as WorldWebUiDecl['invoke'],
    storage: [
      {
        key: 'records',
        label: en ? 'Interaction records' : '互动记录',
        kind: 'disk',
        location: dirs.state,
        note: en
          ? 'Deleting them loses the reply history and the anti-duplicate receipts.'
          : '删掉会丢失发言历史与防重凭据 —— 之后可能重复发同一条评论。',
        stat: () => {
          const s = world.store;
          return en
            ? `${s.outbox().length} sends · ${roaming.usedToday} roams today · ${pending} pending`
            : `${s.outbox().length} 条发送 · 今日 ${roaming.usedToday} 轮闲逛 · ${pending} 条待回应`;
        },
        clear: async () => {
          rmSync(join(dirs.state, 'state.json'), { force: true });
          return en ? 'Removed the interaction records.' : '已清空互动记录（发言历史与防重凭据都没了）。';
        },
      },
      {
        key: 'media',
        label: en ? 'Downloaded copies and scan cache' : '下载副本与扫描缓存',
        kind: 'disk',
        location: dirs.media,
        note: en ? 'Deleting only means the next read downloads again.' : '删掉只意味着下次读要重新下载。',
        stat: () => {
          const media = dirSize(dirs.media);
          const cache = dirSize(dirs.cache);
          return en
            ? `${(media / 1048576).toFixed(1)} MB media / ${(cache / 1048576).toFixed(1)} MB cache`
            : `${(media / 1048576).toFixed(1)} MB 媒体 / ${(cache / 1048576).toFixed(1)} MB 扫描缓存`;
        },
        clear: async () => {
          let freed = 0;
          for (const d of [dirs.media, dirs.cache]) {
            freed += dirSize(d);
            rmSync(d, { recursive: true, force: true });
          }
          return en
            ? `Removed ${(freed / 1048576).toFixed(1)} MB. The next read downloads again.`
            : `已清掉 ${(freed / 1048576).toFixed(1)} MB；下次读会重新下载。`;
        },
      },
      {
        key: 'transcripts',
        label: en ? 'Saved subtitle tracks' : '已保存的字幕轨',
        kind: 'disk',
        location: dirs.transcripts,
        note: en ? 'Deleting only means they are fetched again.' : '删掉只意味着下次读会重新取一遍。',
        stat: () => {
          const n = fileCount(dirs.transcripts);
          return en ? `${n} file(s)` : `${n} 个`;
        },
        clear: async () => {
          const n = fileCount(dirs.transcripts);
          rmSync(dirs.transcripts, { recursive: true, force: true });
          return en ? `Removed ${n} file(s).` : `已删掉 ${n} 个字幕文件。`;
        },
      },
    ],
  };
}
