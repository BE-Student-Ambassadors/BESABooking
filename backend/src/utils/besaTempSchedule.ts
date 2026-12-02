// Backend copy of src/functions/besaTempSchedule.ts; keep the two in sync.
// Helpers for a BESA's dated weekly schedules and temporary, date-specific changes. Two kinds
// of temporary change are stored on the Besas doc alongside officeHourSchedules:
//   - tempAdjustments:    replacement office hours for one date (e.g. working 1-5 instead of 9-12)
//   - tempUnavailability: time the BESA is out on one date, all day or a window (e.g. dentist)
// For a given date, a tempAdjustment replaces that weekday's office hours, and
// tempUnavailability is then subtracted on top of whichever hours apply.
//
// Weekly hours are dated: officeHourSchedules holds weekly patterns that each apply between a
// start and an end date (e.g. fall quarter, then winter quarter). A date no schedule covers has
// no office hours (breaks), and a BESA without schedules has none at all. The undated
// officeHours field on the doc is not used for availability.

const HHMM = /^\d{2}:\d{2}$/;

const DAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

const hhmmToMinutes = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
};

// Today's date as YYYY-MM-DD in local time (avoids the UTC shift from toISOString).
export const getLocalDateString = (date: Date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export const generateTempId = () => Math.random().toString(36).slice(2, 11);

// "2026-10-05" -> "monday"
export const getDayKeyForDate = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return DAY_KEYS[new Date(y, (m ?? 1) - 1, d ?? 1, 12).getDay()];
};

const readEntries = (raw: unknown) =>
  (Array.isArray(raw) ? raw : []).flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const entry = value as Record<string, unknown>;
    return typeof entry.date === "string" ? [entry] : [];
  });

const readCommonFields = (entry: Record<string, unknown>) => ({
  id: typeof entry.id === "string" ? entry.id : generateTempId(),
  date: entry.date as string,
  createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
  ...(typeof entry.reason === "string" && entry.reason.trim() ? { reason: entry.reason.trim() } : {}),
  // Set by the Google Calendar sync (Firebase Functions); kept so admin saves don't strip it.
  ...(entry.source === "calendar" ? { source: "calendar" as const } : {}),
  ...(typeof entry.calendarEventId === "string" ? { calendarEventId: entry.calendarEventId } : {}),
});

// Coerce whatever is stored in Firestore into clean entries; malformed ones are dropped.
export const normalizeTempUnavailability = (raw: unknown): TempUnavailability[] =>
  readEntries(raw).map((entry) => {
    const start = typeof entry.start === "string" ? entry.start : "";
    const end = typeof entry.end === "string" ? entry.end : "";
    const allDay = !!entry.allDay || !HHMM.test(start) || !HHMM.test(end);
    return { ...readCommonFields(entry), allDay, ...(allDay ? {} : { start, end }) };
  });

const readSlots = (raw: unknown) =>
  (Array.isArray(raw) ? raw : []).flatMap((slot: unknown) => {
    const s = (slot || {}) as Record<string, unknown>;
    if (typeof s.start !== "string" || typeof s.end !== "string" || !HHMM.test(s.start) || !HHMM.test(s.end)) return [];
    return [{ id: typeof s.id === "string" ? s.id : generateTempId(), start: s.start, end: s.end }];
  }).sort((a, b) => a.start.localeCompare(b.start));

// An adjustment with no time slots means no office hours that day (only site-made ones;
// the calendar sync never writes those). Malformed entries are dropped.
export const normalizeTempAdjustments = (raw: unknown): TempAdjustment[] =>
  readEntries(raw).flatMap((entry) => {
    const timeSlots = readSlots(entry.timeSlots);
    if (timeSlots.length === 0 && entry.source === "calendar") return [];
    if (timeSlots.length === 0 && !Array.isArray(entry.timeSlots)) return [];
    const temporarySlots = Array.isArray(entry.temporarySlots)
      ? { temporarySlots: readSlots(entry.temporarySlots).map(({ start, end }) => ({ start, end })) }
      : {};
    return [{ ...readCommonFields(entry), timeSlots, ...temporarySlots }];
  });

const sortKey = (entry: TempUnavailability | TempAdjustment) =>
  "timeSlots" in entry ? entry.timeSlots[0]?.start ?? "" : entry.allDay ? "" : entry.start ?? "";

export const sortByDate = <T extends TempUnavailability | TempAdjustment>(entries: T[]): T[] =>
  entries.slice().sort((a, b) => a.date.localeCompare(b.date) || sortKey(a).localeCompare(sortKey(b)));

// Upcoming = today or later; past entries are only shown in the log (most recent first).
export const splitByDate = <T extends TempUnavailability | TempAdjustment>(entries: T[] = [], today = getLocalDateString()) => {
  const sorted = sortByDate(entries);
  return {
    upcoming: sorted.filter((entry) => entry.date >= today),
    past: sorted.filter((entry) => entry.date < today).reverse(),
  };
};

export const getEntriesForDate = <T extends TempUnavailability | TempAdjustment>(entries: T[] = [], date: string) =>
  sortByDate(entries.filter((entry) => entry.date === date));

// True when two lists cover the same time ranges (ignores ids and order).
export const sameSlots = (a: Array<{ start: string; end: string }>, b: Array<{ start: string; end: string }>) => {
  const key = (slots: Array<{ start: string; end: string }>) =>
    slots.map((slot) => `${slot.start}-${slot.end}`).sort().join(",");
  return key(a) === key(b);
};

const YMD = /^\d{4}-\d{2}-\d{2}$/;

// Accepts { available, timeSlots } or the older { start, end } per day; any other day is off.
export const normalizeWeeklyHours = (raw: unknown): Record<string, DayHours> =>
  Object.fromEntries(DAY_KEYS.map((day) => {
    const hours = (raw && typeof raw === "object" ? (raw as Record<string, unknown>)[day] : null) as Record<string, unknown> | null;
    if (hours && Array.isArray(hours.timeSlots)) {
      return [day, { available: !!hours.available, timeSlots: readSlots(hours.timeSlots) }];
    }
    if (hours && typeof hours.start === "string" && typeof hours.end === "string" && HHMM.test(hours.start) && HHMM.test(hours.end)) {
      return [day, { available: true, timeSlots: [{ id: generateTempId(), start: hours.start, end: hours.end }] }];
    }
    return [day, { available: false, timeSlots: [] }];
  }));

// Entries without a valid start date, or ending before they start, are dropped.
export const normalizeOfficeHourSchedules = (raw: unknown): OfficeHourSchedule[] =>
  (Array.isArray(raw) ? raw : []).flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const entry = value as Record<string, unknown>;
    if (typeof entry.startDate !== "string" || !YMD.test(entry.startDate)) return [];
    const endDate = typeof entry.endDate === "string" && YMD.test(entry.endDate) ? entry.endDate : null;
    if (endDate && endDate < entry.startDate) return [];
    return [{
      id: typeof entry.id === "string" ? entry.id : generateTempId(),
      startDate: entry.startDate,
      endDate,
      officeHours: normalizeWeeklyHours(entry.officeHours),
      ...(typeof entry.label === "string" && entry.label.trim() ? { label: entry.label.trim() } : {}),
      ...(entry.source === "calendar" ? { source: "calendar" as const } : {}),
      ...(Array.isArray(entry.calendarEventIds)
        ? { calendarEventIds: entry.calendarEventIds.filter((id): id is string => typeof id === "string") }
        : {}),
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
    }];
  }).sort((a, b) => a.startDate.localeCompare(b.startDate));

export const scheduleCoversDate = (schedule: OfficeHourSchedule, date: string) =>
  schedule.startDate <= date && (!schedule.endDate || date <= schedule.endDate);

// Every schedule whose date range includes the date.
export const getSchedulesForDate = (schedules: OfficeHourSchedule[] = [], date: string) =>
  schedules.filter((schedule) => scheduleCoversDate(schedule, date));

type ScheduledBesa = {
  officeHourSchedules?: OfficeHourSchedule[];
  tempAdjustments?: TempAdjustment[];
};

/**
 * A BESA's usual (weekly) hours on a YYYY-MM-DD date, ignoring tempAdjustments: the weekday's
 * hours from every schedule covering the date, merged. outOfSchedule is true when no
 * schedule covers the date, so they're out that day.
 */
export const getWeeklyHoursForDate = (besa: ScheduledBesa, date: string): DayHours & { outOfSchedule: boolean } => {
  const day = getDayKeyForDate(date);
  const covering = getSchedulesForDate(besa.officeHourSchedules, date);
  const unique = new Map(
    covering
      .flatMap((schedule) => (schedule.officeHours[day]?.available ? schedule.officeHours[day].timeSlots : []))
      .map((slot) => [`${slot.start}-${slot.end}`, slot])
  );
  const timeSlots = [...unique.values()].sort((a, b) => a.start.localeCompare(b.start));
  return { available: timeSlots.length > 0, timeSlots, outOfSchedule: covering.length === 0 };
};

/**
 * The office hours that apply to a BESA on a specific YYYY-MM-DD date:
 * a tempAdjustment for that date if one exists (a site-made one wins over calendar-made ones),
 * otherwise the weekday hours of the schedule covering that date (none outside every schedule).
 * (tempUnavailability is not applied here; check it with isBlockedByUnavailability.)
 */
export const getEffectiveDayHours = (
  besa: ScheduledBesa,
  date: string
): DayHours & { adjusted: boolean; outOfSchedule: boolean } => {
  // A site-made change decides that day on its own; calendar-made ones only apply without one
  const forDate = getEntriesForDate(besa.tempAdjustments, date);
  const siteMade = forDate.filter((adj) => adj.source !== "calendar");
  const adjustments = siteMade.length > 0 ? siteMade : forDate;
  if (adjustments.length > 0) {
    // The same slot can come from both a site-made and a calendar-made adjustment
    const unique = new Map(adjustments.flatMap((adj) => adj.timeSlots).map((slot) => [`${slot.start}-${slot.end}`, slot]));
    const timeSlots = [...unique.values()].sort((a, b) => a.start.localeCompare(b.start));
    return { available: timeSlots.length > 0, timeSlots, adjusted: true, outOfSchedule: false };
  }
  return { ...getWeeklyHoursForDate(besa, date), adjusted: false };
};

/**
 * True when a tempUnavailability entry makes the BESA unavailable for any part of
 * [startMinutes, endMinutes) on the given YYYY-MM-DD date.
 * If endMinutes <= startMinutes the window is treated as a single instant.
 */
export const isBlockedByUnavailability = (
  entries: TempUnavailability[] | undefined,
  date: string,
  startMinutes: number,
  endMinutes: number
) => {
  const effectiveEnd = Math.max(endMinutes, startMinutes + 1);
  return (entries || []).some((entry) => {
    if (entry.date !== date) return false;
    if (entry.allDay || !entry.start || !entry.end) return true;
    return hhmmToMinutes(entry.start) < effectiveEnd && startMinutes < hhmmToMinutes(entry.end);
  });
};
