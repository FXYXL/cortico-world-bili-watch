/**
 * core/season.ts — UP 主「合集」（`ugc_season`）。
 *
 * 合集和分P 是两回事：分P 是**同一个 BV 号**下的几集（`pages`），
 * 合集是 UP 主把**几个独立 BV 号**串成一个系列（`ugc_season.sections[].episodes[]`）。
 * 追更场景里后者更常见：一集看完，下一集是另一个 BV 号，分P 表里根本找不到。
 *
 * 只留当前这一集的位置和前后各一集 —— 合集动辄几百集，整张表塞进上下文没有意义。
 */

export interface SeasonEpisodeRef {
  bvid: string;
  aid?: string;
  title: string;
}

export interface VideoSeason {
  id: string;
  title: string;
  /** 当前视频在合集里排第几（从 1 开始，跨小节连续编号）。 */
  index: number;
  total: number;
  prev?: SeasonEpisodeRef;
  next?: SeasonEpisodeRef;
}

const clean = (v: unknown, max: number): string =>
  String(v ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** 从 `/x/web-interface/view` 的 `ugc_season` 解析。不在合集里（或解析不出当前集）返回 undefined。 */
export function parseSeason(raw: any, currentBvid: string): VideoSeason | undefined {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sections)) return undefined;
  const episodes: SeasonEpisodeRef[] = [];
  for (const section of raw.sections) {
    for (const ep of Array.isArray(section?.episodes) ? section.episodes : []) {
      const bvid = String(ep?.bvid ?? '').trim();
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) continue;
      const aid = ep?.aid !== undefined && /^\d{1,24}$/.test(String(ep.aid)) ? String(ep.aid) : undefined;
      episodes.push({ bvid, ...(aid ? { aid } : {}), title: clean(ep?.title ?? ep?.arc?.title, 120) || bvid });
    }
  }
  const cur = String(currentBvid ?? '').toLowerCase();
  const i = episodes.findIndex((e) => e.bvid.toLowerCase() === cur);
  if (i < 0) return undefined;
  return {
    id: String(raw.id ?? ''),
    title: clean(raw.title, 120) || '未命名合集',
    index: i + 1,
    total: episodes.length,
    ...(i > 0 ? { prev: episodes[i - 1] } : {}),
    ...(i < episodes.length - 1 ? { next: episodes[i + 1] } : {}),
  };
}

/** 一行文字：「合集《X》第 3/12 集 · 下一集 BVxxx《…》」。 */
export function seasonLine(s: VideoSeason): string {
  return (
    `合集《${s.title}》第 ${s.index}/${s.total} 集` +
    (s.next ? ` · 下一集 ${s.next.bvid}《${s.next.title}》` : ' · 这是目前最后一集')
  );
}
