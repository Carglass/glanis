import { type ClinicalSettings, type ClinicalSettingsInput, DEFAULT_CLINICAL_SETTINGS } from "@glanis/api-contract";
import { ImagingRelease, TerminologyRegion, UnitSystem } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { DbTimestamp, iso, rowsOf } from "./rows";

type Q<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

const getClinicalSettingsRows = rowsOf({
  region: TerminologyRegion,
  units: UnitSystem,
  release: ImagingRelease,
  holdDays: Schema.Int,
  criticalReviewMinutes: Schema.Int,
  updatedAt: DbTimestamp,
});

export const getClinicalSettings = (organizationId: string): Q<ClinicalSettings> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = getClinicalSettingsRows(
      yield* sql`
      SELECT terminology_region AS region, unit_system AS units, imaging_release AS release,
             imaging_hold_days AS "holdDays",
             critical_review_minutes AS "criticalReviewMinutes", updated_at AS "updatedAt"
        FROM clinical_settings WHERE organization_id = ${organizationId}`,
    );
    if (!row) return DEFAULT_CLINICAL_SETTINGS;
    return {
      terminologyRegion: row.region,
      unitSystem: row.units,
      imagingRelease: row.release,
      imagingHoldDays: row.holdDays,
      criticalReviewMinutes: row.criticalReviewMinutes,
      updatedAt: iso(row.updatedAt),
    };
  });

export const putClinicalSettings = (
  organizationId: string,
  s: ClinicalSettingsInput,
  updatedBy: string,
  at: string,
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO clinical_settings
        (organization_id, terminology_region, unit_system, imaging_release, imaging_hold_days,
         critical_review_minutes, updated_by, updated_at)
      VALUES (${organizationId}, ${s.terminologyRegion}, ${s.unitSystem}, ${s.imagingRelease}, ${s.imagingHoldDays},
              ${s.criticalReviewMinutes}, ${updatedBy}, ${at}::timestamptz)
      ON CONFLICT (organization_id) DO UPDATE SET
        terminology_region = EXCLUDED.terminology_region,
        unit_system = EXCLUDED.unit_system,
        imaging_release = EXCLUDED.imaging_release,
        imaging_hold_days = EXCLUDED.imaging_hold_days,
        critical_review_minutes = EXCLUDED.critical_review_minutes,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at`),
  );
