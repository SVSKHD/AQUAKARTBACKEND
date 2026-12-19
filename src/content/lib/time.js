import { fromZonedWallClock, toZonedWallClock } from "../../utils/cron.js";

// Calendar dates ("YYYY-MM-DD") and slot times ("HH:MM") in the configured
// time zone (Asia/Kolkata by default).

export const localDate = (instant, timeZone) =>
  toZonedWallClock(new Date(instant), timeZone).toISOString().slice(0, 10);

export const addDays = (date, days) => {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

// The instant at which the wall clock in `timeZone` shows `date` `hhmm`.
export const slotInstant = (date, hhmm, timeZone) =>
  fromZonedWallClock(new Date(`${date}T${hhmm}:00.000Z`), timeZone);

// Monday of the week, first and last day of the month (YYYY-MM-DD).
export const weekStart = (date) => {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 Sunday
  return addDays(date, -((day + 6) % 7)); // Monday
};

export const monthStart = (date) => `${date.slice(0, 7)}-01`;
export const monthEnd = (date) => {
  const next = new Date(`${monthStart(date)}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  next.setUTCDate(0);
  return next.toISOString().slice(0, 10);
};
