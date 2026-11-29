/**
 * core/discover.ts — 发现视频：首页推荐流、热门榜、相关推荐、稍后再看、收藏夹。
 *
 * 所有请求严格走 `BiliClient`（统一 WBI 签名、大整数保护、Cookie 与错误分类），
 * 本层只管参数规整、广告/失效项过滤与紧凑输出格式。
 */

import { type BiliClient, numericId } from './client.ts';
import { BiliError } from './types.ts';
import { videoId } from './video.ts';

export interface DiscoverVideo {
  id: string;
  aid?: string;
  title: string;
  author: string;
  ownerId?: string;
  durationSec: number;
  views?: number;
  tname?: string;
  reason?: string;
  url: string;
}

export interface FavFolder {
  id: string;
  title: string;
  mediaCount: number;
  isDefault: boolean;
}

const cleanTitle = (v: unknown): string =>
  String(v ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);

function mapArchive(raw: any): DiscoverVideo | null {
  if (!raw || typeof raw !== 'object') return null;
  const bvid = String(raw.bvid ?? raw.bv_id ?? '').trim();
  const aidRaw = raw.aid ?? raw.id;
  const aid = aidRaw && /^\d{1,24}$/.test(String(aidRaw)) ? String(aidRaw) : undefined;
  const id = bvid || (aid ? `av${aid}` : '');
  if (!id) return null;
  // 收藏夹里已失效视频常见 title 为 "已失效视频" 且 attr 位异常
  const title = cleanTitle(raw.title);
  if (!title || title === '已失效视频') return null;

  const owner = raw.owner ?? raw.upper ?? {};
  const stat = raw.stat ?? raw.cnt_info ?? {};
  const views = Number(stat.view ?? stat.play ?? 0);
  const durationSec = Number(raw.duration ?? 0) || 0;
  const reason = cleanTitle(raw.rcmd_reason?.content ?? raw.rcmd_reason ?? '');
  return {
    id,
    ...(aid ? { aid } : {}),
    title,
    author: String(owner.name ?? raw.author ?? '未知UP').slice(0, 60),
    ...(owner.mid ? { ownerId: String(owner.mid) } : {}),
    durationSec,
    ...(Number.isFinite(views) && views > 0 ? { views } : {}),
    ...(raw.tname ? { tname: String(raw.tname).slice(0, 30) } : {}),
    ...(reason ? { reason: reason.slice(0, 40) } : {}),
    url: `https://www.bilibili.com/video/${id}`,
  };
}

/** 首页推荐流（WBI 签名）。过滤掉广告/番剧推广等非视频卡片。 */
export async function fetchFeed(
  client: BiliClient,
  opts: { limit?: number; freshIdx?: number; signal?: AbortSignal } = {},
): Promise<DiscoverVideo[]> {
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 10));
  const freshIdx = Math.max(1, Math.min(50, Number(opts.freshIdx) || 1));
  const d = await client.wbi(
    '/x/web-interface/wbi/index/top/feed/rcmd',
    {
      ps: Math.min(20, limit + 4),
      fresh_type: 4,
      version: 1,
      fresh_idx: freshIdx,
      fresh_idx_1h: freshIdx,
    },
    opts.signal,
  );
  const list: any[] = Array.isArray(d?.item) ? d.item : [];
  const out: DiscoverVideo[] = [];
  for (const item of list) {
    // 跳过广告/直播卡/非普通投稿
    if (item?.goto && item.goto !== 'av') continue;
    const mapped = mapArchive(item);
    if (mapped) out.push(mapped);
    if (out.length >= limit) break;
  }
  return out;
}

/** 热门视频榜（无需登录也能用）。 */
export async function fetchPopular(
  client: BiliClient,
  opts: { page?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<DiscoverVideo[]> {
  const page = Math.max(1, Math.min(20, Number(opts.page) || 1));
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 10));
  const d = await client.api('/x/web-interface/popular', { pn: page, ps: limit }, opts.signal);
  const list: any[] = Array.isArray(d?.list) ? d.list : [];
  return list.map(mapArchive).filter((x): x is DiscoverVideo => Boolean(x)).slice(0, limit);
}

/** 某条视频下面的相关推荐（支持 BV/av/完整链接/短链/番剧）。 */
export async function fetchRelated(
  client: BiliClient,
  input: string,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<DiscoverVideo[]> {
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 10));
  const resolved = await client.resolveVideoInput(input, opts.signal);
  const id = videoId(resolved);
  const params = id.startsWith('BV') || id.startsWith('bv') ? { bvid: id } : { aid: id.slice(2) };
  const d = await client.api('/x/web-interface/archive/related', params, opts.signal);
  const list: any[] = Array.isArray(d) ? d : Array.isArray(d?.list) ? d.list : [];
  return list.map(mapArchive).filter((x): x is DiscoverVideo => Boolean(x)).slice(0, limit);
}

/** 当前账号的「稍后再看」列表（需要登录）。 */
export async function fetchToView(
  client: BiliClient,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<DiscoverVideo[]> {
  if (!client.loggedIn) {
    throw new BiliError('读「稍后再看」需要先登录（在面板扫码）。', 'auth');
  }
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 12));
  const d = await client.api('/x/v2/history/toview/web', {}, opts.signal);
  const list: any[] = Array.isArray(d?.list) ? d.list : [];
  return list.map(mapArchive).filter((x): x is DiscoverVideo => Boolean(x)).slice(0, limit);
}

/** 列出某 UID 创建的收藏夹（留空 mid = 当前登录账号）。 */
export async function fetchFavFolders(
  client: BiliClient,
  opts: { mid?: string; signal?: AbortSignal } = {},
): Promise<FavFolder[]> {
  let mid = String(opts.mid ?? '').trim();
  if (!mid) {
    mid = client.cookieField('DedeUserID');
    if (!mid) {
      const acc = await client.account(opts.signal);
      mid = acc.id;
    }
  }
  const upMid = numericId(mid);
  const d = await client.api('/x/v3/fav/folder/created/list-all', { up_mid: upMid }, opts.signal);
  const list: any[] = Array.isArray(d?.list) ? d.list : [];
  return list
    .filter((f) => f && f.id)
    .map((f, idx) => ({
      id: numericId(f.id),
      title: cleanTitle(f.title) || '默认收藏夹',
      mediaCount: Math.max(0, Number(f.media_count) || 0),
      // B 站默认收藏夹一般 attr === 0 或排第一且标题含「默认收藏夹」
      isDefault: idx === 0 || String(f.title ?? '').includes('默认收藏夹'),
    }));
}

/** 读取指定收藏夹里的视频（公开收藏夹可跨号读；私密收藏夹需登录本人）。 */
export async function fetchFavVideos(
  client: BiliClient,
  mediaId: string,
  opts: { page?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<{ title: string; total: number; items: DiscoverVideo[] }> {
  const id = numericId(mediaId);
  const page = Math.max(1, Math.min(50, Number(opts.page) || 1));
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 10));
  const d = await client.api(
    '/x/v3/fav/resource/list',
    { media_id: id, pn: page, ps: limit, platform: 'web' },
    opts.signal,
  );
  const medias: any[] = Array.isArray(d?.medias) ? d.medias : [];
  const items = medias
    .filter((m) => Number(m?.attr ?? 0) !== 9 && Number(m?.type ?? 2) === 2)
    .map(mapArchive)
    .filter((x): x is DiscoverVideo => Boolean(x))
    .slice(0, limit);
  return {
    title: cleanTitle(d?.info?.title) || `收藏夹 ${id}`,
    total: Number(d?.info?.media_count) || items.length,
    items,
  };
}

function fmtDur(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function fmtViews(n?: number): string {
  if (!n || n <= 0) return '';
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿播`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万播`;
  return `${n}播`;
}

/** 紧凑列表格式化：每条一行，节省上下文 token。 */
export function formatDiscoverList(heading: string, items: DiscoverVideo[]): string {
  if (!items.length) return `${heading}：当前没有可看的视频。`;
  const lines = [
    `${heading}（${items.length} 条）：`,
    ...items.map((v, i) => {
      const meta = [
        v.durationSec ? fmtDur(v.durationSec) : '',
        fmtViews(v.views),
        v.tname || '',
        v.reason ? `[${v.reason}]` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `${i + 1}. ${v.id}｜${v.title} — ${v.author}${meta ? ` (${meta})` : ''}`;
    }),
    '',
    '挑感兴趣的用 video_probe / video_storyboard 看，或用 bili_video 读详情。',
  ];
  return lines.join('\n');
}
