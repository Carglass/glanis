import { BUILTIN_SOAP_TEMPLATE, type NoteTemplate } from "@glanis/api-contract";
import { newId } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { templatesKey, useTemplates } from "../encounters/client";
import { useAppointmentTypes } from "../scheduling/queries";
import { useUnsavedGuard } from "./useTypedGuard";

export function Templates() {
  const templates = useTemplates();
  const [editing, setEditing] = useState<NoteTemplate | null>(null);
  return (
    <section className="card stack">
      <div className="card-head">
        <h1>Visit note templates</h1>
        <button
          type="button"
          disabled={Boolean(editing)}
          onClick={() => setEditing({ ...BUILTIN_SOAP_TEMPLATE, id: newId(), name: "", builtin: false })}
        >
          New template
        </button>
      </div>
      {templates.error && <p role="alert">{classify(templates.error).message}</p>}
      {editing ? (
        <Editor template={editing} close={() => setEditing(null)} />
      ) : (
        templates.data?.map((t) => (
          <div className="card-head" key={t.id}>
            <strong>{t.name}</strong>
            <span className="muted">
              {t.visitType ?? "General"} · {t.sections.length} sections
            </span>
            <button
              type="button"
              className="small"
              onClick={() => setEditing(t.builtin ? { ...t, builtin: false, id: newId(), name: "" } : t)}
            >
              {t.builtin ? "Use as starting point" : "Edit"}
            </button>
          </div>
        ))
      )}
    </section>
  );
}

function Editor({ template, close }: { template: NoteTemplate; close: () => void }) {
  const [name, setName] = useState(template.name);
  const [visitType, setType] = useState(template.visitType ?? "");
  const [sections, setSections] = useState(template.sections);
  const [phrases, setPhrases] = useState(() => template.phrases.map((p) => ({ ...p, id: newId() })));
  const now = JSON.stringify([name, visitType, sections, phrases]);
  const [opened] = useState(now);
  const qc = useQueryClient();
  const types = useAppointmentTypes();
  const save = useMutation({
    mutationFn: () =>
      call((api) =>
        api.encounters.putTemplate({
          params: { templateId: template.id },
          payload: {
            name,
            visitType: visitType || null,
            sections,
            phrases: phrases.map(({ text, trigger }) => ({ text, trigger })),
          },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: templatesKey });
      close();
    },
  });
  useUnsavedGuard(now !== opened);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <fieldset className="bare stack" disabled={save.isPending}>
        <div className="columns">
          <label>
            Template name
            <input required value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Default for
            <select value={visitType} onChange={(e) => setType(e.target.value)}>
              <option value="">No specific visit type</option>
              {types.data?.map((t) => (
                <option key={t.id}>{t.name}</option>
              ))}
            </select>
          </label>
        </div>
        <h3>Sections</h3>
        {sections.map((s, i) => {
          const change = (patch: Partial<typeof s>) =>
            setSections(sections.map((v) => (v === s ? { ...v, ...patch } : v)));
          return (
            <div key={s.key} className="staff-row">
              <label>
                Heading
                <input value={s.title} required onChange={(e) => change({ title: e.target.value })} />
              </label>
              <label>
                Starting text
                <textarea value={s.defaultText} onChange={(e) => change({ defaultText: e.target.value })} />
              </label>
              <label>
                <input type="checkbox" checked={s.required} onChange={(e) => change({ required: e.target.checked })} />{" "}
                Required
              </label>
              <button
                type="button"
                disabled={sections.length === 1}
                onClick={() => setSections(sections.filter((_, j) => j !== i))}
              >
                Remove
              </button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={() =>
            setSections([...sections, { key: `s${newId().slice(0, 12)}`, title: "", required: false, defaultText: "" }])
          }
        >
          Add section
        </button>
        <h3>Reusable phrases</h3>
        {phrases.map((p) => (
          <div className="staff-row" key={p.id}>
            <label>
              Shortcut
              <input
                required
                pattern="[.][a-z]([a-z0-9]|-){0,39}"
                value={p.trigger}
                onChange={(e) => setPhrases(phrases.map((v) => (v === p ? { ...p, trigger: e.target.value } : v)))}
              />
            </label>
            <label>
              Phrase
              <textarea
                required
                value={p.text}
                onChange={(e) => setPhrases(phrases.map((v) => (v === p ? { ...p, text: e.target.value } : v)))}
              />
            </label>
            <button type="button" onClick={() => setPhrases(phrases.filter((v) => v !== p))}>
              Remove
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setPhrases([...phrases, { id: newId(), trigger: ".", text: "" }])}>
          Add phrase
        </button>
        {save.error && <p role="alert">{classify(save.error).message}</p>}
        <div className="row-actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button className="primary" type="submit">
            Save template
          </button>
        </div>
      </fieldset>
    </form>
  );
}
