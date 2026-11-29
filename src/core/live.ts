/**
 * core/live.ts — 直播开播状态检测（批量 UID 接口 + 状态去重）。
 *
 * 走 `POST https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids`：
 * 一次可查多名关注主播，无需 WBI 签名，轻量稳定。
 */

import { LIVE_API, type BiliClient } from './client.ts';

export interface LiveRoomStatus {
  uid: string;
  uname: string;
  roomId: string;
  title: string;
  areaName: string;
  /** 0=未开播，1=直播中，2=轮播中。 */
  liveStatus: 0 | 1 | 2;
  /** 本场开播 Unix 时间戳（秒）；未开播时为 0。 */
  liveTime: number;
  url: string;
}

/** 解析逗号/空格分隔的主播 UID 列表；留空时回退到特别关注 UID。 */
export function parseLiveUidList(liveUids: string | undefined, fallbackFocusUid?: string): string[] {
  const raw = String(liveUids ?? '').trim() || String(fallbackFocusUid ?? '').trim();
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[\s,，;；]+/)) {
    const t = token.trim();
    if (/^\d{1,16}$/.test(t) && !seen.has(t)) {
      seen.add(t);
      out.push(t);
      if (out.length >= 50) break;
    }
  }
  return out;
}

/** 批量查询多个 UID 的直播间状态。 */
export async function fetchLiveStatuses(
  client: BiliClient,
  uids: string[],
  signal?: AbortSignal,
): Promise<LiveRoomStatus[]> {
  const clean = uids.filter((u) => /^\d{1,16}$/.test(u)).slice(0, 50);
  if (!clean.length) return [];
  const data = await client.api(
    '/room/v1/Room/get_status_info_by_uids',
    {},
    signal,
    {
      origin: LIVE_API,
      referer: 'https://live.bilibili.com/',
      withCookie: false,
      json: { uids: clean.map((u) => Number(u)) },
    },
  );
  if (!data || typeof data !== 'object') return [];
  const out: LiveRoomStatus[] = [];
  for (const [uidKey, raw] of Object.entries<any>(data)) {
    if (!raw || typeof raw !== 'object') continue;
    const roomId = String(raw.room_id ?? '').trim();
    if (!roomId || roomId === '0') continue;
    const liveStatus = (Number(raw.live_status) === 1 ? 1 : Number(raw.live_status) === 2 ? 2 : 0) as 0 | 1 | 2;
    out.push({
      uid: String(raw.uid ?? uidKey),
      uname: String(raw.uname ?? `UID ${uidKey}`).slice(0, 60),
      roomId,
      title: String(raw.title ?? '').slice(0, 120) || '正在直播',
      areaName: String(raw.area_v2_name ?? raw.area_name ?? '').slice(0, 40),
      liveStatus,
      liveTime: Number(raw.live_time) || 0,
      url: `https://live.bilibili.com/${roomId}`,
    });
  }
  return out;
}

/**
 * 对比上次水位，挑出「刚开播」的房间，同时更新下播房间的归零水位。
 *
 * - 同一场直播（相同 liveTime）不会重复推送（重启后也记住）。
 * - 下播后水位清零，下次再开播重新触发提醒。
 */
export function detectNewlyLive(
  rooms: LiveRoomStatus[],
  getSeen: (uid: string) => number,
  setSeen: (uid: string, liveTime: number) => void,
): LiveRoomStatus[] {
  const newlyLive: LiveRoomStatus[] = [];
  for (const room of rooms) {
    const prev = getSeen(room.uid);
    if (room.liveStatus === 1) {
      // 某些接口偶发 liveTime=0，用 1 占位表示「已通知在线」
      const mark = room.liveTime > 0 ? room.liveTime : 1;
      if (prev !== mark) {
        setSeen(room.uid, mark);
        newlyLive.push(room);
      }
    } else if (prev !== 0) {
      setSeen(room.uid, 0);
    }
  }
  return newlyLive;
}
