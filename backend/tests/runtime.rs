//! 验证插件通过当前宿主协议注册管理页面并交付管理响应

use std::{sync::Arc, time::Duration};

use codex_proxy_twofa_plugin::{PLUGIN_ID, PluginState, WorkerClient, author_manifest, plugin};
use gateway_plugin_sdk::{
    CallContext, Frame, Handshake, Message, PROTOCOL_VERSION, Stage,
    call::management::ManagementRegistration,
    client::{PluginSession, SessionConfig, read_frame, write_frame},
};
use serde_json::json;

#[tokio::test]
async fn current_host_registers_management_and_receives_json_response() {
    let manifest = author_manifest().expect("author manifest");
    let (host, transport) = tokio::io::duplex(128 * 1024);
    let (reader, writer) = tokio::io::split(transport);
    let task = tokio::spawn(async move {
        let worker = Arc::new(WorkerClient::new("http://127.0.0.1:1").expect("worker URL"));
        let handler = plugin(PluginState::new(worker, String::new())).expect("plugin");
        PluginSession::accept(reader, writer, SessionConfig::default())
            .await
            .expect("host handshake")
            .run(handler)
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
                incarnation: "fixture-incarnation".to_owned(),
                configuration: json!({}),
                contributes: manifest.contributes,
            },
        }),
    )
    .await
    .expect("send hello");
    let ready = read_frame(&mut reader).await.expect("ready");
    assert!(matches!(
        ready.message,
        Message::Ready {
            protocol_version: 7,
            ..
        }
    ));

    for (id, method, stage, params, body) in [
        (
            1,
            "management.register",
            Stage::Registration,
            json!({}),
            Vec::new(),
        ),
        (
            3,
            "management.handle",
            Stage::Management,
            json!({"method":"POST", "path":"api/request", "query":"", "content_type":"application/json", "headers":[]}),
            b"{\"operation\":\"unknownFixture\"}".to_vec(),
        ),
    ] {
        write_frame(
            &mut writer,
            &Frame {
                message: Message::Call {
                    id,
                    method: method.to_owned(),
                    context: CallContext {
                        request: None,
                        call_id: id,
                        instance_id: "fixture".to_owned(),
                        generation: 1,
                        incarnation: "fixture-incarnation".to_owned(),
                        stage,
                        timeout_ms: 5_000,
                        resource_stream: false,
                        resource_scope_id: format!("scope-{id}"),
                        request_id: None,
                        attempt_id: None,
                        account_id: None,
                        credential_revision: None,
                    },
                    params,
                },
                payload: body,
            },
        )
        .await
        .expect("send management call");
        let reply = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .expect("response timeout")
            .expect("management response");
        let Message::Result {
            id: response_id,
            result,
        } = reply.message
        else {
            panic!("management call did not return a result");
        };
        assert_eq!(response_id, id);
        if id == 1 {
            let registration: ManagementRegistration =
                serde_json::from_slice(&reply.payload).expect("registration payload");
            assert_eq!(registration.pages[0].id, "twofa");
            assert!(
                registration
                    .routes
                    .iter()
                    .any(|route| route.path == "api/accounts")
            );
        } else {
            assert_eq!(result["status"], 400);
            let response: serde_json::Value =
                serde_json::from_slice(&reply.payload).expect("JSON error body");
            assert_eq!(response["error"]["code"], "invalid_request");
        }
    }
    task.abort();
    assert!(task.await.expect_err("session stopped").is_cancelled());
}
