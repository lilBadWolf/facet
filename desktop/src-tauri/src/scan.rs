//! Find model servers on the local network: every address of this computer's networks, on the
//! ports OpenAI-compatible servers usually use, asked for `/v1/models`. A browser page can't
//! probe other machines like this, so the app does it and hands the page the list.
//!
//! Two passes, both concurrent: a quick TCP connect to see what's listening, then a model
//! list from just those. A /24 takes a second or two.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::Duration,
};

use futures_util::{stream, StreamExt};
use serde::Serialize;

/// omlx and LM Studio, vLLM and MLX servers, llama.cpp, Kokoro-FastAPI, Ollama.
const PORTS: [u16; 5] = [1234, 8000, 8080, 8880, 11434];
const CONNECT: Duration = Duration::from_millis(400);
const ASK: Duration = Duration::from_secs(3);
const AT_ONCE: usize = 256;

#[derive(Clone, Debug, Serialize)]
pub struct Found {
    /// The server's API base, e.g. http://192.168.1.50:1234/v1
    pub url: String,
    /// Its /models entries as the server sent them (id, model_type, …).
    pub models: Vec<serde_json::Value>,
}

/// Every address on this computer's IPv4 networks (each /24), plus localhost.
fn hosts() -> Vec<Ipv4Addr> {
    let mut hosts: Vec<Ipv4Addr> = vec![Ipv4Addr::LOCALHOST];
    for ip in crate::share::lan_ips() {
        if let IpAddr::V4(v4) = ip {
            let [a, b, c, _] = v4.octets();
            hosts.extend((1..=254).map(|d| Ipv4Addr::new(a, b, c, d)));
        }
    }
    hosts.sort();
    hosts.dedup();
    hosts
}

/// Which of these host:port pairs accept a TCP connection.
async fn listening(ports: &[u16]) -> Vec<SocketAddr> {
    let targets: Vec<SocketAddr> =
        hosts().iter().flat_map(|h| ports.iter().map(move |p| SocketAddr::new(IpAddr::V4(*h), *p))).collect();
    stream::iter(targets)
        .map(|addr| async move {
            matches!(tokio::time::timeout(CONNECT, tokio::net::TcpStream::connect(addr)).await, Ok(Ok(_)))
                .then_some(addr)
        })
        .buffer_unordered(AT_ONCE)
        .filter_map(|a| async move { a })
        .collect()
        .await
}

pub async fn scan() -> Vec<Found> {
    let open = listening(&PORTS).await;

    let client = match reqwest::Client::builder().timeout(ASK).build() {
        Ok(c) => c,
        Err(_) => return vec![],
    };
    let mut found: Vec<Found> = stream::iter(open)
        .map(|addr| {
            let client = client.clone();
            async move {
                let base = format!("http://{addr}/v1");
                let body = client.get(format!("{base}/models")).send().await.ok()?.bytes().await.ok()?;
                let json: serde_json::Value = serde_json::from_slice(&body).ok()?;
                let models = json.get("data")?.as_array()?.clone();
                (!models.is_empty()).then_some(Found { url: base, models })
            }
        })
        .buffer_unordered(32)
        .filter_map(|f| async move { f })
        .collect()
        .await;
    found = dedupe_local(found);
    found.sort_by(|a, b| a.url.cmp(&b.url));
    found
}

#[derive(Clone, Debug, Serialize)]
pub struct Device {
    /// Its address, e.g. 192.168.1.60
    pub address: String,
    /// Its /api/info (personas, storage used and total, …).
    pub info: serde_json::Value,
}

/// Find Facet boards, EyeBots and SenseBots: port 80, asked for /api/info, which answers
/// {"device":"facet" | "eyebot" | "sensebot", …}. Studio sends personas to the Facet picked; the
/// Devices page lists the others on their own tabs.
pub async fn scan_devices() -> Vec<Device> {
    let open = listening(&[80]).await;
    let client = match reqwest::Client::builder().timeout(ASK).build() {
        Ok(c) => c,
        Err(_) => return vec![],
    };
    let mut found: Vec<Device> = stream::iter(open)
        .map(|addr| {
            let client = client.clone();
            async move {
                let body = client.get(format!("http://{addr}/api/info")).send().await.ok()?.bytes().await.ok()?;
                let info: serde_json::Value = serde_json::from_slice(&body).ok()?;
                matches!(info.get("device")?.as_str()?, "facet" | "eyebot" | "sensebot").then(|| Device { address: addr.ip().to_string(), info })
            }
        })
        .buffer_unordered(32)
        .filter_map(|f| async move { f })
        .collect()
        .await;
    found.sort_by(|a, b| a.address.cmp(&b.address));
    found
}

/// This computer's own servers answer twice, at 127.0.0.1 and at its LAN address: keep the
/// LAN one (same port, same models), which other devices and a shared page can use too.
fn dedupe_local(found: Vec<Found>) -> Vec<Found> {
    let ids = |f: &Found| {
        let mut v: Vec<String> =
            f.models.iter().filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(str::to_string)).collect();
        v.sort();
        v
    };
    let port = |f: &Found| f.url.rsplit_once(':').map(|(_, p)| p.to_string()).unwrap_or_default();
    let lan: Vec<(String, Vec<String>)> =
        found.iter().filter(|f| !f.url.contains("//127.0.0.1:")).map(|f| (port(f), ids(f))).collect();
    found
        .into_iter()
        .filter(|f| !(f.url.contains("//127.0.0.1:") && lan.iter().any(|(p, m)| *p == port(f) && *m == ids(f))))
        .collect()
}

#[cfg(test)]
mod tests {
    /// Scans this computer's real network: `cargo test --release -- --ignored --nocapture finds`.
    #[test]
    #[ignore]
    fn finds_servers_on_this_network() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let t = std::time::Instant::now();
        let found = rt.block_on(super::scan());
        println!("scan took {:?}", t.elapsed());
        for f in &found {
            let ids: Vec<&str> = f.models.iter().filter_map(|m| m["id"].as_str()).collect();
            println!("{}  {}", f.url, ids.join(", "));
        }
    }

    /// Finds Facet boards on this computer's real network: `cargo test --release -- --ignored --nocapture facets`.
    #[test]
    #[ignore]
    fn finds_facets_on_this_network() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let t = std::time::Instant::now();
        let found = rt.block_on(super::scan_devices());
        println!("scan took {:?}", t.elapsed());
        for d in &found {
            println!("{}  {}", d.address, d.info);
        }
    }
}
