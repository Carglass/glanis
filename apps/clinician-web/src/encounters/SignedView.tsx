import type { Subject } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { call, classify } from "../api/runtime";
import { chartKey } from "../workspace/queries";
import { addAddendum, encounterKey } from "./client";
import { useEncounterText } from "./messages";
import { summarizeVitals } from "./model";
import { useEncounterEnv } from "./shared";
import type { Encounter, SignedEncounter } from "./wire";

/**
 * A signed encounter: the locked note exactly as signed, the signature, what was published, and the
 * append-only addenda (attributed and timestamped; the original text is never touched).
 */
export function SignedView({
  encounter,
  published,
  canAddendum,
}: {
  encounter: Encounter;
  /** What signing published, when this page did the signing. */
  published: SignedEncounter["published"] | null;
  canAddendum: boolean;
}) {
  const { et, dateTime } = useEncounterText();
  const doc = encounter.documentation;
  const r = encounter.rooming;
  const vitals = summarizeVitals(r.vitals);
  return (
    <div className="stack-lg">
      <section className="card enc-signed">
        <div className="card-head">
          <h2>{et("signed.heading")}</h2>
          <span className="enc-lock" aria-hidden="true">
            🔒
          </span>
        </div>
        {encounter.signedBy && encounter.signedAt && (
          <p className="enc-signature">
            {et("signed.by", {
              name: encounter.signedBy.displayName,
              role: encounter.signedBy.role,
              time: dateTime(encounter.signedAt),
            })}
          </p>
        )}
        <p className="muted small-text">{et("signed.immutable")}</p>
        {r.chiefComplaint && (
          <div className="enc-note-block">
            <h3>{et("room.cc")}</h3>
            <p>{r.chiefComplaint}</p>
          </div>
        )}
        {vitals && (
          <div className="enc-note-block">
            <h3>{et("room.vitals")}</h3>
            <p>{vitals}</p>
          </div>
        )}
        {doc.sections
          .filter((s) => s.text.trim())
          .map((s) => (
            <div key={s.key} className="enc-note-block">
              <h3>{s.title}</h3>
              <p className="enc-pre">{s.text}</p>
            </div>
          ))}
        {doc.diagnoses.length > 0 && (
          <div className="enc-note-block">
            <h3>{et("doc.diagnoses")}</h3>
            <ul>
              {doc.diagnoses.map((d) => (
                <li key={`${d.code.system}|${d.code.code}`}>
                  <code className="enc-code">{d.code.code}</code> {d.title}
                  {d.primary && <span className="badge ok">{et("doc.dx.primary")}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {doc.orders?.map((order) => (
          <div key={JSON.stringify(order)} className="enc-note-block">
            <h3>
              {order.kind} · {order.title}
            </h3>
            <p>{order.instructions}</p>
          </div>
        ))}
        {doc.carePlan.trim() && (
          <div className="enc-note-block">
            <h3>{et("doc.carePlan")}</h3>
            <p className="enc-pre">{doc.carePlan}</p>
          </div>
        )}
        <div className="enc-note-block">
          <h3>{et("review.signedOutputs")}</h3>
          {published ? (
            <ul className="enc-outputs">
              {published.map((v) => (
                <li key={v.header.body.versionId}>
                  <span className="cat">{v.header.body.category}</span> {v.content.title}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{et("signed.published", { count: encounter.publishedVersionIds.length })}</p>
          )}
        </div>
      </section>
      <Addenda encounter={encounter} canAdd={canAddendum} />
    </div>
  );
}

function Addenda({ encounter, canAdd }: { encounter: Encounter; canAdd: boolean }) {
  const { et, dateTime } = useEncounterText();
  const { me } = useEncounterEnv();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  /** Set after a failure that may have reached the node: the retry first checks it did not. */
  const uncertainSince = useRef<string | null>(null);
  const add = useMutation({
    mutationKey: ["encounter-addendum", encounter.id],
    mutationFn: async (body: string) => {
      if (uncertainSince.current !== null) {
        const since = uncertainSince.current;
        const fresh = await call((api) => api.encounters.get({ params: { encounterId: encounter.id } }));
        const landed = fresh.addenda.some(
          (a) => a.author.clinicianId === me.id && a.text === body && a.createdAt >= since,
        );
        if (landed) return fresh;
      }
      const attempt = new Date(Date.now() - 60_000).toISOString();
      try {
        await addAddendum(encounter.id, body);
      } catch (error) {
        if (classify(error).kind === "offline") uncertainSince.current ??= attempt;
        throw error;
      }
      return call((api) => api.encounters.get({ params: { encounterId: encounter.id } }));
    },
    onSuccess: (fresh) => {
      uncertainSince.current = null;
      setText("");
      qc.setQueryData(encounterKey(encounter.id), fresh);
      void qc.invalidateQueries({ queryKey: chartKey(encounter.subject as Subject) });
    },
  });
  return (
    <section className="card">
      <h2>{et("addenda.heading")}</h2>
      {encounter.addenda.length === 0 ? (
        <p className="muted">{et("addenda.none")}</p>
      ) : (
        <ol className="enc-addenda">
          {encounter.addenda.map((a) => (
            <li key={a.id}>
              <p className="muted small-text">
                {et("addenda.by", { name: a.author.displayName, role: a.author.role, time: dateTime(a.createdAt) })}
              </p>
              <p className="enc-pre">{a.text}</p>
            </li>
          ))}
        </ol>
      )}
      {canAdd && (
        <form
          className="stack enc-addendum-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) add.mutate(text.trim());
          }}
        >
          <label>
            {et("addenda.new")}
            <textarea
              rows={4}
              maxLength={20_000}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={add.isPending}
            />
          </label>
          <p className="muted small-text">{et("addenda.hint")}</p>
          <div className="compose-foot">
            {add.error ? <p className="error">{classify(add.error).message}</p> : <span />}
            <button type="submit" className="primary" disabled={add.isPending || !text.trim()}>
              {add.isPending ? et("addenda.submitting") : et("addenda.submit")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
