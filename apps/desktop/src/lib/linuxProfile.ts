import { invoke, isTauri } from "@tauri-apps/api/core";
import { listFileBlobIds, putFileBlob } from "./localStore";

const migratedKey = "lumora:webkit-import-v1";

type LegacyProfile = {
  settings: Record<string, string>;
  attachments: { blob: number; sha256: string; fileIds: string[] }[];
};

// Complete this before React initializes the storage folder, sync and open tabs.
// The old profile stays intact. An interrupted import can resume without
// replacing newer preferences or copies already committed to Chromium.
export async function importLinuxProfile() {
  if (!isTauri() || !navigator.platform.startsWith("Linux") || localStorage.getItem(migratedKey)) {
    return;
  }

  const { settings, attachments } = await invoke<LegacyProfile>("legacy_webkit_profile");
  for (const [key, value] of Object.entries(settings)) {
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, value);
    }
  }

  if (attachments.length) {
    const existing = await listFileBlobIds();
    for (const { blob, sha256, fileIds } of attachments) {
      const missing = fileIds.filter((id) => !existing.has(id));
      if (!missing.length) continue;
      const bytes = await invoke<ArrayBuffer>("legacy_webkit_attachment", { blob, sha256 });
      const pdf = new Blob([bytes], { type: "application/pdf" });
      for (const id of missing) {
        await putFileBlob(id, pdf);
      }
    }
  }
  localStorage.setItem(migratedKey, "1");
}
