/**
 * social/owner-history.ts — 主人的 B 站观看历史（**默认关闭，主人自己扫码才会有**）。
 *
 * ## 为什么要单独登录
 *
 * 观看历史接口只认「当前登录的号」。鱼用的是自己的号（它要在评论区 @ 主人），
 * 拿鱼的 cookie 只能读到鱼自己看过什么。所以主人要在面板上**再扫一次码**，
 * 这份 cookie 单独存在 `ownerHistory.cookieSecret` 指的变量里。
 *
 * ## 这份登录只用来读历史
 *
 * - 整个插件只有这个文件拿它发请求，而且只调 `history/cursor`、`nav`、扫码这三个接口。
 *   不发评论、不点赞、不发私信 —— 这些走鱼自己的 client。
 * - 不进日志、不进事件、不进工具回执；回执里只有视频标题和进度。
 * - 关掉开关就不读；「退出」把变量覆盖成占位值（宿主不允许写空值），
 *   想彻底作废还要在 B 站 App「设置 → 安全隐私 → 登录设备」里下线这台设备。
 */

import { BiliClient } from '../core/client.ts';
import { fetchHistory, type HistoryItem } from '../core/history.ts';
import { BiliError, type Account } from '../core/types.ts';

/** 退出时写进变量的占位值（宿主拒绝空值；它不含 SESSDATA，等于没登录）。 */
export const OWNER_LOGGED_OUT = 'logged-out';
const CACHE_MS = 10 * 60_000;
const CACHE_ITEMS = 120;

export interface OwnerHistoryDeps {
  enabled: () => boolean;
  secretName: () => string;
  /** 推荐要 @ 的 UID：填了就核对扫的是不是这个号，防止扫错号。 */
  expectedUid: () => string;
  secret: (name: string) => string;
  storeSecret: (name: string, value: string) => void;
  /** 测试用。 */
  fetcher?: typeof fetch;
  now?: () => number;
}

export interface OwnerHistoryStatus {
  enabled: boolean;
  loggedIn: boolean;
  account: Account | null;
  /** 扫的号和「要 @ 的 UID」对不上。 */
  mismatch: boolean;
  secret: string;
}

export interface WatchedHit {
  item: HistoryItem;
  /** 「看完了」/「看到 3:12」 */
  progressText: string;
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function progressText(item: Pick<HistoryItem, 'progress' | 'durationSec'>): string {
  if (item.progress < 0 || (item.durationSec > 0 && item.progress >= item.durationSec - 5)) return '看完了';
  if (item.progress <= 0) return '点开过';
  return `看到 ${clock(item.progress)}${item.durationSec ? ` / ${clock(item.durationSec)}` : ''}`;
}

export class OwnerHistory {
  readonly client: BiliClient;
  private account: Account | null = null;
  private cache: { at: number; items: HistoryItem[] } | null = null;

  constructor(private readonly d: OwnerHistoryDeps) {
    this.client = new BiliClient({
      cookie: () => this.cookie(),
      ...(d.fetcher ? { fetcher: d.fetcher } : {}),
      ...(d.now ? { now: d.now } : {}),
    });
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** 只有像样的登录 cookie 才算登录（占位值、空值都不算）。 */
  private cookie(): string {
    const name = this.d.secretName().trim();
    if (!name) return '';
    const v = this.d.secret(name);
    return /(^|;)\s*SESSDATA=/.test(v) && /(^|;)\s*bili_jct=/.test(v) ? v : '';
  }

  status(): OwnerHistoryStatus {
    const expected = this.d.expectedUid().trim();
    return {
      enabled: this.d.enabled(),
      loggedIn: Boolean(this.cookie()),
      account: this.account,
      mismatch: Boolean(this.account && expected && this.account.id !== expected),
      secret: this.d.secretName(),
    };
  }

  /** 核验这份登录是谁。扫错号（和要 @ 的 UID 不一致）直接拒，不读历史。 */
  async verify(signal?: AbortSignal): Promise<Account> {
    if (!this.cookie()) throw new BiliError('主人账号还没扫码登录（面板「推荐给我」那一节有二维码）。', 'auth');
    const acc = this.account ?? (await this.client.account(signal));
    this.account = acc;
    const expected = this.d.expectedUid().trim();
    if (expected && acc.id !== expected) {
      throw new BiliError(
        `扫码登录的是「${acc.name}」（UID ${acc.id}），不是要 @ 的主人 UID ${expected}。请用主人的号重新扫码。`,
        'invalid',
      );
    }
    return acc;
  }

  /** 最近看过的视频（新的在前）。10 分钟内复用缓存，`fresh` 强制重拉。 */
  async recent(limit: number, signal?: AbortSignal, fresh = false): Promise<HistoryItem[]> {
    if (!this.d.enabled()) throw new BiliError('「读主人的观看历史」没有开启（配置页「推荐给我」那一节）。', 'invalid');
    await this.verify(signal);
    if (fresh || !this.cache || this.now() - this.cache.at > CACHE_MS) {
      this.cache = { at: this.now(), items: await fetchHistory(this.client, CACHE_ITEMS, signal) };
    }
    return this.cache.items.slice(0, Math.max(1, limit));
  }

  /**
   * 这条视频主人看过没有。查不了（没开 / 没登录 / 网络）返回 null —— **查不到不等于没看过**，
   * 调用方不能据此拦推荐，只能在明确看过时拦。
   */
  async watched(video: { bvid?: string; aid?: string }, signal?: AbortSignal): Promise<WatchedHit | null> {
    if (!this.d.enabled() || !this.cookie()) return null;
    let items: HistoryItem[];
    try {
      items = await this.recent(CACHE_ITEMS, signal);
    } catch {
      return null;
    }
    const bv = video.bvid?.toLowerCase();
    const hit = items.find((x) => (bv && x.bvid.toLowerCase() === bv) || (video.aid && x.aid === video.aid));
    return hit ? { item: hit, progressText: progressText(hit) } : null;
  }

  /** 扫码登录成功后存 cookie。 */
  saveLogin(cookie: string): void {
    const name = this.d.secretName().trim();
    if (!name) throw new Error('「主人登录凭据的变量名」是空的，没有地方存。');
    this.d.storeSecret(name, cookie);
    this.account = null;
    this.cache = null;
  }

  logout(): void {
    const name = this.d.secretName().trim();
    if (name) this.d.storeSecret(name, OWNER_LOGGED_OUT);
    this.account = null;
    this.cache = null;
  }
}
