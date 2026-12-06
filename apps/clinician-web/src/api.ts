import { ApiError, type Chart, type Client, createClient, type Response } from "@glanis/api-contract";
import { createContext, useContext } from "react";

const baseUrl = import.meta.env.VITE_GLANIS_NODE_URL ?? window.location.origin;

export const publicClient = createClient({ baseUrl });
export const clinicianClient = (token: string) => createClient({ baseUrl, token });

export const ClientContext = createContext<Client | null>(null);

export function useClient(): Client {
  const c = useContext(ClientContext);
  if (!c) throw new Error("No signed-in clinician");
  return c;
}

export type Output<E extends keyof Client["clinician"]> = Response<"clinician", E>;
export type { Chart };

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
