use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::{
        host::{
            AccountHttpRequest, AuthCredential, AuthGetRequest, AuthListRequest, AuthListResult,
            AuthRuntimeAccount, AuthSaveRequest, AuthSaveResult, CredentialFacts, HttpRequest,
            StatePutRequest,
        },
        management::ManagementRequest,
    },
    client::{Empty, HostClient, SessionError, TypedCall, TypedReply},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::{
    PluginState,
    management::response::{ApiError, ApiResult, json_reply},
};

const NAMESPACE: &str = "automation";
const KEY: &str = "configuration";
const TOKEN_ENDPOINT: &str = "https://auth.openai.com/oauth/token";
const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const REDIRECT_URI: &str = "http://127.0.0.1:1455/auth/callback";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationState {
    token: String,
    settings: AutomationSettings,
    #[serde(default)]
    bound: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationSettings {
    enabled: bool,
    authorization_concurrency: u8,
    inactivity_timeout_seconds: u16,
}

impl Default for AutomationSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            authorization_concurrency: 2,
            inactivity_timeout_seconds: 30,
        }
    }
}

impl AutomationSettings {
    fn validate(&self) -> Result<(), PluginFault> {
        if !(1..=5).contains(&self.authorization_concurrency)
            || !(5..=600).contains(&self.inactivity_timeout_seconds)
        {
            return Err(fault("自动授权并行数或超时设置无效"));
        }
        Ok(())
    }
}

async fn read_state(host: &HostClient) -> Result<Option<(AutomationState, u64)>, PluginFault> {
    let result = crate::host_calls::get_state(host, NAMESPACE, KEY).await?;
    result
        .record
        .map(|record| {
            if record.schema_version != 1 {
                return Err(fault("自动授权状态版本无效"));
            }
            let state: AutomationState =
                serde_json::from_value(record.value).map_err(|_| fault("自动授权状态无效"))?;
            state.settings.validate()?;
            if state.token.len() != 64 || !state.token.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return Err(fault("自动授权绑定状态无效"));
            }
            Ok((state, record.version))
        })
        .transpose()
}

async fn write_state(
    host: &HostClient,
    state: &AutomationState,
    expected_version: Option<u64>,
) -> Result<u64, PluginFault> {
    let result = crate::host_calls::put_state(
        host,
        &StatePutRequest {
            namespace: NAMESPACE.to_owned(),
            key: KEY.to_owned(),
            value: serde_json::to_value(state).map_err(|_| fault("自动授权状态编码失败"))?,
            expected_version,
        },
    )
    .await?;
    Ok(result.version)
}

pub(crate) async fn get(state: PluginState, call: TypedCall<ManagementRequest>) -> ApiResult {
    let Some((configuration, _)) = read_state(&call.host).await? else {
        return json_reply(
            &json!({"settings":AutomationSettings::default(),"running":0,"items":[]}),
        );
    };
    if !configuration.bound {
        return json_reply(
            &json!({"settings":configuration.settings,"running":0,"items":[],"lastError":"后台授权服务尚未完成绑定，请重新保存设置"}),
        );
    }
    let mut request = call.request;
    request.method = "GET".to_owned();
    request.path = "api/automation".to_owned();
    request.content_type = None;
    let response = state
        .worker
        .forward(&request, &[])
        .await
        .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
    if response.status != 200 {
        return crate::management::response::raw_json(response.status, response.body)
            .map_err(ApiError::from);
    }
    let mut status: Value = serde_json::from_slice(&response.body)?;
    let desired = serde_json::to_value(&configuration.settings)?;
    if status.get("settings") != Some(&desired) {
        status["lastError"] = Value::String("后台授权设置正在同步".to_owned());
    }
    status["settings"] = desired;
    json_reply(&status)
}

pub(crate) async fn update(
    state: PluginState,
    call: TypedCall<ManagementRequest>,
    settings: Value,
) -> ApiResult {
    let settings: AutomationSettings =
        serde_json::from_value(settings).map_err(|_| ApiError::invalid("自动授权设置无效"))?;
    settings
        .validate()
        .map_err(|_| ApiError::invalid("自动授权并行数须为 1-5，超时须为 5-600 秒"))?;
    let (mut current, mut version) = match read_state(&call.host).await? {
        Some((current, version)) => (current, version),
        None => {
            let mut random = [0_u8; 32];
            getrandom::fill(&mut random).map_err(|_| fault("自动授权安全绑定初始化失败"))?;
            let token = random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let current = AutomationState {
                token,
                settings: AutomationSettings::default(),
                bound: false,
            };
            let version = write_state(&call.host, &current, None).await?;
            (current, version)
        }
    };
    // 首次绑定只建立停用的可信通道；账号任务必须等待宿主设置 CAS 成功。
    if !current.bound {
        let response = state
            .worker
            .bind_automation(
                &call.request,
                &json!({"token":current.token,"settings":AutomationSettings::default()}),
            )
            .await
            .map_err(|error| ApiError::from_worker(503, error.to_string()))?;
        if response.get("token").and_then(Value::as_str) != Some(current.token.as_str()) {
            return Err(ApiError::new(
                502,
                "automation_binding",
                "自动授权服务绑定校验失败",
            ));
        }
        current.bound = true;
        version = write_state(&call.host, &current, Some(version)).await?;
    }
    current.settings = settings;
    let revision = write_state(&call.host, &current, Some(version)).await?;
    // Worker 同步失败时保留已保存的期望值，原生维护使用同一版本继续收敛。
    let status = state
        .worker
        .automation(
            "configure",
            &current.token,
            &json!({"settings":current.settings,"configRevision":revision}),
        )
        .await
        .map_err(|_| {
            ApiError::new(
                503,
                "automation_sync",
                "自动授权设置已保存，正在等待后台服务同步",
            )
        })?;
    json_reply(&status)
}

pub(crate) async fn reconcile(
    state: PluginState,
    call: TypedCall<Empty>,
) -> Result<TypedReply<Empty>, PluginFault> {
    let Some((configuration, revision)) = read_state(&call.host).await? else {
        return Ok(TypedReply::new(Empty {}));
    };
    if !configuration.bound {
        return Ok(TypedReply::new(Empty {}));
    }
    state
        .worker
        .automation(
            "configure",
            &configuration.token,
            &json!({"settings":configuration.settings,"configRevision":revision}),
        )
        .await
        .map_err(|_| fault("自动授权设置尚未同步"))?;
    if !configuration.settings.enabled {
        return Ok(TypedReply::new(Empty {}));
    }
    let poll = state
        .worker
        .automation("poll", &configuration.token, &json!({}))
        .await
        .map_err(|_| fault("自动授权服务暂时不可用"))?;
    if poll.pointer("/settings/enabled").and_then(Value::as_bool) != Some(true) {
        return Ok(TypedReply::new(Empty {}));
    }
    // 同批已完成的浏览器授权并行交换，避免其他回调排队过期。
    let mut finishes = tokio::task::JoinSet::new();
    if let Some(ready) = poll.get("ready").and_then(Value::as_array) {
        for grant in ready.iter().take(5) {
            let state = state.clone();
            let host = call.host.clone();
            let token = configuration.token.clone();
            let grant = grant.clone();
            finishes.spawn(async move { finish_ready(&state, &host, &token, &grant).await });
        }
    }
    let mut first_error = None;
    while let Some(result) = finishes.join_next().await {
        let result = result
            .map_err(|_| fault("后台授权任务中断"))
            .and_then(|result| result);
        if let Err(error) = result {
            first_error.get_or_insert(error);
        }
    }
    let mut cursor = state
        .automation_scan_cursor
        .lock()
        .map_err(|_| fault("后台账号扫描状态不可用"))?
        .clone();
    for _ in 0..20 {
        if call.cancellation.is_cancelled()
            || call
                .host
                .remaining_budget()
                .is_some_and(|remaining| remaining.as_secs() < 10)
        {
            break;
        }
        let page: AuthListResult = account_callback(
            &call.host,
            "host.auth.list",
            &AuthListRequest {
                provider_id: Some("openai".to_owned()),
                cursor,
                limit: 100,
            },
        )
        .await?;
        let mut complete = true;
        for account in &page.accounts {
            if call.cancellation.is_cancelled()
                || call
                    .host
                    .remaining_budget()
                    .is_some_and(|remaining| remaining.as_secs() < 10)
            {
                complete = false;
                break;
            }
            if eligible(account)
                && let Some(email) = account.email.as_deref()
            {
                state.worker.automation("start",&configuration.token,
                    &json!({"accountId":account.account_id,"revision":account.credential_revision,"email":email})).await
                    .map_err(|_|fault("自动授权任务启动失败"))?;
            }
            *state
                .automation_scan_cursor
                .lock()
                .map_err(|_| fault("后台账号扫描状态不可用"))? = Some(account.account_id.clone());
        }
        if !complete {
            break;
        }
        cursor = page.next_cursor;
        *state
            .automation_scan_cursor
            .lock()
            .map_err(|_| fault("后台账号扫描状态不可用"))? = cursor.clone();
        if cursor.is_none() {
            break;
        }
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    Ok(TypedReply::new(Empty {}))
}

fn eligible(account: &AuthRuntimeAccount) -> bool {
    account.enabled
        && account.provider_id == "openai"
        && account.authentication_kind == "oauth"
        && matches!(account.credential_state.as_str(), "invalid" | "expired")
}

async fn finish_ready(
    state: &PluginState,
    host: &HostClient,
    token: &str,
    ready: &Value,
) -> Result<(), PluginFault> {
    let account_id = ready
        .get("accountId")
        .and_then(Value::as_str)
        .ok_or_else(|| fault("自动授权任务无效"))?;
    let attempt_id = ready
        .get("attemptId")
        .and_then(Value::as_str)
        .ok_or_else(|| fault("自动授权任务无效"))?;
    let revision = ready
        .get("revision")
        .and_then(Value::as_u64)
        .ok_or_else(|| fault("自动授权版本无效"))?;
    let target: AuthRuntimeAccount = match account_callback(
        host,
        "host.auth.get_runtime",
        &AuthGetRequest {
            account_id: account_id.to_owned(),
        },
    )
    .await
    {
        Ok(target) => target,
        Err(error) if error.code == ErrorCode::Rejected => {
            return ack(state, token, account_id, attempt_id, "stale").await;
        }
        Err(error) => return Err(error),
    };
    if !eligible(&target) || target.credential_revision != revision {
        return ack(state, token, account_id, attempt_id, "stale").await;
    }
    let original: AuthCredential = match account_callback(
        host,
        "host.auth.get",
        &AuthGetRequest {
            account_id: account_id.to_owned(),
        },
    )
    .await
    {
        Ok(original) => original,
        Err(error) if error.code == ErrorCode::Rejected => {
            return ack(state, token, account_id, attempt_id, "stale").await;
        }
        Err(error) => return Err(error),
    };
    if original.credential_revision != revision
        || original.provider_id != "openai"
        || original.facts.authentication_kind != "oauth"
    {
        return ack(state, token, account_id, attempt_id, "stale").await;
    }
    let grant = state
        .worker
        .automation(
            "claim",
            token,
            &json!({"accountId":account_id,"attemptId":attempt_id}),
        )
        .await
        .map_err(|_| fault("自动授权结果已领取或已过期"))?;
    if grant.get("revision").and_then(Value::as_u64) != Some(revision) {
        return ack(state, token, account_id, attempt_id, "stale").await;
    }
    let result = exchange_and_save(host, original, &grant).await;
    let outcome = match result {
        Ok(()) => "done",
        Err(ref error) if error.code == ErrorCode::Conflict => "stale",
        Err(_) => "manual",
    };
    // A consumed grant is never replayed, including transport or save uncertainty.
    ack(state, token, account_id, attempt_id, outcome).await
}

async fn exchange_and_save(
    host: &HostClient,
    original: AuthCredential,
    grant: &Value,
) -> Result<(), PluginFault> {
    let code = grant
        .get("code")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 8192)
        .ok_or_else(|| fault("自动授权代码无效"))?;
    let verifier = grant
        .get("verifier")
        .and_then(Value::as_str)
        .filter(|value| (43..=128).contains(&value.len()))
        .ok_or_else(|| fault("自动授权验证器无效"))?;
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "authorization_code")
        .append_pair("client_id", CLIENT_ID)
        .append_pair("code", code)
        .append_pair("code_verifier", verifier)
        .append_pair("redirect_uri", REDIRECT_URI)
        .finish()
        .into_bytes();
    let mut response = host
        .account_http(
            AccountHttpRequest {
                account_id: original.account_id.clone(),
                credential_revision: original.credential_revision,
                request: HttpRequest {
                    method: "POST".to_owned(),
                    url: TOKEN_ENDPOINT.to_owned(),
                    headers: vec![(
                        "Content-Type".to_owned(),
                        b"application/x-www-form-urlencoded".to_vec(),
                    )],
                },
            },
            body,
        )
        .await?;
    if response.status != 200 {
        let _ = response.body.close().await;
        return Err(fault("OpenAI 自动授权令牌交换未完成"));
    }
    let body = response.body.collect(1024 * 1024).await?;
    let response: Value =
        serde_json::from_slice(&body).map_err(|_| fault("OpenAI 自动授权令牌响应无效"))?;
    let facts = merge_tokens(original.facts, &response, now_ms())?;
    let current: AuthRuntimeAccount = account_callback(
        host,
        "host.auth.get_runtime",
        &AuthGetRequest {
            account_id: original.account_id.clone(),
        },
    )
    .await?;
    if !eligible(&current) || current.credential_revision != original.credential_revision {
        return Err(PluginFault::new(ErrorCode::Conflict, "账号凭据已经更新"));
    }
    let saved: AuthSaveResult = account_callback(
        host,
        "host.auth.save",
        &AuthSaveRequest::Replace {
            account_id: original.account_id.clone(),
            credential_revision: original.credential_revision,
            facts,
        },
    )
    .await?;
    if saved.account_id != original.account_id
        || saved.credential_revision <= original.credential_revision
    {
        return Err(fault("宿主未确认自动授权保存"));
    }
    Ok(())
}

fn merge_tokens(
    mut original: CredentialFacts,
    response: &Value,
    now: i64,
) -> Result<CredentialFacts, PluginFault> {
    let access = token_string(response, "access_token")?;
    let refresh = token_string(response, "refresh_token")?;
    let access_claims = jwt_claims(access)?;
    let id_claims = response
        .get("id_token")
        .and_then(Value::as_str)
        .map(jwt_claims)
        .transpose()?;
    let claim = |pointer: &str| {
        id_claims
            .as_ref()
            .and_then(|value| value.pointer(pointer))
            .or_else(|| access_claims.pointer(pointer))
            .and_then(Value::as_str)
    };
    let email = claim("/email").or_else(|| claim("/https:~1~1api.openai.com~1profile/email"));
    if original
        .email
        .as_deref()
        .zip(email)
        .is_none_or(|(expected, actual)| !expected.eq_ignore_ascii_case(actual))
    {
        return Err(fault("自动授权邮箱与原账号不一致"));
    }
    let user = claim("/https:~1~1api.openai.com~1auth/chatgpt_user_id")
        .or_else(|| claim("/https:~1~1api.openai.com~1auth/user_id"));
    let account = claim("/https:~1~1api.openai.com~1auth/chatgpt_account_id");
    if original
        .upstream_user_id
        .as_deref()
        .is_some_and(|expected| user != Some(expected))
        || original
            .upstream_account_id
            .as_deref()
            .is_some_and(|expected| account != Some(expected))
        || user.is_none()
        || account.is_none()
    {
        return Err(fault("自动授权身份与原账号不一致"));
    }
    original
        .material
        .insert("access_token".to_owned(), Value::String(access.to_owned()));
    original.material.insert(
        "refresh_token".to_owned(),
        Value::String(refresh.to_owned()),
    );
    if let Some(id) = response.get("id_token").and_then(Value::as_str) {
        original
            .material
            .insert("id_token".to_owned(), Value::String(id.to_owned()));
    } else {
        original.material.remove("id_token");
    }
    original.material.insert(
        "oauth_client_id".to_owned(),
        Value::String(CLIENT_ID.to_owned()),
    );
    if let Some(scope) = response.get("scope").and_then(Value::as_str) {
        original
            .material
            .insert("oauth_scope".to_owned(), Value::String(scope.to_owned()));
    }
    original.has_refresh_token = true;
    original.access_token_expires_at_ms = access_claims
        .get("exp")
        .and_then(Value::as_i64)
        .and_then(|exp| exp.checked_mul(1000))
        .or_else(|| {
            response
                .get("expires_in")
                .and_then(Value::as_i64)
                .filter(|seconds| *seconds > 0)
                .and_then(|seconds| seconds.checked_mul(1000))
                .and_then(|duration| now.checked_add(duration))
        });
    original.next_refresh_at_ms = original
        .access_token_expires_at_ms
        .map(|expiry| expiry.saturating_sub(60000).max(now));
    Ok(original)
}

fn token_string<'a>(response: &'a Value, key: &str) -> Result<&'a str, PluginFault> {
    response
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 256 * 1024
                && !value.chars().any(char::is_whitespace)
        })
        .ok_or_else(|| fault("自动授权令牌响应不完整"))
}

fn jwt_claims(token: &str) -> Result<Value, PluginFault> {
    let payload = token
        .split('.')
        .nth(1)
        .ok_or_else(|| fault("自动授权令牌身份无效"))?;
    let decoded = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| fault("自动授权令牌身份无效"))?;
    serde_json::from_slice(&decoded).map_err(|_| fault("自动授权令牌身份无效"))
}

async fn account_callback<I: Serialize, O: DeserializeOwned>(
    host: &HostClient,
    method: &str,
    input: &I,
) -> Result<O, PluginFault> {
    let reply = host
        .call(
            method,
            json!({}),
            serde_json::to_vec(input).map_err(|_| fault("宿主账号请求编码失败"))?,
        )
        .await
        .map_err(SessionError::into_plugin_fault)?;
    if reply.result != json!({}) {
        return Err(fault("宿主账号响应无效"));
    }
    serde_json::from_slice(&reply.payload).map_err(|_| fault("宿主账号响应无效"))
}

async fn ack(
    state: &PluginState,
    token: &str,
    account_id: &str,
    attempt_id: &str,
    outcome: &str,
) -> Result<(), PluginFault> {
    state
        .worker
        .automation(
            "ack",
            token,
            &json!({"accountId":account_id,"attemptId":attempt_id,"outcome":outcome}),
        )
        .await
        .map(|_| ())
        .map_err(|_| fault("自动授权状态确认失败"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|value| i64::try_from(value.as_millis()).ok())
        .unwrap_or(0)
}

fn fault(message: &'static str) -> PluginFault {
    PluginFault::new(ErrorCode::Fault, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> AuthRuntimeAccount {
        serde_json::from_value(json!({"account_id":"a", "provider_id":"openai", "credential_revision":7,
            "name":"original", "email":"a@example.com", "upstream_user_id":"user-a", "upstream_account_id":"workspace-a",
            "plan_type":"plus", "authentication_kind":"oauth", "enabled":true, "credential_state":"invalid",
            "has_refresh_token":true, "access_token_expires_at_ms":null, "next_refresh_at_ms":null})).unwrap()
    }

    fn jwt(claims: Value) -> String {
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
        format!(
            "e30.{}.fixture",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
        )
    }

    #[test]
    fn eligibility_excludes_disabled_and_ready_accounts() {
        let mut account = runtime();
        assert!(eligible(&account));
        account.enabled = false;
        assert!(!eligible(&account));
        account.enabled = true;
        account.credential_state = "ready".to_owned();
        assert!(!eligible(&account));
        account.credential_state = "banned".to_owned();
        assert!(!eligible(&account));
    }

    #[test]
    fn replacement_preserves_original_material_and_identity() {
        let original = CredentialFacts { name: "original".to_owned(), authentication_kind:"oauth".to_owned(),
            material: json!({"schema_version":1,"installation_id":"installation","access_token":"old","cookies":[{"preserved":true}]}).as_object().unwrap().clone(),
            email:Some("a@example.com".to_owned()),upstream_user_id:Some("user-a".to_owned()),upstream_account_id:Some("workspace-a".to_owned()),
            plan_type:Some("plus".to_owned()),has_refresh_token:true,access_token_expires_at_ms:None,next_refresh_at_ms:None };
        let token = jwt(
            json!({"email":"a@example.com","exp":2000000000,"https://api.openai.com/auth":{"chatgpt_user_id":"user-a","chatgpt_account_id":"workspace-a"}}),
        );
        let response = json!({"access_token":token,"id_token":token,"refresh_token":"new-refresh","expires_in":3600});
        let merged = merge_tokens(original, &response, 1000).unwrap();
        assert_eq!(merged.material["installation_id"], "installation");
        assert_eq!(merged.material["cookies"], json!([{"preserved":true}]));
        assert_eq!(merged.material["refresh_token"], "new-refresh");
        assert_eq!(merged.name, "original");
        assert_eq!(merged.upstream_account_id.as_deref(), Some("workspace-a"));
    }

    #[test]
    fn replacement_rejects_other_identity_and_missing_tokens() {
        let runtime = runtime();
        let original = CredentialFacts {
            name: runtime.name,
            authentication_kind: runtime.authentication_kind,
            material: serde_json::Map::new(),
            email: runtime.email,
            upstream_user_id: runtime.upstream_user_id,
            upstream_account_id: runtime.upstream_account_id,
            plan_type: runtime.plan_type,
            has_refresh_token: true,
            access_token_expires_at_ms: None,
            next_refresh_at_ms: None,
        };
        let token = jwt(
            json!({"email":"a@example.com","https://api.openai.com/auth":{"chatgpt_user_id":"different","chatgpt_account_id":"workspace-a"}}),
        );
        assert!(
            merge_tokens(
                original.clone(),
                &json!({"access_token":token,"id_token":token,"refresh_token":"r"}),
                1000
            )
            .is_err()
        );
        assert!(merge_tokens(original, &json!({"access_token":"opaque"}), 1000).is_err());
    }
}
