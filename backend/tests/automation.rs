//! 原生维护桥接集成验证；不创建管理员会话或管理页面。

use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use codex_proxy_twofa_plugin::{PLUGIN_ID, PluginState, WorkerClient, author_manifest, plugin};
use gateway_plugin_sdk::{
    CallContext, ErrorCode, Frame, Handshake, Message, PROTOCOL_VERSION, PluginFault, Stage,
    client::{PluginSession, SessionConfig, read_frame, write_frame},
};
use serde_json::{Value, json};

type Requests = Arc<Mutex<Vec<(String, Value)>>>;

struct WorkerFixture {
    url: String,
    requests: Requests,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    configure_failures: Arc<AtomicUsize>,
}

impl WorkerFixture {
    fn new(tail_scan: bool) -> Self {
        Self::new_batch(tail_scan, 1)
    }

    fn new_batch(tail_scan: bool, ready_count: usize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let requests: Requests = Arc::new(Mutex::new(Vec::new()));
        let received = Arc::clone(&requests);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let configure_failures = Arc::new(AtomicUsize::new(0));
        let failures = Arc::clone(&configure_failures);
        let thread = std::thread::spawn(move || {
            while !stopped.load(Ordering::Relaxed) {
                let mut stream = match listener.accept() {
                    Ok((stream, _)) => stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(error) => panic!("mock Worker accept: {error}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut block = [0_u8; 4096];
                let header_end = loop {
                    let count = stream.read(&mut block).unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&block[..count]);
                    if let Some(index) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                        break index + 4;
                    }
                };
                let headers = String::from_utf8(bytes[..header_end].to_vec()).unwrap();
                let path = headers
                    .lines()
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap()
                    .to_owned();
                let size: usize = headers
                    .lines()
                    .find_map(|line| {
                        line.to_lowercase()
                            .strip_prefix("content-length:")
                            .map(|value| value.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                while bytes.len() < header_end + size {
                    let count = stream.read(&mut block).unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&block[..count]);
                }
                assert!(!headers.to_lowercase().contains("cookie:"));
                assert!(
                    headers
                        .to_lowercase()
                        .contains(&format!("authorization: bearer {}", "a".repeat(64)))
                );
                let body: Value =
                    serde_json::from_slice(&bytes[header_end..header_end + size]).unwrap();
                received.lock().unwrap().push((path.clone(), body.clone()));
                if path.ends_with("/configure")
                    && failures
                        .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                            value.checked_sub(1)
                        })
                        .is_ok()
                {
                    write!(stream,"HTTP/1.1 503 Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").unwrap();
                    continue;
                }
                let result = match path.as_str() {
                    "/internal/twofa/automation/configure" => json!({"settings":{"enabled":true}}),
                    "/internal/twofa/automation/poll" => {
                        let ready = if tail_scan {
                            Vec::new()
                        } else {
                            (0..ready_count).map(|index|json!({"accountId":if ready_count==1 {"a".to_owned()} else {format!("a-{index}")},"attemptId":format!("attempt-{index}"),"revision":7})).collect()
                        };
                        json!({"settings":{"enabled":true},"ready":ready})
                    }
                    "/internal/twofa/automation/claim" => {
                        json!({"accountId":body["accountId"],"attemptId":body["attemptId"],"revision":7,"code":"fixture-code","verifier":"v".repeat(64)})
                    }
                    "/internal/twofa/automation/ack" => json!({"acknowledged":true}),
                    "/internal/twofa/automation/start" => json!({"accepted":true}),
                    _ => panic!("unexpected mock Worker path: {path}"),
                };
                let data = serde_json::to_vec(&json!({"code":200,"data":result})).unwrap();
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",data.len()).unwrap();
                stream.write_all(&data).unwrap();
            }
        });
        Self {
            url,
            requests,
            stop,
            thread: Some(thread),
            configure_failures,
        }
    }
}

impl Drop for WorkerFixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let joined = self.thread.take().unwrap().join();
        assert!(
            joined.is_ok() || std::thread::panicking(),
            "mock Worker failed"
        );
    }
}

fn account(id: &str, enabled: bool, state: &str, revision: u64) -> Value {
    json!({"account_id":id,"provider_id":"openai","credential_revision":revision,"name":"original","email":"a@example.com",
        "upstream_user_id":"user-a","upstream_account_id":"workspace-a","plan_type":"plus","authentication_kind":"oauth",
        "enabled":enabled,"credential_state":state,"has_refresh_token":true,"access_token_expires_at_ms":null,"next_refresh_at_ms":null})
}

async fn exercise(
    stale_before: bool,
    stale_after: bool,
    enabled: bool,
) -> (usize, Vec<(String, Value)>) {
    exercise_scenario(stale_before, stale_after, enabled, false).await
}

fn maintenance_frame(id: u64) -> Frame {
    Frame {
        message: Message::Call {
            id,
            method: "plugin.reconcile".to_owned(),
            params: json!({}),
            context: CallContext {
                request: None,
                call_id: id,
                instance_id: "fixture".to_owned(),
                generation: 1,
                incarnation: "fixture".to_owned(),
                stage: Stage::Maintenance,
                timeout_ms: 120000,
                resource_stream: false,
                resource_scope_id: format!("maintenance-{id}"),
                request_id: None,
                attempt_id: None,
                account_id: None,
                credential_revision: None,
            },
        },
        payload: Vec::new(),
    }
}

async fn start_bridge(
    worker_url: &str,
) -> (
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
    tokio::task::JoinHandle<Result<(), gateway_plugin_sdk::client::SessionError>>,
) {
    let manifest = author_manifest().unwrap();
    let (host, transport) = tokio::io::duplex(256 * 1024);
    let (reader, writer) = tokio::io::split(transport);
    let client = Arc::new(WorkerClient::new(worker_url).unwrap());
    let task = tokio::spawn(async move {
        PluginSession::accept(reader, writer, SessionConfig::default())
            .await
            .unwrap()
            .run(plugin(PluginState::new(client, String::new())).unwrap())
            .await
    });
    let (mut reader, mut writer) = tokio::io::split(host);
    write_frame(
        &mut writer,
        &Frame::control(Message::Hello {
            handshake: Handshake {
                protocol_version: PROTOCOL_VERSION,
                artifact_sha256: "a".repeat(64),
                plugin_id: PLUGIN_ID.to_owned(),
                instance_id: "fixture".to_owned(),
                generation: 1,
                incarnation: "fixture".to_owned(),
                configuration: json!({}),
                contributes: manifest.contributes,
            },
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        read_frame(&mut reader).await.unwrap().message,
        Message::Ready { .. }
    ));
    (reader, writer, task)
}

async fn update_scenario(fail_cas: bool) -> (Value, Vec<(String, Value)>) {
    let worker = WorkerFixture::new(true);
    if !fail_cas {
        worker.configure_failures.store(1, Ordering::Relaxed);
    }
    let (mut reader, mut writer, task) = start_bridge(&worker.url).await;
    let mut call = maintenance_frame(1);
    if let Message::Call {
        method,
        context,
        params,
        ..
    } = &mut call.message
    {
        *method = "management.handle".to_owned();
        context.stage = Stage::Management;
        *params = json!({"method":"POST","path":"api/request","query":"","content_type":"application/json","headers":[]});
    }
    call.payload = serde_json::to_vec(&json!({"operation":"updateAutomation","settings":{"enabled":true,"authorizationConcurrency":2,"inactivityTimeoutSeconds":30}})).unwrap();
    write_frame(&mut writer, &call).await.unwrap();
    let mut configuration = json!({"token":"a".repeat(64),"bound":true,"settings":{"enabled":false,"authorizationConcurrency":2,"inactivityTimeoutSeconds":30}});
    let mut version = 9;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .unwrap()
            .unwrap();
        match frame.message {
            Message::Suspend { .. } | Message::CallbackConsumed { .. } => {}
            Message::Resume { id, epoch } => {
                write_frame(&mut writer, &Frame::control(Message::Resumed { id, epoch }))
                    .await
                    .unwrap();
            }
            Message::Result { id: 1, result } => {
                assert_eq!(result["status"], if fail_cas { 409 } else { 503 });
                if fail_cas {
                    break;
                }
                write_frame(&mut writer, &maintenance_frame(3))
                    .await
                    .unwrap();
            }
            Message::Result { id: 3, result } => {
                assert_eq!(result, json!({}));
                break;
            }
            Message::Callback {
                id, method, params, ..
            } => {
                let (result, payload) = match method.as_str() {
                    "host.state.get" => (
                        json!({"record":{"schema_version":1,"version":version,"value":configuration}}),
                        Vec::new(),
                    ),
                    "host.state.put" => {
                        assert_eq!(params["expected_version"], 9);
                        assert_eq!(params["value"]["settings"]["enabled"], true);
                        assert!(worker.requests.lock().unwrap().is_empty());
                        if fail_cas {
                            write_frame(
                                &mut writer,
                                &Frame::control(Message::Error {
                                    id,
                                    error: PluginFault::new(
                                        ErrorCode::Conflict,
                                        "fixture CAS conflict",
                                    ),
                                }),
                            )
                            .await
                            .unwrap();
                            continue;
                        }
                        version = 10;
                        configuration = params["value"].clone();
                        (json!({"version":version}), Vec::new())
                    }
                    "host.auth.list" => (
                        json!({}),
                        serde_json::to_vec(&json!({"accounts":[],"next_cursor":null})).unwrap(),
                    ),
                    _ => panic!("unexpected settings callback {method}"),
                };
                write_frame(
                    &mut writer,
                    &Frame {
                        message: Message::Result { id, result },
                        payload,
                    },
                )
                .await
                .unwrap();
            }
            other => panic!("unexpected settings message: {other:?}"),
        }
    }
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    let requests = worker.requests.lock().unwrap().clone();
    (configuration, requests)
}

async fn exercise_scenario(
    stale_before: bool,
    stale_after: bool,
    enabled: bool,
    tail_scan: bool,
) -> (usize, Vec<(String, Value)>) {
    exercise_batch(stale_before, stale_after, enabled, tail_scan, 1).await
}

async fn exercise_batch(
    stale_before: bool,
    stale_after: bool,
    enabled: bool,
    tail_scan: bool,
    ready_count: usize,
) -> (usize, Vec<(String, Value)>) {
    let worker = WorkerFixture::new_batch(tail_scan, ready_count);
    let manifest = author_manifest().unwrap();
    let (host, transport) = tokio::io::duplex(256 * 1024);
    let (reader, writer) = tokio::io::split(transport);
    let client = Arc::new(WorkerClient::new(&worker.url).unwrap());
    let task = tokio::spawn(async move {
        PluginSession::accept(reader, writer, SessionConfig::default())
            .await
            .unwrap()
            .run(plugin(PluginState::new(client, String::new())).unwrap())
            .await
    });
    let (mut reader, mut writer) = tokio::io::split(host);
    write_frame(
        &mut writer,
        &Frame::control(Message::Hello {
            handshake: Handshake {
                protocol_version: PROTOCOL_VERSION,
                artifact_sha256: "a".repeat(64),
                plugin_id: PLUGIN_ID.to_owned(),
                instance_id: "fixture".to_owned(),
                generation: 1,
                incarnation: "fixture".to_owned(),
                configuration: json!({}),
                contributes: manifest.contributes,
            },
        }),
    )
    .await
    .unwrap();
    assert!(matches!(
        read_frame(&mut reader).await.unwrap().message,
        Message::Ready { .. }
    ));
    write_frame(&mut writer, &maintenance_frame(1))
        .await
        .unwrap();
    let mut saves = 0;
    let mut runtimes = 0;
    let mut stream_reads = std::collections::HashMap::new();
    let mut reconciliations = 0;
    let mut list_cursors = Vec::new();
    let claims = json!({"email":"a@example.com","exp":2000000000,"https://api.openai.com/auth":{"chatgpt_user_id":"user-a","chatgpt_account_id":"workspace-a"}});
    let jwt = format!(
        "e30.{}.fixture",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
    );
    let tokens = serde_json::to_vec(
        &json!({"access_token":jwt,"id_token":jwt,"refresh_token":"new-refresh"}),
    )
    .unwrap();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .unwrap()
            .unwrap();
        match frame.message {
            Message::Suspend { .. } | Message::CallbackConsumed { .. } => {}
            Message::Resume { id, epoch } => {
                write_frame(&mut writer, &Frame::control(Message::Resumed { id, epoch }))
                    .await
                    .unwrap();
            }
            Message::Result { id, result } => {
                assert!(id == 1 || id == 3);
                assert_eq!(result, json!({}));
                reconciliations += 1;
                if tail_scan && reconciliations == 1 {
                    assert_eq!(list_cursors.len(), 20);
                    write_frame(&mut writer, &maintenance_frame(3))
                        .await
                        .unwrap();
                    continue;
                }
                break;
            }
            Message::Callback {
                id, method, params, ..
            } => {
                let mut binary = false;
                let mut payload = Vec::new();
                let result = match method.as_str() {
                    "host.state.get" => {
                        assert_eq!(params["namespace"], "automation");
                        json!({"record":{"schema_version":1,"version":1,"value":{"token":"a".repeat(64),"bound":true,"settings":{"enabled":enabled,"authorizationConcurrency":2,"inactivityTimeoutSeconds":30}}}})
                    }
                    "host.auth.get_runtime" => {
                        assert_eq!(params, json!({}));
                        let input: Value = serde_json::from_slice(&frame.payload).unwrap();
                        let account_id = input["account_id"].as_str().unwrap();
                        assert!(account_id.starts_with('a'));
                        runtimes += 1;
                        binary = true;
                        account(
                            account_id,
                            true,
                            "invalid",
                            if stale_before || stale_after && runtimes > 1 {
                                8
                            } else {
                                7
                            },
                        )
                    }
                    "host.auth.get" => {
                        binary = true;
                        let input: Value = serde_json::from_slice(&frame.payload).unwrap();
                        json!({"account_id":input["account_id"],"provider_id":"openai","credential_revision":7,"facts":{
                            "name":"original","authentication_kind":"oauth","material":{"schema_version":1,"installation_id":"preserve-me","access_token":"old","cookies":[{"preserved":true}]},
                            "email":"a@example.com","upstream_user_id":"user-a","upstream_account_id":"workspace-a","plan_type":"plus",
                            "has_refresh_token":true,"access_token_expires_at_ms":null,"next_refresh_at_ms":null}})
                    }
                    "host.http.account" => {
                        assert!(params["account_id"].as_str().unwrap().starts_with('a'));
                        assert_eq!(params["credential_revision"], 7);
                        assert_eq!(
                            params["request"]["url"],
                            "https://auth.openai.com/oauth/token"
                        );
                        let body: std::collections::HashMap<_, _> =
                            url::form_urlencoded::parse(&frame.payload)
                                .into_owned()
                                .collect();
                        assert_eq!(body["code"], "fixture-code");
                        assert_eq!(body["code_verifier"], "v".repeat(64));
                        json!({"status":200,"http_version":"HTTP/1.1","headers":[],"trailers":[],"stream":format!("token-{}",params["account_id"].as_str().unwrap())})
                    }
                    "host.http.stream_read" => {
                        let count = stream_reads
                            .entry(params["stream"].as_str().unwrap().to_owned())
                            .or_insert(0);
                        *count += 1;
                        if *count == 1 {
                            payload = tokens.clone();
                        }
                        json!({"eof":*count > 1,"trailers":[]})
                    }
                    "host.auth.save" => {
                        assert!(!stale_before && !stale_after);
                        if ready_count > 1 {
                            assert!(runtimes >= ready_count);
                        }
                        saves += 1;
                        binary = true;
                        let value: Value = serde_json::from_slice(&frame.payload).unwrap();
                        assert_eq!(value["action"], "replace");
                        assert!(value["account_id"].as_str().unwrap().starts_with('a'));
                        assert_eq!(value["credential_revision"], 7);
                        assert_eq!(value["facts"]["material"]["installation_id"], "preserve-me");
                        assert_eq!(
                            value["facts"]["material"]["cookies"],
                            json!([{"preserved":true}])
                        );
                        assert_eq!(value["facts"]["upstream_account_id"], "workspace-a");
                        json!({"account_id":value["account_id"],"credential_revision":8})
                    }
                    "host.auth.list" => {
                        binary = true;
                        if tail_scan {
                            let query: Value = serde_json::from_slice(&frame.payload).unwrap();
                            let cursor = query["cursor"].as_str().map(str::to_owned);
                            list_cursors.push(cursor.clone());
                            if list_cursors.len() == 21 {
                                assert_eq!(cursor.as_deref(), Some("acct-2000"));
                            }
                            let start: usize = cursor.map_or(0, |value| {
                                value.strip_prefix("acct-").unwrap().parse().unwrap()
                            });
                            let end = (start + 100).min(2001);
                            let accounts: Vec<_> = (start + 1..=end)
                                .map(|index| {
                                    account(
                                        &format!("acct-{index:04}"),
                                        true,
                                        if index == 2001 { "invalid" } else { "ready" },
                                        7,
                                    )
                                })
                                .collect();
                            json!({"accounts":accounts,"next_cursor":if end < 2001 {Some(format!("acct-{end:04}"))} else {None}})
                        } else {
                            json!({"accounts":[account("disabled",false,"invalid",7),account("ready",true,"ready",7),account("banned",true,"banned",7),account("expired",true,"expired",7)],"next_cursor":null})
                        }
                    }
                    _ => panic!("unexpected native callback: {method}"),
                };
                let result = if binary {
                    payload = serde_json::to_vec(&result).unwrap();
                    json!({})
                } else {
                    result
                };
                write_frame(
                    &mut writer,
                    &Frame {
                        message: Message::Result { id, result },
                        payload,
                    },
                )
                .await
                .unwrap();
            }
            other => panic!("unexpected native message: {other:?}"),
        }
    }
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    let requests = worker.requests.lock().unwrap().clone();
    if tail_scan {
        assert_eq!(list_cursors.len(), 21);
    }
    (saves, requests)
}

#[tokio::test]
async fn native_maintenance_replaces_credentials_without_admin_session_and_preserves_target() {
    let (saves, requests) = exercise(false, false, true).await;
    assert_eq!(saves, 1);
    let starts: Vec<_> = requests
        .iter()
        .filter(|(path, _)| path.ends_with("/start"))
        .collect();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].1["accountId"], "expired");
    assert!(
        requests
            .iter()
            .any(|(path, body)| path.ends_with("/ack") && body["outcome"] == "done")
    );
}

#[tokio::test]
async fn changed_credential_revision_prevents_claim_and_overwrite() {
    let (saves, requests) = exercise(true, false, true).await;
    assert_eq!(saves, 0);
    assert!(!requests.iter().any(|(path, _)| path.ends_with("/claim")));
    assert!(
        requests
            .iter()
            .any(|(path, body)| path.ends_with("/ack") && body["outcome"] == "stale")
    );
}

#[tokio::test]
async fn changed_revision_after_token_exchange_prevents_native_save() {
    let (saves, requests) = exercise(false, true, true).await;
    assert_eq!(saves, 0);
    assert!(requests.iter().any(|(path, _)| path.ends_with("/claim")));
    assert!(
        requests
            .iter()
            .any(|(path, body)| path.ends_with("/ack") && body["outcome"] == "stale")
    );
}

#[tokio::test]
async fn disabled_native_automation_only_synchronizes_disabled_settings() {
    let (saves, requests) = exercise(false, false, false).await;
    assert_eq!(saves, 0);
    assert_eq!(requests.len(), 1);
    assert!(requests[0].0.ends_with("/configure"));
    assert_eq!(requests[0].1["settings"]["enabled"], false);
}

#[tokio::test]
async fn native_scan_resumes_after_two_thousand_accounts_on_next_maintenance() {
    let (saves, requests) = exercise_scenario(false, false, true, true).await;
    assert_eq!(saves, 0);
    let starts: Vec<_> = requests
        .iter()
        .filter(|(path, _)| path.ends_with("/start"))
        .collect();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].1["accountId"], "acct-2001");
}

#[tokio::test]
async fn settings_cas_failure_never_changes_worker_settings() {
    let (configuration, requests) = update_scenario(true).await;
    assert_eq!(configuration["settings"]["enabled"], false);
    assert!(requests.is_empty());
}

#[tokio::test]
async fn saved_desired_settings_converge_after_worker_update_transport_failure() {
    let (configuration, requests) = update_scenario(false).await;
    assert_eq!(configuration["settings"]["enabled"], true);
    let configurations: Vec<_> = requests
        .iter()
        .filter(|(path, _)| path.ends_with("/configure"))
        .collect();
    assert_eq!(configurations.len(), 2);
    assert!(configurations.iter().all(|(_,value)|value["configRevision"]==10 && value["settings"]["enabled"]==true));
}

#[tokio::test]
async fn all_five_ready_grants_finish_within_the_same_native_maintenance_call() {
    let (saves, requests) = exercise_batch(false, false, true, false, 5).await;
    assert_eq!(saves, 5);
    assert_eq!(
        requests
            .iter()
            .filter(|(path, _)| path.ends_with("/claim"))
            .count(),
        5
    );
    assert_eq!(
        requests
            .iter()
            .filter(|(path, value)| path.ends_with("/ack") && value["outcome"] == "done")
            .count(),
        5
    );
}
