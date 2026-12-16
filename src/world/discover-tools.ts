/**
 * world/discover-tools.ts — 发现与收藏：bili_discover、轻互动 bili_react、待看小本本 bili_watchlist。
 *
 * 从 world.ts 拆出来的工具处理函数：第一个参数是 World 实例（原来的 `this`），
 * 行为与拆分前一致。World 的状态和依赖都还在 world.ts 里。
 */

import type { ToolOutcome } from 'cortico/core/types.ts';
import { isBiliInput, isBiliShortUrl, parseBangumiId, videoOid } from '../core/client.ts';
import { getVideo } from '../core/video.ts';
import {
  fetchFavFolders,
  fetchFavVideos,
  fetchFeed,
  fetchPopular,
  fetchRelated,
  fetchToView,
  formatDiscoverList,
} from '../core/discover.ts';
import { coinVideo, favVideo, likeComment, likeVideo } from '../core/engage.ts';
import { BiliError } from '../core/types.ts';
import { type WatchlistItem, type WatchlistUpsert } from '../social/watchlist.ts';
import { progressText } from '../social/owner-history.ts';
import { clock } from '../read/probe-text.ts';
import type { BiliWatchWorld } from '../world.ts';
import { type Args, todayKey } from './shared.ts';
import { searchTool } from './social-tools.ts';

/** 她的本地待看小本本：list / add / done / remove。 */
export async function watchlistTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const action = String(args.action ?? 'list');
  if (action === 'list') {
    const filter = (['todo', 'done', 'all'].includes(String(args.filter))
      ? String(args.filter)
      : 'todo') as 'todo' | 'done' | 'all';
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
    const items = world.watchlist.list(filter, limit);
    const c = world.watchlist.counts();
    if (!items.length) {
      return { text: `待看小本本（待看 ${c.todo} / 已看 ${c.done}）：当前筛选（${filter}）下没有记录。` };
    }
    return {
      text: [
        `待看小本本（待看 ${c.todo} / 已看 ${c.done}，显示 ${items.length} 条）：`,
        ...items.map((it, i) => {
          const prog = [
            it.part && it.part > 1 ? `P${it.part}${it.totalParts ? `/${it.totalParts}` : ''}` : '',
            it.season ? `合集《${it.season.title}》${it.season.index}/${it.season.total}` : '',
            it.atSec !== undefined && it.atSec > 0 ? `看到 ${clock(it.atSec)}` : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            `${i + 1}. [${it.status === 'done' ? '已看' : '待看'}] ${it.bvid}｜${it.title}` +
            `${it.author ? ` — ${it.author}` : ''}` +
            `${prog ? ` (${prog})` : ''}` +
            `${it.note ? ` · 备注：${it.note}` : ''}`
          );
        }),
      ].join('\n'),
    };
  }

  if (action === 'add') {
    const raw = String(args.video ?? '').trim();
    if (!raw) throw new Error('action=add 需要 video（BV/av/链接/短链）。');
    const expanded = isBiliInput(raw) ? await world.client.resolveVideoInput(raw, callCtx.signal) : raw;
    const bvMatch = expanded.match(/BV[0-9A-Za-z]{10}/);
    const bvid = bvMatch ? bvMatch[0] : expanded.slice(0, 60);
    let aid: string | undefined;
    try {
      aid = videoOid(expanded);
    } catch {
      /* 仅做辅助字段，拿不到不挡添加 */
    }
    // 顺手读一次详情：标题、作者、一共几 P、在不在合集里。读不到不挡添加
    const meta = await watchlistMeta(world, expanded, callCtx.signal);
    const res = world.watchlist.upsert({
      bvid,
      ...(aid ? { aid } : {}),
      ...(meta ?? {}),
      ...(args.title ? { title: String(args.title) } : {}),
      ...(args.author ? { author: String(args.author) } : {}),
      ...(args.part !== undefined ? { part: Number(args.part) } : {}),
      ...(args.atSec !== undefined ? { atSec: Number(args.atSec) } : {}),
      ...(args.note !== undefined ? { note: String(args.note) } : {}),
    });
    return {
      text: `${res.created ? '已记进待看小本本' : '已更新待看进度'}：${res.item.bvid}｜${res.item.title}` +
        `${res.item.part ? ` P${res.item.part}` : ''}` +
        `${res.item.atSec ? ` ${clock(res.item.atSec)}` : ''}` +
        `${res.item.season ? ` · 合集《${res.item.season.title}》第 ${res.item.season.index}/${res.item.season.total} 集` : ''}` +
        `${res.item.note ? `（${res.item.note}）` : ''}。`,
    };
  }

  if (action === 'done') {
    const key = String(args.video ?? '').trim();
    if (!key) throw new Error('action=done 需要 video（BV 号或条目 id）。');
    const done = world.watchlist.markDone(key);
    if (!done) return { text: `小本本里没找到「${key}」。` };
    const lines = [`已标为看完：${done.bvid}｜${done.title}。`];

    // 下一 P 优先（同一个 BV 号里还有没看的），再看合集下一集。现查一次：合集可能更新了
    const next = await watchlistNext(world, done, callCtx.signal);
    if (next) {
      lines.push(`下一${next.kind === 'part' ? ' P' : '集'}：${next.label}`);
      if (args.follow === true) {
        const r = world.watchlist.upsert(next.entry);
        lines.push(r.created ? '已把它记进小本本。' : '它本来就在小本本里，已标回待看。');
      } else {
        lines.push('要接着追就 bili_watchlist({ action: "done", video, follow: true })，或直接 add 它。');
      }
    }
    return { text: lines.join('\n') };
  }

  if (action === 'remove') {
    const key = String(args.video ?? '').trim();
    if (!key) throw new Error('action=remove 需要 video（BV 号或条目 id）。');
    const ok = world.watchlist.remove(key);
    return { text: ok ? `已从小本本移除「${key}」。` : `小本本里没找到「${key}」。` };
  }

  throw new Error(`未知 action: ${action}`);
}

/** 小本本加条目时顺手补的详情。读不到返回 null（离线、风控、不是 B 站视频都算）。 */
export async function watchlistMeta(
  world: BiliWatchWorld,
  input: string,
  signal?: AbortSignal,
): Promise<Pick<WatchlistUpsert, 'title' | 'author' | 'totalParts' | 'season'> | null> {
  if (!isBiliInput(input)) return null;
  try {
    const v = await getVideo(world.client, input, 1, signal);
    return {
      title: v.title,
      author: v.author,
      ...(v.parts.length > 1 ? { totalParts: v.parts.length } : {}),
      ...(v.season
        ? { season: { id: v.season.id, title: v.season.title, index: v.season.index, total: v.season.total } }
        : {}),
    };
  } catch {
    return null;
  }
}

/** 看完一条之后的「下一个」：先下一 P，再合集下一集。 */
export async function watchlistNext(
  world: BiliWatchWorld,
  item: WatchlistItem,
  signal?: AbortSignal,
): Promise<{ kind: 'part' | 'episode'; label: string; entry: WatchlistUpsert } | null> {
  let v: Awaited<ReturnType<typeof getVideo>>;
  try {
    v = await getVideo(world.client, item.bvid, 1, signal);
  } catch {
    return null;
  }
  const part = item.part ?? 1;
  if (part < v.parts.length) {
    const p = v.parts[part];
    return {
      kind: 'part',
      label: `${v.id} P${p.page}/${v.parts.length}《${p.title || v.title}》`,
      entry: { bvid: v.id, aid: v.aid, title: v.title, author: v.author, part: p.page, totalParts: v.parts.length, atSec: 0 },
    };
  }
  const n = v.season?.next;
  if (!v.season || !n) return null;
  return {
    kind: 'episode',
    label: `${n.bvid}《${n.title}》（合集《${v.season.title}》第 ${v.season.index + 1}/${v.season.total} 集）`,
    entry: {
      bvid: n.bvid,
      ...(n.aid ? { aid: n.aid } : {}),
      title: n.title,
      author: v.author,
      season: { id: v.season.id, title: v.season.title, index: v.season.index + 1, total: v.season.total },
    },
  };
}

/** 发现视频：首页推荐流、热门榜、视频相关推荐、稍后再看、收藏夹。 */
export async function discoverTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const action = String(args.action ?? 'feed');
  const limit = Math.max(1, Math.min(20, Number(args.limit) || 10));
  const page = Math.max(1, Math.min(50, Number(args.page) || 1));
  if (action === 'search') {
    return searchTool(world, args, callCtx);
  }
  if (args.roamId) world.roaming.search(String(args.roamId));

  switch (action) {
    case 'feed': {
      const items = await fetchFeed(world.client, { limit, freshIdx: page, signal: callCtx.signal });
      return { text: formatDiscoverList(`首页推荐流（第 ${page} 刷）`, items) };
    }
    case 'popular': {
      const items = await fetchPopular(world.client, { page, limit, signal: callCtx.signal });
      return { text: formatDiscoverList(`热门榜（第 ${page} 页）`, items) };
    }
    case 'related': {
      const v = String(args.video ?? '').trim();
      if (!v) throw new Error('action=related 需要 video（BV/av/链接/短链）。');
      const items = await fetchRelated(world.client, v, { limit, signal: callCtx.signal });
      return { text: formatDiscoverList(`相关推荐（基于 ${v}）`, items) };
    }
    case 'toview': {
      const items = await fetchToView(world.client, { limit, signal: callCtx.signal });
      return { text: formatDiscoverList('稍后再看', items) };
    }
    case 'fav_folders': {
      const cfg = world.cfg();
      let mid = String(args.mid ?? '').trim();
      if (mid === 'owner' || mid === 'focus') {
        mid = (cfg.recommend.ownerUid || cfg.focus.account || '').trim();
        if (!mid) throw new Error('没有配置特别关注/主人 UID，请直接传数字 mid 或省略查自己。');
      }
      const folders = await fetchFavFolders(world.client, { ...(mid ? { mid } : {}), signal: callCtx.signal });
      if (!folders.length) return { text: '没有找到可读取的公开收藏夹。' };
      return {
        text: [
          `收藏夹（${folders.length} 个）：`,
          ...folders.map(
            (f, i) =>
              `${i + 1}. ${f.title}${f.isDefault ? '（默认）' : ''} — ${f.mediaCount} 个视频  mediaId=${f.id}`,
          ),
          '',
          '用 bili_discover({ action: "fav_videos", mediaId }) 读具体收藏夹。',
        ].join('\n'),
      };
    }
    case 'fav_videos': {
      const mediaId = String(args.mediaId ?? '').trim();
      if (!mediaId) throw new Error('action=fav_videos 需要 mediaId（先用 fav_folders 拿）。');
      const r = await fetchFavVideos(world.client, mediaId, { page, limit, signal: callCtx.signal });
      return { text: formatDiscoverList(`收藏夹「${r.title}」（第 ${page} 页 / 共 ${r.total} 条）`, r.items) };
    }
    case 'owner_history': {
      const items = await world.ownerHistory.recent(limit, callCtx.signal);
      if (!items.length) return { text: '主人最近没有视频观看记录（或者 B 站历史记录被暂停了）。' };
      const fmt = new Intl.DateTimeFormat('zh-CN', {
        timeZone: world.ctx.timezone,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      return {
        text: [
          `主人最近看过的视频（${items.length} 条，新的在前）：`,
          ...items.map(
            (v, i) =>
              `${i + 1}. ${v.bvid}｜${v.title} — ${v.author || '未知UP'}` +
              ` (${v.viewAt ? fmt.format(new Date(v.viewAt * 1000)) : '时间未知'} · ${progressText(v)}${v.page ? ` · P${v.page}` : ''})`,
          ),
          '',
          '**这是主人的私人记录**：用来了解主人最近的兴趣、避开推荐重复的视频；不要在公开评论或动态里提到。',
        ].join('\n'),
      };
    }
    default:
      throw new Error(`未知 action: ${action}`);
  }
}

/**
 * 轻互动：视频点赞 / 收藏 / 投 1 币、评论点赞。
 *
 * 防护顺序：开关 → 登录 → 重复校验 → 最小间隔 → 每日额度 → 发请求 → 落库。
 */
export async function reactTool(
  world: BiliWatchWorld,
  args: Args,
  callCtx: { signal?: AbortSignal },
): Promise<ToolOutcome> {
  const cfg = world.cfg().engage;
  const action = String(args.action ?? 'status');
  const day = todayKey(world.ctx.timezone).slice(0, 10);
  const used = world.store.engagementCountsForDay(day);

  if (action === 'status') {
    return {
      text: JSON.stringify({
        enabled: cfg.enabled,
        loggedIn: Boolean(world.cookie()),
        switches: {
          likeVideo: cfg.allowLike,
          favVideo: cfg.allowFav,
          likeComment: cfg.allowCommentLike,
          coinVideo: cfg.allowCoin,
          coinTransport: cfg.coinTransport,
        },
        today: {
          likes: `${used.likes}/${cfg.maxDailyLikes}`,
          favs: `${used.favs}/${cfg.maxDailyFavs}`,
          coins: `${used.coins}/${cfg.maxDailyCoins}`,
        },
        minIntervalSec: cfg.minIntervalSec,
      }),
    };
  }

  if (!cfg.enabled) {
    throw new Error('轻互动没开（配置页「轻互动（点赞/收藏/投币）」开关默认关闭）。');
  }
  if (!world.cookie()) {
    throw new Error('尚未登录，无法执行点赞/收藏/投币。请先在面板扫码。');
  }

  // 最小间隔校验
  const minMs = Math.max(3, Number(cfg.minIntervalSec) || 15) * 1000;
  const elapsed = Date.now() - world.store.lastEngagementAt();
  if (elapsed >= 0 && elapsed < minMs) {
    const wait = Math.ceil((minMs - elapsed) / 1000);
    throw new Error(`刚做过一次轻互动，请等 ${wait} 秒再操作。`);
  }

  const resolveAid = async (raw: unknown): Promise<{ aid: string; bvid?: string }> => {
    const s = String(raw ?? '').trim();
    if (!s) throw new Error(`action=${action} 需要 video（BV/av/aid/短链）。`);
    const expanded = isBiliInput(s) ? await world.client.resolveVideoInput(s, callCtx.signal) : s;
    const bvMatch = expanded.match(/BV[0-9A-Za-z]{10}/);
    return { aid: videoOid(expanded), ...(bvMatch ? { bvid: bvMatch[0] } : {}) };
  };

  const title = args.title ? String(args.title).trim().slice(0, 160) : undefined;

  if (action === 'like_video') {
    if (!cfg.allowLike) throw new Error('配置页关闭了「允许给视频点赞」。');
    if (used.likes >= cfg.maxDailyLikes) {
      throw new Error(`今日点赞额度已用完（${used.likes}/${cfg.maxDailyLikes}）。`);
    }
    const { aid, bvid } = await resolveAid(args.video);
    if (world.store.hasEngagement('like_video', aid)) {
      return { text: `这条视频（${bvid ?? `av${aid}`}）之前已经点过赞了，不重复点。` };
    }
    const r = await likeVideo(world.client, aid, callCtx.signal, bvid);
    world.store.recordEngagement({
      kind: 'like_video',
      targetKey: aid,
      ...(bvid ? { bvid } : {}),
      ...(title ? { title } : {}),
      at: new Date().toISOString(),
      day,
    });
    return {
      text: r.already
        ? `平台提示这条视频（${bvid ?? `av${aid}`}）原本就赞过了，已记录在册。`
        : `已给视频 ${bvid ?? `av${aid}`} 点赞（今日点赞 ${used.likes + 1}/${cfg.maxDailyLikes}）。`,
    };
  }

  if (action === 'fav_video') {
    if (!cfg.allowFav) throw new Error('配置页关闭了「允许收藏视频」。');
    if (used.favs >= cfg.maxDailyFavs) {
      throw new Error(`今日收藏额度已用完（${used.favs}/${cfg.maxDailyFavs}）。`);
    }
    const { aid, bvid } = await resolveAid(args.video);
    if (world.store.hasEngagement('fav_video', aid)) {
      return { text: `这条视频（${bvid ?? `av${aid}`}）之前已经收藏过了。` };
    }
    const mediaId = args.mediaId ? String(args.mediaId).trim() : undefined;
    const r = await favVideo(world.client, aid, {
      ...(mediaId ? { mediaId } : {}),
      ...(bvid ? { bvid } : {}),
      signal: callCtx.signal,
    });
    world.store.recordEngagement({
      kind: 'fav_video',
      targetKey: aid,
      ...(bvid ? { bvid } : {}),
      ...(title ? { title } : {}),
      at: new Date().toISOString(),
      day,
    });
    return {
      text: `已收藏视频 ${bvid ?? `av${aid}`} 到「${r.folderTitle ?? `收藏夹 ${r.mediaId}`}」（今日收藏 ${used.favs + 1}/${cfg.maxDailyFavs}）。`,
    };
  }

  if (action === 'coin_video') {
    if (!cfg.allowCoin) throw new Error('配置页关闭了「允许给视频投币」（投币为单独开关，默认关闭）。');
    if (used.coins >= cfg.maxDailyCoins) {
      throw new Error(`今日投币额度已用完（${used.coins}/${cfg.maxDailyCoins}）。`);
    }
    const { aid, bvid } = await resolveAid(args.video);
    if (world.store.hasEngagement('coin_video', aid)) {
      return { text: `这条视频（${bvid ?? `av${aid}`}）已经投过币了，不重复扣币。` };
    }
    const withLike = args.withLike !== false && cfg.allowLike;
    const mode = cfg.coinTransport ?? 'browser';
    let r: { already: boolean };
    let via = mode;
    const runBrowserCoin = async () => {
      const sender = await world.browser();
      return sender.coinVideo(aid, {
        withLike,
        ...(bvid ? { bvid } : {}),
        signal: callCtx.signal,
        expectedAccountId: world.service.currentAccount?.id,
      });
    };

    if (mode === 'browser') {
      r = await runBrowserCoin();
      via = 'browser';
    } else if (mode === 'api') {
      r = await coinVideo(world.client, aid, {
        withLike,
        ...(bvid ? { bvid } : {}),
        signal: callCtx.signal,
      });
      via = 'api';
    } else {
      // auto：先走接口，若遇 -403 风控拦截则自动切真实浏览器点投币按钮
      try {
        r = await coinVideo(world.client, aid, {
          withLike,
          ...(bvid ? { bvid } : {}),
          signal: callCtx.signal,
        });
        via = 'api';
      } catch (e) {
        if (e instanceof BiliError && /-403/.test(e.message)) {
          world.log(`投币接口遇 -403 风控，自动改走浏览器模拟投币：${bvid ?? `av${aid}`}`);
          r = await runBrowserCoin();
          via = 'browser';
        } else {
          throw e;
        }
      }
    }
    world.store.recordEngagement({
      kind: 'coin_video',
      targetKey: aid,
      ...(bvid ? { bvid } : {}),
      ...(title ? { title } : {}),
      at: new Date().toISOString(),
      day,
    });
    return {
      text: r.already
        ? `平台提示这条视频（${bvid ?? `av${aid}`}）已投满硬币，已记录不重复投。`
        : `已通过${via === 'browser' ? '浏览器' : '接口'}给视频 ${bvid ?? `av${aid}`} 投出 1 枚硬币${withLike ? '（顺带点赞）' : ''}（今日投币 ${used.coins + 1}/${cfg.maxDailyCoins}）。`,
    };
  }

  if (action === 'like_comment') {
    if (!cfg.allowCommentLike) throw new Error('配置页关闭了「允许给评论点赞」。');
    if (used.likes >= cfg.maxDailyLikes) {
      throw new Error(`今日点赞额度已用完（${used.likes}/${cfg.maxDailyLikes}）。`);
    }
    const rawT = (args.target ?? {}) as { oid?: unknown; type?: unknown; rpid?: unknown };
    const type = Number(rawT.type) as 1 | 11 | 17;
    if (![1, 11, 17].includes(type)) throw new Error('target.type 仅支持 1(视频) / 11 / 17(动态)。');
    let oidRaw = String(rawT.oid ?? '').trim();
    if (type === 1 && (isBiliShortUrl(oidRaw) || parseBangumiId(oidRaw))) {
      oidRaw = await world.client.resolveVideoInput(oidRaw, callCtx.signal);
    }
    const oid = type === 1 ? videoOid(oidRaw) : oidRaw;
    const rpid = String(rawT.rpid ?? '').trim();
    if (!oid || !rpid) throw new Error('action=like_comment 需要 target={ oid, type, rpid }。');
    const targetKey = `${type}:${oid}:${rpid}`;
    if (world.store.hasEngagement('like_comment', targetKey)) {
      return { text: `这条评论（rpid=${rpid}）之前已经点过赞了。` };
    }
    await likeComment(world.client, { oid, type, rpid }, callCtx.signal);
    world.store.recordEngagement({
      kind: 'like_comment',
      targetKey,
      ...(title ? { title } : {}),
      at: new Date().toISOString(),
      day,
    });
    return {
      text: `已给评论 ${rpid} 点赞（今日点赞 ${used.likes + 1}/${cfg.maxDailyLikes}）。`,
    };
  }

  throw new Error(`未知 action: ${action}`);
}
