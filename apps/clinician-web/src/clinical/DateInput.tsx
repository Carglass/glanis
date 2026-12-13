import { isIsoDate } from "@glanis/domain";
import { useState } from "react";

/**
 * A native date input that reports only real calendar dates (`YYYY-MM-DD`), or `""` when cleared.
 * Some browsers accept years past 9999; Core refuses those, so the field keeps its last date and says why.
 */
export function DateInput({
  value,
  onChange,
  id,
  "aria-describedby": describedBy,
}: {
  value: string | undefined;
  onChange: (date: string) => void;
  /** Set by `Field`, which labels and describes its control. */
  id?: string;
  "aria-describedby"?: string | undefined;
}) {
  const [invalid, setInvalid] = useState(false);
  return (
    <>
      <input
        id={id}
        aria-describedby={describedBy}
        type="date"
        max="9999-12-31"
        value={value?.slice(0, 10) ?? ""}
        aria-invalid={invalid || undefined}
        onBlur={() => setInvalid(false)}
        onChange={(e) => {
          const next = e.target.value;
          const ok = next === "" || isIsoDate(next);
          setInvalid(!ok);
          if (ok) onChange(next);
        }}
      />
      {invalid && (
        <span role="alert" className="error small-text">
          Enter a date with a four-digit year.
        </span>
      )}
    </>
  );
}
