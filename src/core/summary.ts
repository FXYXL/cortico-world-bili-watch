/**
 * core/summary.ts — B 站官方「AI 视频总结」（视频页右侧那个 AI 小助手的提纲）。
 *
 * 接口是 `/x/web-interface/view/conclusion/get`（WBI 签名）。
 * 它给一段总述 + 分段提纲，每段带时间戳 —— **零图片 token** 就能知道片子分几段、
 * 每段讲什么，再决定要不要出分镜、从哪一段开始看。
 *
 * 两条规矩：
 *   1. **拿不到就是没有**。不是每个视频都有总结（新片、短片、音乐区常常没有），
 *      **接口要登录**（匿名一律 -101），风控、接口改版也都可能失败。全部静默返回 null，不能弄挂 probe。
 *   2. **它是 B 站的模型写的，不是鱼看到的**。输出里明说「AI 生成、可能不准」，
 *      免得模型把提纲当成自己看过画面的证据。
 */

import type { BiliClient } from './client.ts';
import type { Video } from './types.ts';

export interface AiSummaryPoint {
  /** 秒。 */
  at: number;
  text: string;
}

export interface AiSummarySection {
  title: string;
  at: number;
  points: AiSummaryPoint[];
}

export interface AiSummary {
  summary: string;
  outline: AiSummarySection[];
}

const clean = (v: unknown, max: number): string =>
  String(v ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const sec = (v: unknown): number => Math.max(0, Math.round(Number(v) || 0));

/** 解析接口 `data`。没有总结（`data.code !== 0` 或内容为空）返回 null。 */
export function parseAiSummary(data: any): AiSummary | null {
  if (!data || typeof data !== 'object' || Number(data.code) !== 0) return null;
  let model = data.model_result;
  if (typeof model === 'string') {
    try {
      model = JSON.parse(model);
    } catch {
      return null;
    }
  }
  if (!model || typeof model !== 'object') return null;

  const summary = clean(model.summary, 600);
  const outline: AiSummarySection[] = [];
  for (const s of Array.isArray(model.outline) ? model.outline.slice(0, 12) : []) {
    if (!s || typeof s !== 'object') continue;
    const points: AiSummaryPoint[] = [];
    for (const p of Array.isArray(s.part_outline) ? s.part_outline.slice(0, 8) : []) {
      const text = clean(p?.content, 120);
      if (text) points.push({ at: sec(p?.timestamp), text });
    }
    const title = clean(s.title, 60);
    if (title || points.length) outline.push({ title, at: sec(s.timestamp), points });
  }
  if (!summary && !outline.length) return null;
  return { summary, outline };
}

/** 取 AI 总结。任何失败都返回 null（见文件头第 1 条）。 */
export async function fetchAiSummary(
  client: BiliClient,
  meta: Pick<Video, 'id' | 'cid' | 'ownerId'>,
  signal?: AbortSignal,
): Promise<AiSummary | null> {
  // 这个接口要登录（匿名一律 -101），没登录就别白跑一趟
  if (!client.loggedIn || !meta.ownerId || !/^\d+$/.test(meta.ownerId)) return null;
  try {
    const d = await client.wbi(
      '/x/web-interface/view/conclusion/get',
      { bvid: meta.id, cid: meta.cid, up_mid: meta.ownerId },
      signal,
    );
    return parseAiSummary(d);
  } catch {
    return null;
  }
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(ss).padStart(2, '0')}`;
}

/**
 * 紧凑文本：一行总述 + 每段一行（段内要点用「；」连起来）。
 * `maxChars` 兜底，防止长片提纲把 probe 回执撑太长。
 */
export function formatAiSummary(s: AiSummary, maxChars = 1200): string {
  const lines = ['B站 AI 总结（站点模型生成、可能不准，不等于你看过画面）：'];
  if (s.summary) lines.push(`  总述：${s.summary}`);
  for (const part of s.outline) {
    const pts = part.points.map((p) => `${clock(p.at)} ${p.text}`).join('；');
    lines.push(`  ${clock(part.at)} ${part.title || '（无标题）'}${pts ? ` — ${pts}` : ''}`);
  }
  let out = lines.join('\n');
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1)}…`;
  return out;
}
