import { besasRepository } from "../repositories/besas.repository.js";
import { AppError } from "../utils/errors.js";
import { normalizeTempAdjustments, normalizeTempUnavailability } from "../utils/besaTempSchedule.js";

export const besasService = {
  async listBesas() {
    return besasRepository.list();
  },

  async createBesa(payload: unknown) {
    return besasRepository.create(payload);
  },

  async updateBesa(besaId: string, payload: unknown) {
    return besasRepository.update(besaId, payload);
  },

  async updateOfficeHours(besaId: string, payload: unknown) {
    return besasRepository.updateOfficeHours(besaId, payload);
  },

  // Replaces tempAdjustments and/or tempUnavailability with cleaned-up copies of what was sent.
  async updateTempSchedule(besaId: string, payload: unknown) {
    const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const updates: { tempAdjustments?: TempAdjustment[]; tempUnavailability?: TempUnavailability[] } = {};
    if (Array.isArray(body.tempAdjustments)) {
      updates.tempAdjustments = normalizeTempAdjustments(body.tempAdjustments);
    }
    if (Array.isArray(body.tempUnavailability)) {
      updates.tempUnavailability = normalizeTempUnavailability(body.tempUnavailability);
    }
    if (Object.keys(updates).length === 0) {
      throw new AppError("Send tempAdjustments and/or tempUnavailability as arrays.", 400);
    }
    return besasRepository.updateTempSchedule(besaId, updates);
  },

  // Asks the Firebase Function to change a BESA's weekly hours on Google Calendar (the source
  // of their office hours) from `date` on. Body, times in HH:mm:
  //   { action: "change", date, from: { start, end }, to: { start, end } }  (action may be omitted)
  //   { action: "remove", date, from }   weekly slot stops on that weekday
  //   { action: "add", date, to }        new weekly slot on that weekday
  //   { action: "removeAll", date }      all of the BESA's weekly hours stop
  async requestPermanentChange(besaId: string, payload: unknown) {
    const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const readSlot = (value: unknown) => {
      const slot = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      const valid = (time: unknown): time is string => typeof time === "string" && /^\d{2}:\d{2}$/.test(time);
      return valid(slot.start) && valid(slot.end) && slot.start < slot.end ? { start: slot.start, end: slot.end } : null;
    };
    if (body.action === "setSchedule") {
      return this.requestScheduleChange(besaId, body);
    }
    const action = body.action === "remove" || body.action === "add" || body.action === "removeAll" ? body.action : "change";
    const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : "";
    const from = readSlot(body.from);
    const to = readSlot(body.to);
    const needsFrom = action === "change" || action === "remove";
    const needsTo = action === "change" || action === "add";
    if (!date || (needsFrom && !from) || (needsTo && !to)) {
      throw new AppError(
        "Send date (YYYY-MM-DD) plus from (change/remove) and to (change/add) slots with start before end (HH:mm).",
        400,
      );
    }

    return besasRepository.createPermanentChangeRequest({
      ...(await this.requestIdentity(besaId)),
      date,
      action,
      ...(needsFrom && from ? { from } : {}),
      ...(needsTo && to ? { to } : {}),
      status: "pending",
      createdAt: new Date().toISOString(),
    });
  },

  // The BESA fields every change request carries; the Firebase Function finds their events by email.
  async requestIdentity(besaId: string) {
    const besa = (await besasRepository.list()).find((entry) => entry.id === besaId) as Record<string, unknown> | undefined;
    if (!besa) {
      throw new AppError("BESA not found.", 404);
    }
    if (typeof besa.email !== "string" || !besa.email.trim()) {
      throw new AppError("This BESA has no email, so their Google Calendar events can't be found.", 400);
    }
    return { besaId, email: besa.email.trim().toLowerCase(), name: typeof besa.name === "string" ? besa.name : "" };
  },

  // Set a BESA's weekly hours for startDate..endDate (inclusive; null = no end). The Firebase
  // Function makes their "{Name}'s Availability" series on Google Calendar match, then re-syncs
  // officeHourSchedules. Every day empty = no hours in that range (also how a schedule is deleted).
  // `replaces` is the old range when editing a schedule, so dates dropped from it are cleared.
  async requestScheduleChange(besaId: string, body: Record<string, unknown>) {
    const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
    const isTime = (value: unknown): value is string => typeof value === "string" && /^\d{2}:\d{2}$/.test(value);
    const readRange = (value: unknown) => {
      const range = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      if (!isDate(range.startDate) || !(range.endDate === null || range.endDate === undefined || isDate(range.endDate))) return null;
      const endDate = isDate(range.endDate) ? range.endDate : null;
      return endDate && endDate < range.startDate ? null : { startDate: range.startDate, endDate };
    };

    const range = readRange(body);
    if (!range) {
      throw new AppError("Send startDate (YYYY-MM-DD) and endDate (YYYY-MM-DD on or after it, or null for no end).", 400);
    }
    const replaces = body.replaces === undefined || body.replaces === null ? null : readRange(body.replaces);
    if (body.replaces && !replaces) {
      throw new AppError("replaces must be { startDate, endDate } like the schedule itself.", 400);
    }

    const rawHours = body.officeHours && typeof body.officeHours === "object" ? (body.officeHours as Record<string, unknown>) : {};
    const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    const officeHours: Record<string, { available: boolean; timeSlots: Array<{ start: string; end: string }> }> = {};
    for (const day of days) {
      const hours = rawHours[day] && typeof rawHours[day] === "object" ? (rawHours[day] as Record<string, unknown>) : {};
      const slots = Array.isArray(hours.timeSlots) ? hours.timeSlots : [];
      const timeSlots = slots.map((value: unknown) => {
        const slot = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
        if (!isTime(slot.start) || !isTime(slot.end) || slot.start >= slot.end) {
          throw new AppError(`Every ${day} time slot needs a start before its end (HH:mm).`, 400);
        }
        return { start: slot.start, end: slot.end };
      }).sort((a, b) => a.start.localeCompare(b.start));
      if (timeSlots.some((slot, index) => index > 0 && slot.start < timeSlots[index - 1].end)) {
        throw new AppError(`The ${day} time slots overlap.`, 400);
      }
      const available = hours.available !== false && timeSlots.length > 0;
      officeHours[day] = { available, timeSlots: available ? timeSlots : [] };
    }

    return besasRepository.createPermanentChangeRequest({
      ...(await this.requestIdentity(besaId)),
      action: "setSchedule",
      ...range,
      officeHours,
      ...(replaces ? { replaces } : {}),
      status: "pending",
      createdAt: new Date().toISOString(),
    });
  },

  async getPermanentChangeRequest(requestId: string) {
    return besasRepository.getPermanentChangeRequest(requestId);
  },

  async deleteBesa(besaId: string) {
    await besasRepository.delete(besaId);
  },
};
