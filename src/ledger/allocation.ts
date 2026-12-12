import { sorted } from "../values.js";
import type { Contract, Period } from "./terms.js";
import type { Session } from "./decisions.js";

type Interval = { from: number; to: number };
interface Split extends Interval {
  sessions: string[];
  count: number;
  stage: "use" | "overlap";
}
interface Uncertain extends Interval {
  sessions: string[];
  confirmed: number;
  possible: number;
}

function edges(allowed: Interval, sessions: Session[]) {
  const points = new Set([allowed.from, allowed.to]);
  const add = (point: number) => {
    if (point > allowed.from && point < allowed.to) {
      points.add(point);
    }
  };
  for (const row of sessions) {
    add(row.from);
    add(row.to);
    for (const segment of row.attendance?.segments ?? []) {
      add(segment.from);
      add(segment.to);
    }
  }
  return [...points].sort((a, b) => a - b);
}

/** Wristband evidence gives the actual head count per stretch; the recorded
 * group size only applies when no scans were received for the session. */
function attend(row: Session, from: number, to: number) {
  const segment = row.attendance?.segments.find(item => item.from <= from && to <= item.to);
  return row.attendance ? { present: segment?.present ?? 0, possible: segment?.possible ?? 0 } : undefined;
}

function sitePeriod(period: Period, site: string, sessions: Session[]) {
  const points = edges(period, sessions);
  const use: Split[] = [];
  const uncertain: Uncertain[] = [];
  let used = 0;
  let disputed = 0;
  let personMinutes = 0;
  const activities = new Map<string, number>();
  const unconfirmed = new Map<string, number>();
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    const matching = sessions.filter(row => row.from <= from && to <= row.to);
    if (!matching.length) {
      continue;
    }
    const duration = to - from;
    if (matching.length === 1) {
      const row = matching[0];
      const counted = attend(row, from, to);
      const present = counted?.present ?? row.count;
      if (counted && present === 0) {
        if (counted.possible > 0) {
          uncertain.push({ from, to, sessions: [row.id], confirmed: 0, possible: counted.possible });
          unconfirmed.set(row.activity, (unconfirmed.get(row.activity) ?? 0) + counted.possible * duration);
        }
        continue;
      }
      used += duration;
      personMinutes += present * duration;
      activities.set(row.activity, (activities.get(row.activity) ?? 0) + duration);
      use.push({ from, to, sessions: [row.id], count: present, stage: "use" });
      if (counted && counted.possible > present) {
        uncertain.push({ from, to, sessions: [row.id], confirmed: present, possible: counted.possible });
        unconfirmed.set(row.activity, (unconfirmed.get(row.activity) ?? 0) + (counted.possible - present) * duration);
      }
    } else {
      disputed += duration;
      use.push({ from, to, sessions: matching.map(row => row.id).sort(sorted), count: 0, stage: "overlap" });
    }
  }
  const byActivity = (values: Map<string, number>) => [...values].sort(([a], [b]) => sorted(a, b))
    .map(([activity, minutes]) => ({ activity, minutes }));
  return { period: period.period, site, from: period.from, to: period.to, used, disputed, personMinutes,
    minutesByActivity: byActivity(activities), unconfirmed: byActivity(unconfirmed), use, uncertain };
}

export function allocate(terms: Contract, sessions: Session[]) {
  const groups = new Map<string, Session[]>();
  const unaccounted: Array<{ session: string; minutes: number }> = [];
  for (const row of sessions) {
    if (row.state !== "confirmed") {
      continue;
    }
    const group = groups.get(row.site) ?? [];
    group.push(row);
    groups.set(row.site, group);
    const covered = terms.periods.reduce((sum, period) => sum +
      Math.max(0, Math.min(row.to, period.to) - Math.max(row.from, period.from)), 0);
    if (covered < row.to - row.from) {
      unaccounted.push({ session: row.id, minutes: row.to - row.from - covered });
    }
  }
  const sites = [...terms.venues.keys()].sort(sorted);
  const ledger = terms.periods.flatMap(period => sites.map(site => sitePeriod(period, site,
    (groups.get(site) ?? []).filter(row => row.from < period.to && period.from < row.to))));
  return { ledger, unaccounted };
}
