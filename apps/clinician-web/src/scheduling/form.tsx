import type { ReactNode } from "react";
import { classify } from "../api/runtime";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as `children`.
    <label className="sched-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function ErrorLine({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="error">
      {classify(error).message}
    </p>
  );
}
