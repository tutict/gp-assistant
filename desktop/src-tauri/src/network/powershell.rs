#[cfg(windows)]
use crate::wire_values::truncate_for_note;
#[cfg(windows)]
use base64::engine::general_purpose;
#[cfg(windows)]
use base64::Engine;
#[cfg(windows)]
use std::io::Read as _;
#[cfg(not(mobile))]
use std::process::Command;
#[cfg(windows)]
use std::process::Stdio;
#[cfg(windows)]
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PowerShellHttpResponse {
    pub(crate) body: Vec<u8>,
    pub(crate) content_type: Option<String>,
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
struct PowerShellResponseEnvelope {
    body: String,
    #[serde(default)]
    content_type: Option<String>,
}

#[cfg(windows)]
const POWERSHELL_HTTP_SCRIPT: &str = r#"& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$u = $env:GP_HTTP_URL
$timeoutMs = [int]$env:GP_HTTP_TIMEOUT_MS
$maxBytes = [long]$env:GP_HTTP_MAX_BYTES
$ua = $env:GP_HTTP_UA
$referer = $env:GP_HTTP_REFERER
$accept = $env:GP_HTTP_ACCEPT
$allowRedirect = ($env:GP_HTTP_ALLOW_REDIRECT -eq '1')
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$request = [System.Net.WebRequest]::Create($u)
if (-not ($request -is [System.Net.HttpWebRequest])) {
  throw 'PowerShell HTTP 只允许 http/https 协议'
}
$request.Method = 'GET'
$request.Timeout = $timeoutMs
$request.ReadWriteTimeout = $timeoutMs
$request.UserAgent = $ua
$request.Accept = $accept
$request.AllowAutoRedirect = $allowRedirect
if ($referer) { $request.Referer = $referer }
$request.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
$response = $request.GetResponse()
try {
  $statusCode = [int]$response.StatusCode
  if ($statusCode -lt 200 -or $statusCode -ge 300) {
    throw "PowerShell HTTP $statusCode"
  }
  if ($response.ContentLength -gt $maxBytes) { throw 'PowerShell HTTP 响应超过读取上限' }
  $stream = $response.GetResponseStream()
  $memory = New-Object System.IO.MemoryStream
  $buffer = New-Object byte[] 65536
  while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
    if ($read -gt ($maxBytes - $memory.Length)) { throw 'PowerShell HTTP 响应超过读取上限' }
    $memory.Write($buffer, 0, $read)
  }
  $contentType = $response.ContentType
  if ([string]::IsNullOrWhiteSpace($contentType)) { $contentType = $null }
  $envelope = [ordered]@{
    body = [Convert]::ToBase64String($memory.ToArray())
    content_type = $contentType
  }
  $json = ConvertTo-Json -InputObject $envelope -Compress
  [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
} finally {
  if ($stream) { $stream.Dispose() }
  if ($memory) { $memory.Dispose() }
  if ($response) { $response.Dispose() }
}
}"#;

#[cfg(windows)]
fn validate_powershell_http_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim())
        .map_err(|_| "PowerShell HTTP URL 格式不正确".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("PowerShell HTTP 只允许 http/https 协议".to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn powershell_http_get_response_internal(
    url: &str,
    timeout_secs: u64,
    user_agent: &str,
    referer: &str,
    accept: &str,
    allow_auto_redirect: bool,
) -> Result<PowerShellHttpResponse, String> {
    validate_powershell_http_url(url)?;
    let timeout_ms = timeout_secs.saturating_mul(1000).max(1000).to_string();
    let mut command = Command::new("powershell.exe");
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .env("GP_HTTP_URL", url)
        .env("GP_HTTP_TIMEOUT_MS", timeout_ms.as_str())
        .env(
            "GP_HTTP_MAX_BYTES",
            super::PUBLIC_HTTP_MAX_RESPONSE_BYTES.to_string(),
        )
        .env("GP_HTTP_UA", user_agent)
        .env("GP_HTTP_REFERER", referer)
        .env("GP_HTTP_ACCEPT", accept)
        .env(
            "GP_HTTP_ALLOW_REDIRECT",
            if allow_auto_redirect { "1" } else { "0" },
        )
        .args([
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            POWERSHELL_HTTP_SCRIPT,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("PowerShell HTTP 启动失败：{error}"))?;

    let stdout_reader = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buffer = Vec::new();
            let _ = pipe.read_to_end(&mut buffer);
            buffer
        })
    });
    let stderr_reader = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buffer = Vec::new();
            let _ = pipe.read_to_end(&mut buffer);
            buffer
        })
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.saturating_add(2).max(3));
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(handle) = stdout_reader {
                        let _ = handle.join();
                    }
                    if let Some(handle) = stderr_reader {
                        let _ = handle.join();
                    }
                    return Err(format!("PowerShell HTTP 超时（>{timeout_secs}s）"));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("PowerShell HTTP 等待失败：{error}"));
            }
        }
    };

    let stdout = stdout_reader
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_reader
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr);
        let stdout = String::from_utf8_lossy(&stdout);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(format!(
            "PowerShell HTTP 失败：{}",
            truncate_for_note(detail, 240)
        ));
    }
    decode_response_envelope(&stdout)
}

#[cfg(windows)]
pub(crate) fn powershell_http_get_bytes(url: &str, timeout_secs: u64) -> Result<Vec<u8>, String> {
    powershell_http_get_response(url, timeout_secs).map(|response| response.body)
}

#[cfg(windows)]
pub(crate) fn powershell_http_get_response(
    url: &str,
    timeout_secs: u64,
) -> Result<PowerShellHttpResponse, String> {
    powershell_http_get_response_internal(
        url,
        timeout_secs,
        "Mozilla/5.0 GuXuanYou/0.3 financial",
        "",
        "*/*",
        true,
    )
}

#[cfg(not(windows))]
pub(crate) fn powershell_http_get_bytes(_url: &str, _timeout_secs: u64) -> Result<Vec<u8>, String> {
    Err("PowerShell HTTP fallback only runs on Windows".to_string())
}

#[cfg(not(windows))]
pub(crate) fn powershell_http_get_response(
    _url: &str,
    _timeout_secs: u64,
) -> Result<PowerShellHttpResponse, String> {
    Err("PowerShell HTTP fallback only runs on Windows".to_string())
}

#[cfg(windows)]
pub(crate) fn powershell_http_get_bytes_with_headers(
    url: &str,
    timeout_secs: u64,
    user_agent: &str,
    referer: &str,
) -> Result<Vec<u8>, String> {
    powershell_http_get_response_with_headers(url, timeout_secs, user_agent, referer)
        .map(|response| response.body)
}

#[cfg(windows)]
pub(crate) fn powershell_http_get_response_with_headers(
    url: &str,
    timeout_secs: u64,
    user_agent: &str,
    referer: &str,
) -> Result<PowerShellHttpResponse, String> {
    powershell_http_get_response_internal(
        url,
        timeout_secs,
        user_agent,
        referer,
        "text/html,application/json,text/plain,*/*",
        true,
    )
}

#[cfg(windows)]
pub(crate) fn powershell_http_get_response_with_headers_no_redirect(
    url: &str,
    timeout_secs: u64,
    user_agent: &str,
    referer: &str,
) -> Result<PowerShellHttpResponse, String> {
    powershell_http_get_response_internal(
        url,
        timeout_secs,
        user_agent,
        referer,
        "text/html,application/json,text/plain,*/*",
        false,
    )
}

#[cfg(not(windows))]
pub(crate) fn powershell_http_get_bytes_with_headers(
    _url: &str,
    _timeout_secs: u64,
    _user_agent: &str,
    _referer: &str,
) -> Result<Vec<u8>, String> {
    Err("PowerShell HTTP fallback only runs on Windows".to_string())
}

#[cfg(not(windows))]
pub(crate) fn powershell_http_get_response_with_headers(
    _url: &str,
    _timeout_secs: u64,
    _user_agent: &str,
    _referer: &str,
) -> Result<PowerShellHttpResponse, String> {
    Err("PowerShell HTTP fallback only runs on Windows".to_string())
}

#[cfg(not(windows))]
pub(crate) fn powershell_http_get_response_with_headers_no_redirect(
    _url: &str,
    _timeout_secs: u64,
    _user_agent: &str,
    _referer: &str,
) -> Result<PowerShellHttpResponse, String> {
    Err("PowerShell HTTP fallback only runs on Windows".to_string())
}

#[cfg(windows)]
fn decode_response_envelope(stdout: &[u8]) -> Result<PowerShellHttpResponse, String> {
    let encoded = String::from_utf8_lossy(stdout);
    let encoded = encoded.trim();
    if encoded.is_empty() {
        return Err("PowerShell HTTP 返回空响应".to_string());
    }
    let envelope_json = general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("PowerShell HTTP 响应解码失败：{error}"))?;
    let envelope: PowerShellResponseEnvelope = serde_json::from_slice(&envelope_json)
        .map_err(|error| format!("PowerShell HTTP 响应元数据解码失败：{error}"))?;
    let body = general_purpose::STANDARD
        .decode(envelope.body)
        .map_err(|error| format!("PowerShell HTTP 响应体解码失败：{error}"))?;
    if body.is_empty() {
        return Err("PowerShell HTTP 返回空响应".to_string());
    }
    Ok(PowerShellHttpResponse {
        body,
        content_type: envelope
            .content_type
            .filter(|content_type| !content_type.trim().is_empty()),
    })
}

#[cfg(all(test, windows))]
pub(super) mod response_limit_tests {
    use super::*;
    use std::{
        collections::VecDeque,
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };

    const MAX_PENDING_CONNECTIONS: usize = 16;
    const MAX_PENDING_HEADER_AGE: Duration = Duration::from_secs(2);

    pub(in crate::network) struct ResponseServer {
        pub(in crate::network) url: String,
        pub(in crate::network) requests: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        worker: Option<JoinHandle<()>>,
    }

    impl Drop for ResponseServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            self.worker.take().unwrap().join().unwrap();
        }
    }

    pub(in crate::network) fn serve(responses: Vec<Vec<u8>>) -> ResponseServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/fixture", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let responses = Arc::new(Mutex::new(VecDeque::from(responses)));
        let worker_stop = stop.clone();
        let worker_requests = requests.clone();
        let worker_responses = responses.clone();
        let worker = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(15);
            let mut pending = VecDeque::<(std::net::TcpStream, Vec<u8>, Instant)>::new();
            let mut chunk = [0u8; 1024];

            while !worker_stop.load(Ordering::Acquire)
                && Instant::now() < deadline
                && !worker_responses.lock().unwrap().is_empty()
            {
                while !worker_stop.load(Ordering::Acquire)
                    && Instant::now() < deadline
                    && pending.len() < MAX_PENDING_CONNECTIONS
                {
                    match listener.accept() {
                        Ok((socket, _)) if pending.len() < MAX_PENDING_CONNECTIONS => {
                            socket.set_nonblocking(true).unwrap();
                            pending.push_back((socket, Vec::new(), Instant::now()));
                        }
                        Ok((_socket, _)) => break,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                        Err(error) => panic!("fixture accept failed: {error}"),
                    }
                }

                let mut index = 0;
                while index < pending.len() {
                    let (socket, request, accepted_at) = &mut pending[index];
                    let mut closed = false;
                    while request.len() < 8192
                        && !request.windows(4).any(|part| part == b"\r\n\r\n")
                    {
                        match socket.read(&mut chunk) {
                            Ok(0) => {
                                closed = true;
                                break;
                            }
                            Ok(count) => request.extend_from_slice(&chunk[..count]),
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                break;
                            }
                            Err(_) => {
                                closed = true;
                                break;
                            }
                        }
                    }

                    let headers_complete = request.windows(4).any(|part| part == b"\r\n\r\n");
                    let request_is_get = request.starts_with(b"GET ");
                    let invalid_or_closed = closed
                        || (headers_complete && !request_is_get)
                        || (!headers_complete && accepted_at.elapsed() >= MAX_PENDING_HEADER_AGE)
                        || (request.len() >= 8192 && !headers_complete);
                    if invalid_or_closed {
                        pending.remove(index);
                    } else {
                        index += 1;
                    }
                }

                if let Some(ready_index) = pending.iter().position(|(_, request, _)| {
                    request.starts_with(b"GET ")
                        && request.windows(4).any(|part| part == b"\r\n\r\n")
                }) {
                    // Earlier incomplete sockets are discarded so they cannot block a complete GET.
                    for _ in 0..ready_index {
                        pending.pop_front();
                    }
                    let Some((mut socket, request, _accepted_at)) = pending.pop_front() else {
                        continue;
                    };
                    let response = worker_responses.lock().unwrap().pop_front();
                    let Some(response) = response else {
                        break;
                    };

                    worker_requests
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&request).into_owned());
                    let write_timeout = deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_secs(2));
                    if write_timeout.is_zero() {
                        break;
                    }
                    if socket.set_nonblocking(false).is_ok()
                        && socket.set_write_timeout(Some(write_timeout)).is_ok()
                    {
                        let _ = socket.write_all(&response);
                        let _ = socket.shutdown(std::net::Shutdown::Write);
                    }
                } else {
                    thread::sleep(Duration::from_millis(1));
                }
            }

            worker_stop.store(true, Ordering::Release);
        });
        ResponseServer {
            url,
            requests,
            stop,
            worker: Some(worker),
        }
    }

    pub(in crate::network) fn declared_response(body: &[u8], extra_headers: &str) -> Vec<u8> {
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n{extra_headers}\r\n",
            body.len()
        )
        .into_bytes();
        response.extend_from_slice(body);
        response
    }

    pub(in crate::network) fn chunked_response(size: usize) -> Vec<u8> {
        let mut response =
            b"HTTP/1.1 200 OK\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        let mut remaining = size;
        while remaining > 0 {
            let chunk = remaining.min(64 * 1024);
            response.extend_from_slice(format!("{chunk:x}\r\n").as_bytes());
            response.resize(response.len() + chunk, b'x');
            response.extend_from_slice(b"\r\n");
            remaining -= chunk;
        }
        response.extend_from_slice(b"0\r\n\r\n");
        response
    }

    #[test]
    fn powershell_rejects_empty_response_body() {
        let server = serve(vec![declared_response(
            b"",
            "Content-Type: text/plain; charset=UTF-8\r\n",
        )]);
        let result = powershell_http_get_response_with_headers(&server.url, 8, "backend-audit", "");
        assert!(
            matches!(&result, Err(error) if error == "PowerShell HTTP 返回空响应"),
            "expected the existing empty-response error, got {result:?}"
        );
    }

    #[test]
    fn powershell_rejects_oversized_declared_chunked_and_decompressed_responses() {
        let oversized = vec![b'x'; 10 * 1024 * 1024 + 1];
        let gzip = include_bytes!("../../fixtures/http-oversized.gzip");
        let cases = [
            ("declared", declared_response(&oversized, "")),
            ("chunked", chunked_response(10 * 1024 * 1024 + 1)),
            (
                "gzip",
                declared_response(gzip, "Content-Encoding: gzip\r\n"),
            ),
        ];
        let mut accepted = Vec::new();
        for (kind, response) in cases {
            let server = serve(vec![response]);
            let result = if kind == "declared" {
                powershell_http_get_bytes(&server.url, 8)
            } else {
                powershell_http_get_bytes_with_headers(&server.url, 8, "backend-audit", "")
            };
            match result {
                Ok(bytes) => accepted.push((kind, bytes.len())),
                Err(error) => assert!(error.contains("上限"), "unexpected failure: {error}"),
            }
        }
        assert!(
            accepted.is_empty(),
            "oversized responses accepted: {accepted:?}"
        );
    }

    #[test]
    fn powershell_accepts_the_exact_response_limit_and_preserves_headers() {
        let body = vec![b'x'; 10 * 1024 * 1024];
        let server = serve(vec![declared_response(&body, "")]);
        let bytes = powershell_http_get_bytes_with_headers(
            &server.url,
            8,
            "backend-audit",
            "https://example.invalid/",
        )
        .unwrap();
        assert_eq!(bytes, body);
        let requests = server.requests.lock().unwrap();
        let headers = requests[0].to_ascii_lowercase();
        assert!(headers.contains("user-agent: backend-audit"));
        assert!(headers.contains("referer: https://example.invalid/"));
    }

    #[test]
    fn powershell_rejects_non_http_schemes() {
        let file_err = powershell_http_get_response("file:///C:/Windows/win.ini", 2)
            .expect_err("file:// scheme must be rejected before spawning PowerShell");
        assert!(
            file_err.contains("http/https"),
            "unexpected error: {file_err}"
        );
        let ftp_err = powershell_http_get_response_with_headers(
            "ftp://example.com/resource.txt",
            2,
            "backend-audit",
            "",
        )
        .expect_err("ftp:// scheme must be rejected");
        assert!(
            ftp_err.contains("http/https"),
            "unexpected error: {ftp_err}"
        );
    }

    #[test]
    fn powershell_no_redirect_blocks_302_target() {
        let target = serve(vec![declared_response(b"secret-internal", "")]);
        let stub = "<html><body>302 Found - Moved Temporarily</body></html>";
        let redirect_body = format!(
            "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            target.url,
            stub.len(),
            stub
        )
        .into_bytes();
        let redirector = serve(vec![redirect_body]);
        let result = powershell_http_get_response_with_headers_no_redirect(
            &redirector.url,
            4,
            "backend-audit",
            "",
        );
        assert!(
            result.is_err(),
            "no-redirect PowerShell mode must reject non-empty 302 redirect responses: {result:?}"
        );
        assert!(
            target.requests.lock().unwrap().is_empty(),
            "no-redirect PowerShell mode must never follow a 302 redirect"
        );
    }
}
