import { CategoryId } from "@glanis/domain";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { MessageKey } from "./i18n/messages";

export const SECTIONS = ["summary", "record", "visits", "notes", "shared", "access"] as const;
export type Section = (typeof SECTIONS)[number];
export const SECTION_LABELS: Record<Section, MessageKey> = {
  summary: "section.summary",
  record: "section.record",
  visits: "section.visits",
  notes: "section.notes",
  shared: "section.shared",
  access: "section.access",
};
export const SORTS = ["newest", "oldest", "category", "title"] as const;
export type Sort = (typeof SORTS)[number];

/**
 * A chart's view state in the URL: enumerations only. Free text (a filter, a patient name) never
 * goes into the address bar, where it would reach history, logs and the `Referer` header.
 */
export interface ChartSearch {
  readonly section?: Section;
  readonly cat?: CategoryId;
  readonly sort?: Sort;
}

const Section = Schema.Literals(SECTIONS);
const SortSchema = Schema.Literals(SORTS);

/** Lenient: an unknown or malformed value is dropped (the default applies), never an error page. */
export function validateChartSearch(raw: Record<string, unknown>): ChartSearch {
  const section = Option.getOrUndefined(Schema.decodeUnknownOption(Section)(raw.section));
  const cat = Option.getOrUndefined(Schema.decodeUnknownOption(CategoryId)(raw.cat));
  const sort = Option.getOrUndefined(Schema.decodeUnknownOption(SortSchema)(raw.sort));
  return {
    ...(section === undefined ? {} : { section }),
    ...(cat === undefined ? {} : { cat }),
    ...(sort === undefined ? {} : { sort }),
  };
}
