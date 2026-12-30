//! The requests against a small server on this machine that records what reaches it.

use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::sync::{Arc, Mutex as StdMutex};
use std::thread;

use tauri::async_runtime::block_on;

use super::*;

const ID: &str = "AAAAAAAAAAAAAAAAAAAAAA";
const TOKEN: &str = "TTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTT";
const ENDS: &str = "2027-01-28T12:00:00.000Z";
const GONE: &str = r#"{"error":"There is no run here. The link may have ended."}"#;

struct Heard {
    head: String,
    body: Vec<u8>,
}

struct FakeServer {
    address: String,
    heard: Arc<StdMutex<Vec<Heard>>>,
}

/// Answers each request in turn with one of `answers`: a status line's end, headers, a body.
fn serve(answers: Vec<(&str, &str, String)>) -> FakeServer {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let address = format!("http://{}", listener.local_addr().expect("an address"));
    let heard = Arc::new(StdMutex::new(Vec::new()));
    let log = heard.clone();
    let answers: Vec<String> = answers
        .into_iter()
        .map(|(status, headers, body)| {
            format!(
                "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        })
        .collect();
    thread::spawn(move || {
        for answer in answers {
            let Ok((stream, _)) = listener.accept() else {
                return;
            };
            let mut reader = BufReader::new(stream);
            let mut head = String::new();
            while !head.ends_with("\r\n\r\n") {
                if reader.read_line(&mut head).unwrap_or(0) == 0 {
                    break;
                }
            }
            let length = head
                .lines()
                .find_map(|l| {
                    l.to_lowercase()
                        .strip_prefix("content-length:")?
                        .trim()
                        .parse()
                        .ok()
                })
                .unwrap_or(0);
            let mut body = vec![0; length];
            let _ = reader.read_exact(&mut body);
            log.lock().unwrap().push(Heard { head, body });
            let _ = reader.into_inner().write_all(answer.as_bytes());
        }
    });
    FakeServer { address, heard }
}

fn reply(token: Option<&str>) -> String {
    let token = token.map_or("null".to_owned(), |t| format!("\"{t}\""));
    format!(
        r#"{{"id":"{ID}","url":"https://runs.example.com/r/{ID}","expiresAt":"{ENDS}","deleteToken":{token}}}"#
    )
}

fn folder(name: &str, address: Option<&str>) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "runs-share-{name}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&dir).expect("a folder");
    if let Some(address) = address {
        let address = checked_address(address).expect("an allowed address");
        assert!(change(&dir, |saved| saved.address = Some(address)).is_ok());
    }
    dir
}

fn send_to(dir: &Path, body: &str) -> Result<Listed, ShareError> {
    block_on(send(
        dir,
        "claude_code:run-1".into(),
        "Secret title".into(),
        body.into(),
    ))
}

fn error_of<T>(result: Result<T, ShareError>) -> ShareError {
    match result {
        Ok(_) => panic!("expected a failure"),
        Err(error) => error,
    }
}

#[test]
fn takes_https_anywhere_and_http_on_this_machine_only() {
    for (typed, saved) in [
        ("https://runs.example.com", "https://runs.example.com"),
        (" https://runs.example.com/ ", "https://runs.example.com"),
        (
            "https://example.com/telltale/",
            "https://example.com/telltale",
        ),
        ("http://localhost:8787", "http://localhost:8787"),
        ("http://127.0.0.1:8787/", "http://127.0.0.1:8787"),
        ("http://[::1]:8787", "http://[::1]:8787"),
    ] {
        assert_eq!(checked_address(typed).as_deref(), Ok(saved));
    }
    for typed in [
        "runs.example.com",
        "localhost:8787",
        "http://runs.example.com",
        "http://localhost.example.com",
        "http://192.168.1.4:8787",
        "http://0.0.0.0:8787",
        "ftp://localhost",
        "file:///C:/x",
        "https://dana:pw@runs.example.com",
        "https://runs.example.com/?a=b",
        "https://runs.example.com/#a",
        "https://",
    ] {
        assert_eq!(
            checked_address(typed),
            Err(ShareError::BadAddress),
            "{typed}"
        );
    }
}

#[test]
fn sends_the_body_byte_for_byte_and_nothing_else_about_the_run() {
    let server = serve(vec![("201 Created", "", reply(Some(TOKEN)))]);
    let dir = folder("body", Some(&server.address));
    let body = "{\"a\":\"\u{e9}\u{4e2d} \\n\",\"b\":[1,2]}";
    let run = send_to(&dir, body).unwrap_or_else(|e| panic!("{e:?}"));
    let heard = server.heard.lock().unwrap();
    assert_eq!(heard.len(), 1);
    assert_eq!(heard[0].body, body.as_bytes());
    assert!(heard[0].head.starts_with("POST /runs HTTP/1.1\r\n"));
    let head = heard[0].head.to_lowercase();
    let names: Vec<&str> = head
        .lines()
        .skip(1)
        .filter_map(|l| l.split_once(':').map(|(name, _)| name))
        .collect();
    for name in &names {
        assert!(
            ["content-type", "accept", "host", "content-length"].contains(name),
            "an extra header: {name}"
        );
    }
    assert!(run.can_delete);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn the_page_never_gets_the_key() {
    let server = serve(vec![("201 Created", "", reply(Some(TOKEN)))]);
    let dir = folder("key", Some(&server.address));
    let run = send_to(&dir, "{}").unwrap_or_else(|e| panic!("{e:?}"));
    let saved = read(&dir).unwrap_or_else(|e| panic!("{e:?}"));
    let page = serde_json::to_string(&Sharing::from(&saved)).expect("json");
    let one = serde_json::to_string(&run).expect("json");
    assert!(page.contains(ID) && one.contains(ID));
    assert!(!page.contains(TOKEN) && !one.contains(TOKEN));
    assert!(fs::read_to_string(dir.join(SHARING_FILE))
        .expect("the file")
        .contains(TOKEN));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_second_send_keeps_one_run_and_its_key() {
    let server = serve(vec![
        ("201 Created", "", reply(Some(TOKEN))),
        ("200 OK", "", reply(None)),
    ]);
    let dir = folder("again", Some(&server.address));
    assert!(send_to(&dir, "{}").is_ok());
    assert!(send_to(&dir, "{}").is_ok_and(|run| run.can_delete));
    let saved = read(&dir).unwrap_or_else(|e| panic!("{e:?}"));
    assert_eq!(saved.runs.len(), 1);
    assert!(saved.runs[0].delete_token.as_deref() == Some(TOKEN));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn follows_no_redirect() {
    let other = serve(vec![("201 Created", "", reply(Some(TOKEN)))]);
    for status in [
        "301 Moved Permanently",
        "302 Found",
        "307 Temporary Redirect",
        "308 Permanent Redirect",
    ] {
        let headers = format!("Location: {}/runs\r\n", other.address);
        let server = serve(vec![(status, &headers, String::new())]);
        let dir = folder("redirect", Some(&server.address));
        assert_eq!(
            error_of(send_to(&dir, "{}")),
            ShareError::Redirected {
                to: Some("127.0.0.1".into())
            }
        );
        let _ = fs::remove_dir_all(dir);
    }
    assert!(other.heard.lock().unwrap().is_empty());
}

#[test]
fn names_each_failure() {
    let refusal =
        r#"{"error":"no","field":"steps[3].tool","value":"x","rule":"a name on the shared list"}"#;
    for (status, headers, body, want) in [
        ("413 Payload Too Large", "", "", ShareError::TooLarge),
        (
            "422 Unprocessable Entity",
            "",
            refusal,
            ShareError::Refused {
                field: "steps[3].tool".into(),
                rule: "a name on the shared list".into(),
            },
        ),
        (
            "422 Unprocessable Entity",
            "",
            "<html>",
            ShareError::NotTelltale { status: 422 },
        ),
        (
            "429 Too Many Requests",
            "Retry-After: 61\r\n",
            "",
            ShareError::TooMany { minutes: Some(2) },
        ),
        (
            "500 Internal Server Error",
            "",
            "",
            ShareError::ServerFailed { status: 500 },
        ),
        (
            "404 Not Found",
            "",
            "",
            ShareError::NotTelltale { status: 404 },
        ),
        (
            "200 OK",
            "",
            "<html>Welcome</html>",
            ShareError::NotTelltale { status: 200 },
        ),
        (
            "200 OK",
            "",
            r#"{"id":"x","url":"y","expiresAt":"z","deleteToken":null}"#,
            ShareError::NotTelltale { status: 200 },
        ),
    ] {
        let server = serve(vec![(status, headers, body.to_owned())]);
        let dir = folder("failure", Some(&server.address));
        assert_eq!(error_of(send_to(&dir, "{}")), want, "{status} {body}");
        assert!(read(&dir).is_ok_and(|saved| saved.runs.is_empty()));
        let _ = fs::remove_dir_all(dir);
    }
}

#[test]
fn tells_a_server_that_is_not_there_from_one_that_did_not_answer() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let address = format!("http://{}", listener.local_addr().expect("an address"));
    drop(listener);
    let dir = folder("nobody", Some(&address));
    assert_eq!(error_of(send_to(&dir, "{}")), ShareError::NoConnection);
    let _ = fs::remove_dir_all(dir);

    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let address = format!("http://{}", listener.local_addr().expect("an address"));
    thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.read(&mut [0; 4096]);
        }
    });
    let dir = folder("silent", Some(&address));
    assert_eq!(error_of(send_to(&dir, "{}")), ShareError::NoAnswer);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn refuses_a_link_that_is_not_the_servers_page_for_the_run() {
    for url in [
        format!("http://runs.example.com/r/{ID}"),
        "https://runs.example.com/r/other".to_owned(),
        format!("javascript:/r/{ID}"),
        format!("https://a:b@runs.example.com/r/{ID}"),
    ] {
        let body =
            format!(r#"{{"id":"{ID}","url":"{url}","expiresAt":"{ENDS}","deleteToken":null}}"#);
        let server = serve(vec![("201 Created", "", body)]);
        let dir = folder("link", Some(&server.address));
        assert_eq!(
            error_of(send_to(&dir, "{}")),
            ShareError::NotTelltale { status: 201 },
            "{url}"
        );
        let _ = fs::remove_dir_all(dir);
    }
}

#[test]
fn with_no_address_nothing_is_sent() {
    let dir = folder("none", None);
    assert_eq!(error_of(send_to(&dir, "{}")), ShareError::NoAddress);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn deletes_with_the_key_at_the_server_that_took_the_run() {
    let server = serve(vec![
        ("201 Created", "", reply(Some(TOKEN))),
        ("204 No Content", "", String::new()),
    ]);
    let dir = folder("delete", Some(&server.address));
    assert!(send_to(&dir, "{}").is_ok());
    assert!(change(&dir, |saved| saved.address =
        Some("https://elsewhere.example.com".into()))
    .is_ok());
    let left = block_on(take_back(&dir, ID)).unwrap_or_else(|e| panic!("{e:?}"));
    assert!(left.runs[0].ended == Some(Ended::Deleted) && !left.runs[0].can_delete);
    let heard = server.heard.lock().unwrap();
    assert!(heard[1]
        .head
        .starts_with(&format!("DELETE /runs/{ID} HTTP/1.1\r\n")));
    assert!(heard[1].head.contains(&format!("Bearer {TOKEN}")));
    assert!(!fs::read_to_string(dir.join(SHARING_FILE))
        .expect("the file")
        .contains(TOKEN));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_delete_marks_a_run_gone_only_on_a_share_servers_word() {
    let server = serve(vec![
        ("201 Created", "", reply(Some(TOKEN))),
        ("404 Not Found", "", "<h1>Not Found</h1>".to_owned()),
        ("403 Forbidden", "", String::new()),
        ("404 Not Found", "", GONE.to_owned()),
    ]);
    let dir = folder("gone", Some(&server.address));
    assert!(send_to(&dir, "{}").is_ok());
    assert_eq!(
        error_of(block_on(take_back(&dir, ID))),
        ShareError::NotTelltale { status: 404 }
    );
    assert_eq!(error_of(block_on(take_back(&dir, ID))), ShareError::NoKey);
    assert!(read(&dir).is_ok_and(|saved| saved.runs[0].delete_token.is_some()));
    let left = block_on(take_back(&dir, ID)).unwrap_or_else(|e| panic!("{e:?}"));
    assert!(left.runs[0].ended == Some(Ended::Gone));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn takes_the_run_back_when_its_key_cannot_be_saved() {
    let server = serve(vec![
        ("201 Created", "", reply(Some(TOKEN))),
        ("204 No Content", "", String::new()),
    ]);
    let dir = folder("unsaved", Some(&server.address));
    // A folder where the temp file goes makes every write fail.
    fs::create_dir(dir.join(format!("{SHARING_FILE}.tmp"))).expect("a folder");
    let error = error_of(send_to(&dir, "{}"));
    assert!(
        matches!(error, ShareError::NotSaved { link: None, .. }),
        "{error:?}"
    );
    assert!(server.heard.lock().unwrap()[1]
        .head
        .starts_with("DELETE /runs/"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn leaves_a_file_it_cannot_read_alone_and_quotes_none_of_it() {
    let dir = folder("broken", None);
    let broken = format!(r#"{{"format":1,"deleteToken":"{TOKEN}","runs":"{TOKEN}"}}"#);
    fs::write(dir.join(SHARING_FILE), &broken).expect("a file");
    let error = error_of(change(&dir, |saved| saved.address = None));
    assert!(matches!(error, ShareError::Unreadable { .. }));
    assert!(!format!("{error:?}").contains(TOKEN));
    assert_eq!(
        fs::read_to_string(dir.join(SHARING_FILE)).expect("the file"),
        broken
    );
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn hands_the_link_to_the_system_as_one_argument() {
    let url = allowed(&format!("https://runs.example.com/r/{ID}")).expect("a link");
    let command = opener(&url);
    assert_eq!(
        command.get_args().last().and_then(|a| a.to_str()),
        Some(url.as_str())
    );
}
