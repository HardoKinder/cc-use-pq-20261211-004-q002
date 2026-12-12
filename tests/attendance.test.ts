import assert from "node:assert/strict";
import { test } from "node:test";
import { archived, issue, trace, verify } from "../src/report/ledger.js";
import { reconcile } from "../src/report/reconcile.js";
import { fixture } from "./fixtures.js";

function scan(key: string, session: string, badge: string, direction: "in" | "out", at: number, received = 5) {
  return { type: "scan", key, session, badge, direction, at, received };
}

test("wristband scans give per-stretch presence instead of headcount over the whole booking", async t => {
  const f = await fixture();
  t.after(f.close);
  const scans = [
    // Badge W1 leaves at 55 and genuinely comes back at 60.
    scan("W1In", "Sled", "W1", "in", 45),
    scan("W1Out", "Sled", "W1", "out", 55),
    scan("W1Again", "Sled", "W1", "in", 60),
    scan("W1Last", "Sled", "W1", "out", 70),
    // Badge W2 leaves for good at 58.
    scan("W2In", "Sled", "W2", "in", 45),
    scan("W2Out", "Sled", "W2", "out", 58),
    // Badge W3 has no exit record yet.
    scan("W3In", "Sled", "W3", "in", 50),
    // Badge W4 re-enters without any exit between the two entries.
    scan("W4In", "Sled", "W4", "in", 46),
    scan("W4Again", "Sled", "W4", "in", 52),
    // A duplicate copy of the same physical entry is resent.
    scan("W1Copy", "Sled", "W1", "in", 45),
  ];
  await f.wire("ice.wire", [f.sledProof, ...scans]);
  const path = f.path("attendance.json");
  const issued = await issue(f.input, 101, path);
  const sled = issued.ledger.sessions.find(row => row.id === "Sled")!;
  assert.equal(sled.attendance?.badges, 4);
  assert.equal(sled.attendance?.repeated.length, 1);
  assert.equal(sled.attendance?.missingExit.length, 2);
  assert.deepEqual(sled.attendance?.segments, [
    { from: 45, to: 46, present: 2, possible: 2 },
    { from: 46, to: 50, present: 2, possible: 3 },
    { from: 50, to: 52, present: 2, possible: 4 },
    { from: 52, to: 55, present: 2, possible: 4 },
    { from: 55, to: 58, present: 1, possible: 3 },
    { from: 58, to: 60, present: 0, possible: 2 },
    { from: 60, to: 70, present: 1, possible: 3 },
  ]);

  const winter = issued.ledger.ledger.find(row => row.period === "Winter" && row.site === "Ice")!;
  const spring = issued.ledger.ledger.find(row => row.period === "Spring" && row.site === "Ice")!;
  // Actual person-minutes: 23 in Winter plus 10 in Spring, not 7 persons x 25 minutes.
  assert.deepEqual([winter.personMinutes, spring.personMinutes], [23, 10]);
  assert.equal(winter.personMinutes + spring.personMinutes, 33);
  // 58-60 has no confirmed badge left, so it stays outside occupied minutes.
  assert.equal(winter.used, 13);
  assert.deepEqual(winter.uncertain.map(row => [row.from, row.to, row.confirmed, row.possible]), [
    [46, 50, 2, 3], [50, 52, 2, 4], [52, 55, 2, 4], [55, 58, 1, 3], [58, 60, 0, 2],
  ]);
  assert.deepEqual(winter.unconfirmed, [{ activity: "Practice", minutes: 24 }]);
  assert.deepEqual(issued.ledger.attendance.map(row => [row.session, row.evidence.badges]), [["Sled", 4]]);

  // The other hall has no wristband feed and still reconciles on its registered count.
  const hall = issued.ledger.ledger.find(row => row.period === "Spring" && row.site === "Hall")!;
  assert.equal(hall.personMinutes, 260);
  assert.deepEqual(hall.uncertain, []);

  const evidence = await trace(path, f.input.capture, "Sled");
  const scanned = evidence.evidence.filter(row => JSON.parse(Buffer.from(row.original, "base64").toString()).type === "scan");
  assert.equal(scanned.length, 13);
  assert.equal((await verify(f.input, path)).verified, true);
});

test("late-arriving exit records do not rewrite signed history", async t => {
  const f = await fixture();
  t.after(f.close);
  const early = [scan("W1In", "Sled", "W1", "in", 45), scan("W1Out", "Sled", "W1", "out", 55),
    scan("W2In", "Sled", "W2", "in", 45)];
  await f.wire("ice.wire", [f.sledProof, ...early]);
  const signed = f.path("signed.json");
  await issue(f.input, 101, signed);
  const initial = (await archived(signed)).ledger.ledger.find(row => row.period === "Winter" && row.site === "Ice")!;
  // W1's 45-55 stretch is settled; the entry/exits still missing leave the
  // unresolved stretch in Winter separate instead of multiplying 45-70 by 7.
  assert.equal(initial.personMinutes, 10);

  // The missing exit turns up late and is filed after the signed cutoff.
  const late = scan("W2Out", "Sled", "W2", "out", 58, 112);
  await f.wire("ice.wire", [f.sledProof, ...early, late]);
  const reopened = f.path("reopened.json");
  const next = await issue(f.input, 113, reopened);
  const winter = next.ledger.ledger.find(row => row.period === "Winter" && row.site === "Ice")!;
  assert.equal(winter.personMinutes, 23);

  // The signed archive keeps its own cutoff; only the stored original records
  // and figures from that moment are retained.
  const frozen = (await archived(signed)).ledger.sessions.find(row => row.id === "Sled")!;
  assert.equal(frozen.attendance?.segments.find(row => row.from === 55)?.present, 0);
  // The freshly issued ledger records the newly arrived exit as used history.
  assert.equal(next.ledger.sessions.find(row => row.id === "Sled")?.attendance?.missingExit.length, 0);
});

test("independent counts compare against scan-derived person-minutes and leave open stretches apart", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.wire("ice.wire", [f.sledProof,
    scan("W1In", "Sled", "W1", "in", 45), scan("W1Out", "Sled", "W1", "out", 55),
    scan("W2In", "Sled", "W2", "in", 45), scan("W2Out", "Sled", "W2", "out", 58),
    scan("W3In", "Sled", "W3", "in", 50),
  ]);
  const file = f.path("signed.json");
  const issued = await issue(f.input, 101, file);
  await f.json("counts.json", { format: "alpine-counter/1", ledger: issued.proof,
    tolerance: 1, counts: [
      { reference: "Settled", site: "Ice", period: "Winter", observedAt: 101, from: 45, to: 55, persons: 20 },
      { reference: "Open", site: "Ice", period: "Winter", observedAt: 101, from: 50, to: 60, persons: 20 },
      { reference: "Hall", site: "Hall", period: "Spring", observedAt: 101, from: 65, to: 91, persons: 260 },
    ] });
  const report = await reconcile(file, f.path("counts.json"), 101);
  assert.deepEqual(report.reports.map(row => [row.reference, row.state]), [
    ["Hall", "matches"], ["Open", "unconfirmed_presence"], ["Settled", "matches"],
  ]);
  const open = report.reports.find(row => row.reference === "Open")! as { expected: number; difference: number; possible: number };
  assert.deepEqual([open.expected, open.difference, open.possible], [13, 7, 10]);
  const settled = report.reports.find(row => row.reference === "Settled")! as { expected: number };
  assert.equal(settled.expected, 20);
});
