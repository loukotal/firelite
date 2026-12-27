/// Opt in to running the same HTTP contracts against a separately built daemon.
pub fn external_url() -> Option<String> {
    let url = std::env::var("FIRELITE_CONTRACT_URL").ok()?;
    let addr: std::net::SocketAddr = url
        .strip_prefix("http://")
        .expect("HTTP only")
        .parse()
        .expect("host:port");
    assert!(addr.ip().is_loopback(), "contracts require loopback");
    Some(url)
}
