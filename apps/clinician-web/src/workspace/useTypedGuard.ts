// biome-ignore lint/suspicious/noDeprecatedImports: only its old positional overload is deprecated
import { useBlocker } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

export const confirmDiscard = () => window.confirm("Discard what you entered?");

/** For a form that can tell whether it differs from what is saved: leaving asks first while it does. */
export function useUnsavedGuard(unsaved: boolean) {
  const { typed } = useTypedGuard();
  useEffect(() => {
    typed.current = unsaved;
  }, [typed, unsaved]);
}

/** For a form that lives only on the page: set `typed` once something is entered, and leaving asks first. */
export function useTypedGuard() {
  const typed = useRef(false);
  const mayLeave = () => !typed.current || confirmDiscard();
  useBlocker({ shouldBlockFn: () => !mayLeave(), enableBeforeUnload: () => typed.current });
  return { typed, mayLeave };
}
