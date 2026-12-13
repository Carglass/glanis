import { type StaffAccount, staffRoles } from "@glanis/api-contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { ClinicalSettingsCard } from "../clinical/ClinicalSettingsCard";
import { useSignedIn } from "../session/session";
import { Templates } from "./Templates";

export function Practice() {
  const { session } = useSignedIn();
  const qc = useQueryClient();
  const admin = session.clinician.role === "admin";
  const staff = useQuery({ queryKey: ["staff"], queryFn: () => call((api) => api.practice.staff()), enabled: admin });
  const download = useMutation({
    mutationFn: () => call((api) => api.practice.exportAudit()),
    onSuccess: (events) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(events, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "practice-audit.json";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  if (!admin) return <p>Administrator access required.</p>;
  return (
    <div className="stack-lg">
      <h1>Practice administration</h1>
      <ClinicalSettingsCard />
      <Templates />
      <section className="card stack">
        <div className="card-head">
          <h2>Staff accounts</h2>
          <button type="button" onClick={() => void staff.refetch()}>
            Refresh
          </button>
        </div>
        <p className="muted">
          Changing a role or suspending access signs the staff member out. Another administrator can change your access.
        </p>
        {staff.error && <p role="alert">{classify(staff.error).message}</p>}
        {staff.data?.map((account) => (
          <StaffRow
            key={JSON.stringify(account)}
            account={account}
            self={account.id === session.clinician.id}
            refresh={(updated) => {
              qc.setQueryData<readonly StaffAccount[]>(["staff"], (list) =>
                list?.map((s) => (s.id === updated.id ? updated : s)),
              );
              void staff.refetch();
            }}
          />
        ))}
      </section>
      <section className="card stack">
        <h2>Audit activity</h2>
        <p>Export event times, types and staff identifiers. Patient identifiers and event details are omitted.</p>
        <button type="button" onClick={() => download.mutate()} disabled={download.isPending}>
          Download audit log (JSON)
        </button>
        {download.error && <p role="alert">{classify(download.error).message}</p>}
      </section>
    </div>
  );
}

function StaffRow({
  account,
  self,
  refresh,
}: {
  account: StaffAccount;
  self: boolean;
  refresh: (updated: StaffAccount) => void;
}) {
  const [role, setRole] = useState(account.role);
  const [active, setActive] = useState(account.active);
  const save = useMutation({
    mutationFn: () =>
      call((api) =>
        api.practice.updateStaff({
          params: { id: account.id },
          payload: {
            active,
            role: role as (typeof staffRoles)[number],
            previousActive: account.active,
            previousRole: account.role,
          },
        }),
      ),
    onSuccess: refresh,
  });
  return (
    <fieldset className="bare staff-row" disabled={self || save.isPending}>
      <strong>{account.displayName}</strong>
      <select aria-label={`Role for ${account.displayName}`} value={role} onChange={(e) => setRole(e.target.value)}>
        {staffRoles.map((r) => (
          <option key={r}>{r}</option>
        ))}
      </select>
      <label>
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active
      </label>
      <button type="button" onClick={() => save.mutate()} disabled={role === account.role && active === account.active}>
        Save
      </button>
      {save.error && <p role="alert">{classify(save.error).message}</p>}
    </fieldset>
  );
}
