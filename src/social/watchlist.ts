/**
 * social/watchlist.ts — 她的「待看小本本」（续看清单）。
 *
 * 看到一半的长视频、多 P 系列，或者闲逛刷到想回头再看的片子，记进本地小本本；
 * 下次闲逛机会到来时只附一句「还有 N 条未看」，不把整张表塞进上下文，按需翻阅。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WatchlistItem {
  id: string;
  bvid: string;
  aid?: string;
  title: string;
  author?: string;
  /** 看到第几 P（默认 1）。 */
  part?: number;
  /** 看到第几秒（续看进度）。 */
  atSec?: number;
  /** 为什么想看 / 上次看到哪。 */
  note?: string;
  status: 'todo' | 'done';
  addedAt: string;
  updatedAt: string;
}

export interface WatchlistUpsert {
  bvid: string;
  aid?: string;
  title?: string;
  author?: string;
  part?: number;
  atSec?: number;
  note?: string;
}

const MAX_ITEMS = 100;

export class Watchlist {
  private readonly file: string;
  private items: WatchlistItem[] = [];

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.file = join(stateDir, 'watchlist.json');
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw)) {
        this.items = raw.filter((x) => x && typeof x.id === 'string' && typeof x.bvid === 'string');
      }
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    // 超过上限时优先清最旧的已完成项，再清最旧的待看项
    if (this.items.length > MAX_ITEMS) {
      const done = this.items
        .filter((x) => x.status === 'done')
        .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      while (this.items.length > MAX_ITEMS && done.length) {
        const drop = done.shift()!;
        this.items = this.items.filter((x) => x.id !== drop.id);
      }
      if (this.items.length > MAX_ITEMS) {
        this.items.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
        this.items = this.items.slice(-MAX_ITEMS);
      }
    }
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.items, null, 2), { mode: 0o600, flush: true });
      renameSync(tmp, this.file);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }

  /** 按更新时间倒序列出清单。 */
  list(filter: 'todo' | 'done' | 'all' = 'todo', limit = 30): WatchlistItem[] {
    let rows = this.items;
    if (filter !== 'all') rows = rows.filter((x) => x.status === filter);
    return rows
      .slice()
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, Math.max(1, Math.min(100, limit)));
  }

  todoCount(): number {
    return this.items.filter((x) => x.status === 'todo').length;
  }

  counts(): { todo: number; done: number; total: number } {
    const todo = this.todoCount();
    const total = this.items.length;
    return { todo, done: total - todo, total };
  }

  /** 添加或更新（同一 bvid 合并续看进度与备注，重新标回 todo）。 */
  upsert(input: WatchlistUpsert): { item: WatchlistItem; created: boolean } {
    const bvid = String(input.bvid ?? '').trim();
    if (!bvid) throw new Error('待看条目缺少视频编号（bvid）。');
    const now = new Date().toISOString();
    const hit = this.items.find((x) => x.bvid.toLowerCase() === bvid.toLowerCase());
    if (hit) {
      if (input.aid) hit.aid = input.aid;
      if (input.title?.trim()) hit.title = input.title.trim().slice(0, 160);
      if (input.author?.trim()) hit.author = input.author.trim().slice(0, 80);
      if (typeof input.part === 'number' && input.part >= 1) hit.part = Math.trunc(input.part);
      if (typeof input.atSec === 'number' && input.atSec >= 0) hit.atSec = Math.round(input.atSec);
      if (input.note !== undefined) hit.note = String(input.note).trim().slice(0, 240);
      hit.status = 'todo';
      hit.updatedAt = now;
      this.save();
      return { item: structuredClone(hit), created: false };
    }

    const item: WatchlistItem = {
      id: randomUUID().slice(0, 12),
      bvid,
      ...(input.aid ? { aid: input.aid } : {}),
      title: String(input.title ?? '').trim().slice(0, 160) || bvid,
      ...(input.author?.trim() ? { author: input.author.trim().slice(0, 80) } : {}),
      ...(typeof input.part === 'number' && input.part >= 1 ? { part: Math.trunc(input.part) } : {}),
      ...(typeof input.atSec === 'number' && input.atSec >= 0 ? { atSec: Math.round(input.atSec) } : {}),
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 240) } : {}),
      status: 'todo',
      addedAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    this.save();
    return { item: structuredClone(item), created: true };
  }

  /** 标为已看完（支持传条目 id 或 bvid）。 */
  markDone(idOrBvid: string): WatchlistItem | null {
    const key = String(idOrBvid ?? '').trim().toLowerCase();
    if (!key) return null;
    const hit = this.items.find((x) => x.id.toLowerCase() === key || x.bvid.toLowerCase() === key);
    if (!hit) return null;
    hit.status = 'done';
    hit.updatedAt = new Date().toISOString();
    this.save();
    return structuredClone(hit);
  }

  /** 删除一条（支持传条目 id 或 bvid）。 */
  remove(idOrBvid: string): boolean {
    const key = String(idOrBvid ?? '').trim().toLowerCase();
    if (!key) return false;
    const before = this.items.length;
    this.items = this.items.filter(
      (x) => x.id.toLowerCase() !== key && x.bvid.toLowerCase() !== key,
    );
    if (this.items.length === before) return false;
    this.save();
    return true;
  }
}
