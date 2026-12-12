import type { Subject } from "@glanis/domain";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Command } from "cmdk";
import { useSyncExternalStore } from "react";
import { useI18n } from "../i18n/context";
import { SECTION_LABELS, SECTIONS, type Section } from "../search";
import { useSignedIn } from "../session/session";
import { usePatients } from "./queries";

/** Moves focus to a field once the section it lives in has rendered. */
const focusSoon = (id: string) =>
  requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(id)?.focus()));

/**
 * The keyboard entry point (Cmd/Ctrl+K): find a patient, switch charts, jump to a section, start a
 * draft or an access request, lock or sign out. Built on cmdk, which renders a Radix Dialog
 * (focus trap, Escape, `aria-modal`) around a filtered listbox.
 */
export function CommandPalette(props: { open: boolean; onOpenChange: (open: boolean) => void; onSignOut: () => void }) {
  const { t } = useI18n();
  const { workspace, lock, session } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const patients = usePatients();
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const current = params.subject as Subject | undefined;
  const nameOf = (subject: Subject) =>
    patients.data?.patients.find((p) => p.subject === subject)?.displayName ??
    t("patients.placeholder", { id: subject.slice(0, 8) });

  const run = (action: () => void) => {
    props.onOpenChange(false);
    action();
  };
  const openChart = (subject: Subject, section?: Section) =>
    navigate({
      to: "/patients/$subject",
      params: { subject },
      search: section ? { section } : workspace.tabView(subject),
    });
  const goToSection = (section: Section) =>
    navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, section }) });

  return (
    <Command.Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      label={t("shell.commands")}
      className="palette"
      overlayClassName="palette-overlay"
      contentClassName="palette-content"
    >
      <Command.Input placeholder={t("palette.placeholder")} />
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
                onSelect={() => run(() => void goToSection("access").then(() => focusSoon("access-purpose")))}
              >
                {t("palette.newRequest")}
              </Command.Item>
            )}
          </Command.Group>
        )}
        {workspace.openTabs().length > 0 && (
          <Command.Group heading={t("palette.tabs")}>
            {workspace.openTabs().map((subject) => (
              <Command.Item
                key={subject}
                value={`tab ${subject}`}
                keywords={[nameOf(subject)]}
                onSelect={() => run(() => void openChart(subject))}
              >
                {nameOf(subject)}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        <Command.Group heading={t("palette.patients")}>
          {patients.data?.patients.map((p) => (
            <Command.Item
              key={p.subject}
              value={`patient ${p.subject}`}
              keywords={[p.displayName, p.birthDate, p.mrn, p.phone, p.email]}
              onSelect={() => run(() => void openChart(p.subject))}
            >
              {p.displayName}
              <span className="muted"> · {p.birthDate}</span>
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
    </Command.Dialog>
  );
}
