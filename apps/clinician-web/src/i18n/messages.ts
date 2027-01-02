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
  "shell.commands": "Find patient",
  "shell.openCharts": "Open charts",
  "shell.closeTab": "Close {name}",
  "shell.unsavedTab": "Unsaved changes",
  "shell.signOutUnsaved": {
    one: "{count} draft is not saved yet and will be lost if you sign out now. Sign out anyway?",
    other: "{count} drafts are not saved yet and will be lost if you sign out now. Sign out anyway?",
  },

  "patients.heading": "Patients",
  "patients.search": "Search patients",
  "patients.searchHint": "Name, date of birth, MRN, phone or email",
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
  "patients.registerFromSchedule": "To register someone new, choose Book or Walk-in in the schedule.",
  "patients.notAdmin": "The patient list is available to the front desk and the care team.",
  "intake.label": "Intake card from the patient's app (optional)",
  "intake.placeholder": "glanis-intake-1.…",
  "intake.hint":
    "A patient new to this clinic can share their details from the Glanis app instead of spelling them out. Check them below before registering.",
  "intake.filled": "Filled in from the patient's intake card. Check the details, then register and issue a link code.",
  "intake.invalid": "That is not a Glanis intake card. Ask the patient to copy it again, or type the details.",
  "patients.linked": "app linked",
  "patients.notLinked": "not linked",
  "patients.placeholder": "Patient {id}",

  "nav.myDay": "My day",
  "nav.today": "Today",
  "nav.schedule": "Schedule",
  "nav.patients": "Patients",
  "nav.staff": "Staff",
  "nav.scheduling": "Scheduling",
  "nav.templates": "Note templates",
  "nav.clinical": "Clinical settings",
  "nav.unsigned": "Unsigned visits",

  "today.heading": "Today's patients",
  "today.everyone": "All doctors' patients",
  "today.readyForYou": "Ready for you",
  "today.readyForDoctor": "Ready for the doctor",
  "today.toRoom": "Waiting to be roomed",
  "today.started": "Visit started",
  "today.expected": "Expected",
  "today.done": "Done",
  "today.toFinish": "To finish",
  "today.late": "Late",
  "today.arriving": "Arriving next",
  "today.waiting": "Waiting",
  "today.roomed": "In a room",
  "today.beingRoomed": "being roomed",
  "today.misfiled": "retracted, wrong patient",
  "today.minutes": "{count} min",
  "today.lateBy": "{count} min late",
  "today.loading": "Loading…",
  "today.none": "No patients left on today's list.",
  "today.allOpen": "All unsigned visits",
  "today.leftOpen": {
    one: "{count} visit still open from an earlier day",
    other: "{count} visits still open from earlier days",
  },
  "today.failed": "Could not load today's patients.",
  "today.leftOpenFailed": "Could not check for visits left open on earlier days.",
  "today.stale": "Not updated since {time}.",
  "today.retry": "Retry",
  "today.announceReady": { one: "{count} patient ready for you", other: "{count} patients ready for you" },
  "today.announceWaiting": {
    one: "{count} patient waiting to be roomed",
    other: "{count} patients waiting to be roomed",
  },

  "home.ready": "Ready for you",
  "home.toRoom": "Waiting to be roomed",
  "home.expected": "Next appointment",
  "home.openVisit": "Open visit",
  "home.room": "Room patient",
  "home.checkIn": "Check in",
  "home.seeSchedule": "Show in schedule",
  "home.waited": "waiting {count} min",
  "home.empty": "Nobody is waiting for you.",
  "home.emptyStale": "Nobody was waiting for you at {time}. The list has not updated since.",

  "identity.line": "Born {date} ({age}) · MRN {mrn}",

  "banner.born": "Born {date}",
  "banner.linked": "Patient app linked",
  "banner.notLinked": "App not linked",
  "banner.revoked": "Device revoked",
  "banner.refresh": "Refresh",
  "banner.refreshing": "Refreshing…",

  "section.summary": "Summary",
  "section.record": "Record",
  "section.visits": "Visits",
  "section.notes": "Notes",
  "section.sharing": "Sharing",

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
  "table.col.recorded": "Recorded",
  "table.col.source": "From",
  "table.col.content": "Content",
  "table.empty": "No entries.",

  "record.unreviewed": "No review recorded",
  "record.reviewed": "Reviewed by {name}, {time}",
  "review.heading": { one: "{count} result to review", other: "{count} results to review" },
  "review.acknowledge": "Acknowledge and close review",
  "review.acknowledging": "Saving…",
  "review.reason.corrected": "Corrected by the laboratory",
  "review.reason.cancelled": "Cancelled by the laboratory",
  "review.dueBy": "Urgent · review by {time}",
  "review.overdue": "Urgent · overdue since {time}",
  "review.for": "For {name}",
  "review.forAnyone": "For any physician",
  "review.earlier": "{name} reviewed what the laboratory reported before, {time}.",
  "review.interpretation": "Needs another look: “{title}” was signed for what the laboratory reported before.",
  "review.outdated": "Based on an earlier report",
  "review.outdatedOpen": "Based on an earlier report · needs re-review",
  "nav.results": "Results",
  "results.heading": "Results to review",
  "results.everyone": "Include colleagues’ results",
  "results.none": "No results wait for you.",
  "results.failed": "This list may be out of date.",
  "results.received": "Received {time}",
  "results.held": "Reports not on a chart yet",
  "results.hold.unknown-author": "Unknown laboratory",
  "results.hold.patient-not-matched": "No matching patient",
  "results.hold.patient-name-differs": "Patient name differs",
  "results.hold.order-not-matched": "No matching order",
  "results.hold.order-cancelled": "Order cancelled",
  "results.hold.order-flagged": "Visit cancelled or retracted",
  "results.hold.order-already-resulted": "Order already has a result",
  "results.hold.report-changed": "Differs from the report on the chart",
  "results.hold.earlier-report-missing": "Earlier report never arrived",
  "results.hold.cancelled-by-laboratory": "Cancelled by the laboratory",
  "results.hold.filing-withdrawn": "Taken off a chart",
  "record.report.partial": "Partial result",
  "record.report.corrected": "Corrected result",
  "record.report.cancelled": "Cancelled by the laboratory",
  "record.reportedBy": "Reported by {author}, received through {source}",
  "record.filed": "Filed {time}",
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
  "result.heldByPhysician": "Held from the patient by a physician",
  "result.release": "Release now",
  "result.releasing": "Releasing…",
  "hold.patient": "Every new laboratory result",
  "hold.order": "Results of the order “{title}”",
  "hold.result": "“{title}” and its later versions",
  "hold.otherOrder": "Results of an order from an unsigned visit",
  "hold.heading": "Held from the patient: {target}",
  "hold.reason": "Reason: {reason}",
  "hold.setBy": "Set by {name}, {time}",
  "hold.lift": "Lift hold and release",
  "hold.start": "Hold from the patient…",
  "hold.startFor": "Hold the results of {title} from the patient",
  "hold.explain":
    "Laboratory results reach the patient at once. Hold one only for a reason specific to this patient. It stays held until a physician lifts it.",
  "hold.what": "What to hold",
  "hold.choose": "Choose…",
  "hold.why": "Reason (kept in the audit log)",
  "hold.cancel": "Cancel",
  "hold.save": "Hold",
  "summary.visits": "Recent visits",
  "summary.noVisits": "No visits yet.",
  "summary.openVisit": "Open visit",
  "summary.none": "None recorded.",
  "summary.shared": "Shared by the patient from other organizations",
  "summary.available": "Other clinics hold {categories} for this patient, not covered by an active grant.",
  "summary.requestAccess": "Request access",
  "summary.provenance": "From {source} · recorded {signed} · synced {synced}",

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

  "error.forbidden": "You are not allowed to do this.",
  "error.notFound": "Not found.",
  "error.offline": "The node cannot be reached.",
  "chart.loading": "Loading chart…",
  "chart.sections": "Chart sections",
  "chart.invalidSubject": "This is not a patient identifier.",
} as const satisfies Record<string, string | PluralMessage>;

export interface PluralMessage {
  readonly one: string;
  readonly other: string;
}
export type MessageKey = keyof typeof en;

/** Finds a message, picks its plural form by `{count}` and fills its `{name}` placeholders. */
export function translator<K extends string>(messages: Readonly<Record<K, string | PluralMessage>>, locale: string) {
  const plural = new Intl.PluralRules(locale);
  return (key: K, params: Readonly<Record<string, string | number>> = {}): string => {
    const message = messages[key];
    const template =
      typeof message === "string"
        ? message
        : plural.select(Number(params.count ?? 0)) === "one"
          ? message.one
          : message.other;
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
  };
}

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

/** English text; dates, numbers and plurals follow the browser's own locale. */
export function makeI18n(): I18n {
  const locale = navigator.languages[0] ?? "en";
  const dateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const timeFormat = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  return {
    locale,
    t: translator(en, locale),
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
