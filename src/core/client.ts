/**
 * core/client.ts — **唯一一个直接和 B 站接口打交道的地方**。
 *
 * ## 为什么只有这一层能发 HTTP
 *
 * B 站接口变更是常态：WBI 签名换过算法、`seq` 参数加过、字幕接口从 `/x/player/v2` 挪到
 * `/x/player/wbi/v2`、风控码从 412 扩到 429/567。
 * 如果这些散落在十几个工具里，改一次要翻八个文件，而且必然漏一处。
 *
 * 所以：**别的层只调这里的方法，不自己拼 URL、不管签名、不碰 cookie**。
 *
 * ## 三条从真实事故里学来的规矩
 *
 * 1. **大整数必须保护**。`cid` / `aid` 会超过 2^53，`JSON.parse` 静默出错且不报错。
 *    见 `parsePlatformJson`。
 * 2. **cookie 只认五个字段**。`SESSDATA` / `bili_jct` / `DedeUserID` / `buvid3` / `buvid4`。
 *    缺前两个直接拒（拿它发不了评论）。缺 buvid 时**向 B 站申请**，不自己编。
 * 3. **不跟随重定向**。B 站把"登录跳转"伪装成 200，跟过去拿到的是另一个页面。
 */

import { constants, createHash, createPublicKey, publicEncrypt } from 'node:crypto';

import { BiliError, type Account, type CommentTarget, type NotificationPage } from './types.ts';

const API = 'https://api.bilibili.com';
const PASSPORT = 'https://passport.bilibili.com';
/** 主站（只在 cookie 续期第 2 步取 correspond 页面时用）。 */
const WWW = 'https://www.bilibili.com';
/** 私信域（会话列表 / 拉对话 / 发消息）。注释里那三条规矩对它一样生效。 */
const VC = 'https://api.vc.bilibili.com';
/** 直播域（批量查开播状态）。 */
export const LIVE_API = 'https://api.live.bilibili.com';
/** seg.so 弹幕分片也在主域。 */
export const DM_SEG = (cid: string | number, aid: string | number, seg: number): string =>
  `${API}/x/v2/dm/web/seg.so?type=1&oid=${cid}&pid=${aid}&segment_index=${seg}`;

/** 与桌面版一致的浏览器 UA。**CDN 对空 UA 直接 403**。 */
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';
export const REFERER = 'https://www.bilibili.com/';

/**
 * WBI 签名的重排表。
 *
 * B站前端公开的常数，**不是密钥**。真正的密钥在 `nav` 接口的 `wbi_img` 里，
 * 两个小时换一次，所以签名要跟着刷新。
 */
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

/**
 * **把 16 位以上的整数在 JSON.parse 之前变成字符串。**
 *
 * 这是整个插件里最重要的一行保护。B 站的 `cid` 常常是 17–19 位，
 * `JSON.parse` 会把它变成一个**看起来正常但已经偏了几十的值**，
 * 然后你用它取流，会拿到另一个视频的画面 —— 而且画面完全正常，不会报错。
 *
 * 做法：先用正则把"独立的数字 token"挑出来，长的加引号，再 parse。
 * 字符串内部的数字不会被误伤（正则先匹配完整字符串字面量）。
 */
export function parsePlatformJson(text: string): any {
  const patched = String(text).replace(
    /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token) => (/^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token),
  );
  return JSON.parse(patched);
}

/** 平台 ID 校验：1–24 位数字。`allowZero` 用于 root/parent（新评论是 0）。 */
export function numericId(value: unknown, allowZero = false): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new BiliError('ID 必须传字符串，避免精度损失。', 'invalid');
  }
  const s = String(value ?? '');
  if (!/^[0-9]{1,24}$/.test(s) || (!allowZero && BigInt(s) === 0n)) {
    throw new BiliError('平台 ID 无效。', 'invalid');
  }
  return s;
}

/* BV 号 ↔ aid：纯本地换算，不联网。
 * 表里没有 I/l/O/0 这些易混字符，所以能反查出唯一位置。 */
const BV_XOR = 23442827791579n;
const BV_MASK = 2251799813685247n;
const BV_BASE = 58n;
const BV_TABLE = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

/** 把 BV 号换成数字 aid。格式不对返回 undefined。 */
export function bv2av(bvid: string): string | undefined {
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return undefined;
  const c = [...bvid];
  [c[3], c[9]] = [c[9], c[3]];
  [c[4], c[7]] = [c[7], c[4]];
  c.splice(0, 3);
  let tmp = 0n;
  for (const ch of c) {
    const idx = BV_TABLE.indexOf(ch);
    if (idx < 0) return undefined;
    tmp = tmp * BV_BASE + BigInt(idx);
  }
  return String((tmp & BV_MASK) ^ BV_XOR);
}

/**
 * 把用户/模型给的视频标识统一成数字 aid。
 *
 * 她实测会顺手写 BV 号（那是她日常看的标识），而工具原来只收 aid，
 * 填错一位就会「凭据绑到别的视频上」。所以三种写法都认：
 * 数字 aid / BV 号 / 视频链接或 av 号。
 */
export function videoOid(input: unknown): string {
  const s = String(input ?? '').trim();
  if (/^\d{1,24}$/.test(s)) {
    // oid=0 原来是被 numericId 拒掉的，别因为换了个函数就漏过去
    if (BigInt(s) === 0n) throw new BiliError('平台 ID 无效。', 'invalid');
    return s;
  }
  const bv = s.match(/BV[0-9A-Za-z]{10}/);
  if (bv) {
    const aid = bv2av(bv[0]);
    if (aid) return aid;
    throw new BiliError('BV 号无效（字符对不上）。', 'invalid');
  }
  const av = s.match(/(?:^|[^0-9a-zA-Z])av(\d{1,24})/i);
  if (av) return av[1];
  const q = s.match(/[?&](?:aid|oid)=(\d{1,24})/);
  if (q) return q[1];
  throw new BiliError('视频标识无效：要数字 aid、BV 号或视频链接。', 'invalid');
}

/** 识别 B 站短链接（手机端分享常见 b23.tv / bili2233.cn）。 */
export function isBiliShortUrl(input: string): boolean {
  const s = String(input ?? '').trim();
  return /https?:\/\/(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z_-]+/i.test(s);
}

/** 识别番剧/剧集标识（ep12345 / ss12345 或完整 bangumi 链接）。 */
export function parseBangumiId(input: string): { kind: 'ep' | 'ss'; id: string } | null {
  const s = String(input ?? '').trim();
  const direct = s.match(/^(ep|ss)(\d{1,12})$/i);
  if (direct) return { kind: direct[1].toLowerCase() as 'ep' | 'ss', id: direct[2] };
  const inUrl = s.match(/bilibili\.com\/bangumi\/play\/(ep|ss)(\d{1,12})/i);
  if (inUrl) return { kind: inUrl[1].toLowerCase() as 'ep' | 'ss', id: inUrl[2] };
  return null;
}

/** 识别 B 站直播间标识（live:12345 / https://live.bilibili.com/12345）。 */
export function parseLiveRoomId(input: string): string | null {
  const s = String(input ?? '').trim();
  const direct = s.match(/^live[:/](\d{1,12})$/i);
  if (direct) return direct[1];
  const inUrl = s.match(/live\.bilibili\.com\/(?:h5\/)?(\d{1,12})/i);
  if (inUrl) return inUrl[1];
  return null;
}

/** 统一判断输入是不是 B 站视频/番剧/直播/短链（兼容分享文案里夹带链接）。 */
export function isBiliInput(input: string): boolean {
  const s = String(input ?? '').trim();
  if (!s) return false;
  return (
    /bilibili\.com/i.test(s) ||
    isBiliShortUrl(s) ||
    Boolean(parseBangumiId(s)) ||
    Boolean(parseLiveRoomId(s)) ||
    /^(BV[0-9A-Za-z]{10}|av\d{1,20})$/i.test(s)
  );
}

const ALLOWED_REDIRECT_HOST = (host: string): boolean => {
  const h = host.toLowerCase();
  return (
    h === 'b23.tv' ||
    h === 'bili2233.cn' ||
    h === 'bilibili.com' ||
    h.endsWith('.bilibili.com')
  );
};

/**
 * 评论区目标校验。
 *
 * **`root` 与 `parent` 必须同时为 0 或同时非 0**。只给一个是错的：
 * B 站会把"有 root 没 parent"当成回复到不存在的楼层，
 * 要么发不出去，要么发到别的地方去。
 */
export function normalizeTarget(value: unknown): CommentTarget {
  const t = value as Record<string, unknown> | null;
  if (!t || ![1, 11, 17].includes(Number(t.type))) {
    throw new BiliError('评论类型仅支持视频(1)、动态(11/17)。', 'invalid');
  }
  const type = Number(t.type) as 1 | 11 | 17;
  const target: CommentTarget = {
    // 视频认 BV/av/链接；动态的 id 就只能是数字
    oid: type === 1 ? videoOid(t.oid) : numericId(t.oid),
    type,
    root: numericId(t.root ?? '0', true),
    parent: numericId(t.parent ?? '0', true),
  };
  if ((target.root === '0') !== (target.parent === '0')) {
    throw new BiliError('回复必须同时提供 root 和 parent；新评论二者都为 0。', 'invalid');
  }
  return target;
}

/**
 * cookie 清洗。
 *
 * 只留五个字段：多留字段不会更安全，反而可能带上过期的追踪 cookie 让请求被拒；
 * 少留 `SESSDATA` / `bili_jct` 就发不了评论。
 *
 * **字段内部不能有空白** —— 实测：Cortico 的 secretReader 在重启后加载 `.env` 时会
 * 在第一个空白处截断，于是 cookie 变成半截，所有请求都变成"未登录"。
 */
export function cleanCookie(input: string): string {
  const s = String(input ?? '');
  if (s.length > 12000 || /[\r\n]/.test(s)) throw new BiliError('Cookie 格式无效', 'invalid');
  const parts = s
    .split(';')
    .map((x) => x.trim())
    .filter((x) => /^(SESSDATA|bili_jct|DedeUserID|buvid3|buvid4)=/.test(x));
  if (!parts.some((x) => x.startsWith('SESSDATA=')) || !parts.some((x) => x.startsWith('bili_jct='))) {
    throw new BiliError('缺少 SESSDATA 或 bili_jct，请重新扫码登录。', 'auth');
  }
  if (parts.some((part) => /\s/.test(part))) {
    throw new BiliError('Cookie 字段内部含空白，请重新扫码或提供原始编码值。', 'invalid');
  }
  return parts.join(';');
}

/** 从 cookie 里取某个字段的值。 */
export function cookieField(cookie: string, name: string): string | undefined {
  return cookie
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

export interface ClientOptions {
  /** cookie **用回调**：扫码登录后立刻生效，不用重建 client。 */
  cookie: () => string;
  /** 保存补齐后的 cookie（buvid 是 B 站给的，补完要落盘）。 */
  saveCookie?: (cookie: string) => void;
  fetcher?: typeof fetch;
  /** 单次请求超时（默认 15 秒）。 */
  timeoutMs?: number;
  /** 从「正常」进入风控冷却时回调一次（冷却期间再撞上不重复回调）。 */
  onRateLimit?: (state: RateGuardState) => void;
  /** 接口报登录失效（-101 / -111）时回调，用来触发 cookie 续期。 */
  onAuthError?: () => void;
  /** 时钟（测试用）。 */
  now?: () => number;
}

/* ---------------------------------------------------------------- 风控熔断 */

/**
 * 触发熔断的风控信号。**不含 -403**：-403 多半是「这个操作没权限」（比如投币），
 * 只说明那一个接口不行，不该把整个插件冻住。
 */
const RATE_CODES = [-352, -412, -509, 12051];
const RATE_HTTP = [412, 429];
/** 首次冷却 2 分钟，30 分钟内再撞就翻倍，封顶 30 分钟。 */
const RATE_BASE_SEC = 120;
const RATE_MAX_SEC = 30 * 60;
const RATE_STREAK_WINDOW_MS = 30 * 60_000;

export interface RateGuardState {
  cooling: boolean;
  /** 冷却结束时刻（毫秒时间戳）；不在冷却时为 0。 */
  until: number;
  remainingSec: number;
  /** 最近 30 分钟内撞风控的次数（决定下一次冷却多久）。 */
  hits: number;
  /** 最后一次触发的信号（`-352` / `HTTP 412` 之类）。 */
  lastSignal: string | null;
}

/**
 * 风控熔断器。
 *
 * B 站风控是「越撞越久」：被 -352 拦下后还每分钟轮询通知、私信、开播，
 * 只会把冷却期越拖越长。所以撞一次就让**所有 B 站接口请求**在冷却期内直接短路，
 * 不发出去。登录相关（扫码、续期）走 passport 域，不受影响 —— 风控期间也得能重新登录。
 */
export class RateGuard {
  private until = 0;
  private hits = 0;
  private lastHitAt = 0;
  private lastSignal: string | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** 记一次风控。返回 true = 这次是从「正常」进入冷却（调用方据此决定要不要通知）。 */
  trip(signal: string): boolean {
    const now = this.now();
    const wasCooling = this.until > now;
    if (now - this.lastHitAt > RATE_STREAK_WINDOW_MS) this.hits = 0;
    this.hits += 1;
    this.lastHitAt = now;
    this.lastSignal = signal;
    const sec = Math.min(RATE_MAX_SEC, RATE_BASE_SEC * 2 ** (this.hits - 1));
    this.until = Math.max(this.until, now + sec * 1000);
    return !wasCooling;
  }

  state(): RateGuardState {
    const now = this.now();
    const cooling = this.until > now;
    return {
      cooling,
      until: cooling ? this.until : 0,
      remainingSec: cooling ? Math.ceil((this.until - now) / 1000) : 0,
      hits: now - this.lastHitAt > RATE_STREAK_WINDOW_MS ? 0 : this.hits,
      lastSignal: this.lastSignal,
    };
  }

  /** 冷却中就直接抛 `rate`，请求不发出去。 */
  assertOpen(): void {
    const st = this.state();
    if (!st.cooling) return;
    const mins = Math.max(1, Math.ceil(st.remainingSec / 60));
    throw new BiliError(
      `B站风控冷却中（${st.lastSignal ?? '风控'}），还剩约 ${mins} 分钟。` +
        '这期间不要再调 B 站接口，先做别的，冷却结束会自动恢复。',
      'rate',
    );
  }
}

/** 这几个域名的请求受熔断约束（passport 登录/续期、CDN 素材不受）。 */
function guardedHost(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === 'api.bilibili.com' || h === 'api.vc.bilibili.com' || h === 'api.live.bilibili.com';
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- cookie 续期 */

/**
 * correspondPath 用的 RSA 公钥。
 *
 * B 站前端公开的常量（不是密钥），多个独立实现字节一致。
 */
const CORRESPOND_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;

/**
 * correspondPath = hex(RSA-OAEP-SHA256("refresh_" + 毫秒时间戳))。
 *
 * **OAEP 摘要必须显式写 sha256** —— node 默认是 sha1，服务端解不出来就回 404。
 * OAEP 带随机种子，同一个时间戳每次结果都不同，正常。
 */
export function correspondPath(ts: number): string {
  return publicEncrypt(
    { key: createPublicKey(CORRESPOND_PUBKEY), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(`refresh_${ts}`, 'utf8'),
  ).toString('hex');
}

/** 把 Set-Cookie 里的新值合进旧 cookie（cleanCookie 只留那五个字段，buvid 沿用旧的）。 */
export function mergeSetCookies(oldCookie: string, setCookies: string[]): string {
  const parts = new Map<string, string>();
  for (const part of String(oldCookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) parts.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const line of setCookies) {
    const first = String(line ?? '').split(';')[0];
    const i = first.indexOf('=');
    if (i <= 0) continue;
    const v = first.slice(i + 1).trim();
    if (v) parts.set(first.slice(0, i).trim(), v);
  }
  return cleanCookie([...parts].map(([k, v]) => `${k}=${v}`).join('; '));
}

export interface CookieRefreshResult {
  cookie: string;
  refreshToken: string;
  /** 第 4 步（作废旧凭据）是否成功。失败不影响新 cookie 生效。 */
  confirmed: boolean;
}

/** 一次原始请求的返回。 */
interface RawResult {
  data: any;
  cookies: string[];
}

export class BiliClient {
  private wbiKey: { key: string; at: number } | null = null;
  /** 补齐 buvid 后来，避免每次请求都去问一次。 */
  private sessionPrepared: { source: string; value: string } | null = null;
  readonly rateGuard: RateGuard;

  constructor(private readonly o: ClientOptions) {
    this.rateGuard = new RateGuard(o.now ?? Date.now);
  }

  /** 撞上风控：进熔断；从正常进入冷却时通知一次。 */
  private noteRate(signal: string): void {
    if (!this.rateGuard.trip(signal)) return;
    try {
      this.o.onRateLimit?.(this.rateGuard.state());
    } catch {
      /* 回调出错不影响请求本身的报错 */
    }
  }

  get loggedIn(): boolean {
    return Boolean(this.o.cookie());
  }

  private get fetcher(): typeof fetch {
    return this.o.fetcher ?? fetch;
  }

  /** 当前 cookie（补齐过 buvid 的版本）。 */
  currentCookie(): string {
    const source = this.o.cookie();
    return this.sessionPrepared?.source === source ? this.sessionPrepared.value : source;
  }

  private headers(withCookie: boolean, extra?: Record<string, string>): Headers {
    const h = new Headers({
      'User-Agent': USER_AGENT,
      Referer: REFERER,
      Accept: 'application/json, text/plain, */*',
      ...(extra ?? {}),
    });
    if (withCookie && this.currentCookie()) h.set('Cookie', this.currentCookie());
    return h;
  }

  /**
   * 发一次请求，**不跟随重定向**。
   *
   * 响应体上限 8MB：B 站正常响应是几十 KB，超过这个只可能是错误页或攻击载荷。
   */
  private async raw(
    url: string,
    init: RequestInit = {},
    signal?: AbortSignal,
    withCookie = true,
  ): Promise<RawResult> {
    const guarded = guardedHost(url);
    if (guarded) this.rateGuard.assertOpen();
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await this.fetcher(url, {
        ...init,
        headers: {
          ...Object.fromEntries(this.headers(withCookie)),
          ...Object.fromEntries(new Headers(init.headers)),
        },
        redirect: 'error',
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new BiliError('操作已取消。', 'network');
      throw new BiliError(
        'B站连接中断或超时。检查网络/代理后再试，不要连续重试。',
        'network',
      );
    }

    if (!response.ok) {
      // 412/429 是风控限流，和"请求本身有错"要分开 —— 前者该等，后者该改参数
      const kind = RATE_HTTP.includes(response.status) ? 'rate' : 'network';
      if (kind === 'rate' && guarded) this.noteRate(`HTTP ${response.status}`);
      throw new BiliError(`B站返回 HTTP ${response.status}`, kind);
    }

    const text = await response.text();
    if (text.length > 8 * 1024 * 1024) throw new BiliError('B站响应过大。', 'network');

    let data: any;
    try {
      data = parsePlatformJson(text);
    } catch {
      throw new BiliError('B站响应不是合法 JSON（可能被风控拦截）。', 'network');
    }
    return { data, cookies: response.headers.getSetCookie() };
  }

  /**
   * 调 `api.bilibili.com` 的接口，统一判 `code`。
   *
   * 错误码分三类（这个分类决定模型下一步该干什么）：
   *   -101 / -111  → 登录失效（去扫码）
   *   -352 / -412 / -509 / 12051 → 风控（等一会儿，别重试）
   *   其它         → 请求本身有问题（改参数）
   */
  async api(
    path: string,
    params: Record<string, string | number> = {},
    signal?: AbortSignal,
    opts: {
      withCookie?: boolean;
      form?: Record<string, string | number>;
      json?: unknown;
      origin?: string;
      referer?: string;
    } = {},
  ): Promise<any> {
    const base = opts.origin ?? API;
    const url = new URL(path, base);
    if (![API, PASSPORT, VC, LIVE_API].includes(url.origin)) throw new BiliError('请求目标无效。', 'invalid');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

    const reqInit: RequestInit = opts.json !== undefined
      ? {
          method: 'POST',
          headers: {
            Origin: 'https://live.bilibili.com',
            ...(opts.referer ? { Referer: opts.referer } : {}),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(opts.json),
        }
      : opts.form
        ? {
          method: 'POST',
          headers: {
            Origin: opts.referer
              ? (() => {
                  try {
                    return new URL(opts.referer).origin;
                  } catch {
                    return 'https://www.bilibili.com';
                  }
                })()
              : 'https://www.bilibili.com',
            ...(opts.referer ? { Referer: opts.referer } : {}),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(
            Object.entries(opts.form).map(([k, v]) => [k, String(v)]),
          ),
        }
        : opts.referer
          ? { headers: { Referer: opts.referer } }
          : {};

    const { data } = await this.raw(
      url.href,
      reqInit,
      signal,
      opts.withCookie !== false,
    );

    if (data.code !== 0) {
      const kind = [-101, -111].includes(data.code)
        ? 'auth'
        : [-352, -403, -412, -509, 12051].includes(data.code)
          ? 'rate'
          : 'rejected';
      if (RATE_CODES.includes(data.code) && guardedHost(url.href)) this.noteRate(String(data.code));
      if (kind === 'auth') {
        try {
          this.o.onAuthError?.();
        } catch {
          /* 同上 */
        }
      }
      throw new BiliError(
        `B站返回 ${data.code}：${String(data.message ?? '请求未获准').slice(0, 160)}`,
        kind,
      );
    }
    return data.data ?? data.result ?? {};
  }

  /* ---------------------------------------------------------------- 登录 */

  /**
   * 补齐 `buvid3` / `buvid4`。
   *
   * B 站会给新会话分配设备标识；**不能自己编** —— 伪造的 buvid 会被风控识别，
   * 表现是"某些接口莫名返回 -352"。所以缺就向 `/x/frontend/finger/spi` 要。
   *
   * 这个字段是「锦上添花」，不是发送的前提。拿不到就照常发 —— 真有问题
   * POST 那一步会给出明确错误码，比在这里把评论拦死有用得多。
   * （0.2.5 就是因为下面那条正则把 `buvid4` 里的 `+` `=` 判成非法，
   * 扫码登录后的账号所有评论都发不出去。）
   */
  async prepareSession(signal?: AbortSignal): Promise<void> {
    const source = this.o.cookie();
    if (!source) return;
    const value = cleanCookie(this.currentCookie());
    const parts = new Map(
      value.split(';').map((s) => {
        const [key, ...rest] = s.trim().split('=');
        return [key, rest.join('=')] as const;
      }),
    );

    if (parts.get('buvid3') && parts.get('buvid4')) return;

    let d: Record<string, unknown> = {};
    try {
      d = await this.api('/x/frontend/finger/spi', {}, signal);
    } catch {
      signal?.throwIfAborted();
      return; // 要不到就先不带 buvid 发，别在这里拦死
    }

    for (const [cookieKey, field] of [
      ['buvid3', 'b_3'],
      ['buvid4', 'b_4'],
    ] as const) {
      if (parts.get(cookieKey)) continue;
      const id = String(d[field] ?? '');
      // 只挡「会破坏 cookie 拼接」的字符（`;`、空白、引号、控制符）。
      // 值本身允许 base64：buvid4 实测就是 `...-L+vm2UgL2gLgfi0jMRiupw==` 这种形态。
      if (!/^[\w+/=.-]{8,400}$/.test(id) || /\s/.test(id)) continue;
      parts.set(cookieKey, id);
    }

    // 补齐期间用户可能重新扫码登录了 —— 那就别把旧值写回去
    if (this.o.cookie() !== source || signal?.aborted) return;

    const merged = cleanCookie([...parts].map(([k, v]) => `${k}=${v}`).join('; '));
    this.o.saveCookie?.(merged);
    this.sessionPrepared = { source: this.o.cookie(), value: merged };
  }

  /** 当前登录的账号。未登录抛 `auth`。 */
  async account(signal?: AbortSignal): Promise<Account> {
    if (!this.loggedIn) throw new BiliError('尚未登录，请先在面板扫码。', 'auth');
    const d = await this.api('/x/web-interface/nav', {}, signal);
    if (!d.isLogin) throw new BiliError('尚未登录或登录已失效，请扫码。', 'auth');
    return { id: numericId(d.mid), name: String(d.uname ?? '').slice(0, 80) };
  }

  /** 扫码：拿二维码内容。 */
  async qrGenerate(signal?: AbortSignal): Promise<{ url: string; key: string }> {
    const d = await this.api(
      '/x/passport-login/web/qrcode/generate',
      {},
      signal,
      { origin: PASSPORT, withCookie: false },
    );
    const u = new URL(String(d.url));
    if (u.protocol !== 'https:' || !u.hostname.endsWith('.bilibili.com')) {
      throw new BiliError('登录二维码地址异常', 'invalid');
    }
    return { url: u.href, key: String(d.qrcode_key) };
  }

  /**
   * 扫码轮询。
   *
   * 成功时 cookie 在**两个地方**：`Set-Cookie` 响应头和跳转 URL 的 query。
   * 只取一处会漏 —— 实测有时候只有 query 那份是完整的。
   */
  async qrPoll(
    key: string,
    signal?: AbortSignal,
  ): Promise<{
    status: 'waiting' | 'scanned' | 'expired' | 'error' | 'success';
    cookie?: string;
    /** 续期凭据：登录时只下发这一次，丢了就只能等 cookie 过期后重扫。 */
    refreshToken?: string;
  }> {
    const u = new URL('/x/passport-login/web/qrcode/poll', PASSPORT);
    u.searchParams.set('qrcode_key', key);
    const { data, cookies } = await this.raw(u.href, {}, signal, false);

    if (data.code !== 0) throw new BiliError('登录服务暂不可用', 'network');
    const d = data.data ?? {};
    const code = Number(d.code);
    if (code !== 0) {
      const status =
        code === 86038 ? 'expired' : code === 86090 ? 'scanned' : code === 86101 ? 'waiting' : 'error';
      return { status };
    }

    const parts = cookies.map((s) => s.split(';')[0]);
    if (d.url) {
      const back = new URL(String(d.url));
      for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID']) {
        if (back.searchParams.has(k) && !parts.some((x) => x.startsWith(`${k}=`))) {
          parts.push(`${k}=${back.searchParams.get(k)}`);
        }
      }
    }
    const refreshToken = String(d.refresh_token ?? '').trim();
    return {
      status: 'success',
      cookie: cleanCookie(parts.join('; ')),
      ...(/^[0-9A-Za-z_-]{8,200}$/.test(refreshToken) ? { refreshToken } : {}),
    };
  }

  /* ---------------------------------------------------------------- cookie 续期 */

  /**
   * 问 B 站「这份 cookie 要不要换了」。返回服务器时间戳，续期第 2 步要用它
   * （用本机时钟会因为时间漂移被判过期）。未登录抛 `auth`。
   */
  async cookieInfo(signal?: AbortSignal): Promise<{ refresh: boolean; timestamp: number }> {
    const csrf = this.cookieField('bili_jct');
    if (!csrf) throw new BiliError('没有登录 cookie，无法续期。', 'auth');
    const d = await this.api('/x/passport-login/web/cookie/info', { csrf }, signal, { origin: PASSPORT });
    return { refresh: Boolean(d.refresh), timestamp: Number(d.timestamp) || Date.now() };
  }

  /**
   * B 站官方的网页端 cookie 续期（四步）：
   *
   * 1. `cookie/info` 取服务器时间戳
   * 2. `www.bilibili.com/correspond/1/{correspondPath}` 返回 HTML，从 `<div id="1-name">` 取 refresh_csrf
   * 3. `cookie/refresh`：**旧** cookie + **旧** refresh_token → 新 cookie（Set-Cookie）+ 新 refresh_token
   * 4. `confirm/refresh`：**新** cookie 的 csrf + **旧** refresh_token → 作废旧凭据
   *
   * 第 3 步成功后新 cookie 就已生效，第 4 步失败也照样返回新凭据（`confirmed: false`）——
   * 旧的可能已经被服务端作废，丢了新的就只能重新扫码。
   *
   * 失败分类：登录已失效 → `auth`；refresh_token 与 cookie 不匹配（86095）→ `invalid`。
   */
  async refreshCookie(refreshToken: string, signal?: AbortSignal): Promise<CookieRefreshResult> {
    const token = String(refreshToken ?? '').trim();
    if (!token) throw new BiliError('没有续期凭据（refresh_token），只能重新扫码。', 'invalid');
    const oldCookie = cleanCookie(this.currentCookie());
    const csrf = cookieField(oldCookie, 'bili_jct') ?? '';

    const info = await this.cookieInfo(signal);

    const html = await this.rawText(`${WWW}/correspond/1/${correspondPath(info.timestamp)}`, oldCookie, signal);
    const refreshCsrf = html.match(/<div id="1-name">([^<]{1,200})<\/div>/)?.[1]?.trim();
    if (!refreshCsrf) throw new BiliError('续期失败：拿不到 refresh_csrf（登录可能已经失效）。', 'auth');

    const form = (o: Record<string, string>) => ({
      method: 'POST',
      headers: {
        Origin: WWW,
        Referer: REFERER,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(o),
    });

    const step3 = await this.raw(
      `${PASSPORT}/x/passport-login/web/cookie/refresh`,
      form({ csrf, refresh_csrf: refreshCsrf, source: 'main_web', refresh_token: token }),
      signal,
      true,
    );
    const code = Number(step3.data?.code);
    if (code !== 0) {
      if (code === 86095) {
        throw new BiliError('续期凭据和当前登录对不上（86095），需要重新扫码一次才能恢复自动续期。', 'invalid');
      }
      throw new BiliError(
        `续期失败：B站返回 ${code}：${String(step3.data?.message ?? '').slice(0, 120)}`,
        code === -101 ? 'auth' : 'rejected',
      );
    }
    const nextToken = String(step3.data?.data?.refresh_token ?? '').trim();
    if (!nextToken) throw new BiliError('续期失败：B站没有下发新的 refresh_token。', 'rejected');
    const nextCookie = mergeSetCookies(oldCookie, step3.cookies);
    const nextCsrf = cookieField(nextCookie, 'bili_jct') ?? '';
    if (!nextCsrf || nextCsrf === csrf) {
      throw new BiliError('续期失败：B站没有下发新的登录 cookie。', 'rejected');
    }

    let confirmed = false;
    try {
      const step4 = await this.raw(
        `${PASSPORT}/x/passport-login/web/confirm/refresh`,
        {
          ...form({ csrf: nextCsrf, refresh_token: token }),
          headers: {
            ...form({}).headers,
            Cookie: nextCookie,
          },
        },
        signal,
        false,
      );
      confirmed = Number(step4.data?.code) === 0;
    } catch {
      /* 新 cookie 已经生效；作废旧凭据失败不影响使用 */
    }
    return { cookie: nextCookie, refreshToken: nextToken, confirmed };
  }

  /**
   * 拿一个 www.bilibili.com 的 HTML 页面（只给续期第 2 步用）。
   * 不跟随重定向，上限 2MB。
   */
  private async rawText(url: string, cookie: string, signal?: AbortSignal): Promise<string> {
    const u = new URL(url);
    if (u.origin !== WWW) throw new BiliError('请求目标无效。', 'invalid');
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(u.href, {
        headers: { 'User-Agent': USER_AGENT, Referer: REFERER, Accept: 'text/html,*/*', Cookie: cookie },
        redirect: 'manual',
        signal: combined,
      });
    } catch {
      if (signal?.aborted) throw new BiliError('操作已取消。', 'network');
      throw new BiliError('B站连接中断或超时。', 'network');
    }
    if (response.status === 404) {
      throw new BiliError('续期失败：correspond 页面 404（时间戳过期或登录已失效）。', 'auth');
    }
    if (response.status !== 200) throw new BiliError(`B站返回 HTTP ${response.status}`, 'network');
    const text = await response.text();
    if (text.length > 2 * 1024 * 1024) throw new BiliError('B站响应过大。', 'network');
    return text;
  }

  /* ---------------------------------------------------------------- WBI 签名 */

  /**
   * WBI 签名。
   *
   * 钥匙来自 `nav` 的 `wbi_img`（两个 URL，取文件名去掉扩展名，拼成 64 字符，
   * 再按 `MIXIN` 重排出前 32 位）。**6 小时内复用**，过期自动刷新。
   */
  private async signedParams(
    params: Record<string, string | number>,
    signal?: AbortSignal,
  ): Promise<Record<string, string | number>> {
    if (!this.wbiKey || Date.now() - this.wbiKey.at > 6 * 3600_000) {
      const nav = await this.raw(`${API}/x/web-interface/nav`, {}, signal, true);
      const d = nav.data?.data ?? {};
      const original = ['img_url', 'sub_url']
        .map((k) => String(d.wbi_img?.[k] ?? '').split('/').pop()?.split('.')[0] ?? '')
        .join('');
      if (original.length !== 64) throw new BiliError('无法取得 B站请求签名，请稍后重试。', 'network');
      this.wbiKey = {
        key: MIXIN.map((i) => original[i]).join('').slice(0, 32),
        at: Date.now(),
      };
    }

    const p: Record<string, string | number> = { ...params, wts: Math.floor(Date.now() / 1000) };
    // 按 key 排序后拼 query；**值里要剔掉 !'()* 这几个字符**，否则签名对不上
    const query = Object.keys(p)
      .sort()
      .map(
        (k) =>
          `${encodeURIComponent(k)}=${encodeURIComponent(
            String(p[k]).replace(/[!'()*]/g, ''),
          )}`,
      )
      .join('&');
    return {
      ...p,
      w_rid: createHash('md5').update(query + this.wbiKey.key).digest('hex'),
    };
  }

  /** 需要签名的接口（搜索、播放地址、字幕、UP主投稿）。 */
  async wbi(
    path: string,
    params: Record<string, string | number>,
    signal?: AbortSignal,
  ): Promise<any> {
    return this.api(path, await this.signedParams(params, signal), signal);
  }

  /**
   * 只要签名，不发请求。
   *
   * 发评论要**先签名、再核对账号**、最后才 POST —— 顺序不能倒：
   * 签名本身会触发一次 `nav` 请求，如果它跟发送之间账号变了，
   * 评论会落到另一个号上。所以调用方需要"先拿签名，核对完再发"。
   */
  async signGuest(
    params: Record<string, string | number>,
    signal?: AbortSignal,
  ): Promise<Record<string, string | number>> {
    return this.signedParams(params, signal);
  }

  /* ---------------------------------------------------------------- 通知 */

  /**
   * 收通知。**`reply` 和 `at` 是两条独立通道**。
   *
   * `reply` 是"有人回复了我的评论"，`at` 是"有人 @ 了我"。
   * 只收一路就会漏掉一半 —— 而且 `reply` 这一路**包括别人回复我自己发的评论**，
   * 这正是"发完评论后要能收到后续对话"的地方。
   *
   * 游标是 `{id, time}` 二元组：只传时间会重复拉取，只传 id 会跳过。
   */
  async notifications(
    lane: 'reply' | 'at',
    accountId: string,
    cursor?: { id: string; time: number },
    signal?: AbortSignal,
  ): Promise<NotificationPage> {
    const d = await this.api(
      `/x/msgfeed/${lane}`,
      cursor ? { id: cursor.id, [lane === 'at' ? 'at_time' : 'reply_time']: cursor.time } : {},
      signal,
    );

    const items: NotificationPage['items'] = [];
    for (const r of d.items ?? []) {
      const i = r.item ?? {};
      // business_id：1=视频、11=动态、17=动态评论。其它（如直播、专栏）这里不收
      if (![1, 11, 17].includes(i.business_id) || !i.source_id || !i.subject_id) continue;
      const parent = numericId(i.source_id);
      const root = i.root_id && String(i.root_id) !== '0' ? numericId(i.root_id) : parent;
      // `target_id` 是**被回复那条评论**的 id（楼中楼场景下 root 是楼根、不是它）。
      // 有就用它算「距我那条评论多久」，没有就退回 root / 楼里最后一条自己的评论。
      const replyTo = i.target_id && String(i.target_id) !== '0' ? numericId(i.target_id) : undefined;
      items.push({
        id: `bilibili:${accountId}:${parent}`,
        accountId,
        authorId: String(r.user?.mid ?? ''),
        author: String(r.user?.nickname ?? '').replace(/<[^>]*>/g, '').slice(0, 80),
        text: String(i.source_content ?? '').replace(/<[^>]*>/g, '').slice(0, 8000),
        target: { oid: numericId(i.subject_id), type: i.business_id as 1 | 11 | 17, root, parent },
        occurredAt: Number(r[lane === 'at' ? 'at_time' : 'reply_time'] ?? 0),
        status: 'pending',
        notificationType: lane === 'at' ? 'mention' : 'reply',
        ...(replyTo ? { replyToId: replyTo } : {}),
        ...(typeof i.uri === 'string' && /^https:\/\/(www\.)?bilibili\.com\//.test(i.uri)
          ? { url: i.uri }
          : {}),
      });
    }

    const c = d.cursor;
    return {
      items,
      ...(c?.id && c?.time ? { cursor: { id: String(c.id), time: Number(c.time) } } : {}),
      done: Boolean(c?.is_end) || !(d.items ?? []).length,
    };
  }

  /* ---------------------------------------------------------------- 资产 */

  /**
   * 只允许 B 站媒体域名。
   *
   * 字幕、封面、视频流全走这个校验。**不是过虑**：这些 URL 来自接口响应，
   * 一个被污染的响应就能让插件去请求任意地址。
   */
  assertAssetUrl(input: string): string {
    const raw = String(input ?? '');
    const u = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      !['hdslb.com', 'bilivideo.com', 'bilivideo.cn'].some((h) => u.hostname.endsWith(`.${h}`))
    ) {
      throw new BiliError('素材地址不属于B站媒体域名。', 'invalid');
    }
    return u.href;
  }

  /** 拉一份 B 站媒体域上的 JSON（字幕文件）。 */
  async assetJson(url: string, signal?: AbortSignal): Promise<any> {
    return (await this.raw(this.assertAssetUrl(url), {}, signal, false)).data;
  }

  /**
   * 拿二进制响应（弹幕 seg.so 的 protobuf 体）。
   *
   * 上限 4MB：一段弹幕通常几十 KB，超了只可能是风控页或攻击载荷。
   * 带 cookie（会员弹幕更多），但不判 code —— 它不是 JSON，调用方自己解码。
   */
  async bytes(url: string, signal?: AbortSignal): Promise<Uint8Array> {
    const guarded = guardedHost(url);
    if (guarded) this.rateGuard.assertOpen();
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.fetcher(url, {
      headers: Object.fromEntries(this.headers(true)),
      redirect: 'error',
      signal: combined,
    });
    if (!response.ok && response.status !== 304) {
      const kind = RATE_HTTP.includes(response.status) ? 'rate' : 'network';
      if (kind === 'rate' && guarded) this.noteRate(`HTTP ${response.status}`);
      throw new BiliError(`B站返回 HTTP ${response.status}`, kind);
    }
    const buf = await response.arrayBuffer();
    if (buf.byteLength > 4 * 1024 * 1024) throw new BiliError('B站响应过大。', 'network');
    return new Uint8Array(buf);
  }

  /** 从当前 cookie 里取一个字段的值（私信发消息要 `DedeUserID` 和 `bili_jct`）。 */
  cookieField(name: string): string {
    for (const part of this.currentCookie().split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
    }
    return '';
  }

  /* ------------------------------------------------------------ 短链与番剧解析 */

  /**
   * 受控展开 B 站短链接（b23.tv / bili2233.cn）。
   *
   * 仅跟最多 3 跳且不带 cookie；每一跳都校验目标域名属于 B 站白名单，防止 SSRF。
   */
  async resolveShortUrl(input: string, signal?: AbortSignal): Promise<string> {
    const match = String(input ?? '').match(/https?:\/\/(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z_-]+/i);
    if (!match) throw new BiliError('不是有效的 B 站短链接。', 'invalid');

    let current = match[0];
    for (let hop = 0; hop < 3; hop += 1) {
      const u = new URL(current);
      if (!ALLOWED_REDIRECT_HOST(u.hostname)) {
        throw new BiliError('短链跳转目标不属于 B 站域名，已拒绝。', 'invalid');
      }
      const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let resp: Response;
      try {
        resp = await this.fetcher(u.href, {
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'manual',
          signal: combined,
        });
      } catch {
        if (signal?.aborted) throw new BiliError('操作已取消。', 'network');
        throw new BiliError('展开 B 站短链接失败或超时，请稍后再试。', 'network');
      }
      const loc = resp.headers.get('location');
      if (resp.status >= 300 && resp.status < 400 && loc) {
        const next = new URL(loc, u.href);
        if (!ALLOWED_REDIRECT_HOST(next.hostname)) {
          throw new BiliError('短链跳转目标不属于 B 站域名，已拒绝。', 'invalid');
        }
        current = next.href;
        if (!isBiliShortUrl(current)) return current;
        continue;
      }
      return current;
    }
    throw new BiliError('短链跳转次数过多，无法解析。', 'invalid');
  }

  /**
   * 番剧 ep/ss 标识换取可读取的 BV/av 号。
   *
   * 走 `/pgc/view/web/season`（响应主体在 `result` 字段）；ep 精准定位该集，ss 默认取第一集。
   */
  async resolveBangumi(
    ref: { kind: 'ep' | 'ss'; id: string },
    signal?: AbortSignal,
  ): Promise<{ bvid: string; aid: string; title: string; epId?: string }> {
    const params = ref.kind === 'ep' ? { ep_id: ref.id } : { season_id: ref.id };
    const result = await this.api('/pgc/view/web/season', params, signal);
    const episodes: any[] = Array.isArray(result?.episodes) ? result.episodes : [];
    const pick =
      ref.kind === 'ep'
        ? episodes.find((e) => String(e?.id ?? e?.ep_id ?? '') === ref.id)
        : episodes.find((e) => e?.bvid || e?.aid) ?? episodes[0];
    if (!pick) {
      throw new BiliError(`找不到番剧 ${ref.kind}${ref.id} 对应的剧集。`, 'invalid');
    }
    const bvid = String(pick.bvid ?? '').trim();
    const aid = pick.aid ? numericId(pick.aid) : bvid ? bv2av(bvid) ?? '' : '';
    if (!bvid && !aid) {
      throw new BiliError(`番剧 ${ref.kind}${ref.id} 缺少可用的 BV/av 编号。`, 'invalid');
    }
    const title = String(pick.share_copy || pick.long_title || pick.title || result?.title || '').slice(0, 200);
    return {
      bvid: bvid || `av${aid}`,
      aid,
      title,
      ...(pick.id ? { epId: String(pick.id) } : {}),
    };
  }

  /**
   * 把各种 B 站视频输入（短链、分享文案、番剧 ep/ss、完整链接、BV/av）统一成标准编号或链接。
   *
   * 普通 BV / av / 完整视频链接**零网络开销**直接返回。
   */
  async resolveVideoInput(input: string, signal?: AbortSignal): Promise<string> {
    let s = String(input ?? '').trim();
    if (!s) return s;

    // 1. 短链接（包括手机端分享文案里夹带的 b23.tv）
    if (isBiliShortUrl(s)) {
      s = await this.resolveShortUrl(s, signal);
    } else if (/https?:\/\/[^\s]*bilibili\.com\/[^\s]+/i.test(s) && !/^https?:\/\//i.test(s)) {
      // 分享文案里夹带完整链接：直接把 URL 摘出来
      const m = s.match(/https?:\/\/[^\s]+/i);
      if (m) s = m[0];
    }

    // 2. 番剧 ep/ss → 映射为对应剧集的 bvid（或 av 号）
    const bangumi = parseBangumiId(s);
    if (bangumi) {
      const resolved = await this.resolveBangumi(bangumi, signal);
      return resolved.bvid;
    }

    return s;
  }
}
