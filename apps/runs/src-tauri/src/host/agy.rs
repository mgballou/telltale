//! `agy`'s `conversation_summaries.db`, read through a copy.
//!
//! `agy` keeps each session's `cwd` and parent in this SQLite file, not in its
//! transcripts. The database runs in WAL mode while `agy`
//! writes to it, and SQLite's locking over `\\wsl.localhost` is not to be trusted. So
//! this copies the database and its `-wal` file to a fresh temp folder, opens the copy
//! read-only, and deletes the copy. The live files are only read as bytes: no SQLite
//! lock is taken on them, and a running `agy` never sees this reader.
//!
//! The two files are copied one after the other, not as one snapshot. If `agy`
//! checkpoints in between, SQLite ignores WAL frames whose salt no longer matches,
//! so the copy reads as the database at one moment or the other.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;

pub const AGY_DB: &str = "conversation_summaries.db";

const QUERY: &str = "SELECT conversation_id, workspace_uris, parent_conversation_id, \
                     nesting_depth, agent_name FROM conversation_summaries";

/// One row, in the shape of `AgySummaryRow`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySummaryRow {
    pub conversation_id: String,
    /// `file://` URIs; `[0]` becomes the session's `cwd`.
    pub workspace_uris: Vec<String>,
    /// `""` for a top-level session.
    pub parent_conversation_id: String,
    pub nesting_depth: i64,
    pub agent_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AgyDatabase {
    /// The copy opened and every row was read.
    Read,
    /// No `conversation_summaries.db` under the root.
    Missing,
    /// The file is there but could not be copied or read; see `reason`.
    Unreadable,
}

/// What `agy_summaries` returns: the rows, and how the read went.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySummaries {
    pub database: AgyDatabase,
    pub rows: Vec<AgySummaryRow>,
    pub reason: Option<String>,
    /// Bytes copied: the database plus its `-wal` file.
    pub copied_bytes: u64,
    /// Time to copy the two files into the temp folder.
    pub copy_ms: f64,
    /// Time to open the copy and read every row.
    pub query_ms: f64,
    /// Rows with no `conversation_id`, which are left out.
    pub skipped_rows: u32,
}

impl AgySummaries {
    fn failed(database: AgyDatabase, reason: Option<String>) -> Self {
        Self {
            database,
            rows: Vec::new(),
            reason,
            copied_bytes: 0,
            copy_ms: 0.0,
            query_ms: 0.0,
            skipped_rows: 0,
        }
    }
}

fn ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/// A folder no other call uses, under `parent`.
fn fresh_dir(parent: &Path) -> std::io::Result<PathBuf> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = parent.join(format!("runs-agy-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Copies `AGY_DB` and its `-wal` file (if any) from `root` into `into`; returns bytes copied.
fn copy_database(root: &Path, into: &Path) -> std::io::Result<u64> {
    let mut bytes = fs::copy(root.join(AGY_DB), into.join(AGY_DB))?;
    let wal = format!("{AGY_DB}-wal");
    match fs::copy(root.join(&wal), into.join(&wal)) {
        Ok(n) => bytes += n,
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    Ok(bytes)
}

/// Reads every row of the copy at `db`, opened read-only.
fn read_rows(db: &Path) -> rusqlite::Result<(Vec<AgySummaryRow>, u32)> {
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut statement = conn.prepare(QUERY)?;
    let mut rows = Vec::new();
    let mut skipped = 0u32;
    let mut cursor = statement.query([])?;
    while let Some(row) = cursor.next()? {
        let id: Option<String> = row.get(0)?;
        let uris: Option<String> = row.get(1)?;
        // Kept with no folders, as the Node reader keeps it: never-copy then holds the session
        // back, where a missing row would leave it to `history.jsonl`.
        let workspace_uris = uris
            .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
            .unwrap_or_default();
        let Some(conversation_id) = id else {
            skipped += 1;
            continue;
        };
        rows.push(AgySummaryRow {
            conversation_id,
            workspace_uris,
            parent_conversation_id: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            nesting_depth: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
            agent_name: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        });
    }
    Ok((rows, skipped))
}

/// Reads `<root>/conversation_summaries.db` through a copy made under `temp_parent`.
pub fn read_agy_summaries(root: &Path, temp_parent: &Path) -> AgySummaries {
    if !root.join(AGY_DB).is_file() {
        return AgySummaries::failed(AgyDatabase::Missing, None);
    }
    let dir = match fresh_dir(temp_parent) {
        Ok(dir) => dir,
        Err(e) => {
            return AgySummaries::failed(
                AgyDatabase::Unreadable,
                Some(format!("could not make a temp folder: {e}")),
            )
        }
    };

    let copy_started = Instant::now();
    let copied = copy_database(root, &dir);
    let copy_ms = ms_since(copy_started);

    let result = match copied {
        Err(e) => AgySummaries {
            copy_ms,
            ..AgySummaries::failed(
                AgyDatabase::Unreadable,
                Some(format!("could not copy the database: {e}")),
            )
        },
        Ok(copied_bytes) => {
            let query_started = Instant::now();
            let read = read_rows(&dir.join(AGY_DB));
            let query_ms = ms_since(query_started);
            match read {
                Ok((rows, skipped_rows)) => AgySummaries {
                    database: AgyDatabase::Read,
                    rows,
                    reason: None,
                    copied_bytes,
                    copy_ms,
                    query_ms,
                    skipped_rows,
                },
                Err(e) => AgySummaries {
                    copied_bytes,
                    copy_ms,
                    query_ms,
                    ..AgySummaries::failed(
                        AgyDatabase::Unreadable,
                        Some(format!("could not read the database copy: {e}")),
                    )
                },
            }
        }
    };
    let _ = fs::remove_dir_all(&dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        fresh_dir(&std::env::temp_dir().join(format!("runs-agy-test-{name}"))).expect("temp dir")
    }

    const SCHEMA: &str = "CREATE TABLE conversation_summaries (\
        conversation_id text, title text NOT NULL DEFAULT '', \
        workspace_uris text NOT NULL, agent_name text NOT NULL DEFAULT '', \
        parent_conversation_id text NOT NULL DEFAULT '', \
        nesting_depth integer NOT NULL DEFAULT 0, PRIMARY KEY (conversation_id))";

    fn insert(conn: &Connection, id: &str, uris: &str, parent: &str, depth: i64, agent: &str) {
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, workspace_uris, \
             parent_conversation_id, nesting_depth, agent_name) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, uris, parent, depth, agent],
        )
        .expect("insert");
    }

    #[test]
    fn a_missing_database_gives_no_rows() {
        let root = temp_dir("missing");
        let got = read_agy_summaries(&root, &std::env::temp_dir());
        assert_eq!(got.database, AgyDatabase::Missing);
        assert!(got.rows.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_file_that_is_not_sqlite_is_unreadable() {
        let root = temp_dir("garbage");
        fs::write(root.join(AGY_DB), b"not a database at all, just text").expect("write");
        let got = read_agy_summaries(&root, &std::env::temp_dir());
        assert_eq!(got.database, AgyDatabase::Unreadable);
        assert!(got.reason.is_some());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_rows_still_in_the_wal_while_a_writer_holds_the_database() {
        let root = temp_dir("live");
        let temp = temp_dir("copies");
        let live = Connection::open(root.join(AGY_DB)).expect("open live");
        let mode: String = live
            .pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get(0))
            .expect("wal");
        assert_eq!(mode.to_lowercase(), "wal");
        let _: i64 = live
            .pragma_update_and_check(None, "wal_autocheckpoint", 0, |r| r.get(0))
            .expect("no checkpoint");
        live.execute_batch(SCHEMA).expect("schema");
        insert(
            &live,
            "c-top",
            r#"["file:///home/ada/projects/orchard","file:///home/ada/notes"]"#,
            "",
            0,
            "",
        );
        insert(
            &live,
            "c-child",
            r#"["file:///home/ada/projects/orchard"]"#,
            "c-top",
            1,
            "researcher",
        );
        insert(&live, "c-bad", "not json", "", 0, "");
        assert!(
            root.join(format!("{AGY_DB}-wal")).exists(),
            "rows should sit in the WAL"
        );

        let got = read_agy_summaries(&root, &temp);
        assert_eq!(got.database, AgyDatabase::Read, "{:?}", got.reason);
        assert_eq!(got.skipped_rows, 0);
        assert!(got.copied_bytes > 0);
        let mut rows = got.rows;
        rows.sort_by(|a, b| a.conversation_id.cmp(&b.conversation_id));
        assert_eq!(
            rows,
            vec![
                AgySummaryRow {
                    conversation_id: "c-bad".into(),
                    workspace_uris: vec![],
                    parent_conversation_id: String::new(),
                    nesting_depth: 0,
                    agent_name: String::new(),
                },
                AgySummaryRow {
                    conversation_id: "c-child".into(),
                    workspace_uris: vec!["file:///home/ada/projects/orchard".into()],
                    parent_conversation_id: "c-top".into(),
                    nesting_depth: 1,
                    agent_name: "researcher".into(),
                },
                AgySummaryRow {
                    conversation_id: "c-top".into(),
                    workspace_uris: vec![
                        "file:///home/ada/projects/orchard".into(),
                        "file:///home/ada/notes".into()
                    ],
                    parent_conversation_id: String::new(),
                    nesting_depth: 0,
                    agent_name: String::new(),
                },
            ]
        );

        // The writer carries on as if nothing read its files.
        insert(&live, "c-later", r#"["file:///home/ada/x"]"#, "", 0, "");
        let count: i64 = live
            .query_row("SELECT count(*) FROM conversation_summaries", [], |r| {
                r.get(0)
            })
            .expect("count");
        assert_eq!(count, 4);
        // The copy is gone; nothing was left beside the temp parent's own folders.
        assert_eq!(fs::read_dir(&temp).map(|d| d.count()).unwrap_or(0), 0);

        drop(live);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn serializes_rows_in_camel_case() {
        let row = AgySummaryRow {
            conversation_id: "c".into(),
            workspace_uris: vec![],
            parent_conversation_id: String::new(),
            nesting_depth: 0,
            agent_name: String::new(),
        };
        let json = serde_json::to_string(&row).expect("json");
        assert_eq!(
            json,
            r#"{"conversationId":"c","workspaceUris":[],"parentConversationId":"","nestingDepth":0,"agentName":""}"#
        );
    }
}
