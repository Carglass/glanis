import { useMutation } from "@tanstack/react-query";
import { call, classify } from "../api/runtime";
import { useVisitLabOrders } from "./client";
import { useEncounterText } from "./messages";
import { requisitionDocument } from "./requisition";

/** The visit's tracked laboratory orders. A physician prints the requisition of a placed one. */
export function LabOrdersCard({ encounterId }: { encounterId: string }) {
  const { et } = useEncounterText();
  const query = useVisitLabOrders(encounterId);
  const print = useMutation({
    mutationFn: (orderId: string) => call((api) => api.labOrders.issueRequisition({ params: { orderId } })),
    onSuccess: (requisition) => printDocument(requisitionDocument(requisition)),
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
                onClick={() => print.mutate(o.id)}
              >
                {et("labOrders.print")}
              </button>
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

/** Opens the print dialog on a document of its own, so that nothing of the workspace is printed. */
function printDocument(html: string): void {
  const frame = document.createElement("iframe");
  // Some browsers print nothing from a frame that is not displayed.
  frame.style.cssText = "position:fixed;width:0;height:0;border:0";
  frame.ariaHidden = "true";
  frame.srcdoc = html;
  frame.addEventListener("load", () => {
    const page = frame.contentWindow;
    if (!page) return;
    page.addEventListener("afterprint", () => frame.remove());
    page.print();
  });
  document.body.append(frame);
}
