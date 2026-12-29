import { type AuditEventInput, findChainBreak, OrganizationId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { coreCrypto } from "../crypto/node";
import { appendAudit, listAudit } from "../repos/audit";
import { rowsOf } from "../repos/rows";
import { CurrentAuditHead, orgRead, orgTransaction, orgWrite } from "../services/context";
import { startTestNode, type TestNode } from "./testing";

const org = OrganizationId.make("org-harbor");

let t: TestNode;
let subject: Subject;
beforeEach(async () => {
  t = await startTestNode();
  const patient = await t
    .clinician("dev-okafor")
    .clinician.registerPatient({ payload: { displayName: "Maya Chain", birthDate: "1990-07-05" } });
  subject = patient.subject;
});
afterEach(() => t.close());

/** `chart-viewed` reaches the patient's feed; `feed-pulled` stays on the node. */
const input = (type: "chart-viewed" | "feed-pulled", of: Subject = subject): AuditEventInput => ({
  type,
  at: t.clock.now().toISOString(),
  actor: { kind: "system", id: "test" },
  subject: of,
  details: {},
});

/** The whole log, its head, and every feed row and feed head of the organization. */
const stored = () =>
  t.node.runEffect(
    orgRead(
      org,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const feed = rowsOf({ subject: Schema.String, seq: Schema.Int, auditSeq: Schema.NullOr(Schema.Int) })(
          yield* sql`
          SELECT subject, seq::int AS seq, audit_seq::int AS "auditSeq" FROM feed_entries
           WHERE organization_id = ${org} ORDER BY subject, seq`,
        );
        const feedHeads = rowsOf({ subject: Schema.String, seq: Schema.Int })(
          yield* sql`
          SELECT subject, seq::int AS seq FROM feed_heads WHERE organization_id = ${org} ORDER BY subject`,
        );
        const [head = { seq: 0, head: "" }] = rowsOf({ seq: Schema.Int, head: Schema.String })(
          yield* sql`SELECT seq::int AS seq, head FROM audit_heads WHERE organization_id = ${org}`,
        );
        return { events: yield* listAudit(org), head: head, feed, feedHeads };
      }),
    ),
  );

describe("single-event audit append", () => {
  it("chains events and feeds only the patient-visible ones, in one transaction or several", async () => {
    const before = await stored();
    const [a, b, c] = await t.node.runEffect(
      orgTransaction(
        org,
        Effect.all(
          [
            appendAudit(org, input("chart-viewed")),
            appendAudit(org, input("feed-pulled")),
            appendAudit(org, input("chart-viewed")),
          ],
          { concurrency: 1 },
        ),
      ),
    );
    // Without the head cached by `orgTransaction`, the append locks and reads it itself.
    const d = await t.node.runEffect(orgWrite(org, appendAudit(org, input("chart-viewed"))));

    const after = await stored();
    expect(after.events).toEqual([...before.events, a, b, c, d]);
    expect(findChainBreak(coreCrypto, after.events)).toBe(-1);
    expect(after.head).toEqual({ seq: d.seq, head: d.hash });
    expect(after.feed.filter((e) => e.subject === subject).map((e) => e.auditSeq)).toEqual([a.seq, c.seq, d.seq]);
    expect(after.feedHeads).toContainEqual({ subject, seq: 3 });
  });

  it("rolls everything back when the patient has no feed head", async () => {
    const before = await stored();
    let cachedSeq: number | undefined;
    const failed = t.node.runEffect(
      orgTransaction(
        org,
        Effect.gen(function* () {
          const first = yield* appendAudit(org, input("chart-viewed"));
          yield* appendAudit(org, input("chart-viewed", Subject.make("sub-without-feed-head"))).pipe(
            Effect.onError(() =>
              Effect.map(CurrentAuditHead, (head) => {
                cachedSeq = head ? head.seq - first.seq : undefined;
              }),
            ),
          );
        }),
      ),
    );
    await expect(failed).rejects.toThrow("no feed head for patient");
    // The cached head never moved past the last event that was written in full.
    expect(cachedSeq).toBe(0);
    expect(await stored()).toEqual(before);

    // The chain continues from the untouched head.
    const next = await t.node.runEffect(orgTransaction(org, appendAudit(org, input("chart-viewed"))));
    expect(next).toMatchObject({ seq: before.head.seq + 1, prevHash: before.head.head });
  });

  it("keeps the log and the feed gapless under concurrent appends", async () => {
    const before = await stored();
    const count = 24;
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        t.node.runEffect(
          (i % 4 === 0 ? orgWrite : orgTransaction)(
            org,
            appendAudit(org, input(i % 3 === 0 ? "feed-pulled" : "chart-viewed")),
          ),
        ),
      ),
    );

    const after = await stored();
    expect(after.events).toHaveLength(before.events.length + count);
    expect(findChainBreak(coreCrypto, after.events)).toBe(-1);
    expect(after.head.seq).toBe(before.head.seq + count);
    const visible = after.events.filter((e) => e.type === "chart-viewed").map((e) => e.seq);
    expect(visible).toHaveLength(16);
    const feed = after.feed.filter((e) => e.subject === subject);
    expect(feed.map((e) => e.seq)).toEqual(visible.map((_, i) => i + 1));
    expect(feed.map((e) => e.auditSeq)).toEqual(visible);
    expect(after.feedHeads).toContainEqual({ subject, seq: visible.length });
  });
});
