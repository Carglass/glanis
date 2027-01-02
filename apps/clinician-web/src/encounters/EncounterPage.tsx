import type { Encounter, EncounterStatus, SignedEncounter } from "@glanis/api-contract";
import { MAX_NOTE_SECTIONS, signOffBlockers } from "@glanis/api-contract";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { call, classify } from "../api/runtime";
import { useUnits } from "../clinical/settings";
import { useI18n } from "../i18n/context";
import { appointmentsKey } from "../scheduling/queries";
import { useSignedIn } from "../session/session";
import { chartKey } from "../workspace/queries";
import { ageOf } from "../workspace/today";
import {
  cancelEncounter,
  completeRooming,
  encounterKey,
  missingFrom,
  patientEncountersKey,
  signEncounter,
  summaryKey,
  trackerKey,
  useClinicalSummary,
  useEncounter,
  usePatientEncounters,
  useTemplates,
} from "./client";
import { DocumentationPanel, UnsavedCopy } from "./DocumentationPanel";
import { LabOrdersCard } from "./LabOrdersCard";
import { useEncounterText } from "./messages";
import {
  applyTemplate,
  availableActions,
  BLOCKING_GAPS,
  CANCEL_REASONS,
  type CancelReason,
  documentationEditable,
  type EncounterCapabilities,
  isOpen,
  pendingOutputs,
  roomingEditable,
  roomingGaps,
  templateFits,
} from "./model";
import { OverviewPanel } from "./OverviewPanel";
import { type EncounterDocs, snapshotOf } from "./registry";
import { ReviewPanel } from "./ReviewPanel";
import { type RawVitals, RoomingPanel, unparsedVitals } from "./RoomingPanel";
import { StatusBadge, useEncounterEnv } from "./shared";
import { SignedView } from "./SignedView";
import { smartTemplate } from "./smart-text";

/** Forward only: a list read before this page's own action never looks newer. */
const PROGRESS: readonly EncounterStatus[] = ["arrived", "roomed", "in_progress", "signed", "cancelled"];

type Tab = "overview" | "rooming" | "documentation" | "review";

/**
 * One encounter: rooming, the visit note, review and sign-off, then the signed note and its addenda.
 * Unsaved work lives in the session's encounter registry, so leaving this page (or a lock) never
 * loses it; the page only shows and edits it.
 */
export function EncounterPage({ encounterId, onBack }: { encounterId: string; onBack?: () => void }) {
  const { et } = useEncounterText();
  const { docs, caps } = useEncounterEnv();
  const qc = useQueryClient();
  const query = useEncounter(encounterId, caps.viewEncounter);
  const encounter = query.data;

  // Every encounter a save returns keeps this page's cache current (status, revision).
  useEffect(
    () =>
      docs.onObserve((e) => {
        if (e.id !== encounterId) return;
        // Withdrawing a cited source blocks the note without a new revision: that view still applies.
        qc.setQueryData<Encounter>(encounterKey(encounterId), (old) =>
          !old ||
          e.revision > old.revision ||
          (e.revision === old.revision && e.requiresNoteReset && !old.requiresNoteReset)
            ? e
            : old,
        );
      }),
    [docs, qc, encounterId],
  );
  // Leaving: clean parts go, unsaved ones keep saving in the background.
  useEffect(() => () => docs.release(encounterId), [docs, encounterId]);

  if (!caps.viewEncounter) return <div className="empty">{et("enc.notAllowed")}</div>;
  if (query.isPending) return <div className="empty">{et("enc.loading")}</div>;
  if (query.error || !encounter) return <div className="empty error">{classify(query.error).message}</div>;
  if (encounter.requiresNoteReset)
    return (
      <BlockedNote key={encounter.id} encounter={encounter} docs={docs} canReset={caps.document} onBack={onBack} />
    );
  return (
    <UnlessMisfiled encounter={encounter}>
      <Loaded key={encounterId} encounter={encounter} docs={docs} caps={caps} onBack={onBack} />
    </UnlessMisfiled>
  );
}

/**
 * Core refuses to open a visit once it is retracted as wrong-patient; one already open must not stay
 * readable either. The patient's visit list says so, and unlike the visit itself its reads are not audited.
 */
function UnlessMisfiled({ encounter, children }: { encounter: Encounter; children: ReactNode }) {
  const { et } = useEncounterText();
  const visits = usePatientEncounters(encounter.subject, 30_000);
  if (visits.data?.some((v) => v.id === encounter.id && v.misfiled))
    return <div className="empty">{et("enc.misfiled")}</div>;
  return children;
}

/** Never hydrate retained editor state over a redacted response. */
function BlockedNote({
  encounter,
  docs,
  canReset,
  onBack,
}: {
  encounter: Encounter;
  docs: EncounterDocs;
  canReset: boolean;
  onBack: (() => void) | undefined;
}) {
  const qc = useQueryClient();
  const { id, revision } = encounter;
  const closed = encounter.status === "cancelled";
  const { t, date } = useI18n();
  const { et } = useEncounterText();
  useSyncExternalStore(docs.subscribe, docs.snapshot);
  useLayoutEffect(() => {
    docs.blockDocumentation(encounter);
  }, [docs, encounter]);
  const reset = useMutation({
    mutationFn: (planOnly: boolean) =>
      call((api) =>
        api.encounters.resetDocumentation({
          params: { encounterId: id },
          payload: { expectedRevision: revision, planOnly },
        }),
      ),
    onSuccess: (fresh) => {
      qc.setQueryData(encounterKey(id), fresh);
      void qc.invalidateQueries({ queryKey: trackerKey });
      void qc.invalidateQueries({ queryKey: patientEncountersKey(encounter.subject) });
      void qc.invalidateQueries({ queryKey: summaryKey(encounter.subject) });
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: encounterKey(id) });
    },
  });
  return (
    <section className="enc-page stack-lg">
      {onBack && <BackLink onBack={onBack} />}
      <h1>{encounter.patient.displayName}</h1>
      <p className="enc-identity">
        {t("identity.line", {
          date: date(encounter.patient.birthDate),
          age: ageOf(encounter.patient.birthDate),
          mrn: encounter.patient.mrn,
        })}
      </p>
      <div className="card stack">
        <h2>{closed ? "Cancelled visit" : "Note unavailable"}</h2>
        <p>This note used a chart entry that was withdrawn or could not be verified. Its contents are hidden.</p>
        {closed && docs.hasUnsaved(id) && (
          <>
            <p className="notice">{et("save.closed")}</p>
            <button type="button" className="small" onClick={() => docs.close(id)}>
              {et("save.copyDiscard")}
            </button>
          </>
        )}
        {!closed &&
          (canReset ? (
            <>
              {encounter.canRemoveWithdrawnPlan && (
                <button
                  type="button"
                  className="primary"
                  disabled={reset.isPending}
                  onClick={() => {
                    if (window.confirm("Remove the withdrawn care plan and keep the rest of the saved documentation?"))
                      reset.mutate(true);
                  }}
                >
                  Remove withdrawn care plan
                </button>
              )}
              <p>
                Starting a clean note discards all unsigned documentation, including diagnoses and orders. The
                appointment and valid rooming data stay linked to this visit.
              </p>
              <button
                type="button"
                className={encounter.canRemoveWithdrawnPlan ? "secondary" : "primary"}
                disabled={reset.isPending}
                onClick={() => {
                  if (window.confirm("Discard the blocked documentation and start a blank note for this appointment?"))
                    reset.mutate(false);
                }}
              >
                Start a clean note
              </button>
            </>
          ) : (
            <p>A physician can start a clean note for this visit.</p>
          ))}
        {reset.error && <p role="alert">{classify(reset.error).message}</p>}
      </div>
    </section>
  );
}

function Loaded({
  encounter,
  docs,
  caps,
  onBack,
}: {
  encounter: Encounter;
  docs: EncounterDocs;
  caps: EncounterCapabilities;
  onBack: (() => void) | undefined;
}) {
  const { et, dateTime, timeOrDate } = useEncounterText();
  const qc = useQueryClient();
  const id = encounter.id;
  const { subject } = encounter;
  const { workspace } = useSignedIn();
  const { t, date } = useI18n();
  const open = isOpen(encounter.status);
  // Re-render when parts are dropped (signed, cancelled, or a retained copy discarded).
  useSyncExternalStore(docs.subscribe, docs.snapshot);
  const rooming = docs.get(id, "rooming");
  const documentation = docs.get(id, "documentation");
  // Every read feeds the parts: the first loads them; later ones bring in someone else's saves when
  // nothing is unsaved here (and raise a conflict when something is).
  // A remount can recreate clean savers while React Query retains the same encounter object.
  useLayoutEffect(() => {
    rooming.hydrate(snapshotOf(encounter, "rooming"));
    documentation.hydrate(snapshotOf(encounter, "documentation"));
  }, [rooming, documentation, encounter]);
  const roomingState = useSyncExternalStore(rooming.subscribe, rooming.getState);
  const docState = useSyncExternalStore(documentation.subscribe, documentation.getState);
  const summary = useClinicalSummary(subject);
  const units = useUnits();
  const templates = useTemplates();
  const [tab, setTab] = useState<Tab>(() =>
    !caps.document || encounter.status === "arrived"
      ? "rooming"
      : encounter.status === "roomed"
        ? "overview"
        : "documentation",
  );
  const [signed, setSigned] = useState<SignedEncounter | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Keep unfinished entries in the session across navigation and same-user unlock.
  const [rawVitals, setRawVitals] = useState<RawVitals>(() => docs.incompleteVitals(id));
  useLayoutEffect(() => {
    const pending: RawVitals = {};
    for (const k of unparsedVitals(rawVitals, units)) {
      const value = rawVitals[k];
      if (value !== undefined) pending[k] = value;
    }
    docs.keepIncompleteVitals(id, pending);
  }, [docs, id, rawVitals, units]);
  const unparsed = unparsedVitals(rawVitals, units).length > 0;

  const refreshAround = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: trackerKey }),
      qc.invalidateQueries({ queryKey: appointmentsKey }),
      qc.invalidateQueries({ queryKey: patientEncountersKey(subject) }),
      qc.invalidateQueries({ queryKey: summaryKey(subject) }),
      qc.invalidateQueries({ queryKey: chartKey(subject) }),
    ]);
  const accept = (e: Encounter) => {
    docs.observe(e);
    qc.setQueryData(encounterKey(id), e);
  };
  /** After a 409: read the encounter again, so the page shows what changed. */
  const reload = async () => {
    const fresh = await call((api) => api.encounters.get({ params: { encounterId: id } }));
    accept(fresh);
  };

  /**
   * Everything both parts hold is saved and neither changed since the action began (no edit, and no
   * one else's copy loaded over it): the revision to act at. Both parts must be verified at that very
   * revision, so an action never approves a newer revision nobody here reviewed.
   */
  const settledRevision = async (): Promise<number> => {
    if (unparsed) throw new Error(et("vital.unparsed"));
    const marks = [rooming.changeMark, documentation.changeMark];
    const changed = () => rooming.changeMark !== marks[0] || documentation.changeMark !== marks[1];
    for (let round = 0; round < 2; round++) {
      const [r, d] = await Promise.all([rooming.prepareSign(), documentation.prepareSign()]);
      // Partial vital input lives outside the autosavers and does not advance either change mark.
      if (unparsedVitals(docs.incompleteVitals(id), units).length) throw new Error(et("vital.unparsed"));
      // Rechecked once both are done: one part can change while the other is still saving.
      if (r === null || d === null || changed() || rooming.hasUnsavedChanges || documentation.hasUnsavedChanges)
        throw new Error(et("action.needsSave"));
      const known = qc.getQueryData<Encounter>(encounterKey(id))?.revision ?? 0;
      if (r === d && known <= r) return r;
      // A part was verified at an older revision than the encounter's: read it again, which brings
      // both parts to the newest revision (or loads changed content, which needs a fresh review).
      await reload();
      if (changed()) throw new Error(et("action.needsSave"));
    }
    throw new Error(et("action.needsSave"));
  };

  // Reading a visit is audited, so the page never polls it. The patient's visit list does update by
  // itself (UnlessMisfiled), and says when this visit has moved on under the reader.
  const listed = usePatientEncounters(subject).data?.find((v) => v.id === id)?.status;
  const outdated = listed !== undefined && PROGRESS.indexOf(listed) > PROGRESS.indexOf(encounter.status);
  const update = useMutation({
    mutationFn: async () => {
      await Promise.all([reload(), summary.refetch()]);
      if (caps.document && listed === "roomed") setTab("overview");
    },
  });

  const actionKey = ["encounter-action", id];
  const busy = useIsMutating({ mutationKey: actionKey }) > 0;
  const onConflict = async (error: unknown) => {
    if (classify(error).kind === "conflict" || missingFrom(error)?.includes("withdrawn-source"))
      await Promise.allSettled([reload(), summary.refetch()]);
  };

  const complete = useMutation({
    mutationKey: actionKey,
    mutationFn: async () => {
      if (unparsed) throw new Error(et("vital.unparsed"));
      // The chart may have changed since rooming opened: judge the answers against it as it is now.
      const chart = await summary.refetch();
      const doc = rooming.getState().doc;
      const gaps = doc ? roomingGaps(doc, chart.isError ? undefined : chart.data) : [];
      if (gaps.some((g) => BLOCKING_GAPS.includes(g))) throw new Error(gaps.map((g) => et(`room.gap.${g}`)).join(" "));
      if (
        gaps.length > 0 &&
        !window.confirm(et("room.confirmGaps", { gaps: gaps.map((g) => `• ${et(`room.gap.${g}`)}`).join("\n") }))
      )
        return;
      const revision = await settledRevision();
      accept(await completeRooming(id, revision));
      void refreshAround();
    },
    onError: onConflict,
  });

  const start = useMutation({
    mutationKey: actionKey,
    mutationFn: async () => {
      const current = documentation.getState().doc;
      if (!current) throw new Error(et("action.needsSave"));
      const expectedRevision = await settledRevision();
      const template = templates.data?.find((t) => t.id === current.templateId);
      if (template && !templateFits(current, template))
        throw new Error(et("doc.templateTooMany", { max: MAX_NOTE_SECTIONS }));
      const roomingDoc = rooming.getState().doc;
      // Completing rooming may have seeded some sections already: laying out the template keeps
      // their text and adds whatever sections are missing, with default text expanded.
      const laidOut = template
        ? roomingDoc
          ? smartTemplate(current, template, { rooming: roomingDoc, summary: summary.data })
          : applyTemplate(current, template)
        : current;
      // The first documentation save moves the encounter to `in_progress`.
      accept(
        await call((api) =>
          api.encounters.saveDocumentation({
            params: { encounterId: id },
            payload: { expectedRevision, documentation: laidOut },
          }),
        ),
      );
      setTab("documentation");
      void refreshAround();
    },
    onError: onConflict,
  });

  const signKey = [...actionKey, "sign"];
  const sign = useMutation({
    mutationKey: signKey,
    mutationFn: async () => {
      const room = rooming.getState().doc;
      const doc = documentation.getState().doc;
      if (!room || !doc) throw new Error(et("action.needsSave"));
      const reviewedVersions = [
        ...room.medicationReconciliation,
        ...room.allergyReview.items,
        ...doc.problemUpdates,
        ...doc.medicationChanges.filter((m) => m.action === "stop"),
      ].map((r) => r.versionId);
      const chart = summary.data;
      const seen = new Set(
        chart ? [...chart.problems, ...chart.medications, ...chart.allergies].map((r) => r.versionId) : [],
      );
      if (reviewedVersions.some((id) => !seen.has(id))) throw new Error(et("review.changed"));
      const result = await signEncounter(id, await settledRevision(), reviewedVersions);
      setSigned(result);
      // Nothing of this encounter can be saved any more.
      docs.close(id);
      qc.setQueryData(encounterKey(id), result.encounter);
      void refreshAround();
    },
    onError: onConflict,
  });

  const cancel = useMutation({
    mutationKey: actionKey,
    mutationFn: async (reason: string) => {
      // Cancelling discards unsaved edits: act at the revision the node holds.
      const revision = Math.max(
        rooming.getState().revision ?? 0,
        documentation.getState().revision ?? 0,
        qc.getQueryData<Encounter>(encounterKey(id))?.revision ?? 0,
      );
      const result = await cancelEncounter(id, revision, reason);
      docs.close(id);
      qc.setQueryData(encounterKey(id), result);
      setCancelling(false);
      void refreshAround();
    },
    onError: onConflict,
  });

  const actions = availableActions(encounter.status, caps);
  // Signing freezes editing from the first flush until the node answers: an edit made meanwhile
  // would be dropped when the signed encounter closes the parts. A refused sign unfreezes, edits kept.
  const frozen = useIsMutating({ mutationKey: signKey }) > 0;
  const roomingDoc = roomingState.doc;
  const docDoc = docState.doc;
  const template = docDoc ? templates.data?.find((t) => t.id === docDoc.templateId) : undefined;
  const chart = summary.data;
  const current = new Map(
    chart ? [...chart.medications, ...chart.allergies, ...chart.problems].map((r) => [r.recordId, r.versionId]) : [],
  );
  const missing =
    roomingDoc && docDoc
      ? [
          ...signOffBlockers(roomingDoc, docDoc, template ?? null),
          ...([
            ...roomingDoc.medicationReconciliation,
            ...roomingDoc.allergyReview.items,
            ...docDoc.problemUpdates,
            ...docDoc.medicationChanges.filter((m) => m.action === "stop"),
          ].some((r) => current.get(r.recordId) !== r.versionId)
            ? [et("review.changed")]
            : []),
          ...(template ? [] : ["template"]),
          // The node signs only a roomed visit whose note was started.
          ...(encounter.roomedAt ? [] : ["rooming"]),
          ...(encounter.status === "in_progress" ? [] : ["documentation"]),
          ...(unparsed ? ["vitals-unparsed"] : []),
        ]
      : [];
  const error = complete.error ?? start.error ?? sign.error ?? cancel.error ?? update.error;
  const serverMissing = missingFrom(sign.error);
  // A refused sign's `missing` list holds until the next edit (then the local check takes over).
  const resetSign = sign.reset;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reset on any change to either part
  useEffect(() => resetSign(), [roomingState.doc, docState.doc, resetSign]);

  const header = (
    <header className="enc-head">
      <div className="enc-who">
        {onBack && <BackLink onBack={onBack} />}
        <h1>{encounter.patient.displayName}</h1>
        <p className="enc-identity">
          {t("identity.line", {
            date: date(encounter.patient.birthDate),
            age: ageOf(encounter.patient.birthDate),
            mrn: encounter.patient.mrn,
          })}{" "}
          <StatusBadge status={encounter.status} />
        </p>
        <p className="muted">
          {encounter.visitType ?? et("enc.noVisitType")}
          {" · "}
          {et("enc.arrived", { time: timeOrDate(encounter.arrivedAt) })}
          {encounter.clinician && ` · ${et("enc.with", { name: encounter.clinician.displayName })}`}
          {" · "}
          <Link to="/patients/$subject" params={{ subject }} search={workspace.tabView(subject)}>
            {et("enc.openChart")}
          </Link>
        </p>
      </div>
      <div className="enc-actions">
        {actions.includes("completeRooming") && (
          <button type="button" className="primary" disabled={busy} onClick={() => complete.mutate()}>
            {complete.isPending ? et("action.completingRooming") : et("action.completeRooming")}
          </button>
        )}
        {actions.includes("startVisit") && (
          <button type="button" className="primary" disabled={busy || !templates.data} onClick={() => start.mutate()}>
            {start.isPending ? et("action.startingVisit") : et("action.startVisit")}
          </button>
        )}
        {actions.includes("sign") && tab !== "review" && (
          <button type="button" className="primary" onClick={() => setTab("review")}>
            {et("action.review")}
          </button>
        )}
        {actions.includes("cancel") && (
          <details className="menu">
            <summary>{et("enc.more")}</summary>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={(e) => {
                e.currentTarget.closest("details")?.removeAttribute("open");
                setCancelling(true);
              }}
            >
              {et("action.cancel")}
            </button>
          </details>
        )}
      </div>
      {outdated && (
        <div className="notice enc-outdated" role="status">
          {et("enc.outdated", { status: et(`status.${listed}`) })}{" "}
          <button type="button" className="small" disabled={update.isPending} onClick={() => update.mutate()}>
            {et("enc.update")}
          </button>
        </div>
      )}
      {error != null && !serverMissing && <p className="error enc-error">{describe(error, et)}</p>}
    </header>
  );

  if (!open) {
    // Someone else signed or cancelled under unsaved edits: keep them readable until dismissed.
    const retained =
      unparsed ||
      (roomingState.status === "closed" && rooming.hasUnsavedChanges) ||
      (docState.status === "closed" && documentation.hasUnsavedChanges);
    return (
      <div className="enc-page stack-lg">
        {header}
        {retained && (
          <div className="stack">
            <p className="notice">{et("save.closed")}</p>
            {documentation.hasUnsavedChanges && docDoc && <UnsavedCopy doc={docDoc} />}
            {rooming.hasUnsavedChanges && roomingDoc && <UnsavedCopy doc={roomingDoc} />}
            {unparsed && (
              <textarea readOnly aria-label={et("vital.unparsed")} value={JSON.stringify(rawVitals, null, 2)} />
            )}
            <div className="row-actions">
              <button
                type="button"
                className="small"
                onClick={() => {
                  setRawVitals({});
                  docs.close(id);
                }}
              >
                {et("save.copyDiscard")}
              </button>
            </div>
          </div>
        )}
        {encounter.status === "cancelled" ? (
          <p className="notice">
            {et("cancel.cancelled", {
              name: encounter.cancelledBy?.displayName ?? "",
              time: encounter.cancelledAt ? dateTime(encounter.cancelledAt) : "",
              reason: encounter.cancelReason ?? "",
            })}
          </p>
        ) : (
          <SignedView
            encounter={encounter}
            published={signed?.published ?? null}
            canAddendum={actions.includes("addendum")}
          />
        )}
        {caps.document && <LabOrdersCard encounterId={id} subject={encounter.subject} />}
      </div>
    );
  }

  const tabs: { id: Tab; label: string; dirty: boolean }[] = [
    ...(caps.document ? [{ id: "overview" as const, label: et("enc.tab.overview"), dirty: false }] : []),
    { id: "rooming", label: et("enc.tab.rooming"), dirty: rooming.hasUnsavedChanges || unparsed },
    ...(caps.document
      ? [
          { id: "documentation" as const, label: et("enc.tab.documentation"), dirty: documentation.hasUnsavedChanges },
          { id: "review" as const, label: et("enc.tab.review"), dirty: false },
        ]
      : []),
  ];

  return (
    <div className="enc-page stack-lg">
      {header}
      {cancelling && (
        <CancelForm
          busy={busy}
          unsaved={docs.hasUnsaved(id)}
          onCancel={(reason) => cancel.mutate(reason)}
          onKeep={() => setCancelling(false)}
        />
      )}
      {/* A nurse only rooms: one tab is no choice. */}
      <div className="enc-tabs" role="tablist" hidden={tabs.length === 1}>
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`enc-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`enc-panel-${t.id}`}
            className={tab === t.id ? "enc-tab active" : "enc-tab"}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.dirty && <span className="dot" role="img" aria-label={et("save.dirty")} title={et("save.dirty")} />}
          </button>
        ))}
      </div>
      <div
        id={`enc-panel-${tab}`}
        {...(tabs.length > 1 ? { role: "tabpanel", "aria-labelledby": `enc-tab-${tab}` } : {})}
      >
        {tab === "overview" && roomingDoc && (
          <OverviewPanel
            encounter={encounter}
            rooming={roomingDoc}
            summary={summary.data}
            failed={summary.isError}
            onRetry={() => void summary.refetch()}
          />
        )}
        {tab === "rooming" && (
          <RoomingPanel
            saver={rooming}
            summary={summary.data}
            failed={summary.isError}
            onRetry={() => void summary.refetch()}
            editable={roomingEditable(encounter.status, caps) && !busy}
            rawVitals={rawVitals}
            onRawVitals={setRawVitals}
          />
        )}
        {tab === "documentation" &&
          (encounter.status === "in_progress" ? (
            roomingDoc && (
              <DocumentationPanel
                saver={documentation}
                templates={templates.data ?? []}
                summary={summary.data}
                rooming={roomingDoc}
                editable={documentationEditable(encounter.status, caps) && !frozen}
              />
            )
          ) : (
            <p className="notice">{et("doc.notStarted")}</p>
          ))}
        {tab === "review" && roomingDoc && docDoc && (
          <ReviewPanel
            missing={[...new Set([...missing, ...(serverMissing ?? [])])]}
            outputs={pendingOutputs(roomingDoc, docDoc, summary.data, units)}
            template={template}
            canSign={actions.includes("sign")}
            busy={busy}
            signing={frozen}
            onSign={() => sign.mutate()}
          />
        )}
      </div>
      {caps.document && encounter.status === "in_progress" && (
        <LabOrdersCard encounterId={id} subject={encounter.subject} />
      )}
    </div>
  );
}

function CancelForm({
  busy,
  unsaved,
  onCancel,
  onKeep,
}: {
  busy: boolean;
  unsaved: boolean;
  onCancel: (reason: string) => void;
  onKeep: () => void;
}) {
  const { et } = useEncounterText();
  const [reason, setReason] = useState<CancelReason>("left_without_being_seen");
  const [detail, setDetail] = useState("");
  const needsDetail = reason === "other" && !detail.trim();
  return (
    <form
      className="card stack enc-cancel"
      onSubmit={(e) => {
        e.preventDefault();
        if (needsDetail) return;
        const label = et(`cancel.reason.${reason}`);
        onCancel(detail.trim() ? `${label}: ${detail.trim()}` : label);
      }}
    >
      <h2>{et("cancel.heading")}</h2>
      <label>
        {et("cancel.reason")}
        <select value={reason} onChange={(e) => setReason(e.target.value as CancelReason)}>
          {CANCEL_REASONS.map((r) => (
            <option key={r} value={r}>
              {et(`cancel.reason.${r}`)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {et("cancel.detail")}
        <textarea rows={2} maxLength={900} value={detail} onChange={(e) => setDetail(e.target.value)} />
      </label>
      {unsaved && <p className="error">{et("cancel.unsaved")}</p>}
      <div className="row-actions">
        <button type="button" onClick={onKeep}>
          {et("cancel.keep")}
        </button>
        <button type="submit" className="danger" disabled={busy || needsDetail}>
          {et("cancel.confirm")}
        </button>
      </div>
    </form>
  );
}

function describe(error: unknown, et: ReturnType<typeof useEncounterText>["et"]): string {
  const failure = classify(error);
  if (failure.code === "unexpected") return failure.message;
  if (failure.kind === "conflict") return et("error.conflict");
  if (failure.kind === "forbidden") return et("error.forbidden");
  return failure.message;
}

/** Back to the page this role starts from, by the name its navigation uses. */
function BackLink({ onBack }: { onBack: () => void }) {
  const { t } = useI18n();
  const { session } = useSignedIn();
  return (
    <button type="button" className="link" onClick={onBack}>
      ← {t(session.clinician.role === "nurse" ? "nav.today" : "nav.myDay")}
    </button>
  );
}
