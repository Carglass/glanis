import type { ExportedBackupFile } from "./walletCustody";

/** Triggers a browser file download of the encrypted `glanis-backup/v1` container in dev web mode. */
export async function shareExportedBackup(exported: ExportedBackupFile): Promise<void> {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const copy = new Uint8Array(exported.bytes.length);
  copy.set(exported.bytes);
  const blob = new Blob([copy], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = exported.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Opens a browser file input to read a `glanis-backup/v1` file in dev web mode. */
export function pickBackupFileBytes(): Promise<{ readonly name: string; readonly bytes: Uint8Array } | null> {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined") {
      resolve(null);
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".glnsbk,application/octet-stream";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      try {
        const buf = await file.arrayBuffer();
        resolve({ name: file.name, bytes: new Uint8Array(buf) });
      } catch (e) {
        reject(e);
      }
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}
