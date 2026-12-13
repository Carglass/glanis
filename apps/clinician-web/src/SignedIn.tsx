import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useState } from "react";
import { createAppRouter } from "./router";
import { useSignedIn } from "./session/session";

/** Mounted only while signed in: locking or signing out unmounts every view, router included. */
export default function SignedIn() {
  const { queries } = useSignedIn();
  const [router] = useState(createAppRouter);
  return (
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
