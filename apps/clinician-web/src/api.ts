import {
  ApiError,
  type Client,
  createClient,
  type RouteName,
  type RouteOutput,
  type Routes,
} from "@glanis/api-contract";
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

export type Output<K extends RouteName> = RouteOutput<Routes[K]>;
export type Chart = Output<"chart">;

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
