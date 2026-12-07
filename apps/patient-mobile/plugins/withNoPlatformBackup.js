const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withAppDelegate, withDangerousMod } = require("expo/config-plugins");

const BACKUP_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- ADR-0010 §3: Never back up SQLCipher database, keys, envelopes or attachments via Android Auto Backup. -->
<full-backup-content>
  <exclude domain="database" path="." />
  <exclude domain="file" path="." />
  <exclude domain="sharedpref" path="." />
</full-backup-content>
`;

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- ADR-0010 §3: Exclude SQLCipher database, keys, envelopes and attachments from cloud backup and device transfer. -->
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="database" path="." />
    <exclude domain="file" path="." />
    <exclude domain="sharedpref" path="." />
  </cloud-backup>
  <device-transfer>
    <exclude domain="database" path="." />
    <exclude domain="file" path="." />
    <exclude domain="sharedpref" path="." />
  </device-transfer>
</data-extraction-rules>
`;

const IOS_EXCLUDE_SWIFT = `
  // ADR-0010 §3: Exclude SQLCipher DB, local DMK envelope, and encrypted attachments from iCloud backup.
  private func excludeGlanisWalletFromBackup() {
    let fm = FileManager.default
    guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
    for folder in ["SQLite", "glanis-wallet"] {
      var dir = docs.appendingPathComponent(folder, isDirectory: true)
      try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? dir.setResourceValues(values)
    }
  }
`;

/**
 * Expo config plugin enforcing ADR-0010 §3:
 * - Android: disables Auto Backup (`android:allowBackup="false"`) and installs explicit
 *   full-backup & API 31+ data-extraction exclusion rules for databases, files and sharedprefs.
 * - iOS: marks `Documents/SQLite` and `Documents/glanis-wallet` with `isExcludedFromBackup = true`
 *   in AppDelegate at launch so iCloud / device backups never copy the SQLCipher DB or key files.
 */
function withNoPlatformBackup(config) {
  config = withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app) {
      app.$["android:allowBackup"] = "false";
      app.$["android:fullBackupContent"] = "@xml/glanis_backup_rules";
      app.$["android:dataExtractionRules"] = "@xml/glanis_data_extraction_rules";
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const xmlDir = path.join(cfg.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "glanis_backup_rules.xml"), BACKUP_RULES_XML, "utf8");
      fs.writeFileSync(path.join(xmlDir, "glanis_data_extraction_rules.xml"), DATA_EXTRACTION_RULES_XML, "utf8");
      return cfg;
    },
  ]);

  config = withAppDelegate(config, (cfg) => {
    if (cfg.modResults.language === "swift" && !cfg.modResults.contents.includes("excludeGlanisWalletFromBackup")) {
      const launchMarker = "return super.application(application, didFinishLaunchingWithOptions: launchOptions)";
      const markerIndex = cfg.modResults.contents.indexOf(launchMarker);
      if (markerIndex !== -1) {
        // Insert the call right before return, and place the private helper inside AppDelegate right after application(...).
        const methodEnd = cfg.modResults.contents.indexOf("\n  }", markerIndex);
        if (methodEnd !== -1) {
          const insertPos = methodEnd + "\n  }".length;
          cfg.modResults.contents =
            cfg.modResults.contents.slice(0, markerIndex) +
            `excludeGlanisWalletFromBackup()\n    ` +
            cfg.modResults.contents.slice(markerIndex, insertPos) +
            `\n${IOS_EXCLUDE_SWIFT}` +
            cfg.modResults.contents.slice(insertPos);
        }
      }
    }
    return cfg;
  });

  return config;
}

module.exports = withNoPlatformBackup;
