import { useState } from 'react';
import { CalendarRange, Edit3, Loader2, Plus, Trash2 } from 'lucide-react';
import { generateTempId, getLocalDateString, scheduleCoversDate } from '../../../functions/besaTempSchedule.ts';

// A BESA's dated weekly schedules (officeHourSchedules), e.g. one per quarter. Dates outside
// every schedule (breaks) have no office hours. Schedules live on Google Calendar as
// "{Name}'s Availability" series: adding, editing or deleting one here sends a setSchedule
// request that the Firebase Function applies to the calendar, and the sync then rewrites
// officeHourSchedules.

const ORDERED_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const SHORT_DAY: Record<string, string> = {
  monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu', friday: 'Fri', saturday: 'Sat', sunday: 'Sun',
};

type Range = { startDate: string; endDate: string | null };

// What the site sends: the weekly hours for startDate..endDate (inclusive). Every day empty =
// no hours in that range. `replaces` is the schedule's old range when editing one.
export type ScheduleSave = Range & {
  officeHours: Record<string, { available: boolean; timeSlots: Array<{ start: string; end: string }> }>;
  replaces?: Range;
};

type DraftSlot = { id: string; start: string; end: string };
type Draft = {
  editing: OfficeHourSchedule | null; // null = new schedule
  startDate: string;
  endDate: string; // '' = no end date
  days: Record<string, DraftSlot[]>;
  error: string;
};

const parseDate = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
};

const formatDate = (date: string) =>
  parseDate(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

const formatTime = (time24: string) => {
  const [hours, minutes] = time24.split(':').map(Number);
  const suffix = hours >= 12 ? 'PM' : 'AM';
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${suffix}`;
};

const shiftDate = (date: string, days: number) => {
  const value = parseDate(date);
  value.setDate(value.getDate() + days);
  return getLocalDateString(value);
};

// The calendar has nowhere to keep a name, so label by the quarter the schedule starts in
const quarterLabel = (startDate: string) => {
  const date = parseDate(startDate);
  const month = date.getMonth(); // 0 = January
  const season = month <= 2 ? 'Winter' : month <= 5 ? 'Spring' : month <= 7 ? 'Summer' : 'Fall';
  return `${season} ${date.getFullYear()}`;
};

const emptyDays = (): Record<string, DraftSlot[]> => Object.fromEntries(ORDERED_DAYS.map(day => [day, []]));

export default function OfficeHourSchedulesList({
  besaName,
  schedules,
  legacy = false,
  onSave,
}: {
  besaName: string;
  schedules: OfficeHourSchedule[];
  legacy?: boolean; // the BESA still uses undated weekly hours (no officeHourSchedules yet)
  onSave: (schedule: ScheduleSave) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState('');

  const today = getLocalDateString();
  const sorted = schedules.slice().sort((a, b) => a.startDate.localeCompare(b.startDate));
  const shown = sorted.filter(schedule => !schedule.endDate || schedule.endDate >= today);
  const endedCount = sorted.length - shown.length;
  // Out this week: no schedule covers any of the next seven days (a weekend between two
  // schedules alone doesn't count)
  const outThisWeek = [0, 1, 2, 3, 4, 5, 6].every(offset =>
    !sorted.some(schedule => scheduleCoversDate(schedule, shiftDate(today, offset))));

  // Gaps between the schedules still shown, and after the last one. Calendar-made schedules
  // start and end on their first and last day with hours, so a Friday-to-Monday handoff leaves
  // a weekend gap: only list a gap that skips a weekday one of its neighbours works.
  const gaps: Array<{ from: string; to: string }> = [];
  let coveredUntil: string | null = shown.length > 0 ? shown[0].endDate : null;
  let previous: OfficeHourSchedule | null = shown[0] ?? null;
  const worksOn = (schedule: OfficeHourSchedule | null, date: string) => {
    const day = ORDERED_DAYS[(parseDate(date).getDay() + 6) % 7];
    return !!schedule?.officeHours[day]?.available && schedule.officeHours[day].timeSlots.length > 0;
  };
  shown.slice(1).forEach(schedule => {
    if (coveredUntil && schedule.startDate > shiftDate(coveredUntil, 1)) {
      const from = shiftDate(coveredUntil, 1);
      const to = shiftDate(schedule.startDate, -1);
      let missesWork = false;
      for (let date = from, count = 0; date <= to && count < 7 && !missesWork; date = shiftDate(date, 1), count += 1) {
        missesWork = worksOn(previous, date) || worksOn(schedule, date);
      }
      if (missesWork) gaps.push({ from, to });
    }
    previous = schedule;
    if (coveredUntil !== null) coveredUntil = !schedule.endDate || schedule.endDate > coveredUntil ? schedule.endDate : coveredUntil;
  });

  const startNew = () => {
    // Start the day after the last schedule ends (or today), with no hours yet
    const lastEnd = shown.length > 0 ? coveredUntil : null;
    const startDate = lastEnd && lastEnd >= today ? shiftDate(lastEnd, 1) : today;
    setDraft({ editing: null, startDate, endDate: '', days: emptyDays(), error: '' });
  };

  const startEdit = (schedule: OfficeHourSchedule) => setDraft({
    editing: schedule,
    startDate: schedule.startDate,
    endDate: schedule.endDate || '',
    days: Object.fromEntries(ORDERED_DAYS.map(day => [
      day,
      schedule.officeHours[day]?.available
        ? schedule.officeHours[day].timeSlots.map(slot => ({ id: generateTempId(), start: slot.start, end: slot.end }))
        : [],
    ])),
    error: '',
  });

  const updateDay = (day: string, slots: DraftSlot[]) =>
    draft && setDraft({ ...draft, days: { ...draft.days, [day]: slots }, error: '' });

  const run = async (message: string, schedule: ScheduleSave) => {
    setSaving(message);
    const ok = await onSave(schedule);
    setSaving('');
    return ok;
  };

  const submit = async () => {
    if (!draft) return;
    const endDate = draft.endDate || null;
    let error = '';
    if (!draft.startDate) error = 'Pick a start date.';
    else if (endDate && endDate < draft.startDate) error = 'The end date must be on or after the start date.';
    for (const day of ORDERED_DAYS) {
      if (error) break;
      const slots = draft.days[day].slice().sort((a, b) => a.start.localeCompare(b.start));
      if (slots.some(slot => !slot.start || !slot.end || slot.start >= slot.end)) {
        error = `${SHORT_DAY[day]}: every time slot needs an end after its start.`;
      } else if (slots.some((slot, index) => index > 0 && slot.start < slots[index - 1].end)) {
        error = `${SHORT_DAY[day]}: time slots overlap.`;
      }
    }
    if (!error && ORDERED_DAYS.every(day => draft.days[day].length === 0)) {
      error = 'Add at least one time slot, or delete the schedule instead.';
    }
    if (error) {
      setDraft({ ...draft, error });
      return;
    }

    const officeHours = Object.fromEntries(ORDERED_DAYS.map(day => {
      const timeSlots = draft.days[day]
        .map(({ start, end }) => ({ start, end }))
        .sort((a, b) => a.start.localeCompare(b.start));
      return [day, { available: timeSlots.length > 0, timeSlots }];
    }));
    const editing = draft.editing;
    setDraft(null);
    const ok = await run(`Updating ${besaName}'s schedule on Google Calendar…`, {
      startDate: draft.startDate,
      endDate,
      officeHours,
      ...(editing ? { replaces: { startDate: editing.startDate, endDate: editing.endDate } } : {}),
    });
    if (!ok) setDraft({ ...draft, error: '' });
  };

  const remove = async (schedule: OfficeHourSchedule) => {
    const range = `${formatDate(schedule.startDate)} – ${schedule.endDate ? formatDate(schedule.endDate) : 'no end date'}`;
    if (!window.confirm(`Delete ${besaName}'s schedule for ${range}? They'll have no office hours on those dates, and their weekly events on Google Calendar for those dates will be removed.`)) return;
    await run(`Removing ${besaName}'s schedule from Google Calendar…`, {
      startDate: schedule.startDate,
      endDate: schedule.endDate,
      officeHours: Object.fromEntries(ORDERED_DAYS.map(day => [day, { available: false, timeSlots: [] }])),
    });
  };

  // Other schedules the draft's range overlaps; their hours on those dates get replaced
  const overlapping = draft
    ? shown.filter(schedule =>
      schedule !== draft.editing &&
      (!draft.endDate || schedule.startDate <= draft.endDate) &&
      (!schedule.endDate || draft.startDate <= schedule.endDate))
    : [];

  return (
    <div className="mt-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 text-xs text-gray-500">
          <CalendarRange className="h-4 w-4 flex-shrink-0 text-gray-400" />
          {legacy ? (
            <span>
              The weekly hours above apply to every week. To set hours for a date range instead (e.g. one
              quarter), add a dated schedule. It's saved as "{besaName}'s Availability" events on Google
              Calendar, and dates outside every schedule then have no office hours.
            </span>
          ) : (
            <span>
              Weekly hours apply only between each schedule's start and end dates. On dates outside every
              schedule, this BESA has no office hours and can't be booked. Changes here update their
              "{besaName}'s Availability" events on Google Calendar.
            </span>
          )}
        </div>
        {!draft && !saving && (
          <button
            onClick={startNew}
            className="flex flex-shrink-0 items-center gap-1 px-3 py-1 text-blue-600 hover:bg-blue-50 rounded-lg text-sm font-medium"
          >
            <Plus className="h-3 w-3" />
            <span>Add schedule</span>
          </button>
        )}
      </div>

      {saving && (
        <p className="flex items-center gap-2 text-sm text-blue-700 bg-blue-50 rounded-lg px-3 py-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          {saving}
        </p>
      )}

      {outThisWeek && schedules.length > 0 && (
        <p className="text-sm font-medium text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
          No schedule covers this week, so they're out.
        </p>
      )}

      {draft && (
        <div className="border border-blue-300 rounded-lg p-3 space-y-3 bg-blue-50/30">
          <div className="text-sm font-semibold text-gray-900">{draft.editing ? 'Edit schedule' : 'New schedule'}</div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-gray-600">
              Start date
              <input
                type="date"
                value={draft.startDate}
                onChange={e => setDraft({ ...draft, startDate: e.target.value, error: '' })}
                className="block mt-1 px-2 py-1 border border-gray-300 rounded text-sm"
              />
            </label>
            <label className="text-xs text-gray-600">
              End date (last day)
              <input
                type="date"
                value={draft.endDate}
                min={draft.startDate}
                onChange={e => setDraft({ ...draft, endDate: e.target.value, error: '' })}
                className="block mt-1 px-2 py-1 border border-gray-300 rounded text-sm"
              />
            </label>
            {draft.endDate && (
              <button
                onClick={() => setDraft({ ...draft, endDate: '', error: '' })}
                className="text-xs text-gray-500 hover:text-gray-700 underline pb-1.5"
              >
                No end date
              </button>
            )}
            {!draft.endDate && <span className="text-xs text-gray-500 pb-1.5">No end date: runs until changed.</span>}
          </div>

          <div className="space-y-2">
            {ORDERED_DAYS.map(day => (
              <div key={day} className="flex flex-wrap items-center gap-2">
                <span className="w-10 text-sm font-medium text-gray-700">{SHORT_DAY[day]}</span>
                {draft.days[day].length === 0 && <span className="text-xs text-gray-400">No hours</span>}
                {draft.days[day].map(slot => (
                  <span key={slot.id} className="flex items-center gap-1">
                    <input
                      type="time"
                      value={slot.start}
                      onChange={e => updateDay(day, draft.days[day].map(entry => (entry.id === slot.id ? { ...entry, start: e.target.value } : entry)))}
                      className="px-2 py-1 border border-gray-300 rounded text-xs"
                    />
                    <span className="text-xs text-gray-500">to</span>
                    <input
                      type="time"
                      value={slot.end}
                      onChange={e => updateDay(day, draft.days[day].map(entry => (entry.id === slot.id ? { ...entry, end: e.target.value } : entry)))}
                      className="px-2 py-1 border border-gray-300 rounded text-xs"
                    />
                    <button
                      onClick={() => updateDay(day, draft.days[day].filter(entry => entry.id !== slot.id))}
                      className="p-1 text-red-500 hover:bg-red-50 rounded"
                      aria-label="Remove time slot"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                <button
                  onClick={() => {
                    const last = draft.days[day][draft.days[day].length - 1];
                    const start = last ? last.end : '09:00';
                    const [h, m] = start.split(':').map(Number);
                    const end = `${String(Math.min(h + 1, 23)).padStart(2, '0')}:${String(h >= 23 ? 59 : m).padStart(2, '0')}`;
                    updateDay(day, [...draft.days[day], { id: generateTempId(), start, end }]);
                  }}
                  className="flex items-center gap-1 text-blue-600 hover:bg-blue-50 rounded px-2 py-1 text-xs"
                >
                  <Plus className="h-3 w-3" />
                  <span>Add</span>
                </button>
              </div>
            ))}
          </div>

          <p className="text-xs text-gray-500">
            Once saved, the dates shown are the first and last days with hours (e.g. a range starting on a
            Sunday with no Sunday hours shows from Monday). The hours are the same.
          </p>
          {overlapping.length > 0 && (
            <p className="text-xs text-amber-700">
              This range overlaps {overlapping.map(schedule => quarterLabel(schedule.startDate)).join(', ')}. On the
              overlapping dates, these hours replace that schedule's.
            </p>
          )}
          {draft.error && <p className="text-sm text-red-600">{draft.error}</p>}

          <div className="flex justify-end gap-2">
            <button onClick={() => setDraft(null)} className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-lg">
              Cancel
            </button>
            <button
              onClick={() => void submit()}
              className="px-3 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm"
            >
              Save to Google Calendar
            </button>
          </div>
        </div>
      )}

      {shown.length === 0 && !draft && !legacy && (
        <p className="text-sm text-gray-500">No current or upcoming schedules.</p>
      )}

      {shown.map(schedule => {
        const current = scheduleCoversDate(schedule, today);
        const workingDays = ORDERED_DAYS.filter(day => schedule.officeHours[day]?.available && schedule.officeHours[day].timeSlots.length > 0);
        return (
          <div key={schedule.id} className={`border rounded-lg p-3 ${current ? 'border-blue-300 bg-blue-50/40' : 'border-gray-200'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <div>
                <div className="text-sm font-semibold text-gray-900">{schedule.label || quarterLabel(schedule.startDate)}</div>
                <div className="text-sm text-gray-700">
                  {formatDate(schedule.startDate)} – {schedule.endDate ? formatDate(schedule.endDate) : 'no end date'}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${current ? 'text-blue-700 bg-blue-100' : 'text-gray-600 bg-gray-100'}`}>
                  {current ? 'Current' : 'Upcoming'}
                </span>
                {!draft && !saving && (
                  <>
                    <button
                      onClick={() => startEdit(schedule)}
                      className="p-1 text-blue-600 hover:bg-blue-50 rounded"
                      aria-label="Edit schedule"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      onClick={() => void remove(schedule)}
                      className="p-1 text-red-500 hover:bg-red-50 rounded"
                      aria-label="Delete schedule"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>
            {workingDays.length === 0 ? (
              <p className="text-sm text-gray-500">No weekly hours.</p>
            ) : (
              <ul className="space-y-1">
                {workingDays.map(day => (
                  <li key={day} className="flex gap-3 text-sm">
                    <span className="w-10 font-medium text-gray-700">{SHORT_DAY[day]}</span>
                    <span className="text-gray-600">
                      {schedule.officeHours[day].timeSlots.map(slot => `${formatTime(slot.start)} – ${formatTime(slot.end)}`).join(', ')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}

      {gaps.map(gap => (
        <p key={gap.from} className="text-sm text-gray-500 italic">
          Out from {formatDate(gap.from)} to {formatDate(gap.to)} (no schedule).
        </p>
      ))}
      {coveredUntil && (
        <p className="text-sm text-gray-500 italic">Out after {formatDate(coveredUntil)} until a new schedule is added.</p>
      )}

      {endedCount > 0 && (
        <p className="text-xs text-gray-400">{endedCount} ended schedule{endedCount === 1 ? '' : 's'} not shown.</p>
      )}
    </div>
  );
}
