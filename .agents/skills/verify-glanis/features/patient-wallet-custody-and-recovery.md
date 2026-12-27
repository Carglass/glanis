# Patient wallet custody and recovery

The patient's wallet is protected by a recovery code that only the patient holds. The wallet locks itself, and it can be exported as an end-to-end encrypted backup and restored from that file. After a device is lost, the patient re-links each clinic with a re-link code the clinic issues, which moves authority to a fresh key.

## Sub-features

- `wallet-lock` locks the wallet from the header `Lock` button (and when the app goes to the background); `Unlock wallet` reopens it.
- `backup-export` writes an encrypted `.glnsbk` backup file (`Export encrypted backup`) and records `Last backup`.
- `recovery-rotate` rotates the recovery code, shows the new code once, and makes a fresh backup protected by it.
- `backup-restore` restores the wallet from a `.glnsbk` file with the recovery code that protects it; every clinic then needs a re-link.
- `relink` redeems a clinician-issued re-link code. The clinic connection moves to the next `Link generation`. The code ends with a fingerprint of the clinic's current key, so after the clinic revokes a key it is also how the wallet trusts the new one. No screen revokes a clinic key: `services/core/src/test/key-revocation.test.ts` covers that path.

## How to get to it (user POV)

- Patient App header: `Lock` (accessible name `Lock wallet`). The lock screen offers `Unlock wallet`, `Unlock with recovery code` and `Restore from encrypted backup`.
- Patient App `Settings`:
  - `Recovery code` card: `Rotate recovery code & make fresh backup`.
  - `Encrypted backup & restore` card: `Export encrypted backup` and `Restore from backup file`.
  - `Re-link with a code` card: `Re-link code` and `Verify re-link code`.
  - Each clinic's card shows `Active` or `Re-link required`, its `Link generation`, and `Remote kill lost device`.
- Clinician Workspace, `Access & link` section, `Patient app` card for a linked patient: `Issue re-link code` (then `Issue new re-link code`) and `Revoke lost device`.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes with `patient-mobile` running.
- `patientTabId` holds a wallet that has finished recovery-code setup and is linked to `Northside Hospital`, for example after [Cross-clinic discovery and consent grant](./cross-clinic-discovery-and-consent-grant.md) or [Grant revocation and audit trail](./grant-revocation-and-audit-trail.md).
- `clinicianTabId` is signed in as `Dr. Lucas Brandt physician · Northside Hospital` on Maya's chart.
- Run this recipe last: restoring a backup leaves every clinic at `Re-link required`.

- **Lock and unlock.** On `patientTabId`, `click` button `"Lock wallet"`.
  - `preview_wait_for` `text: "Wallet locked"`. The screen offers `Unlock wallet`, `Unlock with recovery code` and `Restore from encrypted backup`, and no record text.
  - `click` button `"Unlock wallet"`. On web there is no biometric prompt. The tab bar returns.
- **Re-link a clinic.**
  - Read the current generation from the server: `curl -fsS -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients"` gives Maya's `linkGeneration` N (1 after a first link). The server value counts, not the card: a restored wallet can show an older generation.
  - On `clinicianTabId`, `click` the tab whose name starts with `Access & link`, then the button whose name is `Issue re-link code` or, if a code was already issued, `Issue new re-link code` (`role=button[name=/^Issue (new )?re-link code$/]`). `preview_wait_for` `text: "Re-link code — valid until"` and read the code under it: four groups of five characters. The hyphens are optional when typing it.
  - On `patientTabId`, choose tab `"Settings"`. `type` `clear: true` the code into textbox `"Re-link code"` and `click` button `"Verify re-link code"`.
  - `preview_wait_for` `text: "Confirm re-link to"`, then `click` button `role=button[name=/^Confirm re-link to/]`. `preview_wait_for` `text: "Link generation <N+1>"`: the `Northside Hospital` card stays `Active`. If another clinic's card already shows that generation, the wait can match it early, so rely on the `curl` check below.
  - Check the side effect with the same `curl` (retry until it changes). Maya has `"linked":true,"linkGeneration":<N+1>`.
  - Then confirm the `Northside Hospital` card itself reads `Link generation <N+1>` (`preview_evaluate` the text of the card that contains `Northside Hospital`) and save `relinked.png` now, before the restore step changes every card to `Re-link required`.
- **Export a backup.** `click` button `"Export encrypted backup"`.
  - The page shows `Encrypted backup prepared for sharing (glanis-backup-<timestamp>.glnsbk).` and `Last backup created <time>. Glanis cannot confirm an external save. Keep a copy outside this device.`
  - `preview_status` lists the file under `downloads` with its local `path`.
- **Rotate the recovery code.** `click` button `"Rotate recovery code & make fresh backup"`.
  - `preview_wait_for` `text: "I saved it — activate & make fresh backup"`. The new code is shown once under `Write this new recovery code down now`. Read it with `preview_evaluate` and keep it only in the session, never in artifacts.
  - `click` that button and `preview_wait_for` `text: "Share fresh backup"`.
  - `click` the button whose name starts with `Share fresh backup`. On web this downloads the fresh `.glnsbk` file; `preview_status` lists it under `downloads`.
- **Restore from the backup file.**
  - Copy the fresh download into `.verify-artifacts/patient-wallet-custody-and-recovery/<run-id>/` with a `.glnsbk` name. The download path has no extension.
  - `click` button `"Restore from backup file"`, then the button whose name contains `Choose .glnsbk backup file`. `preview_status` reports a `fileChooser`.
  - `preview_act` `upload` with `paths: ["<absolute path to the .glnsbk copy>"]`.
  - `type` the rotated code into textbox `"Restore recovery code"` and `click` button `"Verify & restore backup"`.
  - The page shows `Wallet restored. Re-link each clinic below with a clinician re-link code.` and `Last restored <time>`. Every clinic card reads `Re-link required` with `Restored from backup. Use a re-link code above to activate a fresh key, or remote-kill the lost device below.`
- **Proof.** `relinked.png` was saved right after re-link; save `restored.png` (Settings after restore) plus `api.txt` with the re-link `curl` command, its response body and HTTP status (add `-w '\nHTTP %{http_code}\n'`; expect `200`), under `.verify-artifacts/patient-wallet-custody-and-recovery/<run-id>/`. Do not save any recovery code. The `.verify-artifacts/` directory is gitignored, but the backup file still holds a real wallet.

## Gotchas

- The web build stores this wallet unencrypted in `localStorage` (`glanis.wallet.dev.v3`). Backup files are still end-to-end encrypted, but web proof never covers native SQLCipher custody or biometric unlock.
- Restore with the recovery code that protected that backup: the app states `Older backups still open only with the older recovery code`. Use the fresh backup made by rotation together with the rotated code.
- Re-link codes are valid for 15 minutes (`Re-link code — valid until <time>`). After issuing one, the card offers `Issue new re-link code`.
- `Settings` has two code boxes and two server-address boxes: `Link code` and `Clinic server address` for a first link, and `Re-link code` and `Re-link clinic server address` for re-link. Match their names exactly.
- Resetting the wallet (`localStorage.removeItem("glanis.wallet.dev.v3")`, then a reload) brings back `Set up your recovery code`, which is how the next run starts clean.
