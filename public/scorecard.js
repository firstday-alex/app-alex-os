// The sprint scorecard's words: the retro lines for a week, each against the week before.
// Plain code, shared with the tests; app.js draws the page (Team › Sprint scorecard).
//
// Every line names the number and, where there is one, what to do about it (Alex's rule:
// every flag actionable). A line only appears when it says something.

export const pct = (n, of) => (of ? Math.round((100 * n) / of) : null);

const firstName = (n) => String(n ?? "").split(/\s+/)[0];
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const change = (now, before, unit = "%") => {
  if (now == null || before == null) return "";
  const d = now - before;
  if (Math.abs(d) < 5) return ` (about the same as the week before, ${before}${unit})`;
  return ` (${d > 0 ? "up" : "down"} from ${before}${unit} the week before)`;
};

/**
 * @param card  a week's scorecard (src/delta/sprint-scorecard.js)
 * @param prev  the week before's, or null
 * @returns [{ tone: "good"|"warn"|"bad"|"", text }]
 */
export function retroLines(card, prev = null) {
  if (!card) return [];
  const out = [];
  const say = pct(card.committedDone, card.committed);
  const sayBefore = prev ? pct(prev.committedDone, prev.committed) : null;
  if (card.committed) {
    out.push({
      tone: say >= 80 ? "good" : say >= 60 ? "warn" : "bad",
      text: `Did ${card.committedDone} of ${card.committed} planned tickets (${say}%)${change(say, sayBefore)}.${say < 60 ? " Plan less on Monday, or cut earlier in the week." : ""}`,
    });
  }
  if (card.added) {
    const share = pct(card.added, card.committed + card.added);
    out.push({
      tone: share > 33 ? "warn" : "",
      text: `${plural(card.added, "ticket", "tickets")} came in after Monday (${share}% of the sprint), ${card.addedDone} done.${share > 33 ? " More than a third arrived mid-sprint: ask what could have been planned, or keep room for it." : ""}`,
    });
  }
  if (card.carried) {
    const who = (card.people ?? []).filter((p) => p.notDone).map((p) => `${firstName(p.name)} ${p.notDone}`).join(", ");
    out.push({ tone: card.carried >= 5 ? "bad" : "warn", text: `${plural(card.carried, "ticket", "tickets")} carried into the next sprint${who ? `: ${who}` : ""}. Cut, split or re-scope them before they carry again.` });
  } else if (card.carried == null && card.notDone) {
    out.push({ tone: "", text: `${plural(card.notDone, "ticket is", "tickets are")} still open; they carry over unless finished or moved out by Monday.` });
  }
  if (card.dropped) out.push({ tone: "", text: `${plural(card.dropped, "ticket", "tickets")} left the sprint without being done.` });
  if (card.total) {
    const rock = pct(card.onRock, card.total);
    const rockBefore = prev?.total ? pct(prev.onRock, prev.total) : null;
    out.push({
      tone: rock >= 70 ? "good" : rock >= 50 ? "warn" : "bad",
      text: `${rock}% of the sprint was on a rock${change(rock, rockBefore)}.${rock < 50 ? " Most of the work moved no rock: set ROCK on the tickets, or ask why they were picked." : ""}`,
    });
  }
  const behind = (card.people ?? []).filter((p) => p.committed >= 2 && p.committedDone / p.committed < 0.5);
  if (behind.length) {
    out.push({ tone: "warn", text: `Finished under half of what they planned: ${behind.map((p) => `${firstName(p.name)} ${p.committedDone} of ${p.committed}`).join(", ")}. Worth a word in the 1:1: too much planned, or blocked?` });
  }
  return out;
}

/** The retro as text to paste: the week, then a line each. */
export function retroText(card, prev = null, { weekLabel = card?.week } = {}) {
  const lines = retroLines(card, prev);
  return [`Sprint retro, week of ${weekLabel}${card?.partial ? " (so far)" : ""}`, ...lines.map((l) => `• ${l.text}`)].join("\n");
}
