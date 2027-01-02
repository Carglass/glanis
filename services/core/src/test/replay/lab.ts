/**
 * The simulated laboratory's end of its connection to Harbor. All of it is fictional. It writes reports and
 * delivers them with the credential the clinic gave its exchange, like any registered report source. It also
 * takes orders, and keeps what it received apart from what Glanis believes it sent.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ExternalReport } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import { LabGatewayError, type LabGatewayShape, type LabOrderMessage } from "../../services/lab-gateway";

export const EXCHANGE = "Bayside Lab Exchange (demo)";
export const LABORATORY = "Tidewater Reference Laboratory (demo)";

/** A report on an order the laboratory received, for the patient and with the labels the order came with. */
export const kidneyPanel = (
  { orderId, patient, sensitivity }: LabOrderMessage,
  values: { readonly potassium: number; readonly creatinine: number },
  { reportId, issuedAt, status }: Pick<ExternalReport, "reportId" | "issuedAt" | "status">,
): ExternalReport => ({
  reportId,
  status,
  orderId,
  author: { organization: LABORATORY, responsible: "Dr. Noor Halvorsen (demo)" },
  patient,
  issuedAt,
  sensitivity,
  result: {
    title: "Basic metabolic panel",
    code: { system: "http://loinc.org", code: "24320-4", display: "Basic metabolic panel" },
    effectiveAt: issuedAt,
    observations: [
      {
        name: "Potassium",
        code: { system: "http://loinc.org", code: "2823-3" },
        value: values.potassium,
        unit: "mmol/L",
        referenceRange: { low: 3.5, high: 5.1 },
        interpretation: values.potassium >= 6.5 ? "critical-high" : values.potassium > 5.1 ? "high" : "normal",
      },
      {
        name: "Creatinine",
        code: { system: "http://loinc.org", code: "2160-0" },
        value: values.creatinine,
        unit: "mg/dL",
        referenceRange: { low: 0.6, high: 1.2 },
        interpretation: "high",
      },
    ],
  },
});

type Answer = "accepts" | "is unreachable" | "accepts, but its answer is lost";
type Receipt = { readonly clinicId: string; readonly orderId: string } & (
  | { readonly kind: "order"; readonly order: LabOrderMessage }
  | { readonly kind: "cancellation" }
);

/** The laboratory's order desk. With a `file`, what it received survives a restart of the replay. */
export class SimulatedLab implements LabGatewayShape {
  readonly destination = LABORATORY;
  /** How it treats the messages that arrive from now on. */
  answer: Answer = "accepts";
  /** Every message it received, repeats included. */
  readonly receipts: Receipt[];

  constructor(private readonly file?: string) {
    this.receipts =
      file && existsSync(file)
        ? readFileSync(file, "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as Receipt)
        : [];
  }

  /** One entry per order it would run or was told not to run, however often it was sent. */
  orders() {
    const keyOf = (r: Receipt) => `${r.clinicId}/${r.orderId}`;
    return [...new Set(this.receipts.map(keyOf))].map((key) => {
      const own = this.receipts.filter((r) => keyOf(r) === key);
      const placed = own.flatMap((r) => (r.kind === "order" ? [r.order] : []));
      return { order: placed[0], timesReceived: placed.length, cancelled: placed.length < own.length };
    });
  }

  private keep(receipt: Receipt): void {
    this.receipts.push(receipt);
    if (this.file) appendFileSync(this.file, `${JSON.stringify(receipt)}\n`);
  }

  private readonly receive = (receipt: Receipt) =>
    Effect.suspend(() => {
      if (this.answer === "is unreachable")
        return Effect.fail(new LabGatewayError({ message: "The laboratory is unreachable" }));
      this.keep(receipt);
      return this.answer === "accepts"
        ? Effect.void
        : Effect.fail(new LabGatewayError({ message: "The laboratory did not answer in time" }));
    });

  readonly place = (order: LabOrderMessage) =>
    this.receive({ kind: "order", clinicId: order.clinic.id, orderId: order.orderId, order });
  readonly cancel = (order: { readonly orderId: string; readonly clinicId: string }) =>
    this.receive({ kind: "cancellation", clinicId: order.clinicId, orderId: order.orderId });
}
