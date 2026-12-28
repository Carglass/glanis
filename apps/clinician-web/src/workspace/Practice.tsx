import { STAFF_ROLES, type StaffAccount, type StaffRole } from "@glanis/api-contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { call } from "../api/runtime";
import { ClinicalSettingsCard } from "../clinical/ClinicalSettingsCard";
import { ErrorLine } from "../scheduling/form";
import { useSignedIn } from "../session/session";
import { Templates } from "./Templates";
import { useUnsavedGuard } from "./useTypedGuard";

/** One page per task, each its own entry in the administrator's navigation. */
export function Practice({ page }: { page: "staff" | "templates" | "clinical" }) {
  const { session } = useSignedIn();
  if (session.clinician.role !== "admin") return <p>Administrator access required.</p>;
  if (page === "templates") return <Templates />;
  if (page === "clinical") return <ClinicalSettingsCard />;
  return <Staff />;
}

function Staff() {
  const { session } = useSignedIn();
  const qc = useQueryClient();
  const [edited, setEdited] = useState(0);
  const countEdited = useCallback((change: 1 | -1) => setEdited((n) => n + change), []);
  useUnsavedGuard(edited > 0);
  const staff = useQuery({ queryKey: ["staff"], queryFn: () => call((api) => api.practice.staff()) });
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
  return (
    <div className="stack-lg">
      <section className="card stack">
        <div className="card-head">
          <h1>Staff accounts</h1>
          <button type="button" onClick={() => void staff.refetch()}>
            Refresh
          </button>
        </div>
        <p className="muted">
          Changing a role or suspending access signs the staff member out. Another administrator can change your access.
        </p>
        <ErrorLine error={staff.error} />
        {staff.data?.map((account) => (
          <StaffRow
            key={JSON.stringify(account)}
            account={account}
            self={account.id === session.clinician.id}
            onEdited={countEdited}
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
        <ErrorLine error={download.error} />
      </section>
    </div>
  );
}

function StaffRow({
  account,
  self,
  onEdited,
  refresh,
}: {
  account: StaffAccount;
  self: boolean;
  /** One more (1) or one fewer (-1) row differs from what is saved. */
  onEdited: (change: 1 | -1) => void;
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
            role: role as StaffRole,
            previousActive: account.active,
            previousRole: account.role,
          },
        }),
      ),
    onSuccess: refresh,
  });
  const unchanged = role === account.role && active === account.active;
  useEffect(() => {
    if (unchanged) return;
    onEdited(1);
    return () => onEdited(-1);
  }, [unchanged, onEdited]);
  return (
    <fieldset className="bare staff-row" disabled={self || save.isPending}>
      <strong>{account.displayName}</strong>
      <select aria-label={`Role for ${account.displayName}`} value={role} onChange={(e) => setRole(e.target.value)}>
        {STAFF_ROLES.map((r) => (
          <option key={r}>{r}</option>
        ))}
      </select>
      <label>
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active
      </label>
      <button type="button" onClick={() => save.mutate()} disabled={unchanged}>
        Save
      </button>
      <ErrorLine error={save.error} />
    </fieldset>
  );
}
