import type { ClinicianPrincipal, ContactAttemptInput, FollowUp, FollowUpItem, StaffRef } from "@glanis/api-contract";
import {
  type ClinicianId,
  isExternalAuthor,
  newId,
  type OrganizationId,
  type RecordId,
  type RecordVersion,
  type Subject,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getStaff, type StaffRow } from "../repos/encounters";
import {
  endFollowUp,
  type FollowUpRow,
  getContactAttempt,
  getFollowUp,
  insertContactAttempt,
  insertFollowUp,
  listContactAttempts,
  listOpenFollowUps,
  listOpenRecordFollowUps,
} from "../repos/follow-ups";
import { getPatient } from "../repos/patients";
import { listUnreleased } from "../repos/unreleased-versions";
import { actorOf, nowIso, orgRead, orgTransaction } from "./context";
import { recordState } from "./encounters/chart";
import { CLINICAL, PHYSICIAN, requireRole } from "./encounters/context";
import { staffRef } from "./encounters/views";
import { requireCurrentActor } from "./staff-authority";

/**
 * What somebody at the clinic still has to do about an outside result, each with an owner:
 *
 * - `task`: what a physician asked for when they reviewed it.
 * - `contact`: telling a patient about a signed note that their app cannot receive. It ends once staff reach them.
 * - `outdated-note`: the patient was sent a note about a value that its laboratory has since replaced or withdrawn.
 *   The note stays as signed. It is for its author, until a physician signs a new one or records why none is needed.
 *
 * None of this touches the release of a result or note.
 */

const open = (
  organizationId: OrganizationId,
  input: Pick<FollowUpRow, "kind" | "subject" | "recordId" | "noteRecordId" | "ownerId" | "instructions" | "dueOn">,
  by: ClinicianPrincipal | null,
  at: string,
) =>
  Effect.gen(function* () {
    const id = newId();
    yield* insertFollowUp(organizationId, { ...input, id, openedBy: by?.clinicianId ?? null, openedAt: at });
    const { kind, subject, recordId, ownerId } = input;
    yield* appendAudit(organizationId, {
      type: "follow-up-opened",
      at,
      actor: by ? actorOf(by) : { kind: "system", id: "follow-up" },
      subject,
      details: { followUpId: id, kind, recordId, ownerId },
    });
  });

const close = (
  organizationId: OrganizationId,
  { id, subject, kind }: FollowUpRow,
  by: ClinicianPrincipal | null,
  at: string,
  note: string | null = null,
) =>
  Effect.gen(function* () {
    yield* endFollowUp(organizationId, id, { by: by?.clinicianId ?? null, at, note });
    yield* appendAudit(organizationId, {
      type: "follow-up-closed",
      at,
      actor: by ? actorOf(by) : { kind: "system", id: "follow-up" },
      subject,
      details: { followUpId: id, kind },
    });
  });

/** Callers hold the organization transaction and have checked the owner. */
export const openTask = (
  c: ClinicianPrincipal,
  about: { readonly subject: Subject; readonly recordId: RecordId },
  task: { readonly ownerId: ClinicianId; readonly instructions: string; readonly dueOn: string },
  at: string,
) => open(c.organizationId, { kind: "task", ...about, noteRecordId: null, ...task }, c, at);

/** After a note about a result was signed: it answers for earlier ones, and staff tell a patient without the app. */
export const followSignedNote = (
  c: ClinicianPrincipal,
  { header: { body }, content: { interprets } }: RecordVersion,
  at: string,
  contactOwnerId: ClinicianId = c.clinicianId,
) =>
  Effect.gen(function* () {
    if (!interprets) return;
    const org = c.organizationId;
    const { active } = yield* recordState(org, body.subject);
    const waiting = yield* listOpenRecordFollowUps(org, interprets.recordId);
    if (active.get(interprets.recordId)?.header.body.versionId === interprets.versionId)
      for (const f of waiting) if (f.kind === "outdated-note") yield* close(org, f, c, at);
    const patient = yield* getPatient(org, body.subject);
    if (patient?.linked && patient.deviceRevokedAt === null) return;
    const contacts = waiting.filter((f) => f.kind === "contact");
    if (contacts.some((f) => f.noteRecordId === body.recordId)) return;
    for (const f of contacts) yield* close(org, f, null, at);
    yield* open(
      org,
      {
        kind: "contact",
        subject: body.subject,
        recordId: interprets.recordId,
        noteRecordId: body.recordId,
        ownerId: contactOwnerId,
        instructions: null,
        dueOn: null,
      },
      c,
      at,
    );
  });

/**
 * After a result was replaced, withdrawn or taken off the chart: the last note signed about it may no longer hold.
 * Nobody should still tell the patient about that note, so its contact ends.
 */
export const flagOutdatedNote = (organizationId: OrganizationId, subject: Subject, recordId: RecordId, at: string) =>
  Effect.gen(function* () {
    const { active } = yield* recordState(organizationId, subject);
    const note = [...active.values()]
      .filter((v) => v.content.interprets?.recordId === recordId)
      .sort((a, b) => a.header.body.signedOffAt.localeCompare(b.header.body.signedOffAt))
      .at(-1)?.header.body;
    if (!note?.author || isExternalAuthor(note.author)) return;
    const waiting = yield* listOpenRecordFollowUps(organizationId, recordId);
    for (const f of waiting) if (f.kind === "contact") yield* close(organizationId, f, null, at);
    if (waiting.some((f) => f.kind === "outdated-note" && f.noteRecordId === note.recordId)) return;
    yield* open(
      organizationId,
      {
        kind: "outdated-note",
        subject,
        recordId,
        noteRecordId: note.recordId,
        ownerId: note.author.clinicianId,
        instructions: null,
        dueOn: null,
      },
      null,
      at,
    );
  });

const itemView = (f: FollowUpRow, staff: Map<string, StaffRow>): Omit<FollowUpItem, "patient"> => {
  const owner = staff.get(f.ownerId);
  // An outdated note is for a physician to judge.
  const roles = f.kind === "outdated-note" ? PHYSICIAN : CLINICAL;
  return {
    id: f.id,
    kind: f.kind,
    owner: owner?.active && roles.some((role) => role === owner.role) ? staffRef(staff, f.ownerId) : null,
    dueOn: f.dueOn,
    openedAt: f.openedAt,
  };
};

export const followUpViews = (organizationId: string, followUps: readonly FollowUpRow[]) =>
  Effect.gen(function* () {
    if (followUps.length === 0) return [];
    const attempts = yield* listContactAttempts(
      organizationId,
      followUps.map((f) => f.id),
    );
    const staff = yield* getStaff(organizationId, [
      ...followUps.flatMap((f) => [f.ownerId, f.openedBy ?? [], f.closedBy ?? []].flat()),
      ...attempts.map((a) => a.by),
    ]);
    return followUps.map((f): FollowUp => ({
      ...itemView(f, staff),
      recordId: f.recordId,
      noteRecordId: f.noteRecordId,
      instructions: f.instructions,
      openedBy: staffRef(staff, f.openedBy),
      attempts: attempts
        .filter((a) => a.followUpId === f.id)
        .map(({ id, method, outcome, note, by, at }) => ({
          id,
          method,
          outcome,
          note,
          by: staffRef(staff, by) as StaffRef,
          at,
        })),
      closed: f.closedAt === null ? null : { by: staffRef(staff, f.closedBy), at: f.closedAt, note: f.closingNote },
    }));
  });

/** The clinic's open follow-ups. Like the results to review, the list names patients but nothing clinical. */
export const openFollowUps = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        const rows = yield* listOpenFollowUps(c.organizationId);
        const staff = yield* getStaff(
          c.organizationId,
          rows.map((f) => f.ownerId),
        );
        const followUps: FollowUpItem[] = [];
        for (const f of rows) {
          const patient = yield* getPatient(c.organizationId, f.subject);
          if (!patient) return yield* Effect.die(new Error("a follow-up has no patient"));
          const { subject, displayName, birthDate, mrn } = patient;
          followUps.push({ ...itemView(f, staff), patient: { subject, displayName, birthDate, mrn } });
        }
        return { followUps };
      }),
    );
  });

/** Runs as current clinical staff, and returns the follow-up as it is afterwards. */
const change = <E, R>(
  c: ClinicianPrincipal,
  id: string,
  apply: (followUp: FollowUpRow, at: string) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    const org = c.organizationId;
    return yield* orgTransaction(
      org,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const followUp = yield* getFollowUp(org, id);
        if (!followUp) return yield* notFound("Follow-up");
        yield* apply(followUp, yield* nowIso);
        const [view] = yield* followUpViews(org, [(yield* getFollowUp(org, id)) ?? followUp]);
        return view as FollowUp;
      }),
    );
  });

const ALREADY_CLOSED = "This follow-up is already closed. Refresh the chart.";

/** Any clinical colleague may cover for the owner. The attempt names who made it. */
export const recordContactAttempt = (c: ClinicianPrincipal, id: string, input: ContactAttemptInput) =>
  change(c, id, (followUp, at) =>
    Effect.gen(function* () {
      const org = c.organizationId;
      const attempt = {
        id: input.submissionId.toLowerCase(),
        followUpId: id,
        method: input.method,
        outcome: input.outcome,
        note: input.note ?? null,
        by: c.clinicianId,
        at,
      };
      const earlier = yield* getContactAttempt(org, attempt.id);
      if (earlier) {
        const same = (["followUpId", "method", "outcome", "note", "by"] as const).every(
          (key) => earlier[key] === attempt[key],
        );
        return same ? undefined : yield* conflict("Submission ID already used for another attempt.");
      }
      if (followUp.kind !== "contact") return yield* conflict("This follow-up is not about contacting the patient.");
      if (followUp.closedAt !== null) return yield* conflict(ALREADY_CLOSED);
      const held = yield* listUnreleased(org, { recordId: followUp.noteRecordId ?? "" });
      if (held.length > 0)
        return yield* conflict("A physician holds this result from the patient. Lift the hold before contacting them.");
      yield* insertContactAttempt(org, attempt);
      yield* appendAudit(org, {
        type: "patient-contact-recorded",
        at,
        actor: actorOf(c),
        subject: followUp.subject,
        details: { followUpId: id, attemptId: attempt.id, method: input.method, outcome: input.outcome },
      });
      if (input.outcome === "reached") yield* close(org, followUp, c, at);
    }),
  );

/** Ends a follow-up with what was done. Only a physician decides that an outdated note needs nothing more. */
export const closeFollowUp = (c: ClinicianPrincipal, id: string, note: string) =>
  change(c, id, (followUp, at) =>
    Effect.gen(function* () {
      if (followUp.kind === "outdated-note") yield* requireRole(c, PHYSICIAN);
      if (followUp.closedAt === null) return yield* close(c.organizationId, followUp, c, at, note);
      // A repeated request, whose first answer may have been lost.
      if (followUp.closedBy !== c.clinicianId || followUp.closingNote !== note) return yield* conflict(ALREADY_CLOSED);
    }),
  );
