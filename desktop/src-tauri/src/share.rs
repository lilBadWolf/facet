//! Share on network: serve the face to other devices on the network, and relay their calls
//! to the model server and MCP tool server.
//!
//! Browsers only allow the microphone on HTTPS pages, and HTTPS pages may not call plain-http
//! servers (omlx, the MCP server), so a shared page talks only to this server: the face's
//! files at /, model server n under /_api/model/n, the MCP server under /_api/mcp. That also
//! spares phones from resolving `.local` names or being on the MCP server's CORS list.
//!
//! Two modes:
//! - "lan": HTTPS on every interface (port 47616) with a self-signed certificate. Each
//!   device shows a certificate warning once.
//! - "tailscale": plain HTTP on 127.0.0.1:47617, published by `tailscale serve`, which adds
//!   a real certificate at https://<machine>.<tailnet>.ts.net (tailnet members only).

use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::Response,
    Router,
};
use bytes::Bytes;
use futures_util::{stream, Stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const LAN_PORT: u16 = 47616;
pub const TAILSCALE_PORT: u16 = 47617;

/// What the page sends: the mode plus the servers to relay to (the app's own settings).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ShareConfig {
    pub mode: String, // "off" | "lan" | "tailscale"
    /// The model servers this computer uses, primary first (more than one: it falls back to them).
    pub servers: Vec<ModelServer>,
    pub mcp_url: String,
    /// The MCP server's key, added to every relayed MCP call (see `auth_header`).
    pub mcp_key: String,
    /// Older saves had a single server: model_url + api_key. Read, never written.
    #[serde(skip_serializing)]
    pub model_url: String,
    #[serde(skip_serializing)]
    pub api_key: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ModelServer {
    pub url: String,
    pub key: String,
    /// The app's model picks on this server ("" = its default): a shared page uses the same.
    pub chat: String,
    pub stt: String,
    pub tts: String,
}

impl ShareConfig {
    fn model_servers(&self) -> Vec<ModelServer> {
        let list: Vec<ModelServer> = self.servers.iter().filter(|s| !s.url.is_empty()).cloned().collect();
        if list.is_empty() && !self.model_url.is_empty() {
            return vec![ModelServer { url: self.model_url.clone(), key: self.api_key.clone(), ..Default::default() }];
        }
        list
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareStatus {
    pub mode: String,
    pub urls: Vec<String>,
    /// QR code for the first URL, as an SVG document.
    pub qr_svg: Option<String>,
    /// A failure, or something the user must do (e.g. enable HTTPS in the tailnet).
    pub error: Option<String>,
    /// Still starting up (Tailscale takes a few seconds); ask again shortly.
    pub starting: bool,
    /// Tailscale is waiting for Serve to be enabled for the tailnet, at this page.
    pub enable_url: Option<String>,
}

#[derive(Clone, Default)]
struct Upstream {
    servers: Vec<ModelServer>,
    mcp_url: String,
    mcp_key: String,
}

struct Running {
    handle: axum_server::Handle,
    tailscale: Option<Child>,
    /// What `tailscale serve` has printed so far.
    log: Option<Arc<Mutex<String>>>,
}

#[derive(Default)]
pub struct Share {
    cfg: Mutex<ShareConfig>,
    upstream: Arc<RwLock<Upstream>>,
    running: Mutex<Option<Running>>,
    status: Mutex<ShareStatus>,
}

struct Ctx {
    app: AppHandle,
    upstream: Arc<RwLock<Upstream>>,
    client: reqwest::Client,
    /// Debug builds have no embedded files: fetch them from serve.py instead.
    dev_url: Option<String>,
}

type Started = (Running, Vec<String>, Option<String>);

impl Share {
    pub fn status(&self) -> ShareStatus {
        let mut status = self.status.lock().unwrap().clone();
        // `tailscale serve` waits while Serve is off for the tailnet and carries on by itself
        // once it's enabled, so read where it's at every time.
        if let Some(log) = self.running.lock().unwrap().as_ref().and_then(|r| r.log.clone()) {
            let log = log.lock().unwrap().clone();
            status.enable_url = enable_link(&log);
            status.error = status.enable_url.as_ref().map(|_| {
                "Tailscale Serve isn't enabled for your tailnet yet. Enable it once, and the link works right away.".to_string()
            });
        }
        status
    }

    pub fn mark_starting(&self, mode: &str) {
        *self.status.lock().unwrap() = ShareStatus { mode: mode.into(), starting: true, ..Default::default() };
    }

    /// The saved configuration, so sharing resumes when the app starts.
    pub fn load(app: &AppHandle) -> ShareConfig {
        std::fs::read_to_string(config_path(app))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub async fn apply(&self, app: &AppHandle, cfg: ShareConfig) -> ShareStatus {
        let cfg = ShareConfig { servers: cfg.model_servers(), model_url: String::new(), api_key: String::new(), ..cfg };
        *self.upstream.write().unwrap() = Upstream { servers: cfg.servers.clone(), mcp_url: cfg.mcp_url.clone(), mcp_key: cfg.mcp_key.clone() };
        if let Some(dir) = config_path(app).parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(config_path(app), serde_json::to_string_pretty(&cfg).unwrap_or_default());

        let mode = if cfg.mode.is_empty() { "off".to_string() } else { cfg.mode.clone() };
        let same_mode = self.cfg.lock().unwrap().mode == mode;
        let running = self.running.lock().unwrap().is_some();
        *self.cfg.lock().unwrap() = ShareConfig { mode: mode.clone(), ..cfg };
        // Only the relay targets changed: the running server picks them up as they are.
        if same_mode && (running || mode == "off") {
            return self.status();
        }

        self.stop();
        self.mark_starting(&mode);
        let result = match mode.as_str() {
            "lan" => self.start_lan(app).await.map(Some),
            "tailscale" => self.start_tailscale(app).await.map(Some),
            _ => Ok(None),
        };
        let status = match result {
            Ok(Some((run, urls, note))) => {
                *self.running.lock().unwrap() = Some(run);
                ShareStatus { mode, qr_svg: urls.first().map(|u| qr_svg(u)), urls, error: note, ..Default::default() }
            }
            Ok(None) => ShareStatus { mode: "off".into(), ..Default::default() },
            Err(e) => ShareStatus { mode, error: Some(e), ..Default::default() },
        };
        *self.status.lock().unwrap() = status;
        self.status()
    }

    pub fn stop(&self) {
        if let Some(mut run) = self.running.lock().unwrap().take() {
            run.handle.shutdown();
            if let Some(mut child) = run.tailscale.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    fn router(&self, app: &AppHandle) -> Router {
        let ctx = Arc::new(Ctx {
            app: app.clone(),
            upstream: self.upstream.clone(),
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .dns_resolver(Arc::new(Resolver::default()))
                .build()
                .expect("http client"),
            dev_url: cfg!(debug_assertions).then(|| crate::DEV_URL.to_string()),
        });
        Router::new().fallback(handle).with_state(ctx)
    }

    async fn start_lan(&self, app: &AppHandle) -> Result<Started, String> {
        let ips = lan_ips();
        if ips.is_empty() {
            return Err("This computer has no local network address.".into());
        }
        let mut names: Vec<String> = ips.iter().map(|ip| ip.to_string()).collect();
        names.push("localhost".into());
        let (cert, key) = certificate(app, &names)?;
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(cert, key)
            .await
            .map_err(|e| format!("Couldn't load the certificate: {e}"))?;

        let handle = axum_server::Handle::new();
        let server = axum_server::bind_rustls(SocketAddr::from(([0, 0, 0, 0], LAN_PORT)), tls)
            .handle(handle.clone())
            .serve(self.router(app).into_make_service());
        tauri::async_runtime::spawn(server);
        listening(&handle, LAN_PORT).await?;

        let urls = ips.iter().map(|ip| format!("https://{ip}:{LAN_PORT}/")).collect();
        Ok((Running { handle, tailscale: None, log: None }, urls, None))
    }

    async fn start_tailscale(&self, app: &AppHandle) -> Result<Started, String> {
        let ts = tailscale_bin().ok_or("Tailscale isn't installed. Get it from tailscale.com/download.")?;
        let out = hidden(Command::new(&ts))
            .args(["status", "--json"])
            .output()
            .map_err(|e| format!("Couldn't run Tailscale: {e}"))?;
        let status: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
        if status["BackendState"] != "Running" {
            return Err("Tailscale isn't connected. Sign in to Tailscale, then try again.".into());
        }
        let dns = status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.').to_string();
        if dns.is_empty() {
            return Err("Tailscale has no name for this computer. Turn on MagicDNS in the Tailscale admin console.".into());
        }

        let handle = axum_server::Handle::new();
        let server = axum_server::bind(SocketAddr::from(([127, 0, 0, 1], TAILSCALE_PORT)))
            .handle(handle.clone())
            .serve(self.router(app).into_make_service());
        tauri::async_runtime::spawn(server);
        listening(&handle, TAILSCALE_PORT).await?;

        // Foreground `tailscale serve`: its config lives only as long as this process, so a
        // crash can't leave the machine published.
        let mut child = match hidden(Command::new(&ts))
            .args(["serve", "--https=443", &format!("http://127.0.0.1:{TAILSCALE_PORT}")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                handle.shutdown();
                return Err(format!("Couldn't start tailscale serve: {e}"));
            }
        };
        let log = Arc::new(Mutex::new(String::new()));
        for pipe in [child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
                     child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>)]
            .into_iter()
            .flatten()
        {
            let log = log.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                    let mut l = log.lock().unwrap();
                    if l.len() < 4000 {
                        l.push_str(&line);
                        l.push('\n');
                    }
                }
            });
        }
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let said = log.lock().unwrap().trim().to_string();
        if let Ok(Some(_)) = child.try_wait() {
            handle.shutdown();
            return Err(if said.is_empty() { "tailscale serve stopped right away.".into() } else { said });
        }
        // When Serve isn't enabled for the tailnet it keeps waiting, having printed a link;
        // status() reports that until it's enabled.
        Ok((Running { handle, tailscale: Some(child), log: Some(log) }, vec![format!("https://{dns}/")], None))
    }
}

/// The OS resolver, made dependable for `.local` names: Windows' first mDNS lookup of a name
/// often fails, so lookups are retried, `.local` answers are cached for a few minutes, and
/// IPv6 link-local addresses (unusable without a scope id) are skipped.
#[derive(Default)]
struct Resolver {
    cache: Arc<Mutex<HashMap<String, (Instant, Vec<SocketAddr>)>>>,
}

impl reqwest::dns::Resolve for Resolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let cache = self.cache.clone();
        Box::pin(async move {
            let local = host.ends_with(".local");
            if let Some((at, addrs)) = cache.lock().unwrap().get(&host).cloned() {
                if at.elapsed() < Duration::from_secs(300) {
                    return Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs);
                }
            }
            let mut last = std::io::Error::other(format!("couldn't resolve {host}"));
            for attempt in 0..if local { 4 } else { 1 } {
                if attempt > 0 {
                    tokio::time::sleep(Duration::from_millis(250 * attempt)).await;
                }
                match tokio::net::lookup_host((host.as_str(), 0)).await {
                    Ok(found) => {
                        let mut addrs: Vec<SocketAddr> = found
                            .filter(|a| !matches!(a.ip(), IpAddr::V6(v6) if (v6.segments()[0] & 0xffc0) == 0xfe80))
                            .collect();
                        addrs.sort_by_key(|a| a.is_ipv6());   // IPv4 first: what LAN servers listen on
                        if !addrs.is_empty() {
                            if local {
                                cache.lock().unwrap().insert(host.clone(), (Instant::now(), addrs.clone()));
                            }
                            return Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs);
                        }
                    }
                    Err(e) => last = e,
                }
            }
            Err(Box::new(last) as Box<dyn std::error::Error + Send + Sync>)
        })
    }
}

async fn listening(handle: &axum_server::Handle, port: u16) -> Result<(), String> {
    match tokio::time::timeout(Duration::from_secs(5), handle.listening()).await {
        Ok(Some(_)) => Ok(()),
        _ => {
            handle.shutdown();
            Err(format!("Port {port} is in use by another program."))
        }
    }
}

async fn handle(State(ctx): State<Arc<Ctx>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let up = ctx.upstream.read().unwrap().clone();

    // Tells a shared page to use the relays below instead of its own server settings.
    if path == "/_facet/share.json" {
        // Keep a trailing /sse: the page picks the MCP transport (SSE or HTTP) from the URL.
        let mcp = match up.mcp_url.as_str() {
            "" => "",
            u if u.trim_end_matches('/').ends_with("/sse") => "/_api/mcp/sse",
            _ => "/_api/mcp",
        };
        // "model" is for pages from before there could be several: it's server 0. "models" for
        // pages from before per-server picks; "servers" carries each one's picks, in order.
        let models: Vec<String> = (0..up.servers.len()).map(|i| format!("/_api/model/{i}")).collect();
        let servers: Vec<serde_json::Value> = up.servers.iter().enumerate()
            .map(|(i, s)| serde_json::json!({ "url": format!("/_api/model/{i}"), "chat": s.chat, "stt": s.stt, "tts": s.tts }))
            .collect();
        let body = serde_json::json!({ "model": "/_api/model", "models": models, "servers": servers, "mcp": mcp }).to_string();
        return Response::builder()
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(body))
            .unwrap();
    }
    if let Some(rest) = path.strip_prefix("/_api/model") {
        let (n, rest) = server_path(rest);
        let Some(server) = up.servers.get(n) else {
            return text(StatusCode::SERVICE_UNAVAILABLE, "The Facet app has no such model server set.");
        };
        let target = format!("{}{rest}{query}", server.url.trim_end_matches('/'));
        return relay(&ctx, req, target, Some(&server.key), None).await;
    }
    let mcp_root = path == "/_api/mcp" || path == "/_api/mcp/sse";
    if mcp_root || path.starts_with("/_api/mcp-origin/") {
        if up.mcp_url.is_empty() {
            return text(StatusCode::SERVICE_UNAVAILABLE, "The Facet app has no MCP server set.");
        }
        if mcp_root {
            let sep = if up.mcp_url.contains('?') { "&" } else { "?" };
            let target = match req.uri().query() {
                Some(q) => format!("{}{sep}{q}", up.mcp_url),
                None => up.mcp_url.clone(),
            };
            return relay(&ctx, req, target, Some(&up.mcp_key), Some(&up.mcp_url)).await;
        }
        let Ok(base) = reqwest::Url::parse(&up.mcp_url) else {
            return text(StatusCode::BAD_GATEWAY, "The Facet app's MCP URL isn't valid.");
        };
        let rest = &path["/_api/mcp-origin".len()..];
        let target = format!("{}{rest}{query}", base.origin().ascii_serialization());
        return relay(&ctx, req, target, Some(&up.mcp_key), None).await;
    }

    if req.method() != Method::GET && req.method() != Method::HEAD {
        return text(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    if let Some(dev) = &ctx.dev_url {
        let target = format!("{dev}{path}{query}");
        return relay(&ctx, req, target, None, None).await;
    }
    let file = path.trim_start_matches('/');
    let file = if file.is_empty() { "index.html" } else { file };
    match ctx.app.asset_resolver().get(file.to_string()) {
        Some(asset) => Response::builder()
            .header(header::CONTENT_TYPE, asset.mime_type())
            .header(header::CACHE_CONTROL, "no-cache")
            .body(Body::from(asset.bytes().to_vec()))
            .unwrap(),
        None => text(StatusCode::NOT_FOUND, "Not found"),
    }
}

/// "/2/chat/completions" -> server 2, "/chat/completions"; a path with no number is server 0.
fn server_path(rest: &str) -> (usize, &str) {
    let inner = rest.strip_prefix('/').unwrap_or(rest);
    let seg = inner.split('/').next().unwrap_or("");
    match seg.parse::<usize>() {
        Ok(n) if !seg.is_empty() => (n, &rest[1 + seg.len()..]),
        _ => (0, rest),
    }
}

/// Forwards the request and streams the answer back (token streams, audio, MCP events).
/// What a key from Settings sends, as web/auth.js reads it: a plain key is
/// `Authorization: Bearer <key>`; "Name: value" (name, colon, space) is that header as is.
fn auth_header(key: &str) -> Option<(header::HeaderName, HeaderValue)> {
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    if let Some((name, value)) = key.split_once(':') {
        let named = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        if named && value.starts_with(char::is_whitespace) && !value.trim().is_empty() {
            let name = header::HeaderName::from_bytes(name.as_bytes()).ok()?;
            return Some((name, HeaderValue::from_str(value.trim()).ok()?));
        }
    }
    Some((header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {key}")).ok()?))
}

/// `mcp_sse` is the MCP URL when this is the MCP endpoint, whose event stream names the
/// URL to post messages to: that gets rewritten to go through the relay too.
async fn relay(ctx: &Ctx, req: Request, target: String, api_key: Option<&str>, mcp_sse: Option<&str>) -> Response {
    let (parts, body) = req.into_parts();
    let mut headers = reqwest::header::HeaderMap::new();
    for (k, v) in parts.headers.iter() {
        if matches!(k.as_str(), "host" | "origin" | "referer" | "connection" | "cookie" | "accept-encoding") {
            continue;
        }
        headers.append(k.clone(), v.clone());
    }
    if let Some((name, value)) = api_key.and_then(auth_header) {
        headers.insert(name, value);   // the app's key, not whatever the page sent
    }
    let mut request = ctx.client.request(parts.method.clone(), &target).headers(headers);
    if parts.method != Method::GET && parts.method != Method::HEAD {
        request = request.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    let resp = match request.send().await {
        Ok(r) => r,
        Err(e) => return text(StatusCode::BAD_GATEWAY, &format!("Facet couldn't reach {target}: {e}")),
    };

    let is_sse = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    let rewrite = is_sse && mcp_sse.is_some();
    let mut out = Response::builder().status(resp.status());
    for (k, v) in resp.headers() {
        let name = k.as_str();
        if matches!(name, "connection" | "transfer-encoding" | "keep-alive")
            || name.starts_with("access-control-")
            || (rewrite && name == "content-length")
        {
            continue;
        }
        out = out.header(k, v);
    }
    let upstream = Box::pin(resp.bytes_stream().map_err(std::io::Error::other));
    let body = match mcp_sse.filter(|_| rewrite) {
        Some(url) => Body::from_stream(rewrite_endpoint(upstream, url.to_string())),
        None => Body::from_stream(upstream),
    };
    out.body(body).unwrap()
}

/// Passes an MCP event stream through line by line, pointing its `endpoint` event at the relay.
fn rewrite_endpoint<S>(upstream: S, mcp_url: String) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send
where
    S: Stream<Item = Result<Bytes, std::io::Error>> + Send + Unpin + 'static,
{
    stream::unfold((upstream, Vec::<u8>::new(), false, mcp_url, false), |(mut up, mut buf, mut endpoint, mcp, done)| async move {
        if done {
            return None;
        }
        loop {
            if let Some(i) = buf.iter().position(|&b| b == b'\n') {
                let raw: Vec<u8> = buf.drain(..=i).collect();
                let line = String::from_utf8_lossy(&raw).into_owned();
                let bare = line.trim_end_matches(['\r', '\n']);
                let out = if let Some(name) = bare.strip_prefix("event:") {
                    endpoint = name.trim() == "endpoint";
                    line
                } else if endpoint && bare.starts_with("data:") {
                    endpoint = false;
                    format!("data: {}\n", relay_path(bare[5..].trim(), &mcp))
                } else {
                    if bare.is_empty() {
                        endpoint = false;
                    }
                    line
                };
                return Some((Ok(Bytes::from(out)), (up, buf, endpoint, mcp, false)));
            }
            match up.next().await {
                Some(Ok(chunk)) => buf.extend_from_slice(&chunk),
                Some(Err(e)) => return Some((Err(e), (up, buf, endpoint, mcp, true))),
                None if buf.is_empty() => return None,
                None => {
                    let rest = Bytes::from(std::mem::take(&mut buf));
                    return Some((Ok(rest), (up, buf, endpoint, mcp, true)));
                }
            }
        }
    })
}

/// "/mcp/message?sessionId=…" (or a full URL on the MCP server) -> the same path via the relay.
fn relay_path(endpoint: &str, mcp_url: &str) -> String {
    let Ok(base) = reqwest::Url::parse(mcp_url) else { return endpoint.to_string() };
    let Ok(abs) = base.join(endpoint) else { return endpoint.to_string() };
    if abs.origin() != base.origin() {
        return endpoint.to_string();
    }
    let mut p = format!("/_api/mcp-origin{}", abs.path());
    if let Some(q) = abs.query() {
        p.push('?');
        p.push_str(q);
    }
    p
}

/// The "enable Serve" link `tailscale serve` prints, unless it has since gone live.
fn enable_link(log: &str) -> Option<String> {
    if log.contains("Available within your tailnet") || log.contains("Available on the internet") {
        return None;
    }
    log.split_whitespace().find(|w| w.starts_with("https://login.tailscale.com/")).map(str::to_string)
}

fn text(status: StatusCode, msg: &str) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from(msg.to_string()))
        .unwrap()
}

fn config_path(app: &AppHandle) -> PathBuf {
    app.path().app_config_dir().unwrap_or_else(|_| PathBuf::from(".")).join("share.json")
}

/// The private IPv4 addresses other devices can reach, skipping VPN and VM adapters.
pub(crate) fn lan_ips() -> Vec<IpAddr> {
    let skip = ["vethernet", "wsl", "docker", "virtualbox", "vmware", "hyper-v", "tailscale", "utun", "zerotier"];
    let mut ips: Vec<IpAddr> = local_ip_address::list_afinet_netifas()
        .unwrap_or_default()
        .into_iter()
        .filter(|(name, _)| !skip.iter().any(|s| name.to_lowercase().contains(s)))
        .filter_map(|(_, ip)| match ip {
            IpAddr::V4(v4) if v4.is_private() && !v4.is_loopback() => Some(ip),
            _ => None,
        })
        .collect();
    ips.sort_by_key(|ip| !ip.to_string().starts_with("192.168."));
    ips.dedup();
    ips
}

/// A self-signed certificate for this computer's addresses, kept between runs and remade
/// when the addresses change.
fn certificate(app: &AppHandle, names: &[String]) -> Result<(Vec<u8>, Vec<u8>), String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let (cert_p, key_p, names_p) = (dir.join("share-cert.pem"), dir.join("share-key.pem"), dir.join("share-names.txt"));
    let want = names.join(",");
    if std::fs::read_to_string(&names_p).ok().as_deref() == Some(want.as_str()) {
        if let (Ok(c), Ok(k)) = (std::fs::read(&cert_p), std::fs::read(&key_p)) {
            return Ok((c, k));
        }
    }
    let made = rcgen::generate_simple_self_signed(names.to_vec()).map_err(|e| format!("Couldn't make a certificate: {e}"))?;
    let (cert, key) = (made.cert.pem().into_bytes(), made.key_pair.serialize_pem().into_bytes());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(&cert_p, &cert).map_err(|e| e.to_string())?;
    std::fs::write(&key_p, &key).map_err(|e| e.to_string())?;
    std::fs::write(&names_p, want).map_err(|e| e.to_string())?;
    Ok((cert, key))
}

fn tailscale_bin() -> Option<PathBuf> {
    let candidates = [
        "tailscale",
        r"C:\Program Files\Tailscale\tailscale.exe",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/bin/tailscale",
        "/usr/local/bin/tailscale",
    ];
    candidates
        .iter()
        .find(|c| hidden(Command::new(c)).arg("version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success()))
        .map(PathBuf::from)
}

/// No console window flashing up on Windows when running the Tailscale CLI.
fn hidden(mut cmd: Command) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn qr_svg(url: &str) -> String {
    use qrcode::render::svg;
    qrcode::QrCode::new(url.as_bytes())
        .map(|code| {
            code.render::<svg::Color>()
                .min_dimensions(220, 220)
                .quiet_zone(true)
                .dark_color(svg::Color("#000000"))
                .light_color(svg::Color("#ffffff"))
                .build()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{auth_header, server_path};

    #[test]
    fn reads_keys_like_the_page_does() {
        let h = |k: &str| auth_header(k).map(|(n, v)| (n.to_string(), v.to_str().unwrap().to_string()));
        assert_eq!(h(""), None);
        assert_eq!(h("  "), None);
        assert_eq!(h("sk-abc"), Some(("authorization".into(), "Bearer sk-abc".into())));
        assert_eq!(h("X-API-Key: s3cret"), Some(("x-api-key".into(), "s3cret".into())));
        assert_eq!(h("Authorization: Basic dTpw"), Some(("authorization".into(), "Basic dTpw".into())));
        // No space after the colon, or not a header name: a plain key.
        assert_eq!(h("user:pass"), Some(("authorization".into(), "Bearer user:pass".into())));
        assert_eq!(h("my key: x"), Some(("authorization".into(), "Bearer my key: x".into())));
    }

    #[test]
    fn picks_the_server_from_the_path() {
        assert_eq!(server_path("/2/chat/completions"), (2, "/chat/completions"));
        assert_eq!(server_path("/0/models"), (0, "/models"));
        assert_eq!(server_path("/1"), (1, ""));
        assert_eq!(server_path("/chat/completions"), (0, "/chat/completions"));
        assert_eq!(server_path(""), (0, ""));
    }
}
