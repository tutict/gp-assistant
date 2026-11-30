pub(crate) mod http;
pub(crate) mod powershell;
pub(crate) mod proxy;
pub(crate) mod tls;

pub(crate) const PUBLIC_HTTP_MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
