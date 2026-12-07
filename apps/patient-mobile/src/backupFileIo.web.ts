import type { BackupByteSource, ExportedBackupFile } from "./walletCustody";

const READ_CHUNK_BYTES = 256 * 1024;

export interface PickedBackupFile {
  readonly name: string;
  readonly openSource: () => BackupByteSource;
}

/** Triggers a browser file download of the encrypted `glanis-backup/v1` container in dev web mode. */
export async function shareExportedBackup(exported: ExportedBackupFile): Promise<void> {
  if (typeof document === "undefined" || typeof URL === "undefined" || !exported.bytes) return;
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

async function* streamBlobChunks(file: globalThis.File): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < file.size; offset += READ_CHUNK_BYTES) {
    const buf = await file.slice(offset, Math.min(offset + READ_CHUNK_BYTES, file.size)).arrayBuffer();
    yield new Uint8Array(buf);
  }
}

/** Opens a browser file input returning a bounded-chunk async iterable in dev web mode. */
export function pickBackupFile(): Promise<PickedBackupFile | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve(null);
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".glnsbk,application/octet-stream";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      resolve({
        name: file.name,
        openSource: () => streamBlobChunks(file),
      });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}
