//! Sharing a run: the server's address, the runs shared so far, and the requests.
//!
//! Rust makes the requests, not the page. The server sends no CORS headers, so a page could
//! not read its answers; here every redirect is refused; the page's own policy can then allow
//! it no network at all; and the key that deletes a shared run never enters the page.
//!
//! One file in the app's data folder (`RUNS_PROFILE/data` under a check) holds the address and
//! the shared runs with their delete keys. `Listed` is what the page gets of a run, and it has
//! no field for the key. No type that holds a key can be printed: none derives `Debug`.
//!
//! Nothing here runs until the page asks, and with no address saved nothing connects.

use std::fs;
use std::io::{ErrorKind, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE, LOCATION, RETRY_AFTER};
use reqwest::{redirect, Client, RequestBuilder, Response, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::{State, Url};

use crate::ProfilePaths;

/// The file's name in the data folder.
pub const SHARING_FILE: &str = "sharing.json";
const FORMAT: u32 = 1;
const CONNECT_LIMIT: Duration = Duration::from_secs(10);
const ANSWER_LIMIT: Duration = Duration::from_secs(60);
/// A share server's answers are a few hundred bytes.
const MAX_ANSWER: usize = 64 * 1024;

/// Why a request or a save failed. The page turns each into words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ShareError {
    NoAddress,
    /// Not https, and not http on this machine.
    BadAddress,
    /// Nothing was sent.
    NoConnection,
    /// The request went out and no whole answer came back.
    NoAnswer,
    TooLarge,
    Refused {
        field: String,
        rule: String,
    },
    TooMany {
        minutes: Option<u64>,
    },
    ServerFailed {
        status: u16,
    },
    NotTelltale {
        status: u16,
    },
    /// The server pointed at another address, and nothing followed it.
    Redirected {
        to: Option<String>,
    },
    /// This machine holds no key for the run, or the server refuses the one it holds.
    NoKey,
    Unknown,
    /// The file could not be read, so nothing was sent.
    Unreadable {
        why: String,
    },
    /// The file could not be written. `link` is set when the run is still on the server.
    NotSaved {
        why: String,
        link: Option<String>,
    },
    Internal {
        why: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Ended {
    /// Deleted from this app.
    Deleted,
    /// The server had no such run when asked to delete it.
    Gone,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedRun {
    id: String,
    /// Where it was sent. The address can change later; this run's delete still goes here.
    server: String,
    url: String,
    run_id: String,
    /// The run's own title, for the list on this machine. Never sent.
    title: String,
    shared_at: u64,
    expires_at: String,
    ended: Option<Ended>,
    delete_token: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    format: u32,
    address: Option<String>,
    runs: Vec<SavedRun>,
}

/// A shared run as the page sees it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    id: String,
    server: String,
    url: String,
    run_id: String,
    title: String,
    shared_at: u64,
    expires_at: String,
    ended: Option<Ended>,
    can_delete: bool,
}

#[derive(Clone, Serialize)]
pub struct Sharing {
    address: Option<String>,
    runs: Vec<Listed>,
}

impl From<&SavedRun> for Listed {
    fn from(run: &SavedRun) -> Self {
        Self {
            id: run.id.clone(),
            server: run.server.clone(),
            url: run.url.clone(),
            run_id: run.run_id.clone(),
            title: run.title.clone(),
            shared_at: run.shared_at,
            expires_at: run.expires_at.clone(),
            ended: run.ended,
            can_delete: run.delete_token.is_some(),
        }
    }
}

impl From<&Saved> for Sharing {
    fn from(saved: &Saved) -> Self {
        Self {
            address: saved.address.clone(),
            runs: saved.runs.iter().map(Listed::from).collect(),
        }
    }
}

/* ------------------------------------------------------------ the file -- */

/// One change to the file at a time: each reads it, changes it and writes it back.
static FILE: Mutex<()> = Mutex::new(());

fn read(dir: &Path) -> Result<Saved, ShareError> {
    let bytes = match fs::read(dir.join(SHARING_FILE)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok(Saved {
                format: FORMAT,
                address: None,
                runs: Vec::new(),
            })
        }
        Err(e) => return Err(ShareError::Unreadable { why: e.to_string() }),
    };
    // The parser's message can quote the file, which holds keys, so only the place is kept.
    let saved: Saved = serde_json::from_slice(&bytes).map_err(|e| ShareError::Unreadable {
        why: format!("line {}, column {}", e.line(), e.column()),
    })?;
    if saved.format != FORMAT {
        return Err(ShareError::Unreadable {
            why: format!("format {}", saved.format),
        });
    }
    Ok(saved)
}

/// Writes beside the old file, then renames over it, so a crash leaves one or the other whole.
fn write(dir: &Path, saved: &Saved) -> std::io::Result<()> {
    let temp = dir.join(format!("{SHARING_FILE}.tmp"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    // A Windows profile folder is the person's own already.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    file.write_all(&serde_json::to_vec_pretty(saved)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temp, dir.join(SHARING_FILE))
}

/// Reads the file, changes it and writes it back. A file that cannot be read is left alone:
/// it may hold the only keys to runs that are still shared.
fn change(dir: &Path, edit: impl FnOnce(&mut Saved)) -> Result<Saved, ShareError> {
    let _held = FILE.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = read(dir)?;
    edit(&mut saved);
    write(dir, &saved).map_err(|e| ShareError::NotSaved {
        why: e.to_string(),
        link: None,
    })?;
    Ok(saved)
}

/* --------------------------------------------------- addresses and links -- */

fn is_this_machine(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}

/// https anywhere, or http on this machine. No name, password, query or fragment.
fn allowed(raw: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && is_this_machine(&url));
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (scheme_ok && plain && url.host_str().is_some()).then_some(url)
}

/// The address as it is saved: no slash at the end.
fn checked_address(raw: &str) -> Result<String, ShareError> {
    allowed(raw)
        .map(|url| url.as_str().trim_end_matches('/').to_owned())
        .ok_or(ShareError::BadAddress)
}

fn is_key(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `2027-01-28T12:00:00.000Z`, as the server writes every date.
fn is_moment(text: &str) -> bool {
    let shape = b"0000-00-00T00:00:00.000Z";
    text.len() == shape.len()
        && text.bytes().zip(shape).all(|(b, want)| match want {
            b'0' => b.is_ascii_digit(),
            _ => b == *want,
        })
}

/* -------------------------------------------------------- the requests -- */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    id: String,
    url: String,
    expires_at: String,
    delete_token: Option<String>,
}

#[derive(Deserialize)]
struct Refusal {
    field: String,
    rule: String,
}

fn client() -> Result<Client, ShareError> {
    let here = [
        SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
    ];
    Client::builder()
        .redirect(redirect::Policy::none())
        // Straight to the address the person typed, and through nobody else.
        .no_proxy()
        .referer(false)
        // `http` is allowed for this name, so the name may only ever mean this machine.
        .resolve_to_addrs("localhost", &here)
        .connect_timeout(CONNECT_LIMIT)
        .timeout(ANSWER_LIMIT)
        .build()
        .map_err(|_| ShareError::Internal {
            why: "the request could not be set up".to_owned(),
        })
}

/// The status, the headers that matter and the start of the body. The error of a failed
/// request can hold its address, which can hold a run's id, so none of its text is kept.
struct Answer {
    status: StatusCode,
    location: Option<String>,
    retry_after: Option<u64>,
    body: Vec<u8>,
}

async fn ask(request: RequestBuilder) -> Result<Answer, ShareError> {
    let mut response: Response = request.send().await.map_err(|e| {
        if e.is_connect() {
            ShareError::NoConnection
        } else {
            ShareError::NoAnswer
        }
    })?;
    let text = |name| {
        response
            .headers()
            .get(name)
            .and_then(|v: &HeaderValue| v.to_str().ok())
            .map(str::to_owned)
    };
    let location = text(LOCATION);
    let retry_after = text(RETRY_AFTER).and_then(|v| v.parse().ok());
    let status = response.status();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ShareError::NoAnswer)? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_ANSWER {
            break;
        }
    }
    Ok(Answer {
        status,
        location,
        retry_after,
        body,
    })
}

/// Text from the server that will be shown: short, and one line.
fn shown(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).take(160).collect()
}

/// What a status that is not the wanted one means.
fn failure(answer: &Answer) -> ShareError {
    let status = answer.status.as_u16();
    match status {
        300..=399 => ShareError::Redirected {
            to: answer
                .location
                .as_deref()
                .and_then(|to| Url::parse(to).ok())
                .and_then(|to| to.host_str().map(shown)),
        },
        413 => ShareError::TooLarge,
        422 => match serde_json::from_slice::<Refusal>(&answer.body) {
            Ok(refusal) => ShareError::Refused {
                field: shown(&refusal.field),
                rule: shown(&refusal.rule),
            },
            Err(_) => ShareError::NotTelltale { status },
        },
        429 => ShareError::TooMany {
            minutes: answer.retry_after.map(|s| s.div_ceil(60).max(1)),
        },
        500..=599 => ShareError::ServerFailed { status },
        _ => ShareError::NotTelltale { status },
    }
}

/// Sends the body as it is and reads the link. Anything but a share server's own answer fails.
async fn post(address: &str, body: String) -> Result<Reply, ShareError> {
    let request = client()?
        .post(format!("{address}/runs"))
        .header(CONTENT_TYPE, "application/json")
        .body(body);
    let answer = ask(request).await?;
    if answer.status != StatusCode::CREATED && answer.status != StatusCode::OK {
        return Err(failure(&answer));
    }
    let status = answer.status.as_u16();
    serde_json::from_slice::<Reply>(&answer.body)
        .ok()
        .filter(|reply| {
            is_key(&reply.id, 22)
                && is_moment(&reply.expires_at)
                && reply.delete_token.as_deref().is_none_or(|t| is_key(t, 43))
                && allowed(&reply.url)
                    .is_some_and(|url| url.path().ends_with(&format!("/r/{}", reply.id)))
        })
        .ok_or(ShareError::NotTelltale { status })
}

/// Deletes a run from its server. `Gone` when the server says it holds no such run.
async fn delete(server: &str, id: &str, token: &str) -> Result<Ended, ShareError> {
    let mut bearer =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| ShareError::NoKey)?;
    bearer.set_sensitive(true);
    let request = client()?
        .delete(format!("{server}/runs/{id}"))
        .header(AUTHORIZATION, bearer);
    let answer = ask(request).await?;
    match answer.status.as_u16() {
        204 => Ok(Ended::Deleted),
        // Any web server can answer 404. Only a share server says this.
        404 if String::from_utf8_lossy(&answer.body).contains("There is no run here") => {
            Ok(Ended::Gone)
        }
        401 | 403 => Err(ShareError::NoKey),
        _ => Err(failure(&answer)),
    }
}

/* ------------------------------------------------------- what the page asks -- */

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Puts a shared run at the top of the list. The server gives the key only once, so a second
/// answer for the same run, which has none, keeps the key already held.
fn keep(saved: &mut Saved, mut run: SavedRun) {
    if let Some(at) = saved
        .runs
        .iter()
        .position(|r| r.id == run.id && r.server == run.server)
    {
        let held = saved.runs.remove(at);
        run.delete_token = run.delete_token.or(held.delete_token);
        run.shared_at = held.shared_at;
    }
    saved.runs.insert(0, run);
}

async fn send(
    dir: &Path,
    run_id: String,
    title: String,
    body: String,
) -> Result<Listed, ShareError> {
    let server = read(dir)?.address.ok_or(ShareError::NoAddress)?;
    let reply = post(&server, body).await?;
    let run = SavedRun {
        id: reply.id,
        server,
        url: reply.url,
        run_id,
        title,
        shared_at: now_ms(),
        expires_at: reply.expires_at,
        ended: None,
        delete_token: reply.delete_token,
    };
    let kept = change(dir, |saved| keep(saved, run.clone()));
    match kept {
        Ok(saved) => Ok(saved
            .runs
            .first()
            .map_or_else(|| Listed::from(&run), Listed::from)),
        // The key would be lost, and the run could not be deleted later. Take it back now.
        Err(error) => {
            let taken_back = match &run.delete_token {
                Some(token) => delete(&run.server, &run.id, token).await.is_ok(),
                None => false,
            };
            Err(ShareError::NotSaved {
                why: match error {
                    ShareError::NotSaved { why, .. } | ShareError::Unreadable { why } => why,
                    other => format!("{other:?}"),
                },
                link: (!taken_back).then_some(run.url),
            })
        }
    }
}

fn find(dir: &Path, id: &str) -> Result<SavedRun, ShareError> {
    read(dir)?
        .runs
        .into_iter()
        .find(|run| run.id == id)
        .ok_or(ShareError::Unknown)
}

async fn take_back(dir: &Path, id: &str) -> Result<Sharing, ShareError> {
    let run = find(dir, id)?;
    let token = run.delete_token.ok_or(ShareError::NoKey)?;
    let ended = delete(&run.server, id, &token).await?;
    let saved = change(dir, |saved| {
        for run in saved.runs.iter_mut().filter(|run| run.id == id) {
            run.ended = Some(ended);
            // It opens nothing now.
            run.delete_token = None;
        }
    })?;
    Ok(Sharing::from(&saved))
}

/// The program that opens a link in the person's browser. The link is one argument, and no
/// shell reads it.
fn opener(url: &Url) -> Command {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut command = Command::new(PathBuf::from(root).join("System32").join("rundll32.exe"));
        command.arg("url.dll,FileProtocolHandler").arg(url.as_str());
        command
    }
    #[cfg(not(windows))]
    {
        let mut command = Command::new(if cfg!(target_os = "macos") {
            "/usr/bin/open"
        } else {
            "xdg-open"
        });
        command.arg(url.as_str());
        command
    }
}

fn data_dir(paths: &State<'_, ProfilePaths>) -> PathBuf {
    paths.data_dir.clone()
}

#[tauri::command]
pub async fn share_state(paths: State<'_, ProfilePaths>) -> Result<Sharing, ShareError> {
    read(&data_dir(&paths)).map(|saved| Sharing::from(&saved))
}

/// Saves the address, or turns sharing off when it is blank. Connects to nothing.
#[tauri::command]
pub async fn share_set_address(
    paths: State<'_, ProfilePaths>,
    address: String,
) -> Result<Sharing, ShareError> {
    let address = match address.trim() {
        "" => None,
        typed => Some(checked_address(typed)?),
    };
    change(&data_dir(&paths), |saved| saved.address = address).map(|saved| Sharing::from(&saved))
}

/// Sends `body` as it is. `run_id` and `title` stay here, for the list.
#[tauri::command]
pub async fn share_send(
    paths: State<'_, ProfilePaths>,
    run_id: String,
    title: String,
    body: String,
) -> Result<Listed, ShareError> {
    send(&data_dir(&paths), run_id, title, body).await
}

#[tauri::command]
pub async fn share_delete(
    paths: State<'_, ProfilePaths>,
    id: String,
) -> Result<Sharing, ShareError> {
    take_back(&data_dir(&paths), &id).await
}

/// Opens a link from the list. The page names the run, never an address.
#[tauri::command]
pub async fn share_open(paths: State<'_, ProfilePaths>, id: String) -> Result<(), ShareError> {
    let run = find(&data_dir(&paths), &id)?;
    let url = allowed(&run.url).ok_or(ShareError::BadAddress)?;
    opener(&url)
        .spawn()
        .map(|_| ())
        .map_err(|e| ShareError::Internal { why: e.to_string() })
}

#[cfg(test)]
mod tests;
