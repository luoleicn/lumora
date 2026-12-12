// Library full-text search on FTS5. See the section banner below for the
// design; entity writes in db.rs call into this module to keep the index
// synchronous with the entities table.

use rusqlite::OptionalExtension;
use std::collections::HashMap;
use tauri::AppHandle;

// --- Library full-text search ------------------------------------------------
// Two content-storing FTS5 tables hold one row per paper: `search_index` for
// the metadata columns (title, authors, notes, arXiv ID, deleted flag) that change on
// every entity write, and `search_body` for the large extracted PDF body. The
// split matters because an FTS5 UPDATE reindexes the whole row — with the body
// inline, every title keystroke re-tokenized up to 1 MB of text. Body rows are
// filled in asynchronously by the frontend extraction backfill and keyed by the
// file's sha256 so re-extraction only happens when the PDF changes. CJK text
// is segmented into single-character tokens (spaces injected around each CJK
// codepoint) at both index and query time, which gives substring semantics for
// CJK phrases while leaving latin tokenization untouched. Soft-deleted papers
// keep their rows (flagged `deleted` in search_index; search_body untouched)
// so a trashed paper's expensive body survives a restore.

const SEARCH_INDEX_VERSION: &str = "3";
const SEARCH_INDEX_VERSION_META_KEY: &str = "searchIndexVersion";
#[cfg(test)]
const SEARCH_RESULT_LIMIT: u32 = 200;
const SEARCH_BODY_MAX_CHARS: usize = 1_000_000;

// Keep the complete, compact relevance order available to virtualized
// lists. A snippet request refers to a row in a particular FTS table.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchRow {
    paper_id: String,
    tier: u8,
    row_id: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RankedHit {
    #[serde(flatten)]
    row: SearchRow,
    score: f64,
    matched_fields: Vec<String>,
}

#[cfg(test)]
#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchHit {
    paper_id: String,
    tier: u8,
    score: f64,
    matched_fields: Vec<String>,
    snippet: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BodyIndexStatus {
    paper_id: String,
    body_sha: String,
}

pub(crate) fn ensure_search_index(connection: &rusqlite::Connection) -> Result<(), String> {
    let version = crate::db::get_meta_value(connection, SEARCH_INDEX_VERSION_META_KEY);
    if version.as_deref() == Some(SEARCH_INDEX_VERSION) {
        return Ok(());
    }

    let transaction = connection.unchecked_transaction().map_err(|error| error.to_string())?;
    transaction
        .execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS search_body USING fts5(
               paper_id UNINDEXED,
               body,
               body_sha UNINDEXED,
               tokenize = \"unicode61 remove_diacritics 2\"
             );",
        )
        .map_err(|error| format!("Failed to create search body index: {error}"))?;
    // Version 1 stored bodies inline in search_index; carry them (and the
    // empty-body extraction markers) over so the upgrade does not force a full
    // PDF re-extraction pass. Failure here only costs a re-extraction.
    if version.as_deref() == Some("1") {
        if let Err(error) = transaction.execute(
            "INSERT INTO search_body (paper_id, body, body_sha)
             SELECT paper_id, body, body_sha FROM search_index WHERE body_sha <> ''",
            [],
        ) {
            eprintln!("Search body migration skipped, bodies will be re-extracted: {error}");
        }
    }
    transaction
        .execute_batch(
            "DROP TABLE IF EXISTS search_index;
             CREATE VIRTUAL TABLE search_index USING fts5(
               paper_id UNINDEXED,
               title,
               authors,
               notes,
               arxiv,
               deleted UNINDEXED,
               tokenize = \"unicode61 remove_diacritics 2\"
             );",
        )
        .map_err(|error| format!("Failed to create search index: {error}"))?;
    rebuild_search_index_rows(&transaction)?;
    crate::db::set_meta_value(&transaction, SEARCH_INDEX_VERSION_META_KEY, SEARCH_INDEX_VERSION)?;
    transaction.commit().map_err(|error| error.to_string())
}

fn rebuild_search_index_rows(connection: &rusqlite::Connection) -> Result<(), String> {
    let notes_by_paper = collect_notes_by_paper(connection)?;

    let mut statement = connection
        .prepare("SELECT id, data, deleted_at FROM entities WHERE entity_type = 'paper'")
        .map_err(|error| error.to_string())?;
    let papers = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;

    for (id, data, deleted_at) in papers {
        let Some(fields) = parse_paper_index_fields(&data) else {
            continue;
        };
        let notes = notes_by_paper
            .get(&id)
            .map(|parts| cjk_segment(&parts.join("\n")))
            .unwrap_or_default();
        insert_search_index_row(connection, &id, &fields, &notes, deleted_at.is_some())?;
    }
    Ok(())
}

fn collect_notes_by_paper(
    connection: &rusqlite::Connection,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let mut statement = connection
        .prepare("SELECT data FROM entities WHERE entity_type = 'annotation' AND deleted_at IS NULL")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;

    let mut notes: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for data in rows {
        let data = data.map_err(|error| error.to_string())?;
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) else {
            continue;
        };
        let Some(paper_id) = value.get("paperId").and_then(|item| item.as_str()) else {
            continue;
        };
        push_annotation_note_parts(&value, notes.entry(paper_id.to_string()).or_default());
    }
    Ok(notes)
}

fn push_annotation_note_parts(value: &serde_json::Value, parts: &mut Vec<String>) {
    for key in ["quote", "comment"] {
        if let Some(text) = value.get(key).and_then(|item| item.as_str()) {
            let text = text.trim();
            if !text.is_empty() {
                parts.push(text.to_string());
            }
        }
    }
}

struct PaperIndexFields {
    title: String,
    authors: String,
    arxiv: String,
}

fn parse_paper_index_fields(data: &str) -> Option<PaperIndexFields> {
    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    let title = value.get("title").and_then(|item| item.as_str()).unwrap_or("");
    let authors = value
        .get("authors")
        .and_then(|item| item.as_array())
        .map(|authors| {
            authors
                .iter()
                .filter_map(|author| author.get("fullName").and_then(|name| name.as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    Some(PaperIndexFields {
        title: cjk_segment(title),
        authors: cjk_segment(&authors),
        arxiv: value.get("arxiv").and_then(|item| item.as_str())
            .and_then(crate::arxiv::parse_arxiv_reference).unwrap_or_default().to_string(),
    })
}

fn insert_search_index_row(
    connection: &rusqlite::Connection, id: &str, fields: &PaperIndexFields, notes: &str, deleted: bool,
) -> Result<(), String> {
    connection.execute(
        "INSERT INTO search_index (paper_id, title, authors, notes, arxiv, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![id, fields.title, fields.authors, notes, fields.arxiv, deleted],
    ).map_err(|error| error.to_string())?;
    Ok(())
}

fn aggregate_notes(connection: &rusqlite::Connection, paper_id: &str) -> Result<String, String> {
    let mut statement = connection
        .prepare(
            "SELECT data FROM entities
             WHERE entity_type = 'annotation' AND deleted_at IS NULL AND json_extract(data, '$.paperId') = ?1",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([paper_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;

    let mut parts = Vec::new();
    for data in rows {
        let data = data.map_err(|error| error.to_string())?;
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) {
            push_annotation_note_parts(&value, &mut parts);
        }
    }
    Ok(cjk_segment(&parts.join("\n")))
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x3040..=0x30FF   // Hiragana + Katakana
        | 0x3400..=0x4DBF // CJK extension A
        | 0x4E00..=0x9FFF // CJK unified ideographs
        | 0xAC00..=0xD7AF // Hangul syllables
        | 0xF900..=0xFAFF // CJK compatibility ideographs
    )
}

fn cjk_segment(text: &str) -> String {
    let mut segmented = String::with_capacity(text.len() + text.len() / 2);
    for ch in text.chars() {
        if is_cjk_char(ch) {
            segmented.push(' ');
            segmented.push(ch);
            segmented.push(' ');
        } else {
            segmented.push(ch);
        }
    }
    segmented.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_fts_match_terms(user_query: &str) -> Option<String> {
    let mut phrases: Vec<String> = user_query
        .split_whitespace()
        .filter_map(|term| {
            let segmented = cjk_segment(&term.replace('"', ""));
            (segmented.chars().any(char::is_alphanumeric)).then(|| format!("\"{segmented}\""))
        })
        .collect();

    let last = phrases.last_mut()?;
    let prefixable = last
        .trim_end_matches('"')
        .chars()
        .last()
        .is_some_and(|ch| ch.is_ascii_alphanumeric());
    if prefixable {
        last.push('*');
    }
    Some(phrases.join(" "))
}

fn build_fts_column_query(user_query: &str, column: &str) -> Option<String> {
    build_fts_match_terms(user_query).map(|terms| format!("{{{column}}} : ({terms})"))
}

fn decode_matched_mask(mask: i64) -> Vec<String> {
    [(0, "arxiv"), (1, "title"), (2, "body"), (3, "authors"), (4, "notes")]
        .into_iter()
        .filter(|(tier, _)| mask & (1_i64 << tier) != 0)
        .map(|(_, name)| name.to_string())
        .collect()
}

fn build_arxiv_query(query: &str) -> Option<String> {
    match crate::arxiv::parse_arxiv_reference(query) {
        Some(id) if crate::arxiv::arxiv_id_base(id) == id => {
            Some(format!(r#"{{arxiv}} : ( ^"{id}" OR ^"{id}v"* )"#))
        }
        Some(id) => Some(format!(r#"{{arxiv}} : ^"{id}""#)),
        None => build_fts_column_query(query, "arxiv"),
    }
}

fn column_queries(query: &str) -> Option<[String; 5]> {
    Some([
        build_arxiv_query(query)?,
        build_fts_column_query(query, "title")?,
        build_fts_column_query(query, "body")?,
        build_fts_column_query(query, "authors")?,
        build_fts_column_query(query, "notes")?,
    ])
}

fn rank_library_rows(
    connection: &rusqlite::Connection,
    query: &str,
    limit: Option<u32>,
) -> Result<Vec<RankedHit>, String> {
    let Some([q_arxiv, q_title, q_body, q_authors, q_notes]) = column_queries(query) else {
        return Ok(Vec::new());
    };

    // Strict tiering: a paper's tier is its highest-priority matching column
    // (arXiv ID > title > body > authors > notes); bm25 only orders within a tier. The
    // bare `score`/`fts_rowid` columns follow the MIN(tier) row per SQLite's
    // documented bare-column-with-MIN semantics. The desktop requests all
    // matches so a collection can never lose rows to a global top-N cutoff.
    // Body hits live in search_body, which has no deleted flag of its own; the
    // IN-subquery (materialized once per query) scopes them to live papers.
    let sql = "WITH hits(paper_id, tier, score, fts_rowid) AS (
         SELECT paper_id, 0, bm25(search_index), rowid
           FROM search_index WHERE search_index MATCH :q_arxiv AND deleted = 0
         UNION ALL
         SELECT paper_id, 1, bm25(search_index), rowid
           FROM search_index WHERE search_index MATCH :q_title AND deleted = 0
         UNION ALL
         SELECT paper_id, 2, bm25(search_body), rowid
           FROM search_body WHERE search_body MATCH :q_body
             AND paper_id IN (SELECT paper_id FROM search_index WHERE deleted = 0)
         UNION ALL
         SELECT paper_id, 3, bm25(search_index), rowid
           FROM search_index WHERE search_index MATCH :q_authors AND deleted = 0
         UNION ALL
         SELECT paper_id, 4, bm25(search_index), rowid
           FROM search_index WHERE search_index MATCH :q_notes AND deleted = 0
       )
       SELECT paper_id, MIN(tier) AS tier, score, fts_rowid, SUM(1 << tier) AS matched_mask
       FROM hits
       GROUP BY paper_id
       ORDER BY tier ASC, score ASC
       LIMIT :limit";

    let mut statement = connection.prepare_cached(sql).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(
            rusqlite::named_params! {
                ":q_arxiv": q_arxiv,
                ":q_title": q_title,
                ":q_body": q_body,
                ":q_authors": q_authors,
                ":q_notes": q_notes,
                ":limit": limit.map_or(-1, i64::from),
            },
            |row| {
                Ok(RankedHit {
                    row: SearchRow {
                        paper_id: row.get(0)?,
                        tier: row.get(1)?,
                        row_id: row.get(3)?,
                    },
                    score: row.get(2)?,
                    matched_fields: decode_matched_mask(row.get(4)?),
                })
            },
        )
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|error| error.to_string())
}

// Ranking and visible snippets can span a sync or reindex. Validate both
// identity and match in the new snapshot so a reused rowid cannot leak
// another paper's text. A stale row just has no snippet.
fn load_snippets(
    connection: &rusqlite::Connection,
    query: &str,
    rows: &[SearchRow],
) -> Result<HashMap<String, String>, String> {
    let mut snippets = HashMap::new();
    let Some(queries) = column_queries(query) else {
        return Ok(snippets);
    };
    let transaction = connection.unchecked_transaction().map_err(|e| e.to_string())?;
    for row in rows {
        let Some(q) = queries.get(row.tier as usize) else {
            continue;
        };
        let (sql, column) = if row.tier == 2 {
            // The entities primary key avoids scanning all metadata per body.
            (
                "SELECT snippet(search_body, ?4, char(1), char(2), '…', 14)
              FROM search_body WHERE rowid = ?1 AND paper_id = ?2 AND search_body MATCH ?3
              AND EXISTS (SELECT 1 FROM entities WHERE entity_type = 'paper'
                          AND id = ?2 AND deleted_at IS NULL)",
                1,
            )
        } else {
            let column = match row.tier {
                0 => 4, // arXiv
                1 => 1, // title
                3 => 2, // authors
                4 => 3, // notes
                _ => continue,
            };
            (
                "SELECT snippet(search_index, ?4, char(1), char(2), '…', 14)
              FROM search_index WHERE rowid = ?1 AND paper_id = ?2 AND deleted = 0
              AND search_index MATCH ?3",
                column,
            )
        };
        let value: Option<String> = transaction
            .prepare_cached(sql)
            .map_err(|e| e.to_string())?
            .query_row(rusqlite::params![row.row_id, row.paper_id, q, column], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(value) = value {
            snippets.insert(row.paper_id.clone(), value);
        }
    }
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(snippets)
}

#[cfg(test)]
fn search_library_rows(
    connection: &rusqlite::Connection,
    query: &str,
    limit: u32,
) -> Result<Vec<SearchHit>, String> {
    let ranked = rank_library_rows(connection, query, Some(limit))?;
    let (rows, fields): (Vec<_>, Vec<_>) =
        ranked.into_iter().map(|r| (r.row, (r.score, r.matched_fields))).unzip();
    let mut snippets = load_snippets(connection, query, &rows)?;
    Ok(rows
        .into_iter()
        .zip(fields)
        .map(|(row, (score, matched_fields))| SearchHit {
            snippet: snippets.remove(&row.paper_id).unwrap_or_default(),
            paper_id: row.paper_id,
            tier: row.tier,
            score,
            matched_fields,
        })
        .collect())
}

pub(crate) fn sync_search_index_for_change(
    connection: &rusqlite::Connection,
    entity_type: &str,
    id: &str,
    data: &str,
    deleted_at: Option<&str>,
) -> Result<(), String> {
    match entity_type {
        "paper" => {
            let Some(fields) = parse_paper_index_fields(data) else {
                return Ok(());
            };
            let deleted = deleted_at.is_some();
            let updated = connection
                .execute(
                    "UPDATE search_index SET title = ?2, authors = ?3, arxiv = ?4, deleted = ?5 WHERE paper_id = ?1",
                    rusqlite::params![id, fields.title, fields.authors, fields.arxiv, deleted],
                )
                .map_err(|error| error.to_string())?;
            if updated == 0 {
                let notes = aggregate_notes(connection, id)?;
                insert_search_index_row(connection, id, &fields, &notes, deleted)?;
            }
            Ok(())
        }
        "annotation" => {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
                return Ok(());
            };
            let Some(paper_id) = value.get("paperId").and_then(|item| item.as_str()) else {
                return Ok(());
            };
            refresh_paper_notes(connection, paper_id)
        }
        _ => Ok(()),
    }
}

pub(crate) fn refresh_paper_notes(connection: &rusqlite::Connection, paper_id: &str) -> Result<(), String> {

    let notes = aggregate_notes(connection, paper_id)?;
    let updated = connection
        .execute(
            "UPDATE search_index SET notes = ?2 WHERE paper_id = ?1",
            rusqlite::params![paper_id, notes],
        )
        .map_err(|error| error.to_string())?;
    if updated > 0 {
        return Ok(());
    }

    // Annotations can arrive before their paper's search row exists (sync ordering).
    let paper_row: Option<(String, Option<String>)> = connection
        .query_row(
            "SELECT data, deleted_at FROM entities WHERE entity_type = 'paper' AND id = ?1",
            [paper_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((data, deleted_at)) = paper_row else {
        return Ok(());
    };
    let Some(fields) = parse_paper_index_fields(&data) else {
        return Ok(());
    };
    insert_search_index_row(connection, paper_id, &fields, &notes, deleted_at.is_some())
}

fn index_paper_body(connection: &rusqlite::Connection, paper_id: &str, sha256: &str, text: &str) -> Result<(), String> {
    let capped: String = text.chars().take(SEARCH_BODY_MAX_CHARS).collect();
    let body = cjk_segment(&capped);
    let updated = connection
        .execute(
            "UPDATE search_body SET body = ?2, body_sha = ?3 WHERE paper_id = ?1",
            rusqlite::params![paper_id, body, sha256],
        )
        .map_err(|error| error.to_string())?;
    if updated == 0 {
        connection
            .execute(
                "INSERT INTO search_body (paper_id, body, body_sha) VALUES (?1, ?2, ?3)",
                rusqlite::params![paper_id, body, sha256],
            )
            .map_err(|error| error.to_string())?;
    }
    ensure_search_index_row(connection, paper_id)
}

// Body hits are only visible through the metadata row's deleted filter, so a
// paper whose body arrives before its search row (sync ordering) gets one here.
fn ensure_search_index_row(connection: &rusqlite::Connection, paper_id: &str) -> Result<(), String> {

    let present: Option<i64> = connection
        .query_row("SELECT 1 FROM search_index WHERE paper_id = ?1", [paper_id], |row| row.get(0))
        .optional()
        .map_err(|error| error.to_string())?;
    if present.is_some() {
        return Ok(());
    }

    let paper_row: Option<(String, Option<String>)> = connection
        .query_row(
            "SELECT data, deleted_at FROM entities WHERE entity_type = 'paper' AND id = ?1",
            [paper_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((data, deleted_at)) = paper_row else {
        return Ok(());
    };
    let Some(fields) = parse_paper_index_fields(&data) else {
        return Ok(());
    };
    let notes = aggregate_notes(connection, paper_id)?;
    insert_search_index_row(connection, paper_id, &fields, &notes, deleted_at.is_some())
}

#[tauri::command]
pub(crate) async fn db_search_library(
    app: AppHandle,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<RankedHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let connection = crate::db::open_library_db(&app)?;
        rank_library_rows(&connection, &query, limit)
    })
    .await
    .map_err(|error| format!("Search task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn db_search_snippets(
    app: AppHandle,
    query: String,
    rows: Vec<SearchRow>,
) -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let connection = crate::db::open_library_db(&app)?;
        load_snippets(&connection, &query, &rows)
    })
    .await
    .map_err(|error| format!("Snippet task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn db_index_paper_body(app: AppHandle, paper_id: String, sha256: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let connection = crate::db::open_library_db(&app)?;
        index_paper_body(&connection, &paper_id, &sha256, &text)
    })
    .await
    .map_err(|error| format!("Body index task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn db_search_index_status(app: AppHandle) -> Result<Vec<BodyIndexStatus>, String> {
    let connection = crate::db::open_library_db(&app)?;
    let mut statement = connection
        .prepare("SELECT paper_id, body_sha FROM search_body")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok(BodyIndexStatus {
                paper_id: row.get(0)?,
                body_sha: row.get(1)?,
            })
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::{
        build_fts_column_query, cjk_segment, ensure_search_index, index_paper_body,
        search_library_rows, sync_search_index_for_change, SEARCH_INDEX_VERSION_META_KEY,
        SEARCH_RESULT_LIMIT,
    };
    use crate::db::{init_library_schema, set_meta_value};

    fn test_connection() -> rusqlite::Connection {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        init_library_schema(&connection).unwrap();
        ensure_search_index(&connection).unwrap();
        connection
    }

    fn upsert_entity(
        connection: &rusqlite::Connection,
        entity_type: &str,
        id: &str,
        data: &str,
        deleted_at: Option<&str>,
    ) {
        connection
            .execute(
                "INSERT INTO entities (entity_type, id, data, updated_at, deleted_at, local_seq)
                 VALUES (?1, ?2, ?3, '2026-01-01T00:00:00Z', ?4, 0)
                 ON CONFLICT(entity_type, id) DO UPDATE SET data = excluded.data, deleted_at = excluded.deleted_at",
                rusqlite::params![entity_type, id, data, deleted_at],
            )
            .unwrap();
        sync_search_index_for_change(connection, entity_type, id, data, deleted_at).unwrap();
    }

    fn paper_json(id: &str, title: &str, authors: &[&str]) -> String {
        let authors = authors
            .iter()
            .map(|name| format!(r#"{{"fullName":"{name}"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        format!(r#"{{"id":"{id}","title":"{title}","authors":[{authors}]}}"#)
    }

    fn annotation_json(id: &str, paper_id: &str, quote: &str, comment: &str) -> String {
        format!(r#"{{"id":"{id}","paperId":"{paper_id}","quote":"{quote}","comment":"{comment}"}}"#)
    }

    fn search_ids(connection: &rusqlite::Connection, query: &str) -> Vec<String> {
        search_library_rows(connection, query, SEARCH_RESULT_LIMIT)
            .unwrap()
            .into_iter()
            .map(|hit| hit.paper_id)
            .collect()
    }

    // Frozen pre-optimization query: compare the complete public result, not
    // just IDs, so ranking, snippets and highlight markers cannot drift.
    fn eager_snippet_search(connection: &rusqlite::Connection, query: &str, limit: u32) -> Vec<super::SearchHit> {
        let queries: Option<Vec<String>> = ["title", "body", "authors", "notes"]
            .iter().map(|column| build_fts_column_query(query, column)).collect();
        let Some(queries) = queries else { return Vec::new(); };
        let sql = "WITH hits(paper_id, tier, score, snip) AS (
             SELECT paper_id, 0, bm25(search_index), snippet(search_index, 4, char(1), char(2), '…', 14)
               FROM search_index WHERE search_index MATCH :q_arxiv AND deleted = 0
             UNION ALL
             SELECT paper_id, 1, bm25(search_index), snippet(search_index, 1, char(1), char(2), '…', 14)
               FROM search_index WHERE search_index MATCH :q_title AND deleted = 0
             UNION ALL
             SELECT paper_id, 2, bm25(search_body), snippet(search_body, 1, char(1), char(2), '…', 14)
               FROM search_body WHERE search_body MATCH :q_body
                 AND paper_id IN (SELECT paper_id FROM search_index WHERE deleted = 0)
             UNION ALL
             SELECT paper_id, 3, bm25(search_index), snippet(search_index, 2, char(1), char(2), '…', 14)
               FROM search_index WHERE search_index MATCH :q_authors AND deleted = 0
             UNION ALL
             SELECT paper_id, 4, bm25(search_index), snippet(search_index, 3, char(1), char(2), '…', 14)
               FROM search_index WHERE search_index MATCH :q_notes AND deleted = 0
           )
           SELECT paper_id, MIN(tier) AS tier, score, snip, SUM(1 << tier) AS matched_mask
           FROM hits GROUP BY paper_id ORDER BY tier ASC, score ASC LIMIT :limit";
        let mut statement = connection.prepare(sql).unwrap();
        let hits = statement.query_map(rusqlite::named_params! {
            ":q_arxiv": super::build_arxiv_query(query).unwrap(),
            ":q_title": queries[0], ":q_body": queries[1],
            ":q_authors": queries[2], ":q_notes": queries[3], ":limit": limit,
        }, |row| Ok(super::SearchHit {
            paper_id: row.get(0)?, tier: row.get::<_, i64>(1)? as u8,
            score: row.get(2)?, snippet: row.get(3)?,
            matched_fields: super::decode_matched_mask(row.get(4)?),
        })).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        hits
    }

    fn populate_search_fixture(connection: &rusqlite::Connection, count: usize, body_repeats: usize) {
        for index in 0..count {
            let id = format!("fixture-{index}");
            let title = if index % 4 == 0 { "Learning robot control 机器学习" } else { "Research survey" };
            let author = if index % 3 == 0 { "Attention Learning" } else { "Researcher" };
            upsert_entity(connection, "paper", &id, &paper_json(&id, title, &[author]),
                (index % 19 == 0).then_some("2026-01-02T00:00:00Z"));
            let body = format!("{} {index}", "robot learning control attention 机器学习与控制 ".repeat(body_repeats));
            index_paper_body(connection, &id, &format!("sha-{index}"), &body).unwrap();
            upsert_entity(connection, "annotation", &format!("note-{index}"),
                &annotation_json(&format!("note-{index}"), &id, "robot control", "机器学习 attention"), None);
        }
    }

    #[test]
    fn deferred_snippets_preserve_every_field_order_and_result_limit() {
        let connection = test_connection();
        populate_search_fixture(&connection, 37, 9);
        for query in ["learning", "rob", "robot control", "机器学习", "控制", "attention", "absent", "- * ( )"] {
            for limit in [0, 1, 20, 200] {
                assert_eq!(search_library_rows(&connection, query, limit).unwrap(),
                    eager_snippet_search(&connection, query, limit), "query={query}, limit={limit}");
                assert!(connection.is_autocommit(), "search must release its snapshot");
            }
        }
    }

    #[test]
    fn ranking_is_complete_and_only_requested_snippets_are_loaded() {
        let connection = test_connection();
        populate_search_fixture(&connection, 250, 2);
        let ranked = super::rank_library_rows(&connection, "learning", None).unwrap();
        assert!(ranked.len() > 200);
        let serialized = serde_json::to_value(&ranked[205]).unwrap();
        assert!(serialized.get("snippet").is_none());
        let row: super::SearchRow = serde_json::from_value(serialized).unwrap();
        assert_eq!(row.paper_id, ranked[205].row.paper_id);
        let snippets = super::load_snippets(&connection, "learning", std::slice::from_ref(&row)).unwrap();
        assert_eq!(snippets.len(), 1);
        assert!(snippets[&row.paper_id].contains('\u{1}'));
        let mut stale = row;
        stale.paper_id = "not-this-row".into();
        assert!(super::load_snippets(&connection, "learning", &[stale])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_deleted_paper_cannot_supply_a_body_snippet_after_ranking() {
        let connection = test_connection();
        let paper = paper_json("one", "Title", &[]);
        upsert_entity(&connection, "paper", "one", &paper, None);
        index_paper_body(&connection, "one", "hash", "robotics").unwrap();
        let row = super::rank_library_rows(&connection, "robot", None)
            .unwrap()
            .pop()
            .unwrap()
            .row;
        upsert_entity(&connection, "paper", "one", &paper, Some("deleted"));
        assert!(super::load_snippets(&connection, "robot", &[row]).unwrap().is_empty());
    }

    #[test]
    #[ignore = "manual performance comparison; optionally set LUMORA_BENCHMARK_DB to a read-only library"]
    fn benchmark_deferred_snippets() {
        let connection = match std::env::var("LUMORA_BENCHMARK_DB") {
            Ok(path) => {
                rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
            }
            Err(_) => {
                let connection = test_connection();
                populate_search_fixture(&connection, 637, 1_500);
                connection
            }
        };
        connection.execute_batch("PRAGMA query_only = ON").unwrap();
        for query in ["learning", "robot", "control", "attention"] {
            let expected = eager_snippet_search(&connection, query, 200);
            assert_eq!(search_library_rows(&connection, query, 200).unwrap(), expected);
            let mut eager = Vec::new();
            let mut deferred = Vec::new();
            let mut rank_times = Vec::new();
            let mut window_times = Vec::new();
            let mut total = 0;
            for _ in 0..7 {
                let start = std::time::Instant::now();
                eager_snippet_search(&connection, query, 200);
                eager.push(start.elapsed());
                let start = std::time::Instant::now();
                search_library_rows(&connection, query, 200).unwrap();
                deferred.push(start.elapsed());
                let start = std::time::Instant::now();
                let hits = super::rank_library_rows(&connection, query, None).unwrap();
                rank_times.push(start.elapsed());
                total = hits.len();
                let window: Vec<_> = hits.into_iter().take(48).map(|hit| hit.row).collect();
                let snippets = super::load_snippets(&connection, query, &window).unwrap();
                window_times.push(start.elapsed());
                for hit in expected.iter().take(48) {
                    assert_eq!(snippets.get(&hit.paper_id), Some(&hit.snippet));
                }
            }
            eager.sort();
            deferred.sort();
            rank_times.sort();
            window_times.sort();
            eprintln!(
                "{query}: all {total} ranked in {:.2} ms, including 48 snippets {:.2} ms",
                rank_times[3].as_secs_f64() * 1_000.0,
                window_times[3].as_secs_f64() * 1_000.0
            );
            eprintln!(
                "{query}: eager={:.2} ms, deferred={:.2} ms, equal results={}",
                eager[3].as_secs_f64() * 1_000.0,
                deferred[3].as_secs_f64() * 1_000.0,
                expected.len()
            );
        }
    }

    #[test]
    fn fts5_is_available() {
        // Guards the assumption that rusqlite's bundled SQLite ships FTS5.
        let connection = test_connection();
        connection
            .execute(
                "INSERT INTO search_index (paper_id, title, authors, notes, deleted)
                 VALUES ('p1', 'hello world', '', '', 0)",
                [],
            )
            .unwrap();
        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM search_index WHERE search_index MATCH '{title} : (\"hello\")'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn migrates_v1_bodies_into_the_split_table() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        init_library_schema(&connection).unwrap();
        // Simulate a version-1 index that already holds an extracted body and
        // an empty-body extraction marker.
        connection
            .execute_batch(
                "CREATE VIRTUAL TABLE search_index USING fts5(
                   paper_id UNINDEXED, title, authors, body, notes, body_sha UNINDEXED, deleted UNINDEXED,
                   tokenize = \"unicode61 remove_diacritics 2\");",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO search_index (paper_id, title, authors, body, notes, body_sha, deleted)
                 VALUES ('p1', 'Old title', '', 'legacy body text', '', 'sha-1', 0),
                        ('p2', 'Scanned paper', '', '', '', 'sha-2', 0)",
                [],
            )
            .unwrap();
        set_meta_value(&connection, SEARCH_INDEX_VERSION_META_KEY, "1").unwrap();
        connection
            .execute(
                "INSERT INTO entities (entity_type, id, data, updated_at, deleted_at, local_seq)
                 VALUES ('paper', 'p1', ?1, '2026-01-01T00:00:00Z', NULL, 0),
                        ('paper', 'p2', ?2, '2026-01-01T00:00:00Z', NULL, 0)",
                [
                    paper_json("p1", "Old title", &[]),
                    paper_json("p2", "Scanned paper", &[]),
                ],
            )
            .unwrap();

        ensure_search_index(&connection).unwrap();

        // The extracted body still matches without re-extraction…
        assert_eq!(search_ids(&connection, "legacy body"), ["p1"]);
        // …and the no-retry marker for the failed extraction survives too.
        let shas: Vec<(String, String)> = {
            let mut statement = connection
                .prepare("SELECT paper_id, body_sha FROM search_body ORDER BY paper_id")
                .unwrap();
            let rows = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert_eq!(shas, [("p1".into(), "sha-1".into()), ("p2".into(), "sha-2".into())]);
    }

    #[test]
    fn indexes_arxiv_ids_and_ranks_them_above_citations() {
        let connection = test_connection();
        let paper = r#"{"arxiv":"arXiv:2301.1234v1"}"#;
        upsert_entity(&connection, "paper", "paper", paper, None);
        upsert_entity(&connection, "paper", "citation", &paper_json("citation", "Survey", &[]), None);
        index_paper_body(&connection, "citation", "sha", "see 2301.1234v1").unwrap();
        upsert_entity(&connection, "paper", "longer", r#"{"arxiv":"2301.12345v1"}"#, None);
        upsert_entity(&connection, "paper", "revision", r#"{"arxiv":"2301.1234v10"}"#, None);

        let hits = search_library_rows(&connection, "2301.1234v1", SEARCH_RESULT_LIMIT).unwrap();
        assert_eq!(hits.iter().map(|hit| hit.paper_id.as_str()).collect::<Vec<_>>(), ["paper", "citation"]);
        assert_eq!(hits[0].matched_fields, ["arxiv"]);
        assert_eq!(hits[0].snippet, "\u{1}2301.1234v1\u{2}");
        for query in ["arXiv:2301.1234", "https://arxiv.org/pdf/2301.1234.pdf?download=1"] {
            let mut ids = search_ids(&connection, query);
            ids.sort();
            assert_eq!(ids, ["paper", "revision"]);
        }
        let legacy = r#"{"arxiv":"https://arxiv.org/abs/hep-th/9901001v2"}"#;
        upsert_entity(&connection, "paper", "paper", legacy, None);
        assert!(search_ids(&connection, "arxiv:2301.1234v1").is_empty());
        assert_eq!(search_ids(&connection, "hep-th/9901001"), ["paper"]);
        upsert_entity(&connection, "paper", "paper", legacy, Some("2026-01-02"));
        assert!(search_ids(&connection, "hep-th/9901001").is_empty());
        upsert_entity(&connection, "paper", "paper", legacy, None);
        assert_eq!(search_ids(&connection, "hep-th/9901001v2"), ["paper"]);
        upsert_entity(&connection, "paper", "paper", "{}", None);
        assert!(search_ids(&connection, "hep-th/9901001").is_empty());
    }

    #[test]
    fn upgrades_v2_metadata_without_discarding_extracted_bodies() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        init_library_schema(&connection).unwrap();
        connection.execute_batch(
            "CREATE VIRTUAL TABLE search_body USING fts5(paper_id UNINDEXED, body, body_sha UNINDEXED);
             INSERT INTO search_body VALUES ('old', 'cached content', 'old-sha');
             CREATE VIRTUAL TABLE search_index USING fts5(paper_id UNINDEXED, title, authors, notes, deleted UNINDEXED);"
        ).unwrap();
        connection.execute(
            "INSERT INTO entities (entity_type, id, data, updated_at, local_seq) VALUES ('paper','old',?1,'2026-01-01',0)",
            [r#"{"arxiv":"1706.03762"}"#],
        ).unwrap();
        set_meta_value(&connection, SEARCH_INDEX_VERSION_META_KEY, "2").unwrap();
        ensure_search_index(&connection).unwrap();
        assert_eq!(search_ids(&connection, "1706.03762"), ["old"]);
        assert_eq!(search_ids(&connection, "cached"), ["old"]);
        let sha: String = connection.query_row("SELECT body_sha FROM search_body", [], |row| row.get(0)).unwrap();
        assert_eq!(sha, "old-sha");
    }

    #[test]
    fn segments_cjk_into_single_char_tokens() {
        assert_eq!(cjk_segment("机器学习"), "机 器 学 习");
        assert_eq!(cjk_segment("GPT模型"), "GPT 模 型");
        assert_eq!(cjk_segment("plain latin text"), "plain latin text");
        assert_eq!(cjk_segment("  spaced   out  "), "spaced out");
    }

    #[test]
    fn builds_sanitized_column_queries() {
        assert_eq!(
            build_fts_column_query("attention vaswani", "title"),
            Some(r#"{title} : ("attention" "vaswani"*)"#.to_string())
        );
        // FTS5 operators are neutralized by phrase quoting; embedded quotes stripped.
        assert_eq!(
            build_fts_column_query(r#"a OR b"c"#, "body"),
            Some(r#"{body} : ("a" "OR" "bc"*)"#.to_string())
        );
        // CJK terms become single-char phrases with no prefix star.
        assert_eq!(
            build_fts_column_query("机器学习", "notes"),
            Some(r#"{notes} : ("机 器 学 习")"#.to_string())
        );
        // Operator-only input yields no query at all.
        assert_eq!(build_fts_column_query("- * ( )", "title"), None);
        assert_eq!(build_fts_column_query("   ", "title"), None);
    }

    #[test]
    fn ranks_title_over_body_over_authors_over_notes() {
        let connection = test_connection();
        upsert_entity(&connection, "paper", "p-title", &paper_json("p-title", "Quantum computing survey", &["Alice"]), None);
        upsert_entity(&connection, "paper", "p-body", &paper_json("p-body", "Fast inference", &["Bob"]), None);
        upsert_entity(&connection, "paper", "p-author", &paper_json("p-author", "Graph networks", &["John Quantum"]), None);
        upsert_entity(&connection, "paper", "p-note", &paper_json("p-note", "Sparse attention", &["Carol"]), None);
        index_paper_body(&connection, "p-body", "sha-b", "we study quantum entanglement at scale").unwrap();
        upsert_entity(
            &connection,
            "annotation",
            "a1",
            &annotation_json("a1", "p-note", "quantum supremacy claim", "check this"),
            None,
        );

        let hits = search_library_rows(&connection, "quantum", SEARCH_RESULT_LIMIT).unwrap();
        let ids: Vec<&str> = hits.iter().map(|hit| hit.paper_id.as_str()).collect();
        assert_eq!(ids, ["p-title", "p-body", "p-author", "p-note"]);
        assert_eq!(hits[0].tier, 1);
        assert_eq!(hits[0].matched_fields, ["title"]);
        assert_eq!(hits[1].matched_fields, ["body"]);
        assert_eq!(hits[2].matched_fields, ["authors"]);
        assert_eq!(hits[3].matched_fields, ["notes"]);
        assert!(hits[1].snippet.contains('\u{1}'), "snippet should carry highlight markers");
    }

    #[test]
    fn reports_all_matched_fields_at_best_tier() {
        let connection = test_connection();
        upsert_entity(&connection, "paper", "p1", &paper_json("p1", "Diffusion models", &["Dana"]), None);
        index_paper_body(&connection, "p1", "sha", "diffusion in pixel space").unwrap();

        let hits = search_library_rows(&connection, "diffusion", SEARCH_RESULT_LIMIT).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].tier, 1);
        assert_eq!(hits[0].matched_fields, ["title", "body"]);
    }

    #[test]
    fn matches_cjk_substrings_in_notes() {
        let connection = test_connection();
        upsert_entity(&connection, "paper", "p1", &paper_json("p1", "Attention is all you need", &["Vaswani"]), None);
        upsert_entity(
            &connection,
            "annotation",
            "a1",
            &annotation_json("a1", "p1", "", "注意力机制的核心思想"),
            None,
        );

        assert_eq!(search_ids(&connection, "注意力"), ["p1"]);
        assert_eq!(search_ids(&connection, "机制"), ["p1"]);
        assert!(search_ids(&connection, "力注").is_empty(), "non-consecutive CJK chars must not match");
    }

    #[test]
    fn soft_delete_hides_paper_and_restore_keeps_body() {
        let connection = test_connection();
        let data = paper_json("p1", "Neural tangent kernels", &["Eve"]);
        upsert_entity(&connection, "paper", "p1", &data, None);
        index_paper_body(&connection, "p1", "sha", "tangent kernel dynamics").unwrap();
        assert_eq!(search_ids(&connection, "tangent"), ["p1"]);

        upsert_entity(&connection, "paper", "p1", &data, Some("2026-01-02T00:00:00Z"));
        assert!(search_ids(&connection, "tangent").is_empty());

        upsert_entity(&connection, "paper", "p1", &data, None);
        // Body survives the trash/restore round trip without re-extraction.
        assert_eq!(search_ids(&connection, "kernel dynamics"), ["p1"]);
    }

    #[test]
    fn annotation_soft_delete_reaggregates_notes() {
        let connection = test_connection();
        upsert_entity(&connection, "paper", "p1", &paper_json("p1", "Some title", &[]), None);
        let annotation = annotation_json("a1", "p1", "wavelet transform trick", "");
        upsert_entity(&connection, "annotation", "a1", &annotation, None);
        assert_eq!(search_ids(&connection, "wavelet"), ["p1"]);

        upsert_entity(&connection, "annotation", "a1", &annotation, Some("2026-01-02T00:00:00Z"));
        assert!(search_ids(&connection, "wavelet").is_empty());
    }

    #[test]
    fn rebuilds_index_from_existing_entities() {
        // Simulates upgrading an existing library: entities exist, index does not.
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        init_library_schema(&connection).unwrap();
        connection
            .execute(
                "INSERT INTO entities (entity_type, id, data, updated_at, deleted_at, local_seq)
                 VALUES ('paper', 'p1', ?1, '2026-01-01T00:00:00Z', NULL, 0)",
                [paper_json("p1", "Legacy 论文 title", &["Frank"])],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO entities (entity_type, id, data, updated_at, deleted_at, local_seq)
                 VALUES ('annotation', 'a1', ?1, '2026-01-01T00:00:00Z', NULL, 0)",
                [annotation_json("a1", "p1", "老笔记", "legacy note")],
            )
            .unwrap();

        ensure_search_index(&connection).unwrap();
        assert_eq!(search_ids(&connection, "论文"), ["p1"]);
        assert_eq!(search_ids(&connection, "legacy"), ["p1"]);
        assert_eq!(search_ids(&connection, "老笔记"), ["p1"]);
    }
}
