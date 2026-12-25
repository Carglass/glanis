import {
  CATEGORIES,
  type CategoryId,
  type ClinicianLabel,
  LABEL_DISPLAY_NAMES,
  PURPOSE_DISPLAY_NAMES,
  type PurposeCode,
} from "@glanis/domain";

/**
 * The workspace's message catalog. Every user-facing string goes through `t()`, so a second locale
 * is a second catalog with the same keys (the type below makes a missing key a compile error).
 * `{name}` placeholders are replaced from the parameters; `{count}` also selects a plural form
 * through `Intl.PluralRules` when the message is an object of plural categories.
 */
const en = {
  "app.title": "Glanis — Clinician workspace",
  "app.brand": "Glanis",

  "signin.heading": "Clinician sign-in",
  "signin.oidc": "Sign in with your organisation",
  "signin.devHint": "Development node — choose a seeded account:",
  "signin.none": "This node offers no sign-in method for the web workspace.",
  "signin.loading": "Checking your session…",
  "signin.error.missing_state": "Sign-in was interrupted. Please try again.",
  "signin.error.invalid_state": "That sign-in link has expired or was already used. Please try again.",
  "signin.error.provider_error": "Your identity provider declined the sign-in.",
  "signin.error.invalid_token": "Your identity provider's answer could not be verified.",
  "signin.error.unknown_account": "Your account is not registered as a clinician on this node.",
  "signin.error.provider_unavailable": "Your identity provider is unavailable. Please try again shortly.",
  "signin.error.generic": "Sign-in failed. Please try again.",

  "lock.heading": "Workspace locked",
  "lock.reason.idle": {
    one: "Locked after {count} minute without activity.",
    other: "Locked after {count} minutes without activity.",
  },
  "lock.reason.idleSeconds": "Locked after {count} seconds without activity.",
  "lock.reason.manual": "You locked the workspace.",
  "lock.reason.expired": "Your session ended. Sign in again to continue.",
  "lock.unlockAs": "Unlock as {name}",
  "lock.switchUser": "Sign in as someone else",
  "lock.unsaved": {
    one: "{count} unsaved draft is kept and saved after you unlock.",
    other: "{count} unsaved drafts are kept and saved after you unlock.",
  },
  "lock.unsavedOidc": {
    one: "{count} draft is held here. Unlock in a new tab, then return here and choose Resume after sign-in.",
    other: "{count} drafts are held here. Unlock in a new tab, then return here and choose Resume after sign-in.",
  },

  "shell.lock": "Lock",
  "shell.signOut": "Sign out",
  "shell.commands": "Commands",
  "shell.openCharts": "Open charts",
  "shell.closeTab": "Close {name}",
  "shell.unsavedTab": "Unsaved changes",
  "shell.signOutUnsaved": {
    one: "{count} draft is not saved yet and will be lost if you sign out now. Sign out anyway?",
    other: "{count} drafts are not saved yet and will be lost if you sign out now. Sign out anyway?",
  },

  "patients.heading": "Patients",
  "patients.search": "Search patients",
  "patients.register": "+ Register",
  "patients.cancel": "Cancel",
  "patients.fullName": "Full name",
  "patients.birthDate": "Date of birth",
  "patients.registerSubmit": "Register patient",
  "patients.scope": "Registered at {clinic}",
  "patients.cut": "Showing {shown} of {total}. Search to narrow.",
  "patients.none": "No patients registered at {clinic} yet.",
  "patients.noMatch": "No one registered at {clinic} matches.",
  "patients.elsewhere":
    "Patients register separately at each clinic. Seen elsewhere? Register them here; they can then link their Glanis app and choose what to share.",
  "intake.label": "Intake card from the patient's app (optional)",
  "intake.placeholder": "glanis-intake-1.…",
  "intake.hint":
    "A patient new to this clinic can share their details from the Glanis app instead of spelling them out. Check them below before registering.",
  "intake.filled": "Filled in from the patient's intake card. Check the details, then register and issue a link code.",
  "intake.invalid": "That is not a Glanis intake card. Ask the patient to copy it again, or type the details.",
  "patients.linked": "app linked",
  "patients.notLinked": "not linked",
  "patients.placeholder": "Patient {id}",

  "home.empty": "Open a patient from the list, or press {shortcut} to search.",

  "banner.born": "Born {date}",
  "banner.subject": "Subject",
  "banner.custodian": "Custodian",
  "banner.linked": "Patient app linked",
  "banner.notLinked": "App not linked",
  "banner.revoked": "Device revoked",
  "banner.refresh": "Refresh",
  "banner.refreshing": "Refreshing…",

  "section.summary": "Summary",
  "section.record": "Record",
  "section.visits": "Visits",
  "section.notes": "Notes",
  "section.shared": "Shared with us",
  "section.access": "Access & link",

  "table.filter": "Filter",
  "table.category": "Category",
  "table.allCategories": "All categories",
  "table.sort": "Sort",
  "table.sort.newest": "Newest first",
  "table.sort.oldest": "Oldest first",
  "table.sort.category": "Category",
  "table.sort.title": "Title",
  "table.count": "Showing {count} of {total}",
  "table.col.category": "Category",
  "table.col.title": "Entry",
  "table.col.labels": "Labels",
  "table.col.signedOff": "Signed off",
  "table.col.source": "From",
  "table.col.received": "Received",
  "table.col.content": "Content",
  "table.empty": "No entries.",

  "record.none": "No signed-off entries.",
  "record.history": "Show history",
  "record.historyHint": "Previous versions and entries marked in error",

  "summary.allergies": "Allergies",
  "summary.nka": "No known allergies recorded here",
  "summary.sharedAllergies": "The patient shared allergy records from other organizations. See below.",
  "summary.allergiesUnknown": "Allergies not documented",
  "summary.problems": "Active problems",
  "summary.medications": "Active medications",
  "summary.vitals": "Latest vitals",
  "summary.noVitals": "No vitals recorded.",
  "summary.results": "Recent results",
  "summary.noResults": "No results recorded.",
  "result.held": "Not yet released to the patient · releases {time}",
  "result.heldDue": "Not yet released to the patient · releases at their next sync",
  "result.release": "Release now",
  "result.releasing": "Releasing…",
  "summary.visits": "Recent visits",
  "summary.noVisits": "No visits yet.",
  "summary.openVisit": "Open visit",
  "summary.none": "None recorded.",
  "summary.shared": "Shared by the patient from other organizations",
  "summary.available": "Other clinics hold {categories} for this patient, not covered by an active grant.",
  "summary.requestAccess": "Request access",
  "summary.provenance": "From {source} · signed {signed} · synced {synced}",

  "received.notice": "Shared data reflects what the patient consented to and may be incomplete.",
  "received.heading": "Received records",
  "received.none": "No records delivered yet.",
  "received.notOpened": "Not opened",
  "received.open": "Open",
  "received.opening": "Opening…",
  "received.hide": "Hide",
  "received.expires": "Hidden at {time}",
  "grants.heading": "Grants",
  "grants.none": "No grants yet.",
  "grants.active": "Grant active",
  "grants.status": "Grant {status}",
  "grants.namedOnly": "named clinician only",
  "grants.expires": "Expires {date}",
  "grants.issued": "Issued {date}",
  "grants.delivered": {
    one: "{count} record delivered, last {date}",
    other: "{count} records delivered, last {date}",
  },
  "grants.awaiting": "awaiting delivery from the patient's device",

  "compose.heading": "Note",
  "compose.saveCopy": "Save my edits as a separate draft",
  "compose.new": "New draft",
  "compose.category": "Category",
  "compose.title": "Title",
  "compose.details": "Details",
  "compose.labels": "Sensitivity labels",
  "compose.signOff": "Sign off",
  "compose.signingOff": "Signing off…",
  "compose.titleRequired": "A title is needed before the draft can be saved.",
  "compose.status.empty": "Start typing — drafts save automatically.",
  "compose.status.dirty": "Unsaved changes",
  "compose.status.saving": "Saving…",
  "compose.status.saved": "Saved {time}",
  "compose.status.offline": "Not saved — connection lost. Retrying at {time}.",
  "compose.status.error": "Not saved: {error}",
  "compose.retry": "Retry now",
  "compose.drafts": "Saved drafts",
  "compose.edit": "Edit",
  "compose.editing": "Editing",
  "compose.signOffNeedsServer": "Sign-off needs the server: the draft must be saved first.",

  "offline.banner": {
    one: "{count} draft is not saved yet. Your edits are kept in this tab only and saving is retried automatically.",
    other:
      "{count} drafts are not saved yet. Your edits are kept in this tab only and saving is retried automatically.",
  },
  "offline.retry": "Retry now",

  "link.issue": "Issue link code",
  "link.code": "Link code — valid until {time}",
  "link.relinkCode": "Re-link code — valid until {time}",
  "link.issueRelink": "Issue re-link code",
  "link.issueNewRelink": "Issue new re-link code",
  "link.issuing": "Issuing…",
  "link.revoke": "Revoke lost device",
  "link.revoking": "Revoking…",
  "link.revokedAt": "Device revoked ({time})",
  "link.heading": "Patient app",

  "access.heading": "Request access",
  "access.unlinked": "The patient needs to link their app before you can see what they hold elsewhere.",
  "access.offered": "The patient holds records from other providers in:",
  "access.nothingOffered":
    "The patient has not shared any categories for discovery. You can still send an open request.",
  "access.categories": "Categories (leave empty for an open request)",
  "access.scopes": "Sensitive scopes, if clinically relevant",
  "access.purpose": "Purpose",
  "access.days": "Days",
  "access.reason": "Reason",
  "access.reasonHint": "Shown to the patient",
  "access.send": "Send request",
  "access.sent": "Request sent to the patient",
  "access.requests": "Requests",
  "access.open": "Open request",

  "palette.placeholder": "Search patients, switch charts, run a command…",
  "palette.empty": "No results.",
  "palette.patients": "Patients",
  "palette.tabs": "Open charts",
  "palette.sections": "Go to section",
  "palette.actions": "Actions",
  "palette.newDraft": "New draft for this patient",
  "palette.newRequest": "New access request for this patient",
  "palette.lock": "Lock workspace",
  "palette.signOut": "Sign out",

  "error.unauthenticated": "Your session ended.",
  "error.forbidden": "You are not allowed to do this.",
  "error.notFound": "Not found.",
  "error.offline": "The node cannot be reached.",
  "error.unexpected": "Something went wrong.",
  "chart.loading": "Loading chart…",
  "chart.sections": "Chart sections",
  "chart.invalidSubject": "This is not a patient identifier.",
} as const satisfies Record<string, string | PluralMessage>;

interface PluralMessage {
  readonly one: string;
  readonly other: string;
}
export type MessageKey = keyof typeof en;
export type Messages = { readonly [K in MessageKey]: string | PluralMessage };

const catalogs: Record<string, Messages> = { en };

export interface I18n {
  readonly locale: string;
  readonly t: (key: MessageKey, params?: Readonly<Record<string, string | number>>) => string;
  readonly dateTime: (iso: string | number) => string;
  readonly time: (iso: string | number) => string;
  /** A calendar date (`YYYY-MM-DD`): never shifted by time zone. */
  readonly date: (iso: string) => string;
  readonly category: (c: CategoryId) => string;
  readonly label: (l: ClinicianLabel) => string;
  readonly purpose: (p: PurposeCode) => string;
}

/** Picks the first browser language that has a catalog; dates and numbers follow the browser's own locale. */
export function makeI18n(languages: readonly string[] = navigator.languages): I18n {
  const locale = languages[0] ?? "en";
  const catalog =
    languages.map((l) => catalogs[l] ?? catalogs[l.split("-")[0] ?? ""]).find((c) => c !== undefined) ?? en;
  const plural = new Intl.PluralRules(locale);
  const dateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const timeFormat = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const t: I18n["t"] = (key, params = {}) => {
    const message = catalog[key];
    const template =
      typeof message === "string"
        ? message
        : plural.select(Number(params.count ?? 0)) === "one"
          ? message.one
          : message.other;
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
  };
  return {
    locale,
    t,
    dateTime: (iso) => dateTimeFormat.format(new Date(iso)),
    time: (iso) => timeFormat.format(new Date(iso)),
    date: (iso) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
      return dateFormat.format(m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(iso));
    },
    category: (c) => CATEGORIES[c].displayName,
    label: (l) => LABEL_DISPLAY_NAMES[l],
    purpose: (p) => PURPOSE_DISPLAY_NAMES[p],
  };
}
