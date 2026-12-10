/**
 * world/shared.ts — world.ts 和各工具模块共用的小工具、常量与出图用量账。
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isBiliInput, videoOid } from '../core/client.ts';
import { BiliError, type CommentTarget } from '../core/types.ts';

/**
 * 睡眠期间通知积压的处理阈值。
 *
 * 攒到 6 条以上就只留最近 2 条：醒来那一轮 deliver 一次推 3 条、之后每 15 分钟
 * 再推 3 条，积 10 条要推 40 分钟，而且聊的全是隔夜话题。
 */
export const SLEEP_BACKLOG_LIMIT = 6;
export const SLEEP_BACKLOG_KEEP = 2;

export type Args = Record<string, unknown>;

/** 体积显示：小数值保留一位。 */
export const mb = (n: number) => (n >= 10 ? n.toFixed(0) : n.toFixed(1));

/**
 * 长于这个秒数、又没给 from/to/segment 时，自动按窗口读第一段。
 * 与 probe 里给建议的阈值一致（8 分钟）—— 不一致会让模型照建议调用却得不到分段。
 */
export const LONG_VIDEO_SEC = 480;
/** 私信轮询间隔兜底值：配置 `dm.pollSec`（默认 180 秒），最低 30 秒。 */
export const DM_CHECK_MIN_MS = 30_000;


/* ------------------------------------------------------------------ 工具 */

export function clean(v: unknown, max = 8000): string {
  return String(v ?? '').replace(/<[^>]*>/g, '').slice(0, max);
}

export const isBili = (v: string): boolean => isBiliInput(v);

export function normalizeTargetArg(value: unknown): CommentTarget {
  // 复用 core 的校验（root/parent 必须同时为 0 或同时非 0）
  return require0(value);
}

export function require0(value: unknown): CommentTarget {
  const t = value as Record<string, unknown> | null;
  if (!t) throw new Error('缺 target。');
  const type = Number(t.type);
  if (![1, 11, 17].includes(type)) throw new Error('评论类型仅支持 1（视频）、11/17（动态）');
  const root = String(t.root ?? '0');
  const parent = String(t.parent ?? '0');
  if ((root === '0') !== (parent === '0')) {
    throw new Error('回复必须同时给 root 和 parent；新评论二者都为 0。');
  }
  return {
    // 视频收 BV 号/av/链接（她自己习惯写 BV）；动态 id 只能是数字
    oid: type === 1 ? videoOid(t.oid) : String(t.oid ?? ''),
    type: type as 1 | 11 | 17,
    root,
    parent,
  };
}

/**
 * 公开场合的语气底线。
 *
 * prepare 只给"接话建议"是不够的 —— 公开场合还得有分寸：
 * 不冒充实景、不制造分歧、不把私事搬上台面。
 */
export const PUBLIC_VOICE_GUIDANCE = [
  '这是面向陌生人的公开交流：先看清对方在说什么，再决定是否接话；没有值得说的话可以不发。',
  '基调友善、轻快、有活人感，像平时聊天顺手接一两句，可以自然带一点自己的性格和轻松反应。不要习惯性先赞同再反驳，也不为显得有见解制造分歧。',
  '只围绕当前作品和原评论，不搬出私聊、私人记忆或只有熟人才懂的内部梗；虚拟经历不能当成自己的现实经历说。',
  '用自然口语写，不用破折号、不用框框引号括词、不写观后感总结或评测报告。',
  '不确定的事直接略过不提，不在正文里写“我没法核实、只说我看到的”这类说明书式免责句。',
  '不硬夸、不制造人气数字、不复读别人的观点；广告与高赞不作为真实性证明。',
];

/** 接话建议。**不是空话**：每条都对应一个具体的判断。 */
export function adviceFor(brief: { draft: string; nearby: Array<{ author: string; text: string }>; videoTitle?: string }): string[] {
  const out: string[] = [];
  const draft = String(brief.draft ?? '').trim();
  if (!draft) {
    out.push('先想清楚要接哪一句，直接顺着对方的意思聊就行。');
  }
  if (draft.length > 220) {
    out.push('草稿偏长了，评论区一两句大白话最自然，长了容易像写小作文。');
  }
  if (!brief.nearby.length) {
    out.push('这一楼还没有别的声音，别假设别人说过什么。');
  } else {
    const authors = [...new Set(brief.nearby.map((c) => c.author))];
    out.push(`这一楼已经有 ${authors.length} 个人说过话了（${authors.slice(0, 3).join('、')}），别复读别人的意思。`);
  }
  if (brief.videoTitle) {
    out.push(`作品是《${brief.videoTitle}》，只聊真正看到的部分，没看过的画面别猜。`);
  } else {
    out.push('这次没有读过作品内容，只顺着对话本身接话就好。');
  }
  out.push('不硬夸、不制造人气数字；说得具体一点，比"好棒"更有用。');
  return out;
}

export function explain(error: unknown, ffmpegPath: string): string {
  const msg = (error as Error)?.message ?? String(error);
  if (/ENOENT/i.test(msg) && /ffmpeg|ffprobe/i.test(msg)) {
    return `${msg} —— 这台机器上找不到 ffmpeg（当前取的是 ${ffmpegPath}）。装好后加进 PATH，或在配置页填绝对路径。`;
  }
  if (error instanceof BiliError) {
    if (error.kind === 'auth') return `${msg} —— 登录可能过期了。在配置页扫码即可。`;
    if (error.kind === 'rate') {
      return /冷却中/.test(msg) ? msg : `${msg} —— B站限流。等一会儿再试，不要连续重试。`;
    }
  }
  return msg;
}

/* ------------------------------------------------------------------ 用量 */

export interface Usage {
  day: string;
  calls: number;
  deliveredBytes: number;
}

export function todayKey(timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function usageFile(stateDir: string): string {
  return join(stateDir, 'usage.json');
}

export function readUsage(stateDir: string): Usage {
  const day = todayKey('Asia/Shanghai');
  try {
    const raw = JSON.parse(readFileSync(usageFile(stateDir), 'utf8'));
    if (raw && typeof raw.day === 'string') {
      if (raw.day !== day) return { day, calls: 0, deliveredBytes: 0 };
      return {
        day,
        calls: Number(raw.calls) || 0,
        deliveredBytes: Number(raw.deliveredBytes) || 0,
      };
    }
  } catch {
    /* 没有或坏了就当新的 */
  }
  return { day, calls: 0, deliveredBytes: 0 };
}

export function writeUsage(stateDir: string, u: Usage): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(usageFile(stateDir), JSON.stringify(u), 'utf8');
  } catch {
    /* 写不了就算了，只影响计数 */
  }
}

export function dirSize(dir: string, budget = 4000): number {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < budget) {
    const cur = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of names) {
      if (seen >= budget) break;
      const p = join(cur, name);
      try {
        const st = statSync(p);
        seen += 1;
        if (st.isDirectory()) stack.push(p);
        else total += st.size;
      } catch {
        /* 走到一半被删了 */
      }
    }
  }
  return total;
}

export function fileCount(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).length;
  } catch {
    return 0;
  }
}

export { explain as explainToolError };
