// Chromium and WebKitGTK use incompatible browser profiles. The library itself
// stays in lumora.db. Only settings and browser-only PDF blobs need importing.
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

const ORIGIN: &str = if cfg!(dev) {
    "http_127.0.0.1_5173"
} else {
    "tauri_localhost_0"
};
const PREFERENCES: &[&str] = &[
    "lumora:file-storage-settings",
    "lumora:auto-sync-settings",
    "lumora:mendeley-settings",
    "lumora:membership-node-id-v1",
    "lumora:client-id",
    "lumora:workspace-session-v1",
    "lumora:workspace-layout",
    "lumora:documents-column-widths",
    "lumora-collapsed-collections",
    "lumora:qiniu-blob-count-v1",
    "lumora:qiniu-verified-local-files-v1",
];

pub(crate) fn runtime(identifier: &str) -> tauri_runtime_cef::Cef {
    // The default CEF profile lives under XDG_CACHE_HOME. Clearing caches
    // must not discard the only copies of attachments in IndexedDB.
    let data = dirs::data_dir().expect("Cannot locate the Linux application data directory");
    let profile = if cfg!(dev) { "cef-dev" } else { "cef" };
    tauri_runtime_cef::Cef::default().root_cache_path(data.join(identifier).join(profile))
}

#[derive(serde::Serialize)]
pub(crate) struct LegacyProfile {
    settings: BTreeMap<String, String>,
    attachments: Vec<Attachment>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    blob: u64,
    sha256: String,
    file_ids: Vec<String>,
}

#[tauri::command]
pub(crate) async fn legacy_webkit_profile(app: AppHandle) -> Result<LegacyProfile, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let settings = preferences(&data)?;
        let attachments = attachments(&data)?;
        Ok(LegacyProfile {
            settings,
            attachments,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_only(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("Cannot open {}: {e}", path.display()))
}

fn preferences(data: &Path) -> Result<BTreeMap<String, String>, String> {
    let path = data
        .join("localstorage")
        .join(format!("{ORIGIN}.localstorage"));
    let mut settings = BTreeMap::new();
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(settings);
    }
    let db = read_only(&path)?;
    let mut statement = db
        .prepare("SELECT key, value FROM ItemTable")
        .map_err(|e| e.to_string())?;
    let mut rows = statement.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let key: String = row.get(0).map_err(|e| e.to_string())?;
        if !PREFERENCES.contains(&key.as_str()) {
            continue;
        }
        // WebKitGTK stores DOMStrings as little-endian UTF-16 blobs.
        let value = match row.get_ref(1).map_err(|e| e.to_string())? {
            ValueRef::Text(bytes) => String::from_utf8(bytes.to_vec()).ok(),
            ValueRef::Blob(bytes) if bytes.len() % 2 == 0 => {
                let units = bytes
                    .chunks_exact(2)
                    .map(|b| u16::from_le_bytes([b[0], b[1]]));
                String::from_utf16(&units.collect::<Vec<_>>()).ok()
            }
            _ => None,
        }
        .ok_or_else(|| format!("Cannot decode WebKit setting {key}"))?;
        settings.insert(key, value);
    }
    Ok(settings)
}

fn attachment_dir(data: &Path) -> PathBuf {
    data.join("databases/indexeddb/v1")
        .join(ORIGIN)
        .join(hex::encode_upper(Sha256::digest(b"lumora-files")))
}

// Match WebKit's numbered backing files by content. No need to decode
// WebKit's private serialized IndexedDB keys or expose arbitrary paths to JS.
fn attachments(data: &Path) -> Result<Vec<Attachment>, String> {
    let dir = attachment_dir(data);
    let mut result = Vec::new();
    if !dir.try_exists().map_err(|e| e.to_string())? {
        return Ok(result);
    }
    let mut blobs = BTreeMap::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let Some(blob) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".blob")?.parse::<u64>().ok())
        else {
            continue;
        };
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let mut file = fs::File::open(entry.path()).map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
        blobs.insert(hex::encode(hash.finalize()), blob);
    }
    if blobs.is_empty() {
        return Ok(result);
    }

    let db = read_only(&data.join("lumora.db"))?;
    let mut query = db
        .prepare(
            "SELECT id FROM entities WHERE entity_type = 'fileAsset' AND deleted_at IS NULL
           AND json_extract(data, '$.localPath') IS NULL
           AND json_extract(data, '$.sha256') = ?1",
        )
        .map_err(|e| e.to_string())?;
    for (sha256, blob) in blobs {
        let file_ids = query
            .query_map([&sha256], |r| r.get(0))
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(|e| e.to_string())?;
        if !file_ids.is_empty() {
            result.push(Attachment {
                blob,
                sha256,
                file_ids,
            });
        }
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn legacy_webkit_attachment(
    app: AppHandle,
    blob: u64,
    sha256: String,
) -> Result<tauri::ipc::Response, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(attachment_dir(&data).join(format!("{blob}.blob")))
            .map_err(|e| e.to_string())?;
        if hex::encode(Sha256::digest(&bytes)) != sha256 {
            return Err("WebKit attachment changed during migration".to_string());
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_only_lumora_preferences_including_non_ascii_paths() {
        let data = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        assert!(preferences(&data).unwrap().is_empty());
        assert!(attachments(&data).unwrap().is_empty());
        assert!(!data.exists());

        let dir = data.join("localstorage");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{ORIGIN}.localstorage"));
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB);
            INSERT INTO ItemTable VALUES ('unrelated', 'skip'), ('lumora:workspace-layout', '{}');",
        )
        .unwrap();
        let setting = r#"{"directory":"/home/论文 📚"}"#;
        let encoded: Vec<u8> = setting.encode_utf16().flat_map(u16::to_le_bytes).collect();
        db.execute(
            "INSERT INTO ItemTable VALUES ('lumora:file-storage-settings', ?1)",
            [encoded],
        )
        .unwrap();
        let settings = preferences(&data).unwrap();
        assert_eq!(settings.len(), 2);
        assert_eq!(settings["lumora:file-storage-settings"], setting);
        assert_eq!(settings["lumora:workspace-layout"], "{}");
        db.execute("UPDATE ItemTable SET value = x'01'", [])
            .unwrap();
        assert!(preferences(&data).is_err());
        drop(db);
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn matches_only_active_browser_attachments_by_digest() {
        let data = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let dir = attachment_dir(&data);
        fs::create_dir_all(&dir).unwrap();
        let bytes = b"%PDF-1.7 example";
        fs::write(dir.join("8.blob"), bytes).unwrap();
        fs::write(dir.join("9.blob"), b"unreferenced").unwrap();
        let hash = hex::encode(Sha256::digest(bytes));
        let db = Connection::open(data.join("lumora.db")).unwrap();
        crate::db::init_library_schema(&db).unwrap();
        db.execute(
            "INSERT INTO entities(entity_type,id,data,updated_at,deleted_at) VALUES
            ('fileAsset','browser',json_object('sha256',?1),'',NULL),
            ('fileAsset','disk',json_object('sha256',?1,'localPath','paper.pdf'),'',NULL),
            ('fileAsset','deleted',json_object('sha256',?1),'','yesterday')",
            [&hash],
        )
        .unwrap();
        let found = attachments(&data).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].blob, 8);
        assert_eq!(found[0].sha256, hash);
        assert_eq!(found[0].file_ids, ["browser"]);
        assert_eq!(fs::read(dir.join("8.blob")).unwrap(), bytes);
        drop(db);
        fs::remove_dir_all(data).unwrap();
    }
}
