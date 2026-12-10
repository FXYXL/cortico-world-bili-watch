/**
 * core/history.ts — 账号的观看历史（`/x/web-interface/history/cursor`）。
 *
 * 这个接口**只能读当前登录那个号**的历史，没有「看别人历史」的公开接口。
 * 鱼的号和主人的号通常不是同一个，所以「主人看过什么」要用主人单独扫码的那份登录来读
 * （见 `social/owner-history.ts`），不是鱼的 client。
 *
 * 游标是 `{max, view_at, business}` 三元组，三个都要原样带回去，少一个就会重复或跳页。
 */

import type { BiliClient } from './client.ts';

export interface HistoryItem {
  bvid: string;
  aid?: string;
  title: string;
  author: string;
  /** 看到哪 P（多 P 视频）。 */
  page?: number;
  /** 秒；`-1` 表示看完了。 */
  progress: number;
  durationSec: number;
  /** 最后观看时刻（秒级时间戳）。 */
  viewAt: number;
}

export interface HistoryCursor {
  max: string;
  viewAt: number;
  business: string;
}

const clean = (v: unknown, max: number): string =>
  String(v ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** 解析一页。只留视频（`business=archive`）：直播、专栏、番剧这里用不上。 */
export function parseHistoryPage(d: any): { items: HistoryItem[]; cursor: HistoryCursor | null } {
  const items: HistoryItem[] = [];
  for (const x of Array.isArray(d?.list) ? d.list : []) {
    const h = x?.history ?? {};
    if (h.business !== 'archive') continue;
    const bvid = String(h.bvid ?? '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) continue;
    const aid = /^\d{1,24}$/.test(String(h.oid ?? '')) ? String(h.oid) : undefined;
    const page = Number(h.page);
    items.push({
      bvid,
      ...(aid ? { aid } : {}),
      title: clean(x.title, 140) || bvid,
      author: clean(x.author_name, 60),
      ...(Number.isInteger(page) && page > 1 ? { page } : {}),
      progress: Number.isFinite(Number(x.progress)) ? Number(x.progress) : 0,
      durationSec: Math.max(0, Number(x.duration) || 0),
      viewAt: Math.max(0, Number(x.view_at) || 0),
    });
  }
  const c = d?.cursor;
  const max = String(c?.max ?? '');
  const cursor =
    items.length && /^\d{1,24}$/.test(max) && max !== '0'
      ? { max, viewAt: Number(c.view_at) || 0, business: String(c.business ?? '') }
      : null;
  return { items, cursor };
}

export async function fetchHistoryPage(
  client: BiliClient,
  cursor: HistoryCursor | null,
  signal?: AbortSignal,
): Promise<{ items: HistoryItem[]; cursor: HistoryCursor | null }> {
  const d = await client.api(
    '/x/web-interface/history/cursor',
    {
      type: 'archive',
      ps: 30,
      ...(cursor ? { max: cursor.max, view_at: cursor.viewAt, business: cursor.business } : {}),
    },
    signal,
  );
  return parseHistoryPage(d);
}

/** 连翻几页凑够 `limit` 条（最多 4 页 = 120 条）。 */
export async function fetchHistory(
  client: BiliClient,
  limit: number,
  signal?: AbortSignal,
): Promise<HistoryItem[]> {
  const want = Math.max(1, Math.min(120, Math.trunc(limit) || 30));
  const out: HistoryItem[] = [];
  let cursor: HistoryCursor | null = null;
  for (let page = 0; page < 4 && out.length < want; page += 1) {
    const r = await fetchHistoryPage(client, cursor, signal);
    out.push(...r.items);
    if (!r.cursor) break;
    cursor = r.cursor;
  }
  return out.slice(0, want);
}
