use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::OnceCell as AsyncOnceCell;
use tracing::{debug, warn};
use url::Url;

use crate::error::{ErrorCode, Result, YtrustError};
use crate::format::FormatSelection;
use crate::http::RequestConfig;
use crate::sync::MutexExt;
use crate::youtube::{self, Format, VideoInfo};

const SOLVER_TIMEOUT: Duration = Duration::from_secs(30);
const SOLVER_SERVER: &str = include_str!("../node/solver/server.js");
const SOLVER_INDEX: &str = include_str!("../node/solver/index.js");
const SOLVER_BUNDLE: &str = include_str!("../node/solver/solver.min.js");

#[derive(Default, Debug)]
pub struct SolveReport {
    pub attempted: bool,
    pub runtime_missing: bool,
    pub unresolved: usize,
    pub error: Option<String>,
}

pub struct ChallengeSolver {
    runtime: AsyncOnceCell<Option<String>>,
    explicit: bool,
    spec: Option<String>,
    cache: Mutex<SolverCache>,
    server: tokio::sync::Mutex<Option<SolverServer>>,
}

struct SolverServer {
    _child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<tokio::process::ChildStdout>,
}

#[derive(Default)]
struct SolverCache {
    preprocessed: HashMap<String, (Instant, String)>,
    sig: HashMap<(String, String), String>,
    n: HashMap<(String, String), String>,
}

const SOLVER_CACHE_ENTRIES: usize = 1024;
const PREPROCESSED_CACHE_ENTRIES: usize = 4;
const PREPROCESSED_DISK_ENTRIES: usize = 8;
const PREPROCESSED_DISK_MAX_BYTES: u64 = 64 * 1024 * 1024;

fn hex_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn solver_cache_version() -> &'static str {
    static VERSION: LazyLock<String> = LazyLock::new(|| {
        let digest = hex_digest(SOLVER_BUNDLE.as_bytes());
        digest[..16].to_string()
    });
    &VERSION
}

fn preprocessed_cache_enabled() -> bool {
    !std::env::var("YTRUST_NO_PLAYER_CACHE")
        .ok()
        .is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

fn preprocessed_cache_base() -> Option<PathBuf> {
    if !preprocessed_cache_enabled() {
        return None;
    }
    if let Ok(dir) = std::env::var("YTRUST_PLAYER_CACHE_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    dirs::cache_dir().map(|dir| dir.join("ytrust").join("player-cache"))
}

fn preprocessed_cache_path(player_url: &str) -> Option<PathBuf> {
    let base = preprocessed_cache_base()?;
    Some(base.join(solver_cache_version()).join(format!(
        "{}.preprocessed",
        hex_digest(player_url.as_bytes())
    )))
}

fn read_preprocessed_file(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > PREPROCESSED_DISK_MAX_BYTES {
        return None;
    }
    let value = std::fs::read_to_string(path).ok()?;
    (!value.is_empty()).then_some(value)
}

fn prune_preprocessed_cache(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("preprocessed") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok();
        files.push((modified, path));
    }
    if files.len() <= PREPROCESSED_DISK_ENTRIES {
        return;
    }
    files.sort_by_key(|a| a.0);
    let mut remaining = files.len();
    for (_, path) in files {
        if remaining <= PREPROCESSED_DISK_ENTRIES {
            break;
        }
        if path == keep {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            remaining -= 1;
        }
    }
}

fn write_preprocessed_file(path: &Path, value: &str) {
    if value.is_empty() || value.len() as u64 > PREPROCESSED_DISK_MAX_BYTES {
        return;
    }
    let Some(parent) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "preprocessed".to_string());
    let temp = parent.join(format!(".{file_name}.tmp.{}", std::process::id()));
    if std::fs::write(&temp, value).is_err() {
        let _ = std::fs::remove_file(&temp);
        return;
    }
    if std::fs::rename(&temp, path).is_err() {
        let _ = std::fs::remove_file(path);
        if std::fs::rename(&temp, path).is_err() {
            let _ = std::fs::remove_file(&temp);
            return;
        }
    }
    prune_preprocessed_cache(parent, path);
}

fn load_preprocessed_cache(player_url: &str) -> Option<String> {
    read_preprocessed_file(&preprocessed_cache_path(player_url)?)
}

fn store_preprocessed_cache(player_url: &str, value: &str) {
    if let Some(path) = preprocessed_cache_path(player_url) {
        write_preprocessed_file(&path, value);
    }
}

fn remove_preprocessed_cache(player_url: &str) {
    if let Some(path) = preprocessed_cache_path(player_url) {
        let _ = std::fs::remove_file(path);
    }
}

struct CipherParams {
    url: String,
    s: Option<String>,
    sp: String,
}

#[derive(Serialize)]
struct SolverInput<'a> {
    player: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    preprocessed: Option<&'a str>,
    requests: &'a [SolverRequest],
}

#[derive(Serialize, Deserialize, Debug)]
struct SolverRequest {
    #[serde(rename = "type")]
    kind: String,
    challenges: Vec<String>,
}

#[derive(Deserialize)]
struct SolverOutput {
    #[serde(rename = "type")]
    kind: String,
    responses: Option<Vec<SolverResponse>>,
    preprocessed_player: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct SolverResponse {
    #[serde(rename = "type")]
    kind: String,
    data: Option<HashMap<String, Option<String>>>,
}

impl ChallengeSolver {
    pub async fn new(spec: Option<&str>) -> Result<Self> {
        let disabled = spec.is_some_and(|spec| {
            let spec = spec.trim();
            spec.eq_ignore_ascii_case("none") || spec.eq_ignore_ascii_case("off")
        });
        if disabled {
            return Ok(Self {
                runtime: AsyncOnceCell::from(None),
                explicit: false,
                spec: None,
                cache: Mutex::new(SolverCache::default()),
                server: tokio::sync::Mutex::new(None),
            });
        }

        let explicit = spec.is_some();
        let solver = Self {
            runtime: AsyncOnceCell::new(),
            explicit,
            spec: spec.map(str::to_string),
            cache: Mutex::new(SolverCache::default()),
            server: tokio::sync::Mutex::new(None),
        };
        if explicit {
            // Probe early only when the user explicitly requested a runtime so
            // a typo fails before any network work. The default Node probe is
            // lazy and costs nothing for metadata-only runs.
            let runtime = solver.probe().await;
            if runtime.is_none() {
                return Err(YtrustError::coded(
                    ErrorCode::InvalidInput,
                    "no usable JavaScript runtime found; install Node.js 26+ or pass --js-runtimes node:<path>",
                ));
            }
            let _ = solver.runtime.set(runtime);
        }
        Ok(solver)
    }

    async fn probe(&self) -> Option<String> {
        let candidates: Vec<String> = self
            .spec
            .as_deref()
            .map(|spec| {
                spec.split(',')
                    .map(str::trim)
                    .filter(|candidate| !candidate.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_else(|| vec!["node".to_string()]);

        for candidate in candidates {
            if let Some(found) = probe_runtime(&candidate).await {
                return Some(found);
            }
        }
        None
    }

    async fn runtime(&self) -> Option<&str> {
        let runtime = self
            .runtime
            .get_or_init(|| async {
                let runtime = self.probe().await;
                if let Some(runtime) = &runtime {
                    debug!("challenge solver runtime: {runtime}");
                } else if self.explicit {
                    warn!("no usable JavaScript runtime found");
                } else {
                    debug!("no JavaScript runtime found; ciphered formats will be skipped");
                }
                runtime
            })
            .await;
        runtime.as_deref()
    }

    pub async fn solve_formats(
        &self,
        info: &mut VideoInfo,
        config: &RequestConfig,
    ) -> Result<SolveReport> {
        self.solve_internal(info, None, config).await
    }

    /// Solve challenges only for the formats selected for download.
    ///
    /// Challenge values are still applied to every format, but the solver
    /// requests and player-JS work are limited to the formats the caller is
    /// going to download.
    pub async fn solve_selection(
        &self,
        info: &mut VideoInfo,
        selection: &FormatSelection,
        config: &RequestConfig,
    ) -> Result<SolveReport> {
        self.solve_internal(info, Some(selection), config).await
    }

    async fn solve_internal(
        &self,
        info: &mut VideoInfo,
        selection: Option<&FormatSelection>,
        config: &RequestConfig,
    ) -> Result<SolveReport> {
        let mut report = SolveReport::default();
        let selected_formats: Vec<&Format> = selection
            .map(|selection| {
                selection
                    .video
                    .iter()
                    .chain(selection.audios.iter())
                    .collect()
            })
            .unwrap_or_default();
        let needs = if selection.is_some() {
            selected_formats
                .iter()
                .any(|format| format.needs_challenge())
        } else {
            needs_challenges(info)
        };
        if !needs {
            return Ok(report);
        }
        let Some(runtime) = self.runtime().await else {
            report.runtime_missing = true;
            warn!("ciphered formats require a JavaScript runtime (Node.js 26+)");
            return Ok(report);
        };

        let player_url = match info.player_js_url.clone() {
            Some(url) => url,
            None => match youtube::player_js_url(&info.id, config).await {
                Ok(url) => {
                    info.player_js_url = Some(url.clone());
                    url
                }
                Err(error) => {
                    report.error = Some(format!("could not resolve player JS URL: {error}"));
                    warn!("{}", report.error.as_deref().unwrap_or_default());
                    return Ok(report);
                }
            },
        };

        let (requests, sig_challenges, n_challenges) = if selection.is_some() {
            collect_requests(selected_formats.iter().copied(), &player_url, &self.cache)
        } else {
            collect_requests(info.formats.iter(), &player_url, &self.cache)
        };
        debug!(
            "challenge solve: player={}, sig={}, n={}, selected_only={}",
            player_url,
            sig_challenges.len(),
            n_challenges.len(),
            selection.is_some()
        );
        let mut sig_values = cached_values(&self.cache, &player_url, true);
        let mut n_values = cached_values(&self.cache, &player_url, false);

        if !requests.is_empty() {
            let cached = {
                let mut cache = self.cache.lock_unpoisoned();
                cache
                    .preprocessed
                    .get_mut(&player_url)
                    .map(|(used_at, value)| {
                        *used_at = Instant::now();
                        value.clone()
                    })
            };
            let preprocessed = match cached {
                Some(value) => Some(value),
                None => match load_preprocessed_cache(&player_url) {
                    Some(value) => {
                        let mut cache = self.cache.lock_unpoisoned();
                        remember_preprocessed(&mut cache, &player_url, value.clone());
                        Some(value)
                    }
                    None => None,
                },
            };
            // The preprocessed player is all the solver needs. Fetching the
            // multi-megabyte raw source as well is pure overhead.
            let source = if preprocessed.is_some() {
                None
            } else {
                match youtube::player_source(&player_url, config).await {
                    Ok(source) => Some(source),
                    Err(error) => {
                        self.invalidate_preprocessed(&player_url);
                        youtube::forget_player_source(&player_url);
                        youtube::forget_player_js_url();
                        report.error = Some(format!("could not fetch player JS: {error}"));
                        warn!("{}", report.error.as_deref().unwrap_or_default());
                        report.unresolved = apply_values(info, &sig_values, &n_values);
                        return Ok(report);
                    }
                }
            };
            report.attempted = true;
            match self
                .run_solver(
                    runtime,
                    source.as_deref().unwrap_or_default(),
                    preprocessed.as_deref(),
                    &requests,
                )
                .await
            {
                Ok(output) => {
                    if output.kind == "error" {
                        self.invalidate_preprocessed(&player_url);
                        youtube::forget_player_source(&player_url);
                        youtube::forget_player_js_url();
                        report.error = Some(
                            output
                                .error
                                .unwrap_or_else(|| "challenge solver failed".to_string()),
                        );
                        warn!("{}", report.error.as_deref().unwrap_or_default());
                    } else {
                        if let Some(preprocessed) = output.preprocessed_player {
                            store_preprocessed_cache(&player_url, &preprocessed);
                            let mut cache = self.cache.lock_unpoisoned();
                            remember_preprocessed(&mut cache, &player_url, preprocessed);
                        }
                        if let Some(responses) = output.responses {
                            for response in responses {
                                if response.kind != "result" {
                                    continue;
                                }
                                let Some(data) = response.data else {
                                    continue;
                                };
                                for (challenge, value) in data {
                                    let Some(value) = value else {
                                        continue;
                                    };
                                    let is_sig = sig_challenges.contains(&challenge);
                                    let is_n = n_challenges.contains(&challenge);
                                    if is_sig {
                                        sig_values.insert(challenge.clone(), value.clone());
                                        let mut cache = self.cache.lock_unpoisoned();
                                        insert_bounded(
                                            &mut cache.sig,
                                            (player_url.clone(), challenge),
                                            value,
                                        );
                                    } else if is_n {
                                        debug!("n challenge {challenge} solved as {value}");
                                        n_values.insert(challenge.clone(), value.clone());
                                        let mut cache = self.cache.lock_unpoisoned();
                                        insert_bounded(
                                            &mut cache.n,
                                            (player_url.clone(), challenge),
                                            value,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                Err(error) => {
                    self.invalidate_preprocessed(&player_url);
                    youtube::forget_player_source(&player_url);
                    youtube::forget_player_js_url();
                    report.error = Some(error);
                    warn!("{}", report.error.as_deref().unwrap_or_default());
                }
            }
        }

        report.unresolved = apply_values(info, &sig_values, &n_values);
        if report.unresolved > 0 && report.error.is_none() {
            report.error = Some(format!(
                "{} format(s) still have unresolved challenges",
                report.unresolved
            ));
        }
        Ok(report)
    }
}

pub fn needs_challenges(info: &VideoInfo) -> bool {
    info.formats.iter().any(Format::needs_challenge)
}

fn insert_bounded(
    cache: &mut HashMap<(String, String), String>,
    key: (String, String),
    value: String,
) {
    if cache.len() >= SOLVER_CACHE_ENTRIES
        && !cache.contains_key(&key)
        && let Some(oldest) = cache.keys().next().cloned()
    {
        cache.remove(&oldest);
    }
    cache.insert(key, value);
}

fn remember_preprocessed(cache: &mut SolverCache, player_url: &str, value: String) {
    if cache.preprocessed.len() >= PREPROCESSED_CACHE_ENTRIES
        && !cache.preprocessed.contains_key(player_url)
        && let Some(oldest) = cache
            .preprocessed
            .iter()
            .min_by_key(|(_, (used_at, _))| *used_at)
            .map(|(key, _)| key.clone())
    {
        cache.preprocessed.remove(&oldest);
    }
    cache
        .preprocessed
        .insert(player_url.to_string(), (Instant::now(), value));
}

impl ChallengeSolver {
    fn invalidate_preprocessed(&self, player_url: &str) {
        self.cache.lock_unpoisoned().preprocessed.remove(player_url);
        remove_preprocessed_cache(player_url);
    }
}

fn collect_requests<'a>(
    formats: impl IntoIterator<Item = &'a Format>,
    player_url: &str,
    cache: &Mutex<SolverCache>,
) -> (Vec<SolverRequest>, BTreeSet<String>, BTreeSet<String>) {
    let cache = cache.lock_unpoisoned();
    let mut sig = BTreeSet::new();
    let mut n = BTreeSet::new();
    for format in formats {
        if let Some(raw) = format
            .signature_cipher
            .as_deref()
            .or(format.cipher.as_deref())
            && let Some(cipher) = parse_cipher(raw)
            && let Some(value) = cipher.s.as_deref().filter(|value| !value.is_empty())
            && !cache
                .sig
                .contains_key(&(player_url.to_string(), value.to_string()))
        {
            sig.insert(value.to_string());
        }
        let url = cipher_url(format);
        if let Some(value) = url.as_deref().and_then(|url| challenge_value(url, "n"))
            && !cache
                .n
                .contains_key(&(player_url.to_string(), value.clone()))
        {
            n.insert(value);
        }
    }
    let mut requests = Vec::new();
    if !sig.is_empty() {
        requests.push(SolverRequest {
            kind: "sig".to_string(),
            challenges: sig.iter().cloned().collect(),
        });
    }
    if !n.is_empty() {
        requests.push(SolverRequest {
            kind: "n".to_string(),
            challenges: n.iter().cloned().collect(),
        });
    }
    (requests, sig, n)
}

fn cached_values(
    cache: &Mutex<SolverCache>,
    player_url: &str,
    signature: bool,
) -> HashMap<String, String> {
    let cache = cache.lock_unpoisoned();
    let values = if signature { &cache.sig } else { &cache.n };
    values
        .iter()
        .filter(|((url, _), _)| url == player_url)
        .map(|((_, challenge), value)| (challenge.clone(), value.clone()))
        .collect()
}

fn apply_values(
    info: &mut VideoInfo,
    sig_values: &HashMap<String, String>,
    n_values: &HashMap<String, String>,
) -> usize {
    let mut unresolved = 0;
    for format in &mut info.formats {
        let cipher = format
            .signature_cipher
            .as_deref()
            .or(format.cipher.as_deref())
            .and_then(parse_cipher);
        let mut format_unresolved = false;
        if let Some(cipher) = cipher {
            match cipher.s.as_deref().filter(|value| !value.is_empty()) {
                Some(challenge) => match sig_values.get(challenge) {
                    Some(signature) => {
                        if let Some(url) = set_query_param(&cipher.url, &cipher.sp, signature) {
                            format.url = url;
                            format.signature_cipher = None;
                            format.cipher = None;
                        } else {
                            format_unresolved = true;
                        }
                    }
                    None => format_unresolved = true,
                },
                None => {
                    format.url = cipher.url;
                    format.signature_cipher = None;
                    format.cipher = None;
                }
            }
        }

        if format.url.is_empty() {
            if format.signature_cipher.is_some() || format.cipher.is_some() {
                format_unresolved = true;
            }
        } else if let Some(challenge) = challenge_value(&format.url, "n") {
            match n_values.get(&challenge) {
                Some(value) => {
                    if let Some(url) = set_query_param(&format.url, "n", value) {
                        format.url = url;
                    } else {
                        format_unresolved = true;
                    }
                }
                None => format_unresolved = true,
            }
        }

        format.needs_challenge = format_unresolved;
        if format_unresolved {
            unresolved += 1;
        }
    }
    unresolved
}

fn cipher_url(format: &Format) -> Option<String> {
    if !format.url.is_empty() {
        return Some(format.url.clone());
    }
    format
        .signature_cipher
        .as_deref()
        .or(format.cipher.as_deref())
        .and_then(parse_cipher)
        .map(|cipher| cipher.url)
}

fn parse_cipher(raw: &str) -> Option<CipherParams> {
    let parsed = Url::parse(&format!("https://www.youtube.com/?{raw}")).ok()?;
    let mut url = None;
    let mut s = None;
    let mut sp = "signature".to_string();
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "url" => url = Some(value.into_owned()),
            "s" => s = Some(value.into_owned()),
            "sp" => sp = value.into_owned(),
            _ => {}
        }
    }
    Some(CipherParams { url: url?, s, sp })
}

fn challenge_value(raw: &str, key: &str) -> Option<String> {
    Url::parse(raw)
        .ok()?
        .query_pairs()
        .find(|(candidate, _)| candidate == key)
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty())
}

fn set_query_param(raw: &str, key: &str, value: &str) -> Option<String> {
    let (base, query) = raw.split_once('?').unwrap_or((raw, ""));
    let encoded = encode_query_value(value);
    let mut result = String::with_capacity(raw.len() + encoded.len() + key.len() + 2);
    result.push_str(base);
    result.push('?');
    let mut first = true;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        if pair.split_once('=').map(|(candidate, _)| candidate) == Some(key) {
            continue;
        }
        if !first {
            result.push('&');
        }
        result.push_str(pair);
        first = false;
    }
    if !first {
        result.push('&');
    }
    result.push_str(key);
    result.push('=');
    result.push_str(&encoded);
    Some(result)
}

fn encode_query_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            let _ = write!(encoded, "{byte:02X}");
        }
    }
    encoded
}

async fn probe_runtime(raw: &str) -> Option<String> {
    let command = raw
        .strip_prefix("node:")
        .filter(|path| !path.is_empty())
        .unwrap_or(raw);
    if command.is_empty() {
        return None;
    }
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(command)
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy_owned(output.stdout);
    let major = version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok())?;
    (major >= 26).then(|| command.to_string())
}

impl ChallengeSolver {
    async fn run_solver(
        &self,
        runtime: &str,
        player: &str,
        preprocessed: Option<&str>,
        requests: &[SolverRequest],
    ) -> std::result::Result<SolverOutput, String> {
        let dir = solver_dir()?;
        debug!(
            "solver input: player={} bytes, preprocessed={}, requests={}",
            player.len(),
            preprocessed.is_some(),
            requests.len()
        );
        let mut input = serde_json::to_vec(&SolverInput {
            player,
            preprocessed,
            requests,
        })
        .map_err(|error| format!("could not encode solver input: {error}"))?;
        input.push(b'\n');

        let mut server = self.server.lock().await;
        let mut last_error = String::from("challenge solver failed");
        for attempt in 0..2 {
            if server.is_none() {
                match SolverServer::spawn(runtime, &dir).await {
                    Ok(spawned) => *server = Some(spawned),
                    Err(error) => {
                        last_error = error;
                        continue;
                    }
                }
            }
            let Some(process) = server.as_mut() else {
                continue;
            };
            let result = tokio::time::timeout(SOLVER_TIMEOUT, async {
                process
                    .stdin
                    .write_all(&input)
                    .await
                    .map_err(|error| format!("could not write solver input: {error}"))?;
                process
                    .stdin
                    .flush()
                    .await
                    .map_err(|error| format!("could not flush solver input: {error}"))?;
                let mut line = String::new();
                let read = process
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|error| format!("could not read solver output: {error}"))?;
                if read == 0 {
                    return Err("solver process exited unexpectedly".to_string());
                }
                serde_json::from_str::<SolverOutput>(&line)
                    .map_err(|error| format!("could not decode solver output: {error}"))
            })
            .await;
            match result {
                Ok(Ok(output)) => return Ok(output),
                Ok(Err(error)) => {
                    last_error = error;
                    *server = None;
                    if attempt == 0 {
                        continue;
                    }
                }
                Err(_) => {
                    *server = None;
                    return Err(format!(
                        "challenge solver timed out after {}s",
                        SOLVER_TIMEOUT.as_secs()
                    ));
                }
            }
        }
        Err(last_error)
    }
}

impl SolverServer {
    async fn spawn(runtime: &str, dir: &Path) -> std::result::Result<Self, String> {
        let mut child = tokio::process::Command::new(runtime)
            .arg(dir.join("server.js"))
            .current_dir(dir)
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| format!("could not start JavaScript runtime: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "solver stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "solver stdout unavailable".to_string())?;
        Ok(Self {
            _child: child,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }
}

fn solver_dir() -> std::result::Result<PathBuf, String> {
    static DIR: LazyLock<std::result::Result<tempfile::TempDir, String>> = LazyLock::new(|| {
        let dir = tempfile::tempdir().map_err(|error| format!("temp dir failed: {error}"))?;
        for (name, contents) in [
            ("package.json", "{\"type\":\"module\"}"),
            ("server.js", SOLVER_SERVER),
            ("index.js", SOLVER_INDEX),
            ("solver.min.js", SOLVER_BUNDLE),
        ] {
            std::fs::write(dir.path().join(name), contents)
                .map_err(|error| format!("could not write {name}: {error}"))?;
        }
        Ok(dir)
    });
    match &*DIR {
        Ok(dir) => Ok(dir.path().to_path_buf()),
        Err(error) => Err(error.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    use crate::youtube::Format;

    fn base_format(url: &str) -> Format {
        Format {
            itag: 251,
            url: url.to_string(),
            signature_cipher: None,
            cipher: None,
            container: "webm".to_string(),
            video_codec: None,
            audio_codec: Some("opus".to_string()),
            has_video: false,
            has_audio: true,
            width: None,
            height: None,
            fps: None,
            bitrate: 128_000,
            audio_bitrate: Some(128_000),
            content_length: Some(1_000),
            quality_label: None,
            is_hls: false,
            is_live: false,
            audio_track_name: None,
            audio_track_id: None,
            audio_is_default: true,
            language: Some("en".to_string()),
            needs_challenge: false,
            user_agent: "test",
        }
    }

    #[test]
    fn preprocessed_disk_cache_roundtrips_and_matches_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("player.preprocessed");
        assert!(read_preprocessed_file(&path).is_none());
        write_preprocessed_file(&path, "first");
        assert_eq!(read_preprocessed_file(&path).as_deref(), Some("first"));
        write_preprocessed_file(&path, "second");
        assert_eq!(read_preprocessed_file(&path).as_deref(), Some("second"));

        assert_eq!(solver_cache_version().len(), 16);
        let manifest = include_str!("../node/solver/manifest.json");
        assert!(manifest.contains(solver_cache_version()));
    }

    #[test]
    fn parses_cipher_parameters() {
        let cipher = parse_cipher(
            "s=abc&sp=sig&url=https%3A%2F%2Frr1---sn-test.googlevideo.com%2Fvideoplayback%3Fexpire%3D42",
        )
        .unwrap();
        assert_eq!(cipher.s.as_deref(), Some("abc"));
        assert_eq!(cipher.sp, "sig");
        assert!(cipher.url.contains("expire=42"));
    }

    #[test]
    fn replaces_query_parameters() {
        let url = set_query_param(
            "https://rr1.googlevideo.com/videoplayback?expire=42&n=old",
            "n",
            "new value",
        )
        .unwrap();
        let url = Url::parse(&url).unwrap();
        assert_eq!(
            url.query_pairs().find(|(key, _)| key == "n").unwrap().1,
            "new value"
        );
        assert!(url.query_pairs().any(|(key, _)| key == "expire"));
    }

    #[test]
    fn preserves_raw_query_bytes_when_replacing() {
        let url = set_query_param(
            "https://rr1.googlevideo.com/videoplayback?expire=42&x=a%2Fb&n=old&y=1",
            "n",
            "abc",
        )
        .unwrap();
        assert_eq!(
            url,
            "https://rr1.googlevideo.com/videoplayback?expire=42&x=a%2Fb&y=1&n=abc"
        );
        let url = set_query_param(
            "https://rr1.googlevideo.com/videoplayback?expire=42",
            "sig",
            "a b",
        )
        .unwrap();
        assert!(url.ends_with("&sig=a%20b"));
    }

    #[test]
    fn applies_signature_and_n_challenges() {
        let mut format = base_format("https://rr1.googlevideo.com/videoplayback?expire=42&n=old");
        format.signature_cipher =
            Some("s=abc&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fexpire%3D42%26n%3Dold".to_string());
        format.url.clear();
        let mut info = VideoInfo {
            id: "dQw4w9WgXcQ".to_string(),
            title: "test".to_string(),
            uploader: String::new(),
            channel: String::new(),
            channel_id: String::new(),
            webpage_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ".to_string(),
            description: String::new(),
            duration_secs: Some(10),
            view_count: None,
            upload_date: String::new(),
            is_live: false,
            thumbnails: Vec::new(),
            subtitles: Vec::new(),
            automatic_captions: Vec::new(),
            formats: vec![format],
            hls_manifest_url: None,
            player_js_url: Some("https://www.youtube.com/player.js".to_string()),
        };
        assert!(needs_challenges(&info));
        let unresolved = apply_values(
            &mut info,
            &HashMap::from([("abc".to_string(), "solved".to_string())]),
            &HashMap::from([("old".to_string(), "fresh".to_string())]),
        );
        assert_eq!(unresolved, 0);
        let format = &info.formats[0];
        assert!(format.signature_cipher.is_none());
        let url = Url::parse(&format.url).unwrap();
        let pairs: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("sig").map(String::as_str), Some("solved"));
        assert_eq!(pairs.get("n").map(String::as_str), Some("fresh"));
        assert!(!format.needs_challenge);
    }

    #[test]
    fn reports_unresolved_cipher() {
        let mut format = base_format("");
        format.signature_cipher =
            Some("s=abc&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback".to_string());
        let mut info = VideoInfo {
            id: "x".to_string(),
            title: "x".to_string(),
            uploader: String::new(),
            channel: String::new(),
            channel_id: String::new(),
            webpage_url: "https://www.youtube.com/watch?v=x".to_string(),
            description: String::new(),
            duration_secs: None,
            view_count: None,
            upload_date: String::new(),
            is_live: false,
            thumbnails: Vec::new(),
            subtitles: Vec::new(),
            automatic_captions: Vec::new(),
            formats: vec![format],
            hls_manifest_url: None,
            player_js_url: None,
        };
        assert_eq!(apply_values(&mut info, &HashMap::new(), &HashMap::new()), 1);
        assert!(info.formats[0].needs_challenge);
    }
}
