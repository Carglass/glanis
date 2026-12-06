import { File } from "expo-file-system";
import { Share } from "react-native";
import type { ExportedBackupFile } from "./walletCustody";

/**
 * Hands an already-written, encrypted `glanis-backup/v1` file to the platform share sheet.
 * All cryptographic work completed before this call, so an Android background auto-lock while
 * the picker/share activity is open never disrupts the backup (ADR-0010 §2).
 */
export async function shareExportedBackup(exported: ExportedBackupFile): Promise<void> {
  await Share.share({
    title: exported.fileName,
    url: exported.uri,
    message: `Glanis encrypted wallet backup (${exported.fileName})`,
  });
}

/**
 * Picks a `glanis-backup/v1` file from device storage and returns its raw bytes, or `null` if cancelled.
 */
export async function pickBackupFileBytes(): Promise<{ readonly name: string; readonly bytes: Uint8Array } | null> {
  const picked = await File.pickFileAsync({ multipleFiles: false });
  if (picked.canceled || !picked.result) return null;
  const file = picked.result;
  const bytes = await file.bytes();
  return { name: file.name || "backup.glnsbk", bytes };
}
