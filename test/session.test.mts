import assert from 'node:assert/strict';
import { constants, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { BiliClient, correspondPath, mergeSetCookies, RateGuard } from '../src/core/client.ts';
import { LoginKeeper } from '../src/social/login-keeper.ts';

const COOKIE = 'SESSDATA=old%2Csess;bili_jct=oldjct;DedeUserID=42;buvid3=b3;buvid4=b4';

function json(body: unknown, init: { status?: number; setCookie?: string[] } = {}): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const c of init.setCookie ?? []) headers.append('set-cookie', c);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

test('RateGuard 冷却时长逐次翻倍、封顶 30 分钟，30 分钟不再撞就重新计数', () => {
  let now = 1_000_000;
  const g = new RateGuard(() => now);
  assert.equal(g.trip('-352'), true);
  assert.equal(g.state().remainingSec, 120);
  assert.equal(g.trip('-352'), false, '冷却中再撞不算「进入冷却」');
  assert.equal(g.state().remainingSec, 240);
  for (let i = 0; i < 10; i += 1) g.trip('-412');
  assert.equal(g.state().remainingSec, 30 * 60);
  assert.throws(() => g.assertOpen(), /风控冷却中（-412）/);

  now += 31 * 60_000;
  assert.equal(g.state().cooling, false);
  g.assertOpen();
  g.trip('HTTP 412');
  assert.equal(g.state().remainingSec, 120, '隔了 30 分钟再撞，从 2 分钟重新开始');
});

test('BiliClient 撞 -352 后短路所有 api 请求，-403 不触发熔断，passport 不受影响', async () => {
  let now = 5_000_000;
  const calls: string[] = [];
  const replies: Record<string, unknown> = {
    '/x/web-interface/popular': { code: -352, message: 'risk' },
    '/x/v2/reply/action': { code: -403, message: '没权限' },
    '/x/passport-login/web/qrcode/generate': { code: 0, data: { url: 'https://passport.bilibili.com/h5?x=1', qrcode_key: 'k' } },
  };
  let rateEvents = 0;
  const client = new BiliClient({
    cookie: () => COOKIE,
    now: () => now,
    onRateLimit: () => (rateEvents += 1),
    fetcher: (async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      return json(replies[path] ?? { code: 0, data: {} });
    }) as typeof fetch,
  });

  await assert.rejects(client.api('/x/v2/reply/action'), /-403/);
  assert.equal(client.rateGuard.state().cooling, false);

  await assert.rejects(client.api('/x/web-interface/popular'), /-352/);
  assert.equal(client.rateGuard.state().cooling, true);
  assert.equal(rateEvents, 1);

  const before = calls.length;
  await assert.rejects(client.api('/x/web-interface/nav'), /冷却中/);
  await assert.rejects(client.bytes('https://api.bilibili.com/x/v2/dm/web/seg.so?oid=1'), /冷却中/);
  assert.equal(calls.length, before, '冷却期间请求根本没有发出去');

  await client.qrGenerate();
  assert.equal(calls.at(-1), '/x/passport-login/web/qrcode/generate');

  now += 3 * 60_000;
  await client.api('/x/web-interface/nav');
  assert.equal(calls.at(-1), '/x/web-interface/nav');
});

test('BiliClient 报 -101 时回调 onAuthError', async () => {
  let n = 0;
  const client = new BiliClient({
    cookie: () => COOKIE,
    onAuthError: () => (n += 1),
    fetcher: (async () => json({ code: -101, message: '账号未登录' })) as typeof fetch,
  });
  await assert.rejects(client.api('/x/web-interface/nav'), /-101/);
  assert.equal(n, 1);
});

test('correspondPath 是 256 位 hex，每次不同（OAEP 随机种子）', () => {
  const a = correspondPath(1700000000000);
  const b = correspondPath(1700000000000);
  assert.match(a, /^[0-9a-f]{256}$/);
  assert.notEqual(a, b);
});

test('correspondPath 用的是 OAEP-SHA256（换一把自己的钥匙验证填充方式）', async () => {
  // 公钥写死在源码里没法解密验证；这里只确认 node 的 sha256 OAEP 能被同参数解开，
  // 防止有人把 oaepHash 删掉（默认 sha1，服务端会回 404）。
  const { privateDecrypt, publicEncrypt } = await import('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const enc = publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from('refresh_1'),
  );
  const dec = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    enc,
  );
  assert.equal(dec.toString(), 'refresh_1');
  const src = (await import('node:fs')).readFileSync(new URL('../src/core/client.ts', import.meta.url), 'utf8');
  assert.match(src, /oaepHash: 'sha256'/);
});

test('mergeSetCookies 用新值覆盖登录字段、保留 buvid、丢掉无关字段', () => {
  const merged = mergeSetCookies(COOKIE, [
    'SESSDATA=new%2Csess; Path=/; Domain=bilibili.com; HttpOnly; Secure',
    'bili_jct=newjct; Path=/; Domain=bilibili.com',
    'DedeUserID__ckMd5=abc; Path=/',
    'sid=xyz; Path=/',
  ]);
  assert.equal(merged, 'SESSDATA=new%2Csess;bili_jct=newjct;DedeUserID=42;buvid3=b3;buvid4=b4');
});

test('refreshCookie 走完四步：旧 token 进、新 token 出，第 4 步用新 csrf + 旧 token', async () => {
  const seen: Array<{ url: string; body?: string; cookie?: string }> = [];
  const client = new BiliClient({
    cookie: () => COOKIE,
    fetcher: (async (url: string, init: RequestInit = {}) => {
      const h = new Headers(init.headers);
      seen.push({ url, body: init.body ? String(init.body) : undefined, cookie: h.get('cookie') ?? undefined });
      const u = new URL(url);
      if (u.pathname === '/x/passport-login/web/cookie/info') {
        assert.equal(u.searchParams.get('csrf'), 'oldjct');
        return json({ code: 0, data: { refresh: true, timestamp: 1700000000000 } });
      }
      if (u.pathname.startsWith('/correspond/1/')) {
        assert.match(u.pathname, /^\/correspond\/1\/[0-9a-f]{256}$/);
        return new Response('<html><div id="1-name">rcsrf123</div></html>', { status: 200 });
      }
      if (u.pathname === '/x/passport-login/web/cookie/refresh') {
        return json(
          { code: 0, data: { refresh_token: 'newtoken' } },
          { setCookie: ['SESSDATA=new; Path=/', 'bili_jct=newjct; Path=/'] },
        );
      }
      if (u.pathname === '/x/passport-login/web/confirm/refresh') return json({ code: 0 });
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch,
  });

  const r = await client.refreshCookie('oldtoken');
  assert.deepEqual(r, {
    cookie: 'SESSDATA=new;bili_jct=newjct;DedeUserID=42;buvid3=b3;buvid4=b4',
    refreshToken: 'newtoken',
    confirmed: true,
  });
  const step3 = new URLSearchParams(seen[2].body);
  assert.equal(step3.get('csrf'), 'oldjct');
  assert.equal(step3.get('refresh_csrf'), 'rcsrf123');
  assert.equal(step3.get('refresh_token'), 'oldtoken');
  assert.equal(step3.get('source'), 'main_web');
  const step4 = new URLSearchParams(seen[3].body);
  assert.equal(step4.get('csrf'), 'newjct');
  assert.equal(step4.get('refresh_token'), 'oldtoken');
  assert.match(seen[3].cookie ?? '', /SESSDATA=new;/);
});

test('refreshCookie 遇到 86095 报 invalid（凭据不匹配），不当成登录失效', async () => {
  const client = new BiliClient({
    cookie: () => COOKIE,
    fetcher: (async (url: string) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/cookie/info')) return json({ code: 0, data: { refresh: true, timestamp: 1 } });
      if (p.startsWith('/correspond/')) return new Response('<div id="1-name">x</div>');
      return json({ code: 86095, message: 'refresh_csrf 错误或 refresh_token 与 cookie 不匹配' });
    }) as typeof fetch,
  });
  await assert.rejects(client.refreshCookie('t'), (e: any) => e.kind === 'invalid' && /86095/.test(e.message));
});

function keeperWith(over: {
  info?: () => Promise<{ refresh: boolean; timestamp: number }>;
  refresh?: () => Promise<{ cookie: string; refreshToken: string; confirmed: boolean }>;
  token?: string;
}) {
  let now = 1_700_000_000_000;
  let cookie = COOKIE;
  const saved: unknown[] = [];
  const expired: string[] = [];
  const counts = { info: 0, refresh: 0 };
  const client = {
    rateGuard: new RateGuard(() => now),
    cookieInfo: async () => {
      counts.info += 1;
      return over.info ? over.info() : { refresh: false, timestamp: 1 };
    },
    refreshCookie: async () => {
      counts.refresh += 1;
      return over.refresh ? over.refresh() : { cookie: 'SESSDATA=n;bili_jct=n2', refreshToken: 'nt', confirmed: true };
    },
  };
  const keeper = new LoginKeeper({
    client: client as any,
    cookie: () => cookie,
    refreshToken: () => over.token ?? 'tok',
    save: (r) => saved.push(r),
    onExpired: (m) => expired.push(m),
    log: () => {},
    now: () => now,
  });
  return {
    keeper,
    client,
    saved,
    expired,
    counts,
    advance: (ms: number) => (now += ms),
    setCookie: (c: string) => (cookie = c),
  };
}

test('LoginKeeper 平时 6 小时查一次，B站说要换才换', async () => {
  let refresh = false;
  const k = keeperWith({ info: async () => ({ refresh, timestamp: 1 }) });
  await k.keeper.tick();
  assert.equal(k.counts.info, 1);
  assert.equal(k.counts.refresh, 0);
  k.advance(60 * 60_000);
  await k.keeper.tick();
  assert.equal(k.counts.info, 1, '一小时内不重复查');
  refresh = true;
  k.advance(6 * 3600_000);
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 1);
  assert.equal(k.saved.length, 1);
  assert.ok(k.keeper.status().lastRefreshAt);
});

test('LoginKeeper 遇到登录失效立刻试续期，20 分钟内不重复', async () => {
  const k = keeperWith({});
  await k.keeper.tick();
  k.keeper.noteAuthError();
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 1, '有 auth 错误时即使 refresh=false 也续');
  k.keeper.noteAuthError();
  k.advance(5 * 60_000);
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 1);
  k.advance(20 * 60_000);
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 2);
});

test('LoginKeeper cookie 彻底失效只提醒一次，重扫换了 cookie 后恢复', async () => {
  const err = Object.assign(new Error('账号未登录'), { kind: 'auth' });
  const k = keeperWith({ info: async () => Promise.reject(err) });
  await k.keeper.tick();
  assert.equal(k.expired.length, 1);
  assert.equal(k.keeper.status().needsRescan, true);
  k.advance(7 * 3600_000);
  k.keeper.noteAuthError();
  await k.keeper.tick();
  assert.equal(k.counts.info, 1, '同一份失效 cookie 不再去问');
  assert.equal(k.expired.length, 1);

  k.setCookie('SESSDATA=fresh;bili_jct=fresh');
  assert.equal(k.keeper.status().needsRescan, false);
});

test('LoginKeeper 凭据对不上（invalid）不报登录失效，也不再拿它重试', async () => {
  const err = Object.assign(new Error('86095'), { kind: 'invalid' });
  const k = keeperWith({
    info: async () => ({ refresh: true, timestamp: 1 }),
    refresh: async () => Promise.reject(err),
  });
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 1);
  assert.equal(k.expired.length, 0);
  assert.equal(k.keeper.status().hasToken, false);
  k.advance(7 * 3600_000);
  await k.keeper.tick();
  assert.equal(k.counts.refresh, 1);
  assert.match(k.keeper.status().lastResult ?? '', /重新扫码/);
});

test('LoginKeeper 风控冷却中不动', async () => {
  const k = keeperWith({});
  k.client.rateGuard.trip('-352');
  await k.keeper.tick();
  assert.equal(k.counts.info, 0);
});
