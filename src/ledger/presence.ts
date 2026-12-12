import { sorted } from "../values.js";
import type { Frame } from "../stream/objects.js";

type Span = Frame["origin"];
export interface Scan {
  badge: string;
  direction: "in" | "out";
  at: number;
  origin: Span;
}
export interface Segment {
  from: number;
  to: number;
  present: number;
  possible: number;
}

function order(a: Scan, b: Scan) {
  return a.at - b.at || sorted(a.origin.source, b.origin.source) || a.origin.start - b.origin.start;
}

function holder(spans: Array<{ badge: string; from: number; to: number }>, from: number, to: number) {
  return new Set(spans.filter(row => row.from <= from && to <= row.to).map(row => row.badge));
}

/**
 * Turns wristband scans into presence segments. A badge inside the hall is
 * present until its exit is scanned. A report that duplicates a scan already
 * filed is repeated, a second entry without an exit leaves the earlier stretch
 * uncertain, and a missing exit leaves the final stretch uncertain. Exit
 * records that never arrived therefore stay separate from people who left.
 * Only one scan per badge, direction and time is used.
 */
export function presence(from: number, to: number, scans: Scan[]) {
  const seen = new Set<string>();
  const accepted: Span[] = [];
  const confirmed: Array<{ badge: string; from: number; to: number }> = [];
  const pending: Array<{ badge: string; from: number; to: number }> = [];
  const repeated: Span[] = [];
  const unresolved: Span[] = [];
  const missingExit: Span[] = [];
  const inside = new Map<string, Scan>();
  const distinct = new Set<string>();
  for (const scan of [...scans].sort(order)) {
    distinct.add(scan.badge);
    const marker = scan.badge + "|" + scan.direction + "|" + scan.at;
    if (seen.has(marker)) {
      repeated.push(scan.origin);
      continue;
    }
    seen.add(marker);
    accepted.push(scan.origin);
    const opened = inside.get(scan.badge);
    // An exit that arrives before any entry is known is kept as pending proof
    // of presence from the booking start until that exit.
    if (scan.direction === "out" && !opened) {
      if (from < scan.at) {
        pending.push({ badge: scan.badge, from, to: scan.at });
      }
      unresolved.push(scan.origin);
      continue;
    }
    if (scan.direction === "in" && opened) {
      if (opened.at < scan.at) {
        pending.push({ badge: scan.badge, from: opened.at, to: scan.at });
      }
      unresolved.push(scan.origin);
    }
    if (scan.direction === "in") {
      inside.set(scan.badge, scan);
      continue;
    }
    if (scan.direction === "out" && opened) {
      if (opened.at < scan.at) {
        confirmed.push({ badge: scan.badge, from: opened.at, to: scan.at });
      } else {
        unresolved.push(scan.origin);
      }
      inside.delete(scan.badge);
      continue;
    }
  }
  for (const [badge, opened] of inside) {
    if (opened.at < to) {
      pending.push({ badge, from: opened.at, to });
    }
    missingExit.push(opened.origin);
  }
  const clip = (rows: Array<{ badge: string; from: number; to: number }>) => rows.flatMap(row => {
    const start = Math.max(row.from, from);
    const end = Math.min(row.to, to);
    return start < end ? [{ ...row, from: start, to: end }] : [];
  });
  const leaving = clip(confirmed);
  const lasting = clip(pending);
  const points = new Set([from, to]);
  for (const row of [...leaving, ...lasting]) {
    points.add(row.from);
    points.add(row.to);
  }
  const marks = [...points].sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let index = 1; index < marks.length; index++) {
    const start = marks[index - 1];
    const end = marks[index];
    const here = holder(leaving, start, end).size;
    const maybe = holder([...leaving, ...lasting], start, end).size;
    segments.push({ from: start, to: end, present: here, possible: maybe });
  }
  return { segments, badges: distinct.size, accepted, repeated, unresolved, missingExit };
}
