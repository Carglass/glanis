import { File, FileMode, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import type { BackupByteSource, ExportedBackupFile } from "./walletCustody";

const READ_CHUNK_BYTES = 256 * 1024;

export interface PickedBackupFile {
  readonly name: string;
  readonly openSource: () => BackupByteSource;
}

/**
 * Shares an already-written, encrypted `glanis-backup/v1` file via `expo-sharing`, which uses
 * Android `FileProvider` (`FLAG_GRANT_READ_URI_PERMISSION`) and iOS `UIActivityViewController`.
 * All cryptographic work completed before this call (ADR-0010 §2).
 */
export async function shareExportedBackup(exported: ExportedBackupFile): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(`Sharing is not available on this device. Your backup is saved at ${exported.fileName}.`);
  }
  await Sharing.shareAsync(exported.uri, {
    mimeType: "application/octet-stream",
    dialogTitle: "Save encrypted Glanis backup",
    UTI: "public.data",
  });
}

async function* streamFileChunks(file: File): AsyncIterable<Uint8Array> {
  // Android SAF `content://` providers can return non-seekable pipes where FileChannel.position()
  // fails with ESPIPE. Copy `content://` inputs to a private cache file via native sequential I/O
  // (bounded buffer, never loaded into JS RAM), stream 256 KiB slices, then delete the temp copy.
  let tempCopy: File | null = null;
  let handle: ReturnType<File["open"]> | null = null;
  try {
    let target = file;
    if (file.uri.startsWith("content://")) {
      tempCopy = new File(Paths.cache, `glanis-restore-${Date.now()}-${Math.random().toString(16).slice(2)}.glnsbk`);
      await file.copy(tempCopy, { overwrite: true });
      target = tempCopy;
    }
    handle = target.open(FileMode.ReadOnly);
    for (;;) {
      const chunk = await handle.readBytes(READ_CHUNK_BYTES);
      if (chunk.length === 0) break;
      yield chunk;
    }
  } finally {
    if (handle) {
      try {
        handle.close();
      } catch {}
    }
    if (tempCopy?.exists) {
      try {
        tempCopy.delete();
      } catch {}
    }
  }
}

/**
 * Picks a `glanis-backup/v1` file from device storage and returns a lazy bounded-chunk reader
 * so large backup files never load whole into memory.
 */
export async function pickBackupFile(): Promise<PickedBackupFile | null> {
  const picked = await File.pickFileAsync({ multipleFiles: false });
  if (picked.canceled || !picked.result) return null;
  const file = picked.result;
  return {
    name: file.name || "backup.glnsbk",
    openSource: () => streamFileChunks(file),
  };
}
