use crate::market_domain::dates::epoch_millis;
use crate::network::powershell::powershell_http_get_response_with_headers;
use crate::network::proxy::apply_proxy_url;
use crate::network::proxy::proxy_from_payload;
use crate::network::proxy::validate_network_proxy_settings;
use crate::network::tls::apply_android_tls_backend;
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::Duration;

pub(crate) const TENCENT_CONNECT_TIMEOUT_SECS: u64 = 3;

pub(crate) const TENCENT_NETWORK_PROBE_TIMEOUT_SECS: u64 = 4;

pub(crate) const MAX_CACHED_HTTP_CLIENTS: usize = 16;

pub(crate) const LLM_MODEL_LIST_MAX_BYTES: usize = 2 * 1024 * 1024;

pub(crate) static HTTP_CLIENT_CACHE: OnceLock<Mutex<HashMap<HttpClientCacheKey, reqwest::Client>>> =
    OnceLock::new();

#[cfg(all(test, windows))]
mod public_response_limit_tests {
    use super::*;
    use crate::network::powershell::response_limit_tests::{
        chunked_response, declared_response, serve,
    };

    fn failed_response() -> Vec<u8> {
        b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            .to_vec()
    }

    #[test]
    fn reqwest_after_powershell_failure_rejects_oversized_declared_and_streamed_bodies() {
        tauri::async_runtime::block_on(async {
            let body = vec![b'x'; 10 * 1024 * 1024 + 1];
            let mut accepted = Vec::new();
            for (kind, response) in [
                ("declared", declared_response(&body, "")),
                ("chunked", chunked_response(10 * 1024 * 1024 + 1)),
            ] {
                let server = serve(vec![failed_response(), response]);
                let client = reqwest::Client::builder().no_proxy().build().unwrap();
                match http_get_text_with_headers_first(
                    &client,
                    &server.url,
                    10,
                    "backend-audit",
                    "",
                )
                .await
                {
                    Ok(text) => accepted.push((kind, text.len())),
                    Err(error) => assert!(
                        error.contains("上限"),
                        "unexpected {kind} failure: {error}; requests: {:?}",
                        server.requests.lock().unwrap()
                    ),
                }
                assert_eq!(server.requests.lock().unwrap().len(), 2);
            }
            assert!(
                accepted.is_empty(),
                "oversized fallback bodies accepted: {accepted:?}"
            );
        });
    }

    #[test]
    fn reqwest_fallback_preserves_the_declared_text_charset() {
        tauri::async_runtime::block_on(async {
            let server = serve(vec![
                failed_response(),
                declared_response(
                    &[0xb9, 0xc9, 0xc6, 0xb1],
                    "Content-Type: text/plain; charset=\"GBK\"\r\n",
                ),
            ]);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let result =
                http_get_text_with_headers_first(&client, &server.url, 10, "backend-audit", "")
                    .await;
            assert!(
                result.is_ok(),
                "fallback failed: {result:?}; requests: {:?}",
                server.requests.lock().unwrap()
            );
            let text = result.unwrap();
            assert_eq!(text, "股票");
            assert_eq!(
                server.requests.lock().unwrap().len(),
                2,
                "reqwest fallback should follow the PowerShell error"
            );
        });
    }

    #[test]
    fn powershell_primary_preserves_the_declared_text_charset() {
        tauri::async_runtime::block_on(async {
            let server = serve(vec![declared_response(
                &[0xb9, 0xc9, 0xc6, 0xb1],
                "Content-Type: text/plain; charset=GBK\r\n",
            )]);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let text =
                http_get_text_with_headers_first(&client, &server.url, 10, "backend-audit", "")
                    .await
                    .expect("PowerShell primary request should decode its declared charset");
            assert_eq!(text, "股票");
        });
    }

    #[test]
    fn powershell_primary_preserves_quoted_case_varied_charset() {
        tauri::async_runtime::block_on(async {
            let server = serve(vec![declared_response(
                &[0xb9, 0xc9, 0xc6, 0xb1],
                "Content-Type: text/plain; CHARSET=\"gBk\"\r\n",
            )]);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let text =
                http_get_text_with_headers_first(&client, &server.url, 10, "backend-audit", "")
                    .await
                    .expect("PowerShell primary request should parse a quoted charset parameter");
            assert_eq!(text, "股票");
        });
    }

    #[test]
    fn powershell_primary_defaults_to_utf8_without_charset() {
        tauri::async_runtime::block_on(async {
            let server = serve(vec![declared_response("股票".as_bytes(), "")]);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let text =
                http_get_text_with_headers_first(&client, &server.url, 10, "backend-audit", "")
                    .await
                    .expect("PowerShell primary request should default to UTF-8");
            assert_eq!(text, "股票");
        });
    }

    #[test]
    fn powershell_primary_defaults_to_utf8_for_unsupported_charset() {
        tauri::async_runtime::block_on(async {
            let server = serve(vec![declared_response(
                "股票".as_bytes(),
                "Content-Type: text/plain; charset=unsupported-encoding\r\n",
            )]);
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let text = http_get_text_with_headers_first(
                &client,
                &server.url,
                10,
                "backend-audit",
                "",
            )
            .await
            .expect(
                "PowerShell primary request should default to UTF-8 when charset is unsupported",
            );
            assert_eq!(text, "股票");
        });
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct HttpClientCacheKey {
    pub(crate) user_agent: String,
    pub(crate) timeout_ms: u128,
    pub(crate) proxy: Option<String>,
    pub(crate) bypass_environment_proxy: bool,
}

pub(crate) async fn probe_mobile_url(
    client: &reqwest::Client,
    label: &'static str,
    url: &'static str,
    timeout: Duration,
) -> Value {
    let started_at = epoch_millis();
    let result = tokio::time::timeout(timeout, client.get(url).send()).await;
    match result {
        Err(_) => json!({
            "ok": false,
            "label": label,
            "stage": "timeout",
            "url": url,
            "timeout_seconds": timeout.as_secs(),
            "elapsed_ms": epoch_millis().saturating_sub(started_at),
            "error": format!("network probe timed out after {} seconds", timeout.as_secs())
        }),
        Ok(Err(error)) => json!({
            "ok": false,
            "label": label,
            "stage": "request",
            "url": url,
            "timeout_seconds": timeout.as_secs(),
            "elapsed_ms": epoch_millis().saturating_sub(started_at),
            "error": error.to_string()
        }),
        Ok(Ok(response)) => {
            let status = response.status();
            json!({
                "ok": status.is_success(),
                "label": label,
                "stage": "http",
                "url": url,
                "status": status.as_u16(),
                "timeout_seconds": timeout.as_secs(),
                "elapsed_ms": epoch_millis().saturating_sub(started_at),
                "error": if status.is_success() { String::new() } else { format!("HTTP {}", status.as_u16()) }
            })
        }
    }
}

pub(crate) fn build_tencent_http_client(
    user_agent: &str,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    build_http_client_with_proxy(user_agent, timeout, None)
}

pub(crate) fn build_direct_http_client(
    user_agent: &str,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(TENCENT_CONNECT_TIMEOUT_SECS))
        .user_agent(user_agent)
        .no_proxy();
    apply_android_tls_backend(builder)?
        .build()
        .map_err(|error| format!("create direct HTTP client failed: {error}"))
}

pub(crate) fn build_http_client_with_proxy(
    user_agent: &str,
    timeout: Duration,
    payload: Option<&Value>,
) -> Result<reqwest::Client, String> {
    let has_network_proxy_settings = payload
        .and_then(|value| value.get("network_proxy_mode"))
        .is_some();
    if has_network_proxy_settings {
        validate_network_proxy_settings(payload)?;
    }
    let proxy = proxy_from_payload(payload);
    let key = HttpClientCacheKey {
        user_agent: user_agent.to_string(),
        timeout_ms: timeout.as_millis(),
        proxy: proxy.clone(),
        bypass_environment_proxy: has_network_proxy_settings,
    };
    if let Some(client) = http_client_cache()
        .lock()
        .map_err(|_| "HTTP client cache lock poisoned".to_string())?
        .get(&key)
        .cloned()
    {
        return Ok(client);
    }

    let client = configured_http_client_builder(
        user_agent,
        timeout,
        proxy.as_deref(),
        has_network_proxy_settings,
    )?
    .build()
    .map_err(|error| format!("create HTTP client failed: {error}"))?;

    let mut cache = http_client_cache()
        .lock()
        .map_err(|_| "HTTP client cache lock poisoned".to_string())?;
    if !cache.contains_key(&key) && cache.len() >= MAX_CACHED_HTTP_CLIENTS {
        if let Some(evict_key) = cache.keys().next().cloned() {
            cache.remove(&evict_key);
        }
    }
    Ok(cache.entry(key).or_insert_with(|| client.clone()).clone())
}

pub(crate) fn build_http_client_with_redirect_policy(
    user_agent: &str,
    timeout: Duration,
    payload: Option<&Value>,
    redirect_policy: reqwest::redirect::Policy,
) -> Result<reqwest::Client, String> {
    let has_network_proxy_settings = payload
        .and_then(|value| value.get("network_proxy_mode"))
        .is_some();
    if has_network_proxy_settings {
        validate_network_proxy_settings(payload)?;
    }
    let proxy = proxy_from_payload(payload);
    // Keep source-specific policies out of the shared, default-policy client cache.
    configured_http_client_builder(
        user_agent,
        timeout,
        proxy.as_deref(),
        has_network_proxy_settings,
    )?
    .redirect(redirect_policy)
    .build()
    .map_err(|error| format!("create HTTP client failed: {error}"))
}

fn configured_http_client_builder(
    user_agent: &str,
    timeout: Duration,
    proxy: Option<&str>,
    bypass_environment_proxy: bool,
) -> Result<reqwest::ClientBuilder, String> {
    let builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(TENCENT_CONNECT_TIMEOUT_SECS))
        .user_agent(user_agent);
    let builder = if bypass_environment_proxy {
        // Scoped settings are authoritative, including "direct" and resolved "system" proxies.
        builder.no_proxy()
    } else {
        builder
    };
    apply_proxy_url(apply_android_tls_backend(builder)?, proxy)
}

pub(crate) fn http_client_cache() -> &'static Mutex<HashMap<HttpClientCacheKey, reqwest::Client>> {
    HTTP_CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) async fn read_bounded_response_bytes(
    mut response: reqwest::Response,
    limit: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(format!(
            "{label}响应超过读取上限（{} MiB）",
            limit / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if chunk.len() > limit - bytes.len() {
            return Err(format!(
                "{label}响应超过读取上限（{} MiB）",
                limit / (1024 * 1024)
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) async fn read_public_response_bytes(
    response: reqwest::Response,
) -> Result<Vec<u8>, String> {
    read_bounded_response_bytes(response, super::PUBLIC_HTTP_MAX_RESPONSE_BYTES, "公开数据").await
}

pub(crate) async fn read_public_response_text(
    response: reqwest::Response,
) -> Result<String, String> {
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let bytes = read_public_response_bytes(response).await?;
    Ok(decode_http_text(&bytes, content_type.as_deref()))
}

pub(crate) fn decode_http_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let encoding = content_type
        .and_then(|value| {
            value.split(';').find_map(|parameter| {
                let (name, value) = parameter.split_once('=')?;
                name.trim()
                    .eq_ignore_ascii_case("charset")
                    .then(|| value.trim().trim_matches('"').trim())
            })
        })
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode(bytes).0.into_owned()
}

pub(crate) async fn http_get_text_with_headers_first(
    client: &reqwest::Client,
    url: &str,
    timeout_secs: u64,
    user_agent: &str,
    referer: &str,
) -> Result<String, String> {
    let fetch = async {
        let powershell_url = url.to_string();
        let powershell_user_agent = user_agent.to_string();
        let powershell_referer = referer.to_string();
        let powershell_result =
            crate::runtime::run_transport_bound("market blocking transport", move || {
                powershell_http_get_response_with_headers(
                    &powershell_url,
                    timeout_secs,
                    &powershell_user_agent,
                    &powershell_referer,
                )
            })
            .await;
        let powershell_error = match powershell_result {
            Ok(Ok(response)) => {
                return Ok(decode_http_text(
                    &response.body,
                    response.content_type.as_deref(),
                ))
            }
            Ok(Err(error)) => error,
            Err(error) => format!("PowerShell HTTP task failed: {error}"),
        };
        match client
            .get(url)
            .header("User-Agent", user_agent)
            .header("Referer", referer)
            .header("Accept", "text/html,application/json,text/plain,*/*")
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => {
                read_public_response_text(response).await
            }
            Ok(response) => Err(format!(
                "PowerShell: {powershell_error}; reqwest HTTP {}",
                response.status().as_u16()
            )),
            Err(error) => Err(format!("PowerShell: {powershell_error}; reqwest: {error}")),
        }
    };
    match tokio::time::timeout(Duration::from_secs(timeout_secs), fetch).await {
        Ok(result) => result,
        Err(_) => Err(format!(
            "PowerShell/reqwest HTTP request timed out after {timeout_secs} seconds"
        )),
    }
}
