import { type Concept, TERMINOLOGY_RESULTS_MAX } from "@glanis/api-contract";
import { REGION_CODE_SYSTEMS, type TerminologyDomain, type TerminologyRegion } from "@glanis/domain";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { type CatalogEntry, STARTER_CATALOG } from "./catalog";

/**
 * Where coded concepts come from. The node ships the starter catalog; a deployment can provide a
 * licensed terminology (a FHIR terminology server's `ValueSet/$expand`, or national dictionaries)
 * by supplying another implementation of this service.
 */
export interface TerminologyProviderShape {
  readonly search: (region: TerminologyRegion, domain: TerminologyDomain, query: string) => readonly Concept[];
}

export class TerminologyProvider extends Context.Service<TerminologyProvider, TerminologyProviderShape>()(
  "@glanis/core/TerminologyProvider",
) {}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const wordsOf = (s: string) =>
  fold(s)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const codeKey = (s: string) => fold(s).replace(/[\s.-]/g, "");

/**
 * Ranks an entry for a query: an exact code first, then a code prefix, then a display or synonym
 * that starts with the query, then entries where every query word starts some word. 0 is no match.
 */
export function rank(entry: CatalogEntry, query: string): number {
  const q = fold(query).trim();
  if (q === "") return 0;
  const code = codeKey(entry.code);
  const qCode = codeKey(query);
  if (code === qCode) return 100;
  if (qCode.length >= 2 && code.startsWith(qCode)) return 80;
  const texts = [entry.display, ...entry.synonyms];
  if (texts.some((t) => fold(t).startsWith(q))) return 60;
  const vocabulary = texts.flatMap(wordsOf);
  const tokens = wordsOf(query);
  return tokens.length > 0 && tokens.every((t) => vocabulary.some((w) => w.startsWith(t))) ? 40 : 0;
}

/** Searches a fixed list of entries by region and domain. */
export function catalogProvider(entries: readonly CatalogEntry[]): TerminologyProviderShape {
  return {
    search: (region, domain, query) => {
      const systems = REGION_CODE_SYSTEMS[region][domain];
      return entries
        .filter((e) => e.domains.includes(domain) && systems.includes(e.system))
        .map((e) => ({ e, score: rank(e, query) }))
        .filter((x) => x.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            systems.indexOf(a.e.system) - systems.indexOf(b.e.system) ||
            a.e.display.length - b.e.display.length ||
            a.e.display.localeCompare(b.e.display),
        )
        .slice(0, TERMINOLOGY_RESULTS_MAX)
        .map(({ e }) => ({
          system: e.system,
          code: e.code,
          display: e.display,
          ...(e.allergenCategory ? { allergenCategory: e.allergenCategory } : {}),
          ...(e.unit ? { unit: e.unit } : {}),
        }));
    },
  };
}

export const StarterTerminology = Layer.succeed(TerminologyProvider, catalogProvider(STARTER_CATALOG));
