import type { Subject } from "@glanis/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage, useClient } from "./api";

export function PatientList(props: {
  selected: Subject | null;
  onSelect: (s: Subject) => void;
  onSignOut: () => void;
}) {
  const client = useClient();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: () => client.clinician.me() });
  const patients = useQuery({ queryKey: ["patients"], queryFn: () => client.clinician.listPatients() });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const register = useMutation({
    mutationFn: () => client.clinician.registerPatient({ payload: { displayName: name, birthDate } }),
    onSuccess: (p) => {
      qc.invalidateQueries({ queryKey: ["patients"] });
      setAdding(false);
      setName("");
      setBirthDate("");
      props.onSelect(p.subject);
    },
  });

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden />
        Glanis
      </div>
      {me.data && (
        <div className="me">
          <strong>{me.data.displayName}</strong>
          <span>{me.data.organization.name}</span>
          <button type="button" className="link" onClick={props.onSignOut}>
            Sign out
          </button>
        </div>
      )}
      <div className="sidebar-head">
        <h2>Patients</h2>
        <button type="button" className="small" onClick={() => setAdding((a) => !a)}>
          {adding ? "Cancel" : "+ Register"}
        </button>
      </div>
      {adding && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            register.mutate();
          }}
        >
          <input placeholder="Full name" value={name} onChange={(e) => setName(e.target.value)} required />
          <input type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} required />
          <button className="primary" type="submit" disabled={register.isPending}>
            Register patient
          </button>
          {register.error && <p className="error">{errorMessage(register.error)}</p>}
        </form>
      )}
      <ul className="patient-list">
        {patients.data?.patients.map((p) => (
          <li key={p.subject}>
            <button
              type="button"
              className={p.subject === props.selected ? "active" : ""}
              onClick={() => props.onSelect(p.subject)}
            >
              <span>{p.displayName}</span>
              <small>
                {p.birthDate} · {p.linked ? "app linked" : "not linked"}
              </small>
            </button>
          </li>
        ))}
        {patients.data?.patients.length === 0 && <li className="muted">No patients yet.</li>}
      </ul>
    </aside>
  );
}
