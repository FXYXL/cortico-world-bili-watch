/**
 * date-key.ts — 按时区缓存的轻量日期/时刻格式化工具。
 *
 * Node.js 每次 `new Intl.DateTimeFormat(...)` 都会在 C++ ICU 堆外分配一组时区日历对象；
 * 若放在循环或 500ms 面板轮询热路径里反复新建，JS heapUsed 几乎不涨，但进程 RSS
 * 会以每秒数十 MB 的速度飙升并绕过 V8 GC，最终触发 OOM/卡死。按时区缓存实例即可彻底根除。
 */

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const hourFormatters = new Map<string, Intl.DateTimeFormat>();
const hmFormatters = new Map<string, Intl.DateTimeFormat>();

function getDayFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = dayFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormatters.set(timezone, fmt);
  }
  return fmt;
}

function getHourFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = hourFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      hourCycle: 'h23',
    });
    hourFormatters.set(timezone, fmt);
  }
  return fmt;
}

function getHmFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = hmFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    hmFormatters.set(timezone, fmt);
  }
  return fmt;
}

/** 返回指定时区下的 YYYY-MM-DD 日期键；时区非法时回落 ISO 前 10 位。 */
export function dayKeyInTimezone(date: string | number | Date, timezone: string): string {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return typeof date === 'string' ? date.slice(0, 10) : '';
  try {
    return getDayFormatter(timezone).format(d);
  } catch {
    return typeof date === 'string' ? date.slice(0, 10) : d.toISOString().slice(0, 10);
  }
}

/** 返回指定时区下的 24 小时制小时数（0-23）。 */
export function hourInTimezone(date: Date, timezone: string): number {
  return Number(getHourFormatter(timezone).format(date)) % 24;
}

/** 返回指定时区下当天的第几分钟（0-1439）；时区非法时返回 undefined。 */
export function minutesInTimezone(date: Date, timezone: string): number | undefined {
  try {
    const parts = getHmFormatter(timezone).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const h = Number(get('hour')) % 24;
    const m = Number(get('minute'));
    if (!Number.isFinite(h) || !Number.isFinite(m)) return undefined;
    return h * 60 + m;
  } catch {
    return undefined;
  }
}
