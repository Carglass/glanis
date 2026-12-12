import type { Subject } from "@glanis/domain";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { call, classify } from "../api/runtime";
import { chartKey, patientsKey } from "../workspace/queries";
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
  useTemplates,
} from "./client";
import { DocumentationPanel } from "./DocumentationPanel";
import type { DocAutosaver } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import {
  applyTemplate,
  availableActions,
  BLOCKING_GAPS,
  CANCEL_REASONS,
  type CancelReason,
  defaultTemplate,
  documentationEditable,
  type EncounterCapabilities,
  missingForSign,
  pendingOutputs,
  roomingEditable,
  roomingGaps,
} from "./model";
import { ReviewPanel } from "./ReviewPanel";
import { RoomingPanel } from "./RoomingPanel";
import type { EncounterDocs } from "./registry";
import { SignedView } from "./SignedView";
import { Lifecycle, useEncounterEnv } from "./shared";
import { expandAll } from "./smart-text";
import type { DocumentationInput, Encounter, RoomingInput, SignedEncounter } from "./wire";

type Tab = "rooming" | "documentation" | "review";

/**
 * One encounter: rooming, the visit note, review and sign-off, then the signed note and its addenda.
 * Unsaved work lives in the session's encounter registry, so leaving this page (or a lock) never
 * loses it; the page only shows and edits it.
 */
export function EncounterPage({
  encounterId,
  onBack,
  caps: override,
}: {
  encounterId: string;
  onBack?: () => void;
  caps?: EncounterCapabilities;
}) {
  const { et } = useEncounterText();
  const { docs, caps } = useEncounterEnv(override);
  const qc = useQueryClient();
  const query = useEncounter(encounterId, caps.viewEncounter);
  const encounter = query.data;

  // Every encounter a save returns keeps this page's cache current (status, revision).
  useEffect(
    () =>
      docs.onObserve((e) => {
        if (e.id !== encounterId) return;
        qc.setQueryData<Encounter>(encounterKey(encounterId), (old) => (old && old.revision >= e.revision ? old : e));
      }),
    [docs, qc, encounterId],
  );
  // Leaving: clean parts go, unsaved ones keep saving in the background.
  useEffect(() => () => docs.release(encounterId), [docs, encounterId]);

  if (!caps.viewEncounter) return <div className="empty">{et("enc.notAllowed")}</div>;
  if (query.isPending) return <div className="empty">{et("enc.loading")}</div>;
  if (query.error || !encounter) return <div className="empty error">{classify(query.error).message}</div>;
  return <Loaded encounter={encounter} docs={docs} caps={caps} onBack={onBack} />;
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
  const { et, time, dateTime } = useEncounterText();
  const qc = useQueryClient();
  const id = encounter.id;
  const subject = encounter.subject as Subject;
  const open = encounter.status !== "signed" && encounter.status !== "cancelled";
  const rooming = docs.get(id, "rooming");
  const documentation = docs.get(id, "documentation");
  // Every read feeds the parts: the first loads them; later ones bring in someone else's saves when
  // nothing is unsaved here (and raise a conflict when something is).
  useLayoutEffect(() => docs.observe(encounter), [docs, encounter]);
  const roomingState = useSyncExternalStore(rooming.subscribe, rooming.getState);
  const docState = useSyncExternalStore(documentation.subscribe, documentation.getState);
  const summary = useClinicalSummary(subject, caps.viewEncounter);
  const templates = useTemplates(caps.viewEncounter);
  const [tab, setTab] = useState<Tab>(() =>
    encounter.status === "in_progress" && caps.document ? "documentation" : "rooming",
  );
  const [signed, setSigned] = useState<SignedEncounter | null>(null);
  const [cancelling, setCancelling] = useState(false);

  useUnloadGuard(docs.hasUnsaved(id));

  const refreshAround = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: trackerKey }),
      qc.invalidateQueries({ queryKey: patientEncountersKey(subject) }),
      qc.invalidateQueries({ queryKey: summaryKey(subject) }),
      qc.invalidateQueries({ queryKey: chartKey(subject) }),
      qc.invalidateQueries({ queryKey: patientsKey }),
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

  /** Everything both parts hold is saved, nothing was edited meanwhile: the revision to act at. */
  const settledRevision = async (): Promise<number> => {
    const [r, d] = await Promise.all([rooming.prepareSign(), documentation.prepareSign()]);
    if (r === null || d === null || rooming.hasUnsavedChanges || documentation.hasUnsavedChanges)
      throw new Error(et("action.needsSave"));
    return Math.max(r, d, qc.getQueryData<Encounter>(encounterKey(id))?.revision ?? 0);
  };

  const actionKey = ["encounter-action", id];
  const busy = useIsMutating({ mutationKey: actionKey }) > 0;
  const onConflict = async (error: unknown) => {
    if (classify(error).kind === "conflict") await reload().catch(() => undefined);
  };

  const complete = useMutation({
    mutationKey: actionKey,
    mutationFn: async () => {
      const doc = rooming.getState().doc;
      const gaps = doc ? roomingGaps(doc, summary.data?.medications.map((m) => m.recordId) ?? []) : [];
      if (gaps.some((g) => BLOCKING_GAPS.includes(g))) throw new Error(gaps.map((g) => et(`room.gap.${g}`)).join(" "));
      if (
        gaps.length > 0 &&
        !window.confirm(et("room.confirmGaps", { gaps: gaps.map((g) => `• ${et(`room.gap.${g}`)}`).join("\n") }))
      )
        return;
      accept(await completeRooming(id, await settledRevision()));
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
      const template = current.templateId
        ? templates.data?.find((t) => t.id === current.templateId)
        : defaultTemplate(templates.data ?? [], encounter.visitType);
      const roomingDoc = rooming.getState().doc;
      // Completing rooming may have seeded some sections already: laying out the template keeps
      // their text and adds whatever sections are missing, with default text expanded.
      const laidOut = template
        ? applyTemplate(current, template, (text) =>
            roomingDoc ? expandAll(text, template.phrases, { rooming: roomingDoc, summary: summary.data }) : text,
          )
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

  const sign = useMutation({
    mutationKey: actionKey,
    mutationFn: async () => {
      const result = await signEncounter(id, await settledRevision());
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
  const roomingDoc: RoomingInput | null = roomingState.doc;
  const docDoc: DocumentationInput | null = docState.doc;
  const template = docDoc ? templates.data?.find((t) => t.id === docDoc.templateId) : undefined;
  const missing =
    roomingDoc && docDoc
      ? [
          ...missingForSign(roomingDoc, docDoc, template),
          ...(template ? [] : ["template"]),
          // The node signs only a roomed visit whose note was started.
          ...(encounter.roomedAt ? [] : ["rooming"]),
          ...(encounter.status === "in_progress" ? [] : ["documentation"]),
        ]
      : [];
  const error = complete.error ?? start.error ?? sign.error ?? cancel.error;
  const serverMissing = missingFrom(sign.error);
  // A refused sign's `missing` list holds until the next edit (then the local check takes over).
  const resetSign = sign.reset;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on any change to either part
  useEffect(() => resetSign(), [roomingState.doc, docState.doc, resetSign]);

  const header = (
    <header className="enc-head">
      <div className="enc-who">
        {onBack && (
          <button type="button" className="link" onClick={onBack}>
            ← {et("enc.back")}
          </button>
        )}
        <h1>{encounter.patient.displayName}</h1>
        <p className="muted">
          {encounter.visitType ? et("enc.visit", { visit: encounter.visitType }) : et("enc.noVisitType")}
          {" · "}
          {et("enc.arrived", {
            time:
              new Date(encounter.arrivedAt).toDateString() === new Date().toDateString()
                ? time(encounter.arrivedAt)
                : dateTime(encounter.arrivedAt),
          })}
          {encounter.clinician && ` · ${et("enc.with", { name: encounter.clinician.displayName })}`}
          {" · "}
          <Link to="/patients/$subject" params={{ subject }}>
            {et("enc.openChart")}
          </Link>
        </p>
      </div>
      <Lifecycle status={encounter.status} />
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
        {actions.includes("cancel") && (
          <button type="button" className="danger" disabled={busy} onClick={() => setCancelling(true)}>
            {et("action.cancel")}
          </button>
        )}
      </div>
      {error != null && !serverMissing && <p className="error enc-error">{describe(error, et)}</p>}
    </header>
  );

  if (!open) {
    return (
      <div className="enc-page stack-lg">
        {header}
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
      </div>
    );
  }

  const tabs: { id: Tab; label: string; dirty: boolean }[] = [
    { id: "rooming", label: et("enc.tab.rooming"), dirty: rooming.hasUnsavedChanges },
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
      <div className="enc-tabs" role="tablist">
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
      <div role="tabpanel" id={`enc-panel-${tab}`} aria-labelledby={`enc-tab-${tab}`}>
        {tab === "rooming" && (
          <RoomingPanel
            saver={rooming as DocAutosaver<RoomingInput>}
            summary={summary.data}
            editable={roomingEditable(encounter.status, caps)}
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
                editable={documentationEditable(encounter.status, caps)}
              />
            )
          ) : (
            <p className="notice">{et("doc.notStarted")}</p>
          ))}
        {tab === "review" && roomingDoc && docDoc && (
          <ReviewPanel
            missing={[...new Set([...missing, ...(serverMissing ?? [])])]}
            outputs={pendingOutputs(roomingDoc, docDoc, summary.data)}
            template={template}
            canSign={actions.includes("sign")}
            busy={busy}
            signing={sign.isPending}
            onSign={() => sign.mutate()}
          />
        )}
      </div>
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

/** Warns before the tab closes or reloads while edits are not on the node yet. */
function useUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active]);
}
