import type { Subject } from "@glanis/domain";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Command, defaultFilter } from "cmdk";
import { useId, useMemo, useState, useSyncExternalStore } from "react";
import { useI18n } from "../i18n/context";
import { SECTION_LABELS, SECTIONS, type Section } from "../search";
import { useSignedIn } from "../session/session";
import { PATIENTS_SHOWN, patientMatcher } from "./patientSearch";
import { usePatients } from "./queries";

/** Moves focus to a field once the section it lives in has rendered. */
const focusSoon = (id: string) =>
  requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(id)?.focus()));

/**
 * cmdk ranks what is listed, but `patientMatcher` alone decides which patients match: one it accepted
 * stays listed even where cmdk scores it 0 (a phone typed as `555.987`, a name typed last name first).
 */
const rank: typeof defaultFilter = (value, search, keywords) =>
  Math.max(defaultFilter(value, search, keywords), /^(patient|tab) /.test(value) ? 0.0001 : 0);

/**
 * The keyboard entry point (Cmd/Ctrl+K): find a patient, switch charts, jump to a section, start a
 * draft or an access request, lock or sign out. Built on cmdk, which renders a Radix Dialog
 * (focus trap, Escape, `aria-modal`) around a filtered listbox.
 */
export function CommandPalette(props: { onOpenChange: (open: boolean) => void; onSignOut: () => void }) {
  const { t } = useI18n();
  const { workspace, lock, session } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const patients = usePatients();
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const current = params.subject as Subject | undefined;
  const [search, setSearch] = useState("");
  // Never deferred: Enter acts on what is listed, so the list must follow the text at once.
  const matches = useMemo(() => patientMatcher(search), [search]);
  const found = useMemo(() => (patients.data?.patients ?? []).filter(matches), [patients.data, matches]);
  const cut = found.length > PATIENTS_SHOWN;
  const cutId = useId();
  // An open chart opens a patient too, so it is matched like one, by its placeholder name if need be.
  const tabs = workspace.openTabs().flatMap((subject) => {
    const patient = patients.data?.patients.find((p) => p.subject === subject);
    const name = patient?.displayName ?? t("patients.placeholder", { id: subject.slice(0, 8) });
    const listed = patient ? matches(patient) : name.toLowerCase().includes(search.trim().toLowerCase());
    return listed ? [{ subject, name, patient }] : [];
  });

  const run = (action: () => void) => {
    props.onOpenChange(false);
    action();
  };
  const openChart = (subject: Subject) =>
    navigate({
      to: "/patients/$subject",
      params: { subject },
      search: workspace.tabView(subject),
    });
  const goToSection = (section: Section) =>
    navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, section }) });

  return (
    <Command.Dialog
      open
      onOpenChange={props.onOpenChange}
      label={t("shell.commands")}
      filter={rank}
      className="palette"
      overlayClassName="palette-overlay"
      contentClassName="palette-content"
    >
      <Command.Input
        value={search}
        onValueChange={setSearch}
        placeholder={t("palette.placeholder")}
        aria-describedby={cut ? cutId : undefined}
      />
      <Command.List>
        <Command.Empty>{t("palette.empty")}</Command.Empty>
        {current && ["nurse", "physician"].includes(session.clinician.role) && (
          <Command.Group heading={t("palette.sections")}>
            {SECTIONS.map((section) => (
              <Command.Item
                key={section}
                value={`section ${section}`}
                keywords={[t(SECTION_LABELS[section])]}
                onSelect={() => run(() => void goToSection(section))}
              >
                {t(SECTION_LABELS[section])}
              </Command.Item>
            ))}
            <Command.Item
              value="action new-draft"
              keywords={[t("palette.newDraft")]}
              onSelect={() =>
                run(() => {
                  const draft = workspace.draft(current);
                  void draft.flush().then((saved) => {
                    if (saved) draft.reset();
                    void goToSection("notes").then(() => focusSoon("compose-title"));
                  });
                })
              }
            >
              {t("palette.newDraft")}
            </Command.Item>
            {session.clinician.role === "physician" && (
              <Command.Item
                value="action new-request"
                keywords={[t("palette.newRequest")]}
                onSelect={() => run(() => void goToSection("sharing").then(() => focusSoon("access-purpose")))}
              >
                {t("palette.newRequest")}
              </Command.Item>
            )}
          </Command.Group>
        )}
        {tabs.length > 0 && (
          <Command.Group heading={t("palette.tabs")}>
            {tabs.map(({ subject, name, patient }) => (
              <Command.Item
                key={subject}
                value={`tab ${subject}`}
                keywords={[name]}
                onSelect={() => run(() => void openChart(subject))}
              >
                {name}
                {patient && <Identity p={patient} />}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        <Command.Group heading={t("palette.patients")}>
          {found.slice(0, PATIENTS_SHOWN).map((p) => (
            <Command.Item
              key={p.subject}
              value={`patient ${p.subject}`}
              keywords={[p.displayName, p.birthDate, p.mrn, p.phone, p.email]}
              onSelect={() => run(() => void openChart(p.subject))}
            >
              {p.displayName}
              <Identity p={p} />
            </Command.Item>
          ))}
        </Command.Group>
        <Command.Group heading={t("palette.actions")}>
          <Command.Item value="action lock" keywords={[t("palette.lock")]} onSelect={() => run(() => lock("manual"))}>
            {t("palette.lock")}
          </Command.Item>
          <Command.Item value="action sign-out" keywords={[t("palette.signOut")]} onSelect={() => run(props.onSignOut)}>
            {t("palette.signOut")}
          </Command.Item>
        </Command.Group>
      </Command.List>
      {/* Outside the listbox, which may hold only options. Read with the input, not announced per key. */}
      {cut && (
        <p id={cutId} className="muted small-text palette-cut">
          {t("patients.cut", { shown: PATIENTS_SHOWN, total: found.length })}
        </p>
      )}
    </Command.Dialog>
  );
}

/** Tells apart patients who share a name. */
const Identity = ({ p }: { p: { birthDate: string; mrn: string } }) => (
  <span className="muted">
    {" "}
    · {p.birthDate} · MRN {p.mrn}
  </span>
);
