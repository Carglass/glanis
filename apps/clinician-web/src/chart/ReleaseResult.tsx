import type { RecordId, Subject, VersionId } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { useRefreshChart } from "../workspace/queries";

/**
 * A result or imaging report the patient does not have yet. A laboratory result waits until its hold is lifted. An
 * imaging report goes out by itself, at the patient's first sync past its time, or when a physician releases it.
 */
export function HeldResult({
  subject,
  recordId,
  versionId,
  releaseAt,
}: {
  subject: Subject;
  recordId: RecordId;
  /** The version shown, which the physician reviews before releasing. */
  versionId: VersionId;
  releaseAt: string | null;
}) {
  const { session } = useSignedIn();
  const { t, dateTime } = useI18n();
  const refresh = useRefreshChart(subject);
  const release = useMutation({
    mutationFn: () =>
      call((api) => api.encounters.releaseResult({ params: { recordId }, payload: { expectedVersionId: versionId } })),
    onSuccess: refresh,
  });
  if (releaseAt === null)
    return (
      <p className="held-result">
        <span className="badge warn">{t("result.heldByPhysician")}</span>
      </p>
    );
  return (
    <p className="held-result">
      <span className="badge warn">
        {Date.parse(releaseAt) <= Date.now() ? t("result.heldDue") : t("result.held", { time: dateTime(releaseAt) })}
      </span>{" "}
      {session.clinician.role === "physician" && (
        <button type="button" className="small" disabled={release.isPending} onClick={() => release.mutate()}>
          {release.isPending ? t("result.releasing") : t("result.release")}
        </button>
      )}
      {release.error && <span role="alert"> {classify(release.error).message}</span>}
    </p>
  );
}
