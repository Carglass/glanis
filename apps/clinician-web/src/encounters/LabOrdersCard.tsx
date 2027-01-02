import type { Subject } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { call, classify } from "../api/runtime";
import { HoldResults } from "../chart/ResultHolds";
import { useI18n } from "../i18n/context";
import { useVisitLabOrders } from "./client";
import { useEncounterText } from "./messages";
import { requisitionDocument } from "./requisition";

/** The visit's tracked laboratory orders. A physician prints the requisition of a placed one. */
export function LabOrdersCard({ encounterId, subject }: { encounterId: string; subject: Subject }) {
  const { t } = useI18n();
  const { et } = useEncounterText();
  const query = useVisitLabOrders(encounterId);
  const print = useMutation({
    mutationFn: (orderId: string) => call((api) => api.labOrders.issueRequisition({ params: { orderId } })),
  });
  const removePrinted = useRef<(() => void) | null>(null);
  // Locking or signing out takes the card away, and the printed patient's details with it.
  useEffect(() => () => removePrinted.current?.(), []);
  const issue = (orderId: string) =>
    print.mutate(orderId, {
      // Unlike the mutation's own callback, this one never runs once the card is gone.
      onSuccess: (requisition) => {
        removePrinted.current?.();
        removePrinted.current = printDocument(requisitionDocument(requisition));
      },
    });
  const error = query.error ?? print.error;
  if (!error && !query.data?.length) return null;
  return (
    <section className="card stack" aria-label={et("labOrders.heading")}>
      <h2>{et("labOrders.heading")}</h2>
      <ul className="enc-outputs">
        {query.data?.map((o) => (
          <li key={o.id}>
            {o.title} <span className="badge">{et(`labOrders.status.${o.status}`)}</span>{" "}
            {o.status === "placed" && !o.flag && (
              <button
                type="button"
                className="small"
                disabled={print.isPending}
                aria-label={et("labOrders.printFor", { title: o.title })}
                onClick={() => issue(o.id)}
              >
                {et("labOrders.print")}
              </button>
            )}
            {(o.status === "placed" || o.status === "resulted" || o.status === "reviewed") && (
              <HoldResults
                subject={subject}
                options={[{ target: { kind: "order", orderId: o.id }, label: o.title }]}
                name={t("hold.startFor", { title: o.title })}
              />
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p className="error" role="alert">
          {classify(error).message}
        </p>
      )}
    </section>
  );
}

/**
 * Opens the print dialog on a document of its own, so that nothing of the workspace is printed. Returns how to take
 * the document away again.
 */
function printDocument(html: string): () => void {
  const frame = document.createElement("iframe");
  // Some browsers print nothing from a frame that is not displayed.
  frame.style.cssText = "position:fixed;width:0;height:0;border:0";
  frame.ariaHidden = "true";
  frame.srcdoc = html;
  frame.addEventListener("load", () => frame.contentWindow?.print());
  document.body.append(frame);
  return () => frame.remove();
}
