// The session ID is the digest of an immutable PDF snapshot. Keep a bounded
// set of normalized texts, never the search terms or previous match lists.
use super::NativePdfSearchTarget;
use std::collections::VecDeque;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

const MAX_DOCUMENTS: usize = 8;
const MAX_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;
type TextSlot = Arc<OnceLock<Result<Arc<str>, String>>>;

#[derive(Default)]
struct DocumentTexts(Mutex<VecDeque<(String, TextSlot)>>);

impl DocumentTexts {
    fn load(
        &self,
        id: &str,
        extract: impl FnOnce() -> Result<String, String>,
    ) -> Result<Arc<str>, String> {
        let slot = {
            let mut entries = self.0.lock().map_err(|e| e.to_string())?;
            let entry = entries
                .iter()
                .position(|(key, _)| key == id)
                .and_then(|at| entries.remove(at))
                .unwrap_or_else(|| (id.to_owned(), TextSlot::default()));
            let slot = entry.1.clone();
            entries.push_back(entry);
            if entries.len() > MAX_DOCUMENTS {
                entries.pop_front();
            }
            slot
        };

        // Concurrent queries share an extraction without holding the LRU
        // lock while Poppler runs. Failures and oversize files are not retained.
        let result = slot.get_or_init(|| extract().map(|text| normalize_pages(&text).into()));
        if !matches!(result, Ok(text) if text.len() <= MAX_DOCUMENT_BYTES) {
            self.0
                .lock()
                .map_err(|e| e.to_string())?
                .retain(|(_, value)| !Arc::ptr_eq(value, &slot));
        }
        result.clone()
    }
}

fn normalize_pages(text: &str) -> String {
    text.split('\x0c')
        .map(|page| {
            page.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
        })
        .collect::<Vec<_>>()
        .join("\x0c")
}

fn find_matches(text: &str, query: &str) -> Vec<NativePdfSearchTarget> {
    let mut targets = Vec::new();
    for (page_index, page) in text.split('\x0c').enumerate() {
        for (page_match_index, _) in page.match_indices(query).enumerate() {
            targets.push(NativePdfSearchTarget {
                page_index,
                page_match_index,
                key: format!("native-pdf-search-target-{page_index}-{page_match_index}"),
            });
        }
    }
    targets
}

pub(super) fn search(id: &str, query: &str) -> Result<Vec<NativePdfSearchTarget>, String> {
    static CACHE: LazyLock<DocumentTexts> = LazyLock::new(DocumentTexts::default);
    let query = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if query.is_empty() || query.chars().count() > 256 {
        return Ok(Vec::new());
    }
    let text = CACHE.load(id, || {
        #[cfg(target_os = "macos")]
        {
            super::pdfkit::full_text(id)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let path = super::session_path(id)?;
            let output = std::process::Command::new("pdftotext")
                .arg("-layout")
                .arg(path)
                .arg("-")
                .output()
                .map_err(|error| format!("Native PDF search service is unavailable: {error}"))?;
            if !output.status.success() {
                return Err(format!(
                    "Native PDF search failed: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ));
            }
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        }
    })?;
    Ok(find_matches(&text, &query))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_page_boundaries_and_occurrence_numbers() {
        let text = normalize_pages("A  robot\narm   robot arm\x0c\x0cROBOT ARM");
        let positions: Vec<_> = find_matches(&text, "robot arm")
            .iter()
            .map(|m| (m.page_index, m.page_match_index))
            .collect();
        assert_eq!(positions, [(0, 0), (0, 1), (2, 0)]);
        assert_eq!(find_matches(&text, "arm robot").len(), 1);
    }

    #[test]
    fn shares_extraction_retries_errors_and_evicts_old_documents() {
        let texts = DocumentTexts::default();
        assert!(texts.load("a", || Err("unavailable".into())).is_err());
        let count = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let text = texts
                        .load("a", || {
                            count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            Ok("First".into())
                        })
                        .unwrap();
                    assert_eq!(&*text, "first");
                });
            }
        });
        assert_eq!(count.into_inner(), 1);
        for n in 0..MAX_DOCUMENTS {
            texts.load(&n.to_string(), || Ok("other".into())).unwrap();
        }
        assert_eq!(
            &*texts.load("a", || Ok("reloaded".into())).unwrap(),
            "reloaded"
        );
    }
}
