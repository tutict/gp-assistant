use crate::network::http::{
    build_http_client_with_redirect_policy, decode_http_text as network_decode_http_text,
    read_public_response_bytes,
};
use crate::network::powershell::{
    powershell_http_get_response_with_headers,
    powershell_http_get_response_with_headers_no_redirect,
};
use futures::StreamExt;
use serde_json::Value;
use std::{
    net::{IpAddr, Ipv4Addr},
    time::Duration,
};

pub(super) const NEWS_HTTP_USER_AGENT: &str = "Mozilla/5.0 GuXuanYou/0.4 news-rag";
pub(super) const NEWS_TIMEOUT_SECS: u64 = 8;
pub(super) const NEWS_MAX_STOCK_BODY_BYTES: usize = 2 * 1024 * 1024;
const PUBLIC_MAX_REDIRECTS: usize = 5;

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
    let is_this_network = octets[0] == 0;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_cgnat
        || is_this_network
}

pub(super) fn is_blocked_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.to_ipv4_mapped().is_some_and(is_blocked_ipv4)
                || v6.to_ipv4().is_some_and(is_blocked_ipv4)
        }
    }
}

pub(super) fn validate_public_source_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "URL 格式不正确".to_string())?;
    if url.scheme() != "https" {
        return Err("只允许 HTTPS 来源".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("来源 URL 不能包含凭据".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "来源 URL 缺少主机名".to_string())?;
    let bare_host = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host)
        .trim_end_matches('.');
    let lower_host = bare_host.to_ascii_lowercase();
    if lower_host == "localhost"
        || lower_host == "localhost.localdomain"
        || lower_host.ends_with(".localhost")
        || lower_host.ends_with(".local")
        || lower_host.ends_with(".internal")
    {
        return Err("来源主机不允许使用本机或本地域名".to_string());
    }
    if let Ok(ip) = bare_host.parse::<IpAddr>() {
        if is_blocked_public_ip(ip) {
            return Err("来源主机不允许使用内网地址".to_string());
        }
    }
    Ok(url)
}

pub(super) fn validate_guba_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "股吧 URL 格式不正确".to_string())?;
    if url.scheme() != "https" {
        return Err("股吧来源只允许 HTTPS 协议".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err("股吧来源 URL 不能包含凭据或自定义端口".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "股吧来源 URL 缺少主机名".to_string())?;
    if !host.eq_ignore_ascii_case("guba.eastmoney.com") {
        return Err("股吧来源仅允许 guba.eastmoney.com 域名".to_string());
    }
    Ok(url)
}

pub(super) fn allows_powershell_fallback(network_payload: Option<&Value>) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let mode = network_payload
        .and_then(|payload| {
            payload
                .get("network_proxy_mode")
                .or_else(|| payload.get("proxy_mode"))
                .and_then(Value::as_str)
        })
        .map(|value| value.trim().to_ascii_lowercase());
    !matches!(mode.as_deref(), Some("direct" | "manual"))
}

pub(super) fn build_public_source_client(
    timeout_secs: u64,
    network_payload: Option<&Value>,
) -> Result<reqwest::Client, String> {
    build_http_client_with_redirect_policy(
        NEWS_HTTP_USER_AGENT,
        Duration::from_secs(timeout_secs),
        network_payload,
        reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= PUBLIC_MAX_REDIRECTS {
                return attempt.error("公开来源重定向次数过多");
            }
            if let Err(error) = validate_public_source_url(attempt.url().as_str()) {
                return attempt.error(error);
            }
            attempt.follow()
        }),
    )
}

pub(super) fn build_guba_source_client(
    timeout_secs: u64,
    network_payload: Option<&Value>,
) -> Result<reqwest::Client, String> {
    build_http_client_with_redirect_policy(
        NEWS_HTTP_USER_AGENT,
        Duration::from_secs(timeout_secs),
        network_payload,
        reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 3 {
                return attempt.error("股吧来源重定向次数过多");
            }
            if let Err(error) = validate_guba_url(attempt.url().as_str()) {
                return attempt.error(error);
            }
            attempt.follow()
        }),
    )
}

fn transient_retry_delay(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> Option<Duration> {
    if !matches!(status.as_u16(), 429 | 503 | 504) {
        return None;
    }
    let retry_after_ms = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1000).clamp(150, 800))
        .unwrap_or(200);
    Some(Duration::from_millis(retry_after_ms))
}

fn is_transient_reqwest_error(error: &reqwest::Error) -> bool {
    error.is_connect() || error.is_timeout() || error.is_request()
}

pub(super) async fn http_get_text_with_policy(
    client: &reqwest::Client,
    url: &str,
    referer: &str,
    timeout_secs: u64,
    allow_powershell_fallback: bool,
    allow_ps_redirect: bool,
) -> Result<String, String> {
    let user_agent = "Mozilla/5.0 GuXuanYou/0.3 news-rag";
    let max_attempts = if timeout_secs >= 4 { 2 } else { 1 };
    let mut last_reqwest_error = String::new();
    let mut should_try_powershell = false;

    for attempt in 0..max_attempts {
        let mut request = client
            .get(url)
            .header("User-Agent", user_agent)
            .header("Accept", "text/html,application/json,text/plain,*/*")
            .timeout(Duration::from_secs(timeout_secs));
        if !referer.trim().is_empty() {
            request = request.header("Referer", referer);
        }
        match request.send().await {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    let content_type = response
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned);
                    let bytes = read_public_response_bytes(response)
                        .await
                        .map_err(|error| format!("GET {url} body read failed: {error}"))?;
                    return Ok(decode_news_http_text(&bytes, content_type.as_deref()));
                }
                if attempt + 1 < max_attempts {
                    if let Some(delay) = transient_retry_delay(status, response.headers()) {
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                }
                last_reqwest_error = format!("reqwest GET {url} HTTP {status}");
                should_try_powershell = status.is_server_error();
                break;
            }
            Err(error) => {
                let transient = is_transient_reqwest_error(&error) && !error.is_redirect();
                last_reqwest_error = format!("reqwest GET {url} failed: {error}");
                should_try_powershell = !error.is_redirect() && !error.is_builder();
                if transient && attempt + 1 < max_attempts {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
                break;
            }
        }
    }

    if allow_powershell_fallback && should_try_powershell && cfg!(windows) {
        let ps_url = url.to_string();
        let ps_ua = user_agent.to_string();
        let ps_referer = referer.to_string();
        let ps_timeout = Duration::from_secs(timeout_secs.saturating_add(4));
        let ps_future =
            crate::runtime::run_transport_bound("news powershell fallback", move || {
                if allow_ps_redirect {
                    powershell_http_get_response_with_headers(
                        &ps_url,
                        timeout_secs,
                        &ps_ua,
                        &ps_referer,
                    )
                } else {
                    powershell_http_get_response_with_headers_no_redirect(
                        &ps_url,
                        timeout_secs,
                        &ps_ua,
                        &ps_referer,
                    )
                }
            });
        match tokio::time::timeout(ps_timeout, ps_future).await {
            Ok(Ok(Ok(response))) => {
                return Ok(decode_news_http_text(
                    &response.body,
                    response.content_type.as_deref(),
                ));
            }
            Ok(Ok(Err(ps_error))) => {
                return Err(format!(
                    "{last_reqwest_error}; PowerShell fallback failed: {}",
                    super::limit_chars(&ps_error, 180)
                ));
            }
            Ok(Err(join_error)) => {
                return Err(format!(
                    "{last_reqwest_error}; PowerShell task failed: {join_error}"
                ));
            }
            Err(_) => {
                return Err(format!(
                    "{last_reqwest_error}; PowerShell fallback timed out after {timeout_secs}s"
                ));
            }
        }
    }

    Err(last_reqwest_error)
}

#[cfg(test)]
pub(super) async fn http_get_text_with_headers_timeout(
    client: &reqwest::Client,
    url: &str,
    referer: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    http_get_text_with_policy(client, url, referer, timeout_secs, cfg!(windows), true).await
}

pub(super) async fn http_get_stock_news_text_with_policy(
    client: &reqwest::Client,
    code: &str,
    url: &str,
    referer: &str,
    timeout_secs: u64,
    allow_powershell_fallback: bool,
) -> Result<String, String> {
    stock_news_text_with_legacy(
        client,
        code,
        url,
        referer,
        timeout_secs,
        http_get_text_with_policy(
            client,
            url,
            referer,
            timeout_secs,
            allow_powershell_fallback,
            true,
        ),
    )
    .await
}

pub(super) async fn stock_news_text_with_legacy<L>(
    client: &reqwest::Client,
    code: &str,
    url: &str,
    referer: &str,
    timeout_secs: u64,
    legacy: L,
) -> Result<String, String>
where
    L: std::future::Future<Output = Result<String, String>>,
{
    // The legacy Windows transport has its own proxy policy. Only poll it for
    // mainland stocks; HK indexes must use the same selected client as articles.
    if !code.ends_with(".HK") {
        return legacy.await;
    }
    let mut request = client
        .get(url)
        .header("User-Agent", "Mozilla/5.0 GuXuanYou/0.3 news-rag")
        .timeout(Duration::from_secs(timeout_secs));
    if !referer.trim().is_empty() {
        request = request.header("Referer", referer);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("GET {url} failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("GET {url} HTTP {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut bytes = Vec::new();
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|error| format!("GET {url} body read failed: {error}"))?;
        if chunk.len() > NEWS_MAX_STOCK_BODY_BYTES.saturating_sub(bytes.len()) {
            return Err(format!("GET {url} body exceeds size limit"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(decode_news_http_text(&bytes, content_type.as_deref()))
}

pub(super) fn decode_news_http_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let has_declared_charset = content_type.is_some_and(|content_type| {
        content_type.split(';').any(|parameter| {
            parameter.split_once('=').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case("charset") && !value.trim().is_empty()
            })
        })
    });
    if has_declared_charset {
        return network_decode_http_text(bytes, content_type);
    }

    let (utf8, _, had_errors) = encoding_rs::UTF_8.decode(bytes);
    if had_errors {
        let (gbk, _, _) = encoding_rs::GBK.decode(bytes);
        gbk.into_owned()
    } else {
        utf8.into_owned()
    }
}
