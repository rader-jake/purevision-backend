// Small, dependency-free time-zone helpers (no Google or database imports, so they're easy to test).
// Everything is "wall clock in the shop's time zone" <-> a real instant (Date).

export const DEFAULT_TZ = "America/Chicago";

/** Wall-clock parts of an instant in a zone: { y, m, d, hh, mm, date: "YYYY-MM-DD", time: "HH:MM" }. */
export function zonedParts(date, tz = DEFAULT_TZ) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(date).reduce((o, x) => (o[x.type] = Number(x.value), o), {});
  const pad = (n) => String(n).padStart(2, "0");
  return {
    y: p.year, m: p.month, d: p.day, hh: p.hour, mm: p.minute, ss: p.second,
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

/**
 * Turns a wall-clock date + time in a zone into a real instant. DST-safe (the older routes hardcoded
 * "-05:00", which is an hour off once DST ends). `hour` may be fractional-free; add minutes separately.
 */
export function zonedToDate(dateStr, hour = 0, tz = DEFAULT_TZ) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wanted = Date.UTC(y, m - 1, d, hour);
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), tz);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
    guess += wanted - shown;
  }
  return new Date(guess);
}

/** "YYYY-MM-DD" + "HH:MM" in a zone → Date. */
export function zonedDateTime(dateStr, hhmm, tz = DEFAULT_TZ) {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(zonedToDate(dateStr, h, tz).getTime() + m * 60_000);
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** True for a real calendar date (rejects 2026-02-31). */
export function isRealDate(dateStr) {
  if (!DATE_RE.test(dateStr || "")) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Minutes since midnight for "HH:MM". */
export const minutesOf = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** "10:30" → "10:30 AM", "14:00" → "2 PM". */
export function friendlyTime(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

/** "2026-12-22" → "Tue, Dec 22". Works on the calendar date alone, so no zone is involved. */
export function friendlyDay(dateStr, { long = false } = {}) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: long ? "long" : "short", month: long ? "long" : "short", day: "numeric",
  });
}

/** Adds days to a "YYYY-MM-DD". */
export function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Whole days from one YYYY-MM-DD to another. */
export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
