use std::{
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use gateway_plugin_sdk::{
    PluginFault,
    call::{
        host::StatePutRequest,
        management::{ManagementRequest, ManagementResponse},
    },
    client::{TypedCall, TypedReply},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::worker_client::{WorkerClient, WorkerResponse};

use super::{
    response::{ApiError, ApiResult, json_reply, raw_json},
    validation::{
        MAXIMUM_BODY_BYTES, bounded_id, decode_json, require_empty_object, require_no_query,
    },
};

#[derive(Clone)]
pub struct PluginState {
    pub(crate) worker: Arc<WorkerClient>,
    pub(crate) worker_image_digest: String,
    pub(crate) automation_scan_cursor: Arc<Mutex<Option<String>>>,
}

#[derive(Clone, Serialize)]
pub(crate) struct MigrationMarker {
    pub(crate) source: String,
    pub(crate) record_count: u32,
    pub(crate) updated_at: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MigrationState {
    migration_version: String,
    legacy_vault_mounted: bool,
    record_count: u32,
    updated_at: String,
}

const MIGRATION_NAMESPACE: &str = "twofa";
const MIGRATION_KEY: &str = "migration";
const MIGRATION_VERSION: &str = "legacy-vault-v1";
const MIGRATION_SOURCE: &str = "legacy-cpr-twofa-vault";

impl PluginState {
    pub fn new(worker: Arc<WorkerClient>, worker_image_digest: String) -> Self {
        Self {
            worker,
            worker_image_digest,
            automation_scan_cursor: Arc::new(Mutex::new(None)),
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation {
    GetCredentials {
        account_id: String,
    },
    ViewCredentials {
        account_id: String,
    },
    GetAccountGroups,
    GetAutomation,
    UpdateAutomation {
        settings: Value,
    },
    DeleteCredentials {
        account_id: String,
    },
    DeleteAccount {
        account_id: String,
    },
    Reauthorize {
        account_id: String,
        submission_id: String,
        text: Option<String>,
        authorization_concurrency: Option<u8>,
        inactivity_timeout_seconds: Option<u16>,
    },
    StartTask {
        text: String,
        submission_id: String,
        settings: Value,
        outbound_proxy_id: Option<String>,
        authorization_concurrency: Option<u8>,
        inactivity_timeout_seconds: Option<u16>,
    },
    GetTask {
        task_id: String,
    },
    CancelTask {
        task_id: String,
    },
    RetryTask {
        task_id: String,
    },
    DeleteTask {
        task_id: String,
    },
    GetScreen {
        task_id: String,
        item_id: String,
    },
    SendInput {
        task_id: String,
        item_id: String,
        data: Value,
    },
}

pub(crate) async fn handle(
    state: PluginState,
    call: TypedCall<ManagementRequest>,
) -> Result<TypedReply<ManagementResponse>, PluginFault> {
    route(state, call).await.or_else(ApiError::into_reply)
}

async fn route(state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    if call.payload.len() > MAXIMUM_BODY_BYTES {
        return Err(ApiError::invalid("请求正文超过 140 KB 限制"));
    }
    require_no_query(&call.request)?;
    match (call.request.method.as_str(), call.request.path.as_str()) {
        ("GET", "api/status") => status(state).await,
        ("GET", "api/accounts") => accounts(state, call).await,
        ("GET", "api/migration") => migration(state, call).await,
        ("POST", "api/migration/import") => import_migration(state, call).await,
        ("POST", "api/request") => request(state, call).await,
        _ => Err(ApiError::new(404, "not_found", "未找到插件管理接口")),
    }
}

async fn accounts(state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    let request = ManagementRequest {
        method: "GET".to_owned(),
        path: "api/accounts".to_owned(),
        query: String::new(),
        content_type: None,
        headers: call.request.headers,
    };
    let response = state
        .worker
        .forward(&request, &[])
        .await
        .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
    forward_response(response)
}

async fn status(state: PluginState) -> ApiResult {
    let health = state
        .worker
        .health()
        .await
        .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
    json_reply(&json!({
        "ready": health.get("ready").and_then(Value::as_bool).unwrap_or(false),
        "workerImageDigest": state.worker_image_digest,
        "legacyVaultMounted": true,
    }))
}

async fn migration(_state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    let result =
        crate::host_calls::get_state(&call.host, MIGRATION_NAMESPACE, MIGRATION_KEY).await?;
    let marker = match result.record {
        Some(record) => {
            if record.schema_version != 1 {
                return Err(ApiError::new(500, "invalid_state", "迁移状态版本不受支持"));
            }
            let value = serde_json::from_value::<MigrationState>(record.value)
                .map_err(|_| ApiError::new(500, "invalid_state", "迁移状态无效"))?;
            Some(MigrationMarker {
                source: MIGRATION_SOURCE.to_owned(),
                record_count: value.record_count,
                updated_at: value.updated_at,
            })
        }
        None => None,
    };
    json_reply(&json!({
        "legacyVaultMounted": true,
        "imported": marker.is_some(),
        "marker": marker,
    }))
}

async fn import_migration(state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    let value: Value = decode_json(&call)?;
    require_empty_object(&value)?;
    state
        .worker
        .health()
        .await
        .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
    let existing =
        crate::host_calls::get_state(&call.host, MIGRATION_NAMESPACE, MIGRATION_KEY).await?;
    let result = match existing.record {
        Some(record) => serde_json::from_value::<MigrationState>(record.value)
            .map_err(|_| ApiError::new(500, "invalid_state", "迁移状态无效"))?,
        None => {
            let value = MigrationState {
                migration_version: MIGRATION_VERSION.to_owned(),
                legacy_vault_mounted: true,
                record_count: 0,
                updated_at: now(),
            };
            crate::host_calls::put_state(
                &call.host,
                &StatePutRequest {
                    namespace: MIGRATION_NAMESPACE.to_owned(),
                    key: MIGRATION_KEY.to_owned(),
                    value: serde_json::to_value(&value)?,
                    expected_version: None,
                },
            )
            .await?;
            value
        }
    };
    let marker = MigrationMarker {
        source: MIGRATION_SOURCE.to_owned(),
        record_count: result.record_count,
        updated_at: result.updated_at,
    };
    json_reply(&json!({ "imported": true, "marker": marker }))
}

async fn request(state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    let operation: Operation = decode_json(&call)?;
    match operation {
        Operation::GetAutomation => return crate::automation::get(state, call).await,
        Operation::UpdateAutomation { settings } => {
            return crate::automation::update(state, call, settings).await;
        }
        _ => {}
    }
    let (method, path, body) = operation_request(operation)?;
    let synthetic = ManagementRequest {
        method: method.to_owned(),
        path,
        query: String::new(),
        content_type: (!body.is_empty()).then(|| "application/json".to_owned()),
        headers: call.request.headers,
    };
    let response = state
        .worker
        .forward(&synthetic, &body)
        .await
        .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
    forward_response(response)
}

fn operation_request(operation: Operation) -> Result<(&'static str, String, Vec<u8>), ApiError> {
    let request = match operation {
        Operation::GetAutomation | Operation::UpdateAutomation { .. } => {
            return Err(ApiError::invalid("后台调度操作需要宿主上下文"));
        }
        Operation::GetAccountGroups => ("GET", "api/groups".to_owned(), Vec::new()),
        Operation::ViewCredentials { account_id } => (
            "GET",
            format!("api/accounts/{account_id}/credentials/view"),
            Vec::new(),
        ),
        Operation::GetCredentials { account_id } => (
            "GET",
            format!("api/accounts/{account_id}/credentials"),
            Vec::new(),
        ),
        Operation::DeleteCredentials { account_id } => (
            "DELETE",
            format!("api/accounts/{account_id}/credentials"),
            Vec::new(),
        ),
        Operation::DeleteAccount { account_id } => (
            "DELETE",
            format!("api/accounts/{account_id}/delete"),
            Vec::new(),
        ),
        Operation::Reauthorize {
            account_id,
            submission_id,
            text,
            authorization_concurrency,
            inactivity_timeout_seconds,
        } => {
            let mut body = serde_json::Map::new();
            body.insert("submissionId".to_owned(), Value::String(submission_id));
            if let Some(text) = text {
                body.insert("text".to_owned(), Value::String(text));
            }
            add_task_options(
                &mut body,
                authorization_concurrency,
                inactivity_timeout_seconds,
            )?;
            (
                "POST",
                format!("api/accounts/{account_id}/reauthorize"),
                serde_json::to_vec(&body)
                    .map_err(|_| ApiError::new(500, "encoding", "请求编码失败"))?,
            )
        }
        Operation::StartTask {
            text,
            submission_id,
            settings,
            outbound_proxy_id,
            authorization_concurrency,
            inactivity_timeout_seconds,
        } => {
            let mut body = serde_json::Map::from_iter([
                ("text".to_owned(), Value::String(text)),
                ("submissionId".to_owned(), Value::String(submission_id)),
                ("settings".to_owned(), settings),
                (
                    "outboundProxyId".to_owned(),
                    outbound_proxy_id.map_or(Value::Null, Value::String),
                ),
            ]);
            add_task_options(
                &mut body,
                authorization_concurrency,
                inactivity_timeout_seconds,
            )?;
            (
                "POST",
                "api/tasks".to_owned(),
                serde_json::to_vec(&body)
                    .map_err(|_| ApiError::new(500, "encoding", "请求编码失败"))?,
            )
        }
        Operation::GetTask { task_id } => ("GET", format!("api/tasks/{task_id}"), Vec::new()),
        Operation::CancelTask { task_id } => {
            ("POST", format!("api/tasks/{task_id}/cancel"), Vec::new())
        }
        Operation::RetryTask { task_id } => {
            ("POST", format!("api/tasks/{task_id}/retry"), Vec::new())
        }
        Operation::DeleteTask { task_id } => ("DELETE", format!("api/tasks/{task_id}"), Vec::new()),
        Operation::GetScreen { task_id, item_id } => (
            "GET",
            format!("api/tasks/{task_id}/items/{item_id}/screen"),
            Vec::new(),
        ),
        Operation::SendInput {
            task_id,
            item_id,
            data,
        } => (
            "POST",
            format!("api/tasks/{task_id}/items/{item_id}/input"),
            serde_json::to_vec(&data)
                .map_err(|_| ApiError::new(500, "encoding", "请求编码失败"))?,
        ),
    };
    validate_operation_request(&request.1, &request.2)?;
    Ok(request)
}

fn add_task_options(
    body: &mut serde_json::Map<String, Value>,
    concurrency: Option<u8>,
    timeout: Option<u16>,
) -> Result<(), ApiError> {
    if concurrency.is_some_and(|value| !(1..=5).contains(&value))
        || timeout.is_some_and(|value| !(5..=600).contains(&value))
    {
        return Err(ApiError::invalid(
            "授权并发须为 1 至 5，无操作超时须为 5 至 600 秒",
        ));
    }
    if let Some(value) = concurrency {
        body.insert("authorizationConcurrency".to_owned(), json!(value));
    }
    if let Some(value) = timeout {
        body.insert("inactivityTimeoutSeconds".to_owned(), json!(value));
    }
    Ok(())
}

fn validate_operation_request(path: &str, body: &[u8]) -> Result<(), ApiError> {
    for segment in path.split('/') {
        if matches!(
            segment,
            "api"
                | "accounts"
                | "tasks"
                | "items"
                | "credentials"
                | "view"
                | "groups"
                | "delete"
                | "reauthorize"
                | "cancel"
                | "retry"
                | "screen"
                | "input"
        ) {
            continue;
        }
        if !bounded_id(segment) {
            return Err(ApiError::invalid("账号或任务标识无效"));
        }
    }
    if body.len() > MAXIMUM_BODY_BYTES {
        return Err(ApiError::invalid("请求正文超过 140 KB 限制"));
    }
    Ok(())
}

fn forward_response(response: WorkerResponse) -> ApiResult {
    if !response
        .content_type
        .to_ascii_lowercase()
        .starts_with("application/json")
    {
        return Err(ApiError::new(
            502,
            "worker_response",
            "Worker 返回了不支持的内容类型",
        ));
    }
    raw_json(response.status, response.body)
        .map_err(|_| ApiError::new(500, "encoding", "管理接口响应编码失败"))
}

fn now() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_owned())
}

#[cfg(test)]
mod tests {
    use super::{Operation, operation_request};
    use serde_json::{Value, json};

    #[test]
    fn decodes_start_task_payload_with_camel_case_fields() {
        let payload = json!({
            "operation": "startTask",
            "text": "test@example.invalid----invalid-password----JBSWY3DPEHPK3PXP",
            "submissionId": "58bc8ea3-1c36-4a70-aff4-f7ba6402403e",
            "settings": {
                "enabled": true,
                "concurrencyLimit": null,
                "weight": 1,
                "groupIds": []
            }
        });

        let operation: Operation = match serde_json::from_value(payload) {
            Ok(operation) => operation,
            Err(error) => panic!("startTask payload: {error}"),
        };
        let result = operation_request(operation);
        assert!(result.is_ok(), "worker request should be accepted");
        let (method, path, body) = result.unwrap_or_else(|_| unreachable!());

        assert_eq!(method, "POST");
        assert_eq!(path, "api/tasks");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body)
                .unwrap_or_else(|error| { panic!("worker body: {error}") }),
            json!({
                "text": "test@example.invalid----invalid-password----JBSWY3DPEHPK3PXP",
                "submissionId": "58bc8ea3-1c36-4a70-aff4-f7ba6402403e",
                "settings": {
                    "enabled": true,
                    "concurrencyLimit": null,
                    "weight": 1,
                    "groupIds": []
                },
                "outboundProxyId": null
            })
        );
    }

    #[test]
    fn maps_delete_account_to_the_worker_account_delete_route() {
        let operation: Operation = serde_json::from_value(json!({
            "operation": "deleteAccount",
            "accountId": "acct_fixture"
        }))
        .unwrap_or_else(|error| panic!("deleteAccount payload: {error}"));
        let result = operation_request(operation);
        assert!(result.is_ok(), "worker request should be accepted");
        let (method, path, body) = result.unwrap_or_else(|_| unreachable!());
        assert_eq!(method, "DELETE");
        assert_eq!(path, "api/accounts/acct_fixture/delete");
        assert!(body.is_empty());
    }

    #[test]
    fn task_options_are_separate_from_import_settings_and_bounded() {
        for (concurrency, timeout, expected) in [
            (3, 45, true),
            (0, 30, false),
            (6, 30, false),
            (2, 4, false),
            (2, 601, false),
        ] {
            let operation: Operation = serde_json::from_value(json!({
                "operation": "startTask", "text": "fixture", "submissionId": "fixture",
                "settings": {"groupIds": ["group-fixture"], "concurrencyLimit": null},
                "authorizationConcurrency": concurrency, "inactivityTimeoutSeconds": timeout,
            }))
            .unwrap_or_else(|error| panic!("task fixture: {error}"));
            let result = operation_request(operation);
            assert_eq!(result.is_ok(), expected);
            if let Ok((_, _, bytes)) = result {
                let body: Value = serde_json::from_slice(&bytes).unwrap_or_default();
                assert_eq!(body["authorizationConcurrency"], concurrency);
                assert_eq!(body["inactivityTimeoutSeconds"], timeout);
                assert_eq!(body["settings"]["groupIds"], json!(["group-fixture"]));
                assert_eq!(body["settings"]["concurrencyLimit"], Value::Null);
            }
        }
    }

    #[test]
    fn explicit_credentials_view_and_group_operations_map_to_narrow_worker_routes() {
        for (operation, path) in [
            (
                json!({"operation":"viewCredentials", "accountId":"acct_fixture"}),
                "api/accounts/acct_fixture/credentials/view",
            ),
            (json!({"operation":"getAccountGroups"}), "api/groups"),
        ] {
            let operation = serde_json::from_value(operation)
                .unwrap_or_else(|error| panic!("operation: {error}"));
            let (method, actual_path, body) =
                operation_request(operation).unwrap_or_else(|_| panic!("valid operation"));
            assert_eq!(method, "GET");
            assert_eq!(actual_path, path);
            assert!(body.is_empty());
        }
    }
}
