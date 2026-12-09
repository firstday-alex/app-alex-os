// Which meetings Alex has prepped, or marked as needing none (Meetings tab). Only the
// event id, the day, the mark and when: nothing about the meeting or who is in it.

export const MEETING_PREP_KEY = "meetings/prep.json";
export const MARKS = ["prepped", "notNeeded"];
const KEEP_DAYS = 21;

export class MeetingPrepStore {
  constructor(backend) {
    this.backend = backend;
  }

  async read() {
    return (await this.backend.get(MEETING_PREP_KEY)) ?? { marks: {} };
  }

  /** Mark one meeting; status null clears the mark. Marks older than three weeks are dropped. */
  async mark({ id, dayKey, status, todayKey }) {
    if (!id || typeof id !== "string" || id.length > 300) throw Object.assign(new Error("A meeting id is needed."), { status: 400 });
    if (status != null && !MARKS.includes(status)) throw Object.assign(new Error(`Mark must be one of ${MARKS.join(", ")}, or null.`), { status: 400 });
    if (dayKey != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(dayKey))) throw Object.assign(new Error("dayKey must be YYYY-MM-DD."), { status: 400 });
    const doc = await this.read();
    const marks = { ...(doc.marks ?? {}) };
    if (status) marks[id] = { status, dayKey: dayKey ?? null, at: new Date().toISOString() };
    else delete marks[id];
    if (todayKey) {
      const cutoff = new Date(Date.parse(`${todayKey}T00:00:00Z`) - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      for (const [k, v] of Object.entries(marks)) if (v.dayKey && v.dayKey < cutoff) delete marks[k];
    }
    const next = { marks, updatedAt: new Date().toISOString() };
    await this.backend.set(MEETING_PREP_KEY, next);
    return next;
  }
}
