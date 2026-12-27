// biome-ignore lint/suspicious/noDeprecatedImports: only its old positional overload is deprecated
import { useBlocker } from "@tanstack/react-router";
import { useRef } from "react";

/** For a form that lives only on the page: set `typed` once something is entered, and leaving asks first. */
export function useTypedGuard() {
  const typed = useRef(false);
  const mayLeave = () => !typed.current || window.confirm("Discard what you entered?");
  useBlocker({ shouldBlockFn: () => !mayLeave(), enableBeforeUnload: () => typed.current });
  return { typed, mayLeave };
}
