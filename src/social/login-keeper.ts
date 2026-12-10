/**
 * social/login-keeper.ts — 登录态自动续期。
 *
 * B 站网页端 cookie 会过期。过期之后发评、私信、轻互动一起报 -101，
 * 原来只能等主人发现、再去面板重扫。B 站其实有官方续期协议（见 `BiliClient.refreshCookie`），
 * 扫码登录时会下发一个 `refresh_token`，拿它就能换新 cookie。这里负责**什么时候换**：
 *
 *   - 平时每 6 小时问一次 `cookie/info`，B 站说该换了才换
 *   - 接口报登录失效时立刻试一次（20 分钟内最多一次，别反复撞）
 *   - 换不了（没有凭据 / 登录真的失效了）才提醒重扫，**同一次失效只提醒一次**
 *
 * 风控冷却期间不动：续期本身走 passport 域不受熔断，但这时候 B 站本来就在盯着这个号。
 */

import { BiliError } from '../core/types.ts';
import type { BiliClient, CookieRefreshResult } from '../core/client.ts';

const CHECK_EVERY_MS = 6 * 3600_000;
const FORCED_MIN_GAP_MS = 20 * 60_000;

export interface LoginKeeperDeps {
  client: BiliClient;
  cookie: () => string;
  refreshToken: () => string;
  /** 续期成功：两样**一起**存，下一次续期要用新的 refresh_token。 */
  save: (r: CookieRefreshResult) => void;
  /** 续期无望、需要主人重扫时调用（同一次失效只调一次）。 */
  onExpired: (message: string) => void;
  log: (message: string) => void;
  now?: () => number;
}

export interface LoginKeeperStatus {
  /** 有没有续期凭据。没有 = 这份登录是 0.5.0 之前扫的，或者走的是浏览器登录。 */
  hasToken: boolean;
  lastCheckAt: string | null;
  lastRefreshAt: string | null;
  /** 最近一次检查/续期的结论（给人看）。 */
  lastResult: string | null;
  /** true = 自动续期救不回来了，只能重扫。 */
  needsRescan: boolean;
}

export class LoginKeeper {
  private lastCheckAt = 0;
  private lastForcedAt = 0;
  private lastRefreshAt = 0;
  private lastResult: string | null = null;
  private authErrorPending = false;
  private expiredNotified = false;
  private running = false;
  /** 记住是哪份 cookie 失效的：主人重扫换了新 cookie，就该重新开始。 */
  private expiredCookie: string | null = null;
  /** 和当前登录对不上的 refresh_token（86095）。cookie 本身可能还能用，只是续不了。 */
  private brokenToken: string | null = null;

  constructor(private readonly d: LoginKeeperDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** 接口报了 -101 / -111：下一轮 tick 立刻试一次续期。 */
  noteAuthError(): void {
    if (!this.running) this.authErrorPending = true;
  }

  status(): LoginKeeperStatus {
    const iso = (t: number) => (t ? new Date(t).toISOString() : null);
    const token = this.d.refreshToken();
    return {
      hasToken: Boolean(token) && token !== this.brokenToken,
      lastCheckAt: iso(this.lastCheckAt),
      lastRefreshAt: iso(this.lastRefreshAt),
      lastResult: this.lastResult,
      needsRescan: this.expiredCookie !== null && this.expiredCookie === this.d.cookie(),
    };
  }

  /**
   * 周期调用（主循环每轮一次）。不抛错 —— 续期失败不能弄挂通知轮询。
   * `force` = 主人在面板上点了「立即续期」。
   */
  async tick(signal?: AbortSignal, force = false): Promise<void> {
    const cookie = this.d.cookie();
    if (!cookie || this.running) return;
    // 主人重扫过：之前的失效结论作废
    if (this.expiredCookie !== null && this.expiredCookie !== cookie) {
      this.expiredCookie = null;
      this.expiredNotified = false;
    }
    if (this.expiredCookie === cookie && !force) return;
    if (this.d.client.rateGuard.state().cooling && !force) return;

    const now = this.now();
    const urgent = this.authErrorPending && now - this.lastForcedAt >= FORCED_MIN_GAP_MS;
    const due = now - this.lastCheckAt >= CHECK_EVERY_MS;
    if (!force && !urgent && !due) return;

    this.running = true;
    this.authErrorPending = false;
    if (urgent || force) this.lastForcedAt = now;
    this.lastCheckAt = now;
    try {
      await this.run(cookie, urgent || force, signal);
    } finally {
      this.running = false;
    }
  }

  private async run(cookie: string, urgent: boolean, signal?: AbortSignal): Promise<void> {
    const raw = this.d.refreshToken();
    const token = raw && raw !== this.brokenToken ? raw : '';

    let info: { refresh: boolean };
    try {
      info = await this.d.client.cookieInfo(signal);
    } catch (e) {
      const err = e as BiliError;
      if (err.kind === 'auth') {
        // cookie/info 都说没登录：SESSDATA 已经彻底失效，refresh_token 也救不回来
        this.expire(cookie, '登录已失效（B站说这份 cookie 不再有效），需要在面板重新扫码。');
      } else {
        this.lastResult = `检查登录状态失败：${err.message}`;
      }
      return;
    }

    if (!info.refresh && !urgent) {
      this.lastResult = '登录有效，暂不需要续期。';
      return;
    }
    if (!token) {
      // cookie/info 刚确认过登录还在：现在还能用，只是到期后续不上
      this.lastResult = info.refresh
        ? '登录快到期了，但没有可用的续期凭据。在面板重新扫码一次即可开启自动续期。'
        : '登录有效；没有续期凭据（旧版本扫的码或浏览器登录），重新扫码一次即可开启自动续期。';
      return;
    }

    try {
      const r = await this.d.client.refreshCookie(token, signal);
      // 续期期间主人可能刚好重扫了：那就别拿旧号的结果覆盖新登录
      if (this.d.cookie() !== cookie) return;
      this.d.save(r);
      this.lastRefreshAt = this.now();
      this.lastResult = r.confirmed ? '已自动续期登录。' : '已自动续期登录（旧凭据作废确认未成功，不影响使用）。';
      this.d.log(this.lastResult);
    } catch (e) {
      const err = e as BiliError;
      this.lastResult = `自动续期失败：${err.message}`;
      this.d.log(this.lastResult);
      // 凭据对不上：cookie 可能还能用，别报「登录失效」，只是不再拿这个凭据去试
      if (err.kind === 'invalid') this.brokenToken = token;
      // 只有登录真的失效才提醒重扫；网络抖动、风控下一轮再试
      else if (err.kind === 'auth') this.expire(cookie, this.lastResult);
    }
  }

  private expire(cookie: string, message: string): void {
    this.expiredCookie = cookie;
    this.lastResult = message;
    if (this.expiredNotified) return;
    this.expiredNotified = true;
    try {
      this.d.onExpired(message);
    } catch {
      /* 通知失败不影响结论 */
    }
  }
}
