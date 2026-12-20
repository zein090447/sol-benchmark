use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::State;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const APP_REPO: &str = "zein090447/sol-benchmark";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateState {
    installing: bool,
    error: String,
    version: String,
}

include!(concat!(env!("OUT_DIR"), "/embedded_kit.rs"));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalBuild {
    id: String,
    name: String,
    path: String,
    added: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(default)]
    kit_path: String,
    #[serde(default = "default_theme")]
    theme: String,
    #[serde(default = "default_accent")]
    accent: String,
    #[serde(default = "default_lang")]
    lang: String,
    #[serde(default)]
    results_dir: String,
    #[serde(default = "default_true")]
    notify: bool,
    #[serde(default = "default_true")]
    auto_open_report: bool,
    #[serde(default)]
    local_builds: Vec<LocalBuild>,
}

fn default_theme() -> String { "light".into() }
fn default_accent() -> String { "#C6F47C".into() }
fn default_lang() -> String { "en".into() }
fn default_true() -> bool { true }

impl Default for Config {
    fn default() -> Self {
        Self {
            kit_path: String::new(),
            theme: default_theme(),
            accent: default_accent(),
            lang: default_lang(),
            results_dir: String::new(),
            notify: true,
            auto_open_report: true,
            local_builds: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct ActivityState {
    sites: Vec<Value>,
    fetched_at: String,
    fetched_ms: i64,
    error: String,
    loaded: bool,
    loading: bool,
    last_attempt: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobState {
    running: bool,
    kind: String,
    started_at: Option<String>,
    ended_at: Option<String>,
    exit_code: Option<i32>,
    log: Vec<String>,
}

struct AppState {
    root: PathBuf,
    config: Mutex<Config>,
    job: Arc<Mutex<JobState>>,
    child: Arc<Mutex<Option<Child>>>,
    update: Arc<Mutex<UpdateState>>,
    activity: Arc<Mutex<ActivityState>>,
}

const UPDATE_CHECK_PS1: &str = r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
$h = @{ 'User-Agent' = 'sol-benchmark'; 'Accept' = 'application/vnd.github+json' }
$repo = '__REPO__'
$out = [ordered]@{ latest = ''; url = ''; name = ''; size = 0; notes = ''; error = '' }
try {
  $rel = $null
  try { $rel = Invoke-RestMethod -Headers $h -Uri "https://api.github.com/repos/$repo/releases/latest" -TimeoutSec 15 } catch { $rel = $null }
  if ($rel -and $rel.tag_name) {
    $out.latest = ("$($rel.tag_name)" -replace '^v', '')
    $out.notes = "$($rel.name)"
    $asset = @($rel.assets | Where-Object { $_.name -eq 'sol-tauri.exe' } | Select-Object -First 1)
    if ($asset.Count -gt 0) {
      $out.url = "$($asset[0].browser_download_url)"
      $out.name = "$($asset[0].name)"
      $out.size = [int64]$asset[0].size
    }
  } else {
    $pkg = Invoke-RestMethod -Headers $h -Uri "https://raw.githubusercontent.com/$repo/main/package.json" -TimeoutSec 15
    if ($pkg.version) { $out.latest = "$($pkg.version)" }
  }
} catch {
  $out.error = "$($_.Exception.Message)"
}
$out | ConvertTo-Json -Compress
"#;

const UPDATE_DOWNLOAD_PS1: &str = r#"param([string]$Url, [string]$Out)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
Invoke-WebRequest -Headers @{ 'User-Agent' = 'sol-benchmark' } -Uri $Url -OutFile $Out -TimeoutSec 600
if (-not (Test-Path -LiteralPath $Out)) { throw 'Download failed' }
"#;

fn cmp_ver(a: &str, b: &str) -> std::cmp::Ordering {
    fn parts(s: &str) -> Vec<u64> {
        s.trim_start_matches('v')
            .split(|c: char| !c.is_ascii_digit())
            .filter(|x| !x.is_empty())
            .take(3)
            .map(|x| x.parse().unwrap_or(0))
            .collect()
    }
    let (pa, pb) = (parts(a), parts(b));
    for i in 0..3 {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

fn run_ps_script(
    root: &Path,
    name: &str,
    script: &str,
    args: &[String],
) -> Result<String, String> {
    let dir = root.join("updates");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(name);
    fs::write(&path, script).map_err(|e| e.to_string())?;
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        &path.to_string_lossy(),
    ]);
    for a in args {
        cmd.arg(a);
    }
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        let msg = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        };
        return Err(if msg.is_empty() {
            format!("PowerShell exited with {:?}", out.status.code())
        } else {
            msg
        });
    }
    Ok(stdout)
}

fn check_update(root: &Path) -> Value {
    let cur = VERSION;
    let script = UPDATE_CHECK_PS1.replace("__REPO__", APP_REPO);
    match run_ps_script(root, "check-update.ps1", &script, &[]) {
        Ok(out) => {
            let line = out
                .lines()
                .rev()
                .find(|l| l.trim_start().starts_with('{'))
                .unwrap_or("")
                .trim()
                .to_string();
            match serde_json::from_str::<Value>(&line) {
                Ok(v) => {
                    let latest = v.get("latest").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let available = !latest.is_empty() && cmp_ver(&latest, cur) == std::cmp::Ordering::Greater;
                    json!({
                        "current": cur,
                        "latest": latest,
                        "available": available,
                        "url": v.get("url").and_then(|x| x.as_str()).unwrap_or(""),
                        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                        "size": v.get("size").and_then(|x| x.as_u64()).unwrap_or(0),
                        "notes": v.get("notes").and_then(|x| x.as_str()).unwrap_or(""),
                        "error": v.get("error").and_then(|x| x.as_str()).unwrap_or("")
                    })
                }
                Err(_) => json!({ "current": cur, "latest": "", "available": false, "error": "bad_response" }),
            }
        }
        Err(e) => json!({ "current": cur, "latest": "", "available": false, "error": "check_failed", "message": e }),
    }
}

// Downloads the new exe, starts a small cmd that waits for this process to exit,
// copies the new exe over this one and starts it again. Exits this process on success.
fn apply_update(root: &Path, url: &str) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("Bad update URL.".into());
    }
    let dir = root.join("updates");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let new_exe = dir.join("sol-update.exe");
    let _ = fs::remove_file(&new_exe);
    let new_exe_s = new_exe.to_string_lossy().to_string();
    run_ps_script(
        root,
        "download-update.ps1",
        UPDATE_DOWNLOAD_PS1,
        &["-Url".into(), url.to_string(), "-Out".into(), new_exe_s],
    )?;
    let sz = fs::metadata(&new_exe).map(|m| m.len()).unwrap_or(0);
    if sz < 200_000 {
        let _ = fs::remove_file(&new_exe);
        return Err(format!("The update file is too small ({} bytes).", sz));
    }
    let old_exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let pid = std::process::id();
    let bat = dir.join("apply-update.cmd");
    let script = format!(
        "@echo off\r\nsetlocal\r\nset \"NEW={new}\"\r\nset \"OLD={old}\"\r\nset /a n=0\r\n:wait\r\ntasklist /FI \"PID eq {pid}\" 2>nul | find \"{pid}\" >nul\r\nif errorlevel 1 goto gone\r\nset /a n+=1\r\nif %n% GEQ 120 goto gone\r\ntimeout /t 1 /nobreak >nul\r\ngoto wait\r\n:gone\r\ncopy /Y \"%NEW%\" \"%OLD%\" >nul 2>&1\r\nif not errorlevel 1 goto copied\r\ntimeout /t 2 /nobreak >nul\r\ncopy /Y \"%NEW%\" \"%OLD%\" >nul 2>&1\r\n:copied\r\nstart \"\" \"%OLD%\"\r\ndel /Q \"%NEW%\" >nul 2>&1\r\ndel /Q \"%~f0\" >nul 2>&1\r\n",
        new = new_exe.to_string_lossy(),
        old = old_exe.to_string_lossy(),
        pid = pid
    );
    fs::write(&bat, script).map_err(|e| e.to_string())?;
    let mut cmd = Command::new("cmd.exe");
    cmd.args(["/C", "start", "", "/min", "cmd.exe", "/C", &bat.to_string_lossy()]);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.spawn().map_err(|e| e.to_string())?;
    thread::sleep(std::time::Duration::from_millis(600));
    std::process::exit(0);
}


fn app_root() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("sol-benchmark");
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        return PathBuf::from(home).join("AppData").join("Local").join("sol-benchmark");
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn ensure_app_dirs(root: &Path) {
    let kit_dir = root.join("kit");
    let logs_dir = root.join("logs");
    let data_dir = root.join("data");
    let builds_dir = root.join("builds");
    let _ = fs::create_dir_all(&kit_dir);
    let _ = fs::create_dir_all(&logs_dir);
    let _ = fs::create_dir_all(&data_dir);
    let _ = fs::create_dir_all(&builds_dir);
    for (rel, bytes) in EMBEDDED_KIT {
        let dest = kit_dir.join(rel.replace('/', "\\"));
        // Keep the user's settings and data; update code files when the app has a newer copy.
        let user_file = *rel == "config.ps1" || *rel == "queue.txt" || rel.starts_with("builds/");
        if user_file && dest.exists() {
            continue;
        }
        if dest.exists() {
            if let Ok(cur) = fs::read(&dest) {
                if cur == *bytes {
                    continue;
                }
            }
        }
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(dest, bytes);
    }
}

fn config_file(root: &Path) -> PathBuf {
    root.join("data").join("config.json")
}

fn load_config(root: &Path) -> Config {
    ensure_app_dirs(root);
    let p = config_file(root);
    let mut cfg: Config = fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if cfg.kit_path.is_empty() {
        cfg.kit_path = root.join("kit").to_string_lossy().to_string();
    }
    if cfg.results_dir.is_empty() {
        cfg.results_dir = root.join("logs").to_string_lossy().to_string();
    }
    cfg
}

fn save_config(root: &Path, cfg: &Config) {
    let p = config_file(root);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(s) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(p, s);
    }
}

fn read_text(p: &Path) -> String {
    fs::read_to_string(p).unwrap_or_default()
}

fn write_text(p: &Path, s: &str) {
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(p, s);
}

fn parse_ps1_var(text: &str, name: &str) -> String {
    let prefix = format!("${}", name);
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix(&prefix) {
            let rest = rest.trim_start();
            if let Some(rest) = rest.strip_prefix('=') {
                let rest = rest.trim_start();
                if let Some(inner) = rest.strip_prefix('\'') {
                    if let Some(end) = inner.rfind('\'') {
                        return inner[..end].replace("''", "'");
                    }
                }
            }
        }
    }
    String::new()
}

fn parse_queue(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split('|').map(|s| s.trim()).collect();
        if parts.is_empty() || parts[0].is_empty() {
            continue;
        }
        out.push(json!({
            "id": parts[0],
            "raw": line,
            "kind": parts.get(1).copied().unwrap_or(""),
            "label": parts.get(0).copied().unwrap_or("")
        }));
    }
    out
}

fn parse_catalog(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('|').map(|x| x.trim()).collect();
        if f.is_empty() || f[0].is_empty() {
            continue;
        }
        out.push(json!({
            "id": f[0],
            "name": f.get(1).copied().filter(|s| !s.is_empty()).unwrap_or(f[0]),
            "url": f.get(2).copied().unwrap_or(""),
            "version": f.get(3).copied().unwrap_or(""),
            "cards": f.get(4).copied().unwrap_or(""),
            "launcher": f.get(5).copied().filter(|s| !s.is_empty()).unwrap_or("auto")
        }));
    }
    out
}

/* ------------------------------------------------------------------ */
/* activity.wtf repos (build library source)                           */
/* ------------------------------------------------------------------ */

const ACTIVITY_SITE: &str = "https://activity.wtf";
const ACTIVITY_TTL_MS: i64 = 10 * 60 * 1000;
const ACTIVITY_RETRY_MS: i64 = 60 * 1000;

const ACTIVITY_FETCH_PS1: &str = r#"param([string]$Out)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
$r = Invoke-WebRequest -UseBasicParsing -Uri '__API__' -Headers @{ 'User-Agent' = 'sol-benchmark'; 'Accept' = 'application/json' } -TimeoutSec 8
$txt = [string]$r.Content
if ([string]::IsNullOrWhiteSpace($txt)) { throw 'bad_response' }
[IO.File]::WriteAllText($Out, $txt, (New-Object System.Text.UTF8Encoding($false)))
"#;

fn activity_api() -> String {
    match std::env::var("SOL_ACTIVITY_API") {
        Ok(v) if !v.trim().is_empty() => v.trim().to_string(),
        _ => format!("{}/api/builds", ACTIVITY_SITE),
    }
}

fn json_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn slugify_id(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "build".to_string()
    } else {
        trimmed
    }
}

fn norm_repo_url(u: &str) -> String {
    let mut out = u.trim().trim_end_matches('/').to_string();
    if out.to_lowercase().ends_with(".git") {
        out.truncate(out.len() - 4);
    }
    out.to_lowercase()
}

fn norm_version(v: &str) -> String {
    let t = v.trim();
    if t.len() >= 1 && (t.starts_with('v') || t.starts_with('V')) {
        t[1..].to_string()
    } else {
        t.to_string()
    }
}

fn url_host(url: &str) -> String {
    let rest = url.splitn(2, "://").nth(1).unwrap_or(url);
    let host = rest.split('/').next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or(host);
    host.split(':').next().unwrap_or("").to_string()
}

fn normalize_site_builds(payload: &Value) -> Vec<Value> {
    let list = payload
        .get("builds")
        .and_then(|b| b.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out: Vec<(i64, Value)> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for b in &list {
        let raw_id = match b.get("id").and_then(|x| x.as_str()) {
            Some(s) if !s.is_empty() => s,
            _ => continue,
        };
        if b.get("removedAt").map(json_truthy).unwrap_or(false) {
            continue;
        }
        let repo = b.get("repo").cloned().unwrap_or_else(|| json!({}));
        if repo.get("kind").and_then(|x| x.as_str()) == Some("untracked") {
            continue;
        }
        let url = b
            .get("repoUrl")
            .and_then(|x| x.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| repo.get("webUrl").and_then(|x| x.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        let lower = url.to_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            continue;
        }
        let id = slugify_id(raw_id);
        if !seen.insert(id.clone()) {
            continue;
        }
        let vendors: Vec<String> = b
            .get("vendors")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str())
                    .map(|v| match v {
                        "nvidia" => "NVIDIA".to_string(),
                        "amd" => "AMD".to_string(),
                        other => other.to_uppercase(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let cards = vendors.join(", ");
        let cfs = b
            .get("consoleFps")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default();
        let pick_console = |key: &str| -> Option<f64> {
            cfs.iter()
                .find(|x| {
                    x.get("console").and_then(|c| c.as_str()) == Some(key)
                        && x.get("fps").map(|f| f.is_number()).unwrap_or(false)
                })
                .and_then(|x| x.get("fps").and_then(|f| f.as_f64()))
        };
        let series_s = pick_console("series-s");
        let series_x = pick_console("series-x");
        let mut host = b
            .get("repoHost")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_default();
        if host.is_empty() {
            host = repo
                .get("host")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_default();
        }
        if host.is_empty() {
            host = url_host(&url);
        }
        let rank_opt = b.get("rank").and_then(|x| x.as_f64());
        let rank_json = match rank_opt {
            Some(r) => json!(r as i64),
            None => Value::Null,
        };
        let score = b
            .get("score")
            .and_then(|s| s.get("value"))
            .and_then(|v| v.as_f64());
        let score_delta = b.get("scoreDelta").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let verified = b.get("verified").and_then(|x| x.as_bool()).unwrap_or(false);
        let fps = b
            .get("benchmark")
            .and_then(|x| x.get("avgFps"))
            .and_then(|x| x.as_f64());
        let gpu = b
            .get("benchmark")
            .and_then(|x| x.get("gpu"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let benched_version = b
            .get("fair")
            .and_then(|x| x.get("integrity"))
            .and_then(|x| x.get("version"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let stars = repo.get("stars").and_then(|x| x.as_f64());
        let item = json!({
            "id": id,
            "name": b.get("name").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).unwrap_or(raw_id),
            "author": b.get("author").and_then(|x| x.as_str()).unwrap_or(""),
            "url": url,
            "host": host,
            "repoKind": repo.get("kind").and_then(|x| x.as_str()).unwrap_or(""),
            "cards": cards,
            "vendors": vendors,
            "rank": rank_json,
            "score": score,
            "scoreDelta": score_delta,
            "verified": verified,
            "status": b.get("status").and_then(|x| x.as_str()).unwrap_or(""),
            "fps": fps,
            "gpu": gpu,
            "seriesS": series_s,
            "seriesX": series_x,
            "benchedVersion": benched_version,
            "stars": stars,
            "summary": b.get("summary").and_then(|x| x.as_str()).unwrap_or(""),
            "updatedAt": b.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("")
        });
        out.push((rank_opt.map(|r| r as i64).unwrap_or(9999), item));
    }
    out.sort_by_key(|(r, _)| *r);
    out.into_iter().map(|(_, v)| v).collect()
}

fn site_meta(s: &Value) -> Value {
    let id = s["id"].as_str().unwrap_or("");
    json!({
        "id": id,
        "rank": s["rank"],
        "score": s["score"],
        "scoreDelta": s["scoreDelta"],
        "verified": s["verified"],
        "status": s["status"],
        "author": s["author"],
        "fps": s["fps"],
        "gpu": s["gpu"],
        "seriesS": s["seriesS"],
        "seriesX": s["seriesX"],
        "benchedVersion": s["benchedVersion"],
        "host": s["host"],
        "repoKind": s["repoKind"],
        "stars": s["stars"],
        "page": format!("{}/builds/{}", ACTIVITY_SITE, id)
    })
}

fn activity_meta(a: &ActivityState) -> Value {
    let has = a.loaded;
    let loading = a.loading;
    let status = if has {
        if a.error.is_empty() { "ok" } else { "stale" }
    } else if !a.error.is_empty() && !loading {
        "offline"
    } else {
        "loading"
    };
    json!({
        "source": "activity.wtf",
        "url": ACTIVITY_SITE,
        "status": status,
        "loading": loading,
        "fetchedAt": if a.fetched_at.is_empty() { Value::Null } else { Value::String(a.fetched_at.clone()) },
        "count": a.sites.len(),
        "error": a.error
    })
}

fn load_activity_cache(root: &Path) -> ActivityState {
    let mut st = ActivityState::default();
    let txt = read_text(&root.join("data").join("activity-builds.json"));
    if txt.trim().is_empty() {
        return st;
    }
    let v: Value = match serde_json::from_str(txt.trim_start_matches('\u{feff}')) {
        Ok(v) => v,
        Err(_) => return st,
    };
    let payload = if v
        .get("payload")
        .and_then(|p| p.get("builds"))
        .map(|b| b.is_array())
        .unwrap_or(false)
    {
        v["payload"].clone()
    } else if v.get("builds").map(|b| b.is_array()).unwrap_or(false) {
        json!({ "builds": v["builds"].clone() })
    } else {
        return st;
    };
    st.fetched_at = v
        .get("fetchedAt")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    st.fetched_ms = chrono::DateTime::parse_from_rfc3339(&st.fetched_at)
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    st.sites = normalize_site_builds(&payload);
    st.loaded = true;
    st
}

fn fetch_activity_payload(root: &Path) -> Result<Value, String> {
    let api = activity_api();
    let script = ACTIVITY_FETCH_PS1.replace("__API__", &api.replace('\'', "''"));
    let dir = root.join("updates");
    let _ = fs::create_dir_all(&dir);
    let out_file = dir.join("activity-builds.raw.json");
    let _ = fs::remove_file(&out_file);
    let out_s = out_file.to_string_lossy().to_string();
    run_ps_script(root, "fetch-activity.ps1", &script, &["-Out".into(), out_s])?;
    let txt = fs::read_to_string(&out_file).map_err(|_| "bad_response".to_string())?;
    let _ = fs::remove_file(&out_file);
    let data: Value = serde_json::from_str(txt.trim_start_matches('\u{feff}'))
        .map_err(|_| "bad_response".to_string())?;
    if !data.get("builds").map(|b| b.is_array()).unwrap_or(false) {
        return Err("bad_response".to_string());
    }
    Ok(data)
}

fn ensure_activity_fresh(root: &Path, act: &Arc<Mutex<ActivityState>>, force: bool) {
    {
        let mut a = act.lock().unwrap();
        let now = Utc::now().timestamp_millis();
        let stale = a.fetched_ms == 0 || (now - a.fetched_ms) > ACTIVITY_TTL_MS;
        if !stale && !force {
            return;
        }
        if a.loading {
            return;
        }
        if !force && a.last_attempt > 0 && (now - a.last_attempt) < ACTIVITY_RETRY_MS {
            return;
        }
        a.loading = true;
        a.last_attempt = now;
    }
    let root = root.to_path_buf();
    let act2 = Arc::clone(act);
    thread::spawn(move || {
        let result = fetch_activity_payload(&root);
        let mut a = act2.lock().unwrap();
        match result {
            Ok(payload) => {
                let fetched_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                a.sites = normalize_site_builds(&payload);
                a.fetched_at = fetched_at.clone();
                a.fetched_ms = Utc::now().timestamp_millis();
                a.loaded = true;
                a.error.clear();
                let cache = json!({ "fetchedAt": fetched_at, "payload": payload });
                if let Ok(s) = serde_json::to_string(&cache) {
                    let dir = root.join("data");
                    let _ = fs::create_dir_all(&dir);
                    let _ = fs::write(dir.join("activity-builds.json"), s);
                }
            }
            Err(e) => {
                let mut msg: String = e.lines().last().unwrap_or("").trim().to_string();
                if msg.is_empty() {
                    msg = "fetch_failed".to_string();
                }
                if msg.chars().count() > 200 {
                    msg = msg.chars().take(200).collect();
                }
                a.error = msg;
            }
        }
        a.loading = false;
    });
}

fn build_info(builds_dir: &str, id: &str) -> Option<Value> {
    if builds_dir.is_empty() || id.is_empty() {
        return None;
    }
    let p = Path::new(builds_dir)
        .join("build-info")
        .join(format!("{}.json", id));
    let txt = read_text(&p);
    if txt.trim().is_empty() {
        return None;
    }
    serde_json::from_str::<Value>(txt.trim_start_matches('\u{feff}')).ok()
}

fn build_is_installed(builds_dir: &str, id: &str) -> bool {
    if builds_dir.is_empty() || id.is_empty() {
        return false;
    }
    let base = Path::new(builds_dir);
    base.join("build-info").join(format!("{}.json", id)).is_file() || base.join(id).exists()
}

fn catalog_build_item(
    c: &Value,
    site: Option<&Value>,
    builds_dir: &str,
    queue_ids: &std::collections::HashSet<String>,
) -> Value {
    let id = c["id"].as_str().unwrap_or("");
    let info = build_info(builds_dir, id);
    let installed = build_is_installed(builds_dir, id) || info.is_some();
    let cat_version = c["version"].as_str().unwrap_or("");
    let inst_version = info
        .as_ref()
        .and_then(|i| i.get("version"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let version = if !inst_version.is_empty() {
        inst_version
    } else {
        cat_version
    };
    let name = info
        .as_ref()
        .and_then(|i| i.get("display"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            site.and_then(|s| s.get("name"))
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| c["name"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or(id);
    let url = site
        .and_then(|s| s.get("url"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| c["url"].as_str().unwrap_or(""));
    let cards = site
        .and_then(|s| s.get("cards"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| c["cards"].as_str())
        .unwrap_or("");
    let launcher = info
        .as_ref()
        .and_then(|i| i.get("launcher"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| c["launcher"].as_str())
        .unwrap_or("auto");
    let update_available = installed
        && !cat_version.is_empty()
        && norm_version(inst_version) != norm_version(cat_version);
    json!({
        "id": id,
        "name": name,
        "version": version,
        "catalogVersion": cat_version,
        "url": url,
        "cards": cards,
        "launcher": launcher,
        "installed": installed,
        "inQueue": queue_ids.contains(id),
        "local": false,
        "localPath": "",
        "source": if site.is_some() { "activity" } else { "kit" },
        "family": info.as_ref().and_then(|i| i.get("family")).and_then(|x| x.as_str()).unwrap_or(""),
        "rayTracing": info.as_ref().and_then(|i| i.get("rayTracing")).and_then(|x| x.as_str()).unwrap_or(""),
        "fairReadback": info.as_ref().and_then(|i| i.get("fairReadback")).and_then(|x| x.as_bool()).unwrap_or(false),
        "updateAvailable": update_available,
        "site": site.map(site_meta).unwrap_or(Value::Null)
    })
}

fn activity_build_item(
    s: &Value,
    builds_dir: &str,
    queue_ids: &std::collections::HashSet<String>,
) -> Value {
    let id = s["id"].as_str().unwrap_or("");
    let info = build_info(builds_dir, id);
    let installed = build_is_installed(builds_dir, id) || info.is_some();
    let name = info
        .as_ref()
        .and_then(|i| i.get("display"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| s["name"].as_str().filter(|x| !x.is_empty()))
        .unwrap_or(id);
    let version = info
        .as_ref()
        .and_then(|i| i.get("version"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let launcher = info
        .as_ref()
        .and_then(|i| i.get("launcher"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    json!({
        "id": id,
        "name": name,
        "version": version,
        "catalogVersion": "",
        "url": s["url"],
        "cards": s["cards"],
        "launcher": launcher,
        "installed": installed,
        "inQueue": queue_ids.contains(id),
        "local": false,
        "localPath": "",
        "source": "activity",
        "family": info.as_ref().and_then(|i| i.get("family")).and_then(|x| x.as_str()).unwrap_or(""),
        "rayTracing": info.as_ref().and_then(|i| i.get("rayTracing")).and_then(|x| x.as_str()).unwrap_or(""),
        "fairReadback": info.as_ref().and_then(|i| i.get("fairReadback")).and_then(|x| x.as_bool()).unwrap_or(false),
        "updateAvailable": false,
        "site": site_meta(s)
    })
}

// Appends a site-only build to the kit catalog (the same format Setup expects)
// before Setup -Builds runs for it. Returns the resolved id and display name.
fn ensure_catalog_entry(
    kit_dir: &Path,
    id: &str,
    url: &str,
    name: &str,
    sites: &[Value],
) -> Result<(String, String), String> {
    let site = sites
        .iter()
        .find(|s| s.get("id").and_then(|x| x.as_str()) == Some(id));
    let eff_url = site
        .and_then(|s| s.get("url").and_then(|x| x.as_str()))
        .filter(|s| !s.is_empty())
        .unwrap_or(url)
        .trim()
        .to_string();
    let cat_path = kit_dir.join("builds").join("catalog.txt");
    let text = read_text(&cat_path);
    let catalog = parse_catalog(&text);
    if let Some(e) = catalog.iter().find(|c| c["id"].as_str() == Some(id)) {
        return Ok((
            e["id"].as_str().unwrap_or(id).to_string(),
            e["name"].as_str().unwrap_or(name).to_string(),
        ));
    }
    if !eff_url.is_empty() {
        let clean = norm_repo_url(&eff_url);
        if let Some(e) = catalog
            .iter()
            .find(|c| norm_repo_url(c["url"].as_str().unwrap_or("")) == clean)
        {
            return Ok((
                e["id"].as_str().unwrap_or(id).to_string(),
                e["name"].as_str().unwrap_or(name).to_string(),
            ));
        }
    }
    if eff_url.is_empty() {
        return Err("not_in_catalog".into());
    }
    let lower = eff_url.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) || !url_host(&eff_url).contains('.') {
        return Err("invalid_url".into());
    }
    let disp = if !name.trim().is_empty() {
        name.trim().to_string()
    } else {
        site.and_then(|s| s.get("name"))
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| id.to_string())
    };
    let cards = site
        .and_then(|s| s.get("cards"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let line = format!("{}|{}|{}||{}|auto", id, disp, eff_url, cards);
    let mut new_text = text.clone();
    if !new_text.is_empty() && !new_text.ends_with('\n') {
        new_text.push_str("\r\n");
    }
    new_text.push_str(&line);
    new_text.push_str("\r\n");
    write_text(&cat_path, &new_text);
    Ok((id.to_string(), disp))
}

fn inspect_kit(kit_path: &str) -> Value {
    if kit_path.trim().is_empty() {
        return json!({
            "valid": false,
            "path": "",
            "hasSetup": false,
            "gameExe": "",
            "gameExeFound": false,
            "gameName": "",
            "buildsDir": "",
            "queueText": "",
            "queueEntries": [],
            "catalog": [],
            "installed": {},
            "resultsDir": ""
        });
    }
    let p = PathBuf::from(kit_path);
    let scripts_ok = p.join("scripts").is_dir();
    let cfg_path = p.join("config.ps1");
    let queue_path = p.join("queue.txt");
    let valid = p.is_dir() && (scripts_ok || cfg_path.is_file() || queue_path.is_file());
    let cfg_text = read_text(&cfg_path);
    let game_exe = parse_ps1_var(&cfg_text, "GameExe");
    let game_exe_found = !game_exe.is_empty() && Path::new(&game_exe).is_file();
    let game_name = if game_exe_found {
        Path::new(&game_exe)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let mut builds_dir = parse_ps1_var(&cfg_text, "BuildsDir");
    if builds_dir.is_empty() {
        builds_dir = app_root().join("builds").to_string_lossy().to_string();
    }
    let queue_text = read_text(&queue_path);
    let queue_entries = parse_queue(&queue_text);
    let catalog = parse_catalog(&read_text(&p.join("builds").join("catalog.txt")));
    let has_setup = p.join("scripts").join("setup.ps1").is_file()
        || p.join("1 - Setup.cmd").is_file();
    let results_dir = p.join("results").to_string_lossy().to_string();

    json!({
        "valid": valid,
        "path": p.to_string_lossy().to_string(),
        "hasSetup": has_setup,
        "gameExe": game_exe,
        "gameExeFound": game_exe_found,
        "gameName": game_name,
        "buildsDir": builds_dir,
        "queueText": queue_text,
        "queueEntries": queue_entries,
        "catalog": catalog,
        "installed": {},
        "resultsDir": results_dir
    })
}

fn list_zips(kit_path: &Path) -> Value {
    let dir = kit_path.join("zips");
    let mut items: Vec<Value> = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            if !name.to_lowercase().ends_with(".zip") {
                continue;
            }
            let meta = e.metadata().ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339())
                .unwrap_or_default();
            items.push(json!({ "name": name, "size": size, "modified": modified }));
        }
    }
    items.sort_by(|a, b| {
        b["modified"]
            .as_str()
            .unwrap_or("")
            .cmp(a["modified"].as_str().unwrap_or(""))
    });
    json!({
        "dir": dir.to_string_lossy().to_string(),
        "exists": dir.is_dir(),
        "items": items
    })
}

fn kit_number(s: &str) -> Option<String> {
    let lower = s.to_lowercase();
    let idx = lower.find("kit")?;
    let rest = lower[idx + 3..].trim_start_matches(|c: char| c == '-' || c == '_' || c == ' ');
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        Some(format!("Kit {}", digits))
    }
}

fn kit_display_name(kit_path: &Path) -> String {
    let base = kit_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if !base.is_empty() && !base.eq_ignore_ascii_case("kit") {
        if let Some(n) = kit_number(&base) {
            return n;
        }
        let pretty = base
            .replace(['-', '_'], " ")
            .split_whitespace()
            .map(|w| {
                let mut c = w.chars();
                match c.next() {
                    Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        if !pretty.is_empty() {
            return pretty;
        }
    }
    for f in ["CHANGELOG-FIXES.md", "README.md"] {
        let t = read_text(&kit_path.join(f));
        if let Some(n) = kit_number(&t) {
            return n;
        }
    }
    "Kit".to_string()
}

fn state_payload(st: &AppState) -> Value {
    ensure_activity_fresh(&st.root, &st.activity, false);
    let cfg = st.config.lock().unwrap().clone();
    let mut kit = inspect_kit(&cfg.kit_path);
    let valid = kit["valid"].as_bool().unwrap_or(false);
    let active_kit_label = if valid {
        kit_display_name(Path::new(&cfg.kit_path))
    } else {
        "Not set".to_string()
    };
    if let Some(obj) = kit.as_object_mut() {
        obj.insert("activeKitLabel".into(), Value::String(active_kit_label.clone()));
    }
    let job = st.job.lock().unwrap().clone();
    let zips = if valid {
        list_zips(Path::new(&cfg.kit_path))
    } else {
        json!({ "dir": "", "exists": false, "items": [] })
    };
    let builds_dir = kit["buildsDir"].as_str().unwrap_or("").to_string();
    let queue_ids: std::collections::HashSet<String> = kit["queueEntries"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|e| e["id"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let catalog: Vec<Value> = kit["catalog"].as_array().cloned().unwrap_or_default();
    let (sites, activity_info) = {
        let a = st.activity.lock().unwrap();
        (a.sites.clone(), activity_meta(&a))
    };
    let mut builds: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    if !sites.is_empty() {
        let mut by_url: HashMap<String, usize> = HashMap::new();
        let mut by_id: HashMap<String, usize> = HashMap::new();
        for (i, c) in catalog.iter().enumerate() {
            let cid = c["id"].as_str().unwrap_or("");
            by_id.insert(cid.to_string(), i);
            let cu = c["url"].as_str().unwrap_or("");
            if !cu.trim().is_empty() {
                by_url.insert(norm_repo_url(cu), i);
            }
        }
        let mut catalog_seen: std::collections::HashSet<usize> = std::collections::HashSet::new();
        for s in &sites {
            let sid = s["id"].as_str().unwrap_or("");
            let surl = norm_repo_url(s["url"].as_str().unwrap_or(""));
            let hit = by_url.get(&surl).copied().or_else(|| by_id.get(sid).copied());
            if let Some(ci) = hit {
                catalog_seen.insert(ci);
                let c = &catalog[ci];
                let cid = c["id"].as_str().unwrap_or("").to_string();
                if seen.insert(cid) {
                    builds.push(catalog_build_item(c, Some(s), &builds_dir, &queue_ids));
                }
            } else if seen.insert(sid.to_string()) {
                builds.push(activity_build_item(s, &builds_dir, &queue_ids));
            }
        }
        for (ci, c) in catalog.iter().enumerate() {
            if catalog_seen.contains(&ci) {
                continue;
            }
            let cid = c["id"].as_str().unwrap_or("").to_string();
            if seen.contains(&cid) {
                continue;
            }
            let cu = norm_repo_url(c["url"].as_str().unwrap_or(""));
            if !cu.is_empty()
                && sites
                    .iter()
                    .any(|s| norm_repo_url(s["url"].as_str().unwrap_or("")) == cu)
            {
                continue;
            }
            seen.insert(cid);
            builds.push(catalog_build_item(c, None, &builds_dir, &queue_ids));
        }
    } else {
        for c in &catalog {
            let cid = c["id"].as_str().unwrap_or("").to_string();
            if seen.insert(cid) {
                builds.push(catalog_build_item(c, None, &builds_dir, &queue_ids));
            }
        }
    }
    // Installed builds that are not in the catalog or the activity list.
    if !builds_dir.is_empty() {
        if let Ok(rd) = fs::read_dir(Path::new(&builds_dir).join("build-info")) {
            let mut files: Vec<String> = rd
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.to_lowercase().ends_with(".json"))
                .collect();
            files.sort();
            for fname in files {
                let txt = read_text(&Path::new(&builds_dir).join("build-info").join(&fname));
                let info: Value =
                    serde_json::from_str(txt.trim_start_matches('\u{feff}')).unwrap_or(Value::Null);
                let id = info["name"].as_str().unwrap_or("").to_string();
                if id.is_empty() || !seen.insert(id.clone()) {
                    continue;
                }
                builds.push(json!({
                    "id": id,
                    "name": info["display"].as_str().filter(|s| !s.is_empty()).unwrap_or(id.as_str()),
                    "version": info["version"].as_str().unwrap_or(""),
                    "catalogVersion": "",
                    "url": info["source"].as_str().unwrap_or(""),
                    "cards": "",
                    "launcher": info["launcher"].as_str().filter(|s| !s.is_empty()).unwrap_or("auto"),
                    "installed": true,
                    "inQueue": queue_ids.contains(&id),
                    "local": false,
                    "localPath": "",
                    "source": "kit",
                    "family": info["family"].as_str().unwrap_or(""),
                    "rayTracing": info["rayTracing"].as_str().unwrap_or(""),
                    "fairReadback": info["fairReadback"].as_bool().unwrap_or(false),
                    "updateAvailable": false,
                    "site": Value::Null
                }));
            }
        }
    }
    for b in &cfg.local_builds {
        if seen.contains(&b.id) {
            continue;
        }
        builds.push(json!({
            "id": b.id,
            "name": b.name,
            "path": b.path,
            "added": b.added,
            "version": "",
            "catalogVersion": "",
            "url": "",
            "cards": "",
            "launcher": "",
            "installed": false,
            "inQueue": false,
            "local": true,
            "localPath": b.path,
            "source": "local",
            "family": "",
            "rayTracing": "",
            "fairReadback": false,
            "updateAvailable": false,
            "site": null
        }));
    }

    json!({
        "version": VERSION,
        "config": {
            "kitPath": cfg.kit_path,
            "theme": cfg.theme,
            "accent": cfg.accent,
            "language": cfg.lang,
            "lang": cfg.lang,
            "resultsDir": cfg.results_dir,
            "notify": cfg.notify,
            "autoOpenReport": cfg.auto_open_report,
            "localBuilds": cfg.local_builds
        },
        "kit": kit,
        "zips": zips,
        "activeKitLabel": active_kit_label,
        "results": {
            "source": "kit",
            "runs": []
        },
        "builds": builds,
        "activity": activity_info,
        "allQueuedDone": false,
        "job": job,
        "update": {
            "installing": st.update.lock().unwrap().installing,
            "error": st.update.lock().unwrap().error,
            "version": st.update.lock().unwrap().version
        }
    })
}

fn browse_fs(target: &str) -> Value {
    if target.trim().is_empty() {
        let mut roots = Vec::new();
        for c in b'A'..=b'Z' {
            let d = format!("{}:\\", c as char);
            if Path::new(&d).exists() {
                roots.push(json!({ "name": d, "path": d }));
            }
        }
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        return json!({
            "path": "",
            "parent": Value::Null,
            "dirs": [],
            "roots": roots,
            "home": home,
            "special": "roots"
        });
    }
    let p = PathBuf::from(target);
    if !p.is_dir() {
        return json!({ "error": "not_found" });
    }
    let mut dirs = Vec::new();
    if let Ok(rd) = fs::read_dir(&p) {
        for e in rd.flatten() {
            if let Ok(ft) = e.file_type() {
                if ft.is_dir() {
                    let name = e.file_name().to_string_lossy().to_string();
                    let full = e.path().to_string_lossy().to_string();
                    dirs.push(json!({ "name": name, "path": full }));
                }
            }
        }
    }
    dirs.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });
    let parent = p
        .parent()
        .filter(|par| *par != p.as_path())
        .map(|par| Value::String(par.to_string_lossy().to_string()))
        .unwrap_or(Value::Null);
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    json!({
        "path": p.to_string_lossy().to_string(),
        "parent": parent,
        "dirs": dirs,
        "roots": [],
        "home": home,
        "special": "dir"
    })
}

// Adds one compiled build (from build-info\<id>.json written by the kit Setup) to the kit's queue.txt.
fn add_build_to_queue(kit: &Path, builds_dir: &Path, id: &str) -> Result<(), String> {
    let info_path = builds_dir.join("build-info").join(format!("{}.json", id));
    let text = fs::read_to_string(&info_path).map_err(|e| format!("build-info missing: {}", e))?;
    let info: Value = serde_json::from_str(&text).map_err(|e| format!("build-info unreadable: {}", e))?;
    let family = info["family"].as_str().unwrap_or("");
    let launcher = info["launcher"].as_str().unwrap_or("auto");
    let exe = info["exe"].as_str().unwrap_or("");
    let rt = info["rayTracing"].as_str().filter(|s| !s.is_empty()).unwrap_or("none");
    let data_env = info["dataEnv"].as_str().filter(|s| !s.is_empty()).unwrap_or("BENCH_DATA_DIR");
    let launcher_dir = format!("builds\\{}", if launcher == "auto" { id } else { launcher });
    let play = format!("{}\\play.ps1", launcher_dir);
    let proc = if family == "larp" {
        id.to_string()
    } else {
        Path::new(exe)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| id.to_string())
    };
    let prep = if kit.join(&launcher_dir).join("prep.ps1").is_file() {
        format!("{}\\prep.ps1", launcher_dir)
    } else {
        String::new()
    };
    let line = [id, play.as_str(), proc.as_str(), prep.as_str(), "1", "2400", data_env, rt].join("|");
    let queue_path = kit.join("queue.txt");
    let existing = read_text(&queue_path);
    let mut lines: Vec<String> = Vec::new();
    for l in existing.lines() {
        let t = l.trim();
        if t.is_empty() || t.starts_with('#') {
            if !t.is_empty() {
                lines.push(l.to_string());
            }
            continue;
        }
        let first = t.split('|').next().unwrap_or("").trim();
        if first == id {
            continue;
        }
        lines.push(l.to_string());
    }
    lines.push(line);
    write_text(&queue_path, &(lines.join("\r\n") + "\r\n"));
    Ok(())
}

// Writes $BuildsDir into the kit's config.ps1 so Setup and sol use the same work folder.
fn set_kit_builds_dir(kit: &Path, builds_dir: &str) {
    if builds_dir.trim().is_empty() {
        return;
    }
    let cfg_path = kit.join("config.ps1");
    let existing = read_text(&cfg_path);
    if existing.is_empty() {
        return;
    }
    let escaped = builds_dir.replace('\'', "''");
    let line = format!("$BuildsDir = '{}'", escaped);
    let mut found = false;
    let mut lines: Vec<String> = existing
        .lines()
        .map(|l| {
            if l.trim_start().starts_with("$BuildsDir") && l.contains('=') {
                found = true;
                line.clone()
            } else {
                l.to_string()
            }
        })
        .collect();
    if !found {
        lines.push(line);
    }
    write_text(&cfg_path, &(lines.join("\n") + "\n"));
}

fn set_kit_game_path(kit_path: &str, input_path: &str) -> Result<String, &'static str> {
    let kit = PathBuf::from(kit_path);
    if !kit.is_dir() {
        return Err("kit_invalid");
    }
    let raw = input_path.trim().trim_matches('"');
    if raw.is_empty() {
        return Err("empty_path");
    }
    let p = PathBuf::from(raw);
    if !p.exists() {
        return Err("not_found");
    }
    let exe_path = if p.is_file() {
        p
    } else if p.is_dir() {
        let mut exes = Vec::new();
        if let Ok(rd) = fs::read_dir(&p) {
            for e in rd.flatten() {
                let ep = e.path();
                if ep.is_file() {
                    if let Some(ext) = ep.extension() {
                        if ext.to_string_lossy().eq_ignore_ascii_case("exe") {
                            exes.push(ep);
                        }
                    }
                }
            }
        }
        if exes.is_empty() {
            return Err("no_exe_in_folder");
        }
        exes.iter()
            .find(|x| {
                x.file_name()
                    .map(|n| n.to_string_lossy().to_lowercase().contains("gta"))
                    .unwrap_or(false)
            })
            .cloned()
            .unwrap_or_else(|| exes[0].clone())
    } else {
        return Err("not_game_path");
    };
    let exe_str = exe_path.to_string_lossy().to_string();
    let cfg_path = kit.join("config.ps1");
    let escaped = exe_str.replace('\'', "''");
    let existing = read_text(&cfg_path);
    let mut found = false;
    let mut lines: Vec<String> = existing
        .lines()
        .map(|l| {
            if l.trim_start().starts_with("$GameExe") && l.contains('=') {
                found = true;
                format!("$GameExe = '{}'", escaped)
            } else {
                l.to_string()
            }
        })
        .collect();
    if !found {
        lines.push(format!("$GameExe = '{}'", escaped));
    }
    write_text(&cfg_path, &(lines.join("\n") + "\n"));
    Ok(exe_str)
}

fn parse_query(path: &str) -> (&str, HashMap<String, String>) {
    let (route, q) = match path.split_once('?') {
        Some((r, qs)) => (r, qs),
        None => (path, ""),
    };
    let mut map = HashMap::new();
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(k.to_string(), urlencoding_decode(v));
        }
    }
    (route, map)
}

fn urlencoding_decode(s: &str) -> String {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                    if let Ok(b) = u8::from_str_radix(hex, 16) {
                        out.push(b);
                        i += 3;
                        continue;
                    }
                }
                out.push(bytes[i]);
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

#[tauri::command]
fn api_call(
    method: String,
    path: String,
    body: Option<Value>,
    state: State<'_, AppState>,
) -> Value {
    let (route, query) = parse_query(&path);
    let m = method.to_uppercase();
    let b = body.unwrap_or(Value::Null);

    if m == "GET" && route == "/api/ping" {
        return json!({ "status": 200, "body": { "ok": true, "version": VERSION } });
    }
    if m == "GET" && route == "/api/state" {
        return json!({ "status": 200, "body": state_payload(&state) });
    }
    if m == "POST" && route == "/api/builds/refresh" {
        ensure_activity_fresh(&state.root, &state.activity, true);
        return json!({ "status": 200, "body": { "ok": true, "state": state_payload(&state) } });
    }
    if m == "GET" && route == "/api/job" {
        let job = state.job.lock().unwrap().clone();
        return json!({ "status": 200, "body": job });
    }
    if m == "GET" && route == "/api/fs" {
        let target = query.get("path").map(|s| s.as_str()).unwrap_or("");
        return json!({ "status": 200, "body": browse_fs(target) });
    }
    if route == "/api/config" && m == "POST" {
        let mut cfg = state.config.lock().unwrap();
        if let Some(v) = b.get("kitPath").and_then(|x| x.as_str()) {
            cfg.kit_path = v.trim().to_string();
        }
        if let Some(v) = b.get("theme").and_then(|x| x.as_str()) {
            cfg.theme = v.to_string();
        }
        if let Some(v) = b.get("accent").and_then(|x| x.as_str()) {
            cfg.accent = v.to_string();
        }
        if let Some(v) = b
            .get("language")
            .and_then(|x| x.as_str())
            .or_else(|| b.get("lang").and_then(|x| x.as_str()))
        {
            cfg.lang = v.to_string();
        }
        if let Some(v) = b.get("resultsDir").and_then(|x| x.as_str()) {
            cfg.results_dir = v.trim().to_string();
        }
        if let Some(v) = b.get("notify").and_then(|x| x.as_bool()) {
            cfg.notify = v;
        }
        if let Some(v) = b.get("autoOpenReport").and_then(|x| x.as_bool()) {
            cfg.auto_open_report = v;
        }
        save_config(&state.root, &cfg);
        drop(cfg);
        return json!({ "status": 200, "body": { "ok": true, "state": state_payload(&state) } });
    }
    if route == "/api/queue" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let text = b.get("text").and_then(|x| x.as_str()).unwrap_or("");
        let qp = Path::new(&cfg.kit_path).join("queue.txt");
        write_text(&qp, text);
        return json!({ "status": 200, "body": { "ok": true, "state": state_payload(&state) } });
    }
    if route == "/api/kit/game" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let game_path = b.get("path").and_then(|x| x.as_str()).unwrap_or("");
        return match set_kit_game_path(&cfg.kit_path, game_path) {
            Ok(exe) => json!({ "status": 200, "body": { "ok": true, "gameExe": exe, "state": state_payload(&state) } }),
            Err(e) => json!({ "status": 400, "body": { "error": e } }),
        };
    }
    if route == "/api/kit/builds-dir" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let raw = b.get("path").and_then(|x| x.as_str()).unwrap_or("").trim().trim_matches('"');
        if raw.is_empty() {
            return json!({ "status": 400, "body": { "error": "empty_path" } });
        }
        let kit = PathBuf::from(&cfg.kit_path);
        let cfg_path = kit.join("config.ps1");
        let escaped = raw.replace('\'', "''");
        let existing = read_text(&cfg_path);
        let mut found = false;
        let mut lines: Vec<String> = existing
            .lines()
            .map(|l| {
                if l.trim_start().starts_with("$BuildsDir") && l.contains('=') {
                    found = true;
                    format!("$BuildsDir = '{}'", escaped)
                } else {
                    l.to_string()
                }
            })
            .collect();
        if !found {
            lines.push(format!("$BuildsDir = '{}'", escaped));
        }
        let _ = fs::create_dir_all(raw);
        write_text(&cfg_path, &(lines.join("\n") + "\n"));
        return json!({ "status": 200, "body": { "ok": true, "buildsDir": raw, "state": state_payload(&state) } });
    }
    if route == "/api/open-logs" && m == "POST" {
        let logs_dir = state.root.join("logs");
        let _ = fs::create_dir_all(&logs_dir);
        let res = Command::new("explorer.exe")
            .arg(&logs_dir)
            .spawn();
        return match res {
            Ok(_) => json!({ "status": 200, "body": { "ok": true, "path": logs_dir.to_string_lossy().to_string() } }),
            Err(e) => json!({ "status": 500, "body": { "error": "open_failed", "message": e.to_string() } }),
        };
    }
    if route == "/api/builds/install" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let kit = inspect_kit(&cfg.kit_path);
        let id = b.get("id").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let url = b.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let raw_name = b.get("name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if id.is_empty() {
            return json!({ "status": 400, "body": { "error": "missing_build_info" } });
        }
        let kit_dir = PathBuf::from(&cfg.kit_path);
        let scripts_dir = kit_dir.join("scripts");
        let setup_script = scripts_dir.join("setup.ps1");
        if !setup_script.is_file() {
            return json!({ "status": 400, "body": { "error": "setup_missing" } });
        }
        // Site-only builds are appended to the kit catalog first; Setup -Builds only accepts catalog ids.
        let sites: Vec<Value> = state.activity.lock().unwrap().sites.clone();
        let (id, resolved_name) = match ensure_catalog_entry(&kit_dir, &id, &url, &raw_name, &sites) {
            Ok(v) => v,
            Err(e) => return json!({ "status": 400, "body": { "error": e } }),
        };
        let name = if !raw_name.is_empty() {
            raw_name
        } else if !resolved_name.trim().is_empty() {
            resolved_name
        } else {
            id.clone()
        };
        let builds_dir = kit["buildsDir"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| state.root.join("builds"));
        let _ = fs::create_dir_all(&builds_dir);
        {
            let mut j = state.job.lock().unwrap();
            if j.running {
                return json!({ "status": 400, "body": { "error": "already_running" } });
            }
            *j = JobState {
                running: true,
                kind: "install".into(),
                started_at: Some(Utc::now().to_rfc3339()),
                ended_at: None,
                exit_code: None,
                log: vec![format!("Setting up {} with the kit Setup (download and compile)...", name)],
            };
        }
        let job_arc = Arc::clone(&state.job);
        let child_arc = Arc::clone(&state.child);
        let install_id = id.clone();
        let install_name = name.clone();
        // Make the kit Setup build into the same folder sol shows (the app's builds folder).
        set_kit_builds_dir(&kit_dir, &builds_dir.to_string_lossy());
        thread::spawn(move || {
            // The kit's own Setup: downloads the source, compiles it, writes the launcher and build-info.
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &setup_script.to_string_lossy(),
                "-Builds",
                &install_id,
            ]);
            cmd.current_dir(&kit_dir);
            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            }
            match cmd.spawn() {
                Ok(mut ch) => {
                    let stdout = ch.stdout.take();
                    let stderr = ch.stderr.take();
                    *child_arc.lock().unwrap() = Some(ch);
                    if let Some(out) = stdout {
                        for line in BufReader::new(out).lines().flatten() {
                            let mut j = job_arc.lock().unwrap();
                            j.log.push(line);
                            if j.log.len() > 500 {
                                let drain = j.log.len() - 500;
                                j.log.drain(0..drain);
                            }
                        }
                    }
                    if let Some(err) = stderr {
                        for line in BufReader::new(err).lines().flatten() {
                            let mut j = job_arc.lock().unwrap();
                            j.log.push(line);
                            if j.log.len() > 500 {
                                let drain = j.log.len() - 500;
                                j.log.drain(0..drain);
                            }
                        }
                    }
                    let code = child_arc
                        .lock()
                        .unwrap()
                        .take()
                        .and_then(|mut c| c.wait().ok())
                        .and_then(|s| s.code());
                    let info_ok = builds_dir
                        .join("build-info")
                        .join(format!("{}.json", install_id))
                        .is_file();
                    let mut j = job_arc.lock().unwrap();
                    if code == Some(0) && info_ok {
                        match add_build_to_queue(&kit_dir, &builds_dir, &install_id) {
                            Ok(_) => j
                                .log
                                .push(format!("Added {} to queue.txt.", install_id)),
                            Err(e) => j.log.push(format!(
                                "Compiled, but could not add {} to queue.txt: {}",
                                install_id, e
                            )),
                        }
                        j.log.push(format!("Done: {} is compiled and queued.", install_name));
                    } else {
                        let last_err = j
                            .log
                            .iter()
                            .rev()
                            .find(|l| !l.trim().is_empty())
                            .cloned()
                            .unwrap_or_default();
                        j.log.push(format!(
                            "Failed (exit {:?}). {}",
                            code, last_err
                        ));
                    }
                    j.running = false;
                    j.exit_code = code;
                    j.ended_at = Some(Utc::now().to_rfc3339());
                }
                Err(e) => {
                    let mut j = job_arc.lock().unwrap();
                    j.running = false;
                    j.ended_at = Some(Utc::now().to_rfc3339());
                    j.log.push(format!("Failed to run Setup: {}", e));
                }
            }
        });
        return json!({ "status": 200, "body": { "ok": true } });
    }
    if m == "GET" && route == "/api/update/check" {
        return json!({ "status": 200, "body": check_update(&state.root) });
    }
    if route == "/api/update/install" && m == "POST" {
        if state.job.lock().unwrap().running {
            return json!({ "status": 400, "body": { "error": "job_running" } });
        }
        if state.update.lock().unwrap().installing {
            return json!({ "status": 400, "body": { "error": "update_busy" } });
        }
        let chk = check_update(&state.root);
        let latest = chk.get("latest").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if !chk.get("available").and_then(|x| x.as_bool()).unwrap_or(false) {
            return json!({ "status": 400, "body": { "error": "no_update", "current": VERSION, "latest": latest } });
        }
        let url = chk.get("url").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if url.is_empty() {
            return json!({ "status": 400, "body": { "error": "no_asset", "latest": latest } });
        }
        {
            let mut u = state.update.lock().unwrap();
            u.installing = true;
            u.error.clear();
            u.version = latest.clone();
        }
        let root = state.root.clone();
        let upd = Arc::clone(&state.update);
        thread::spawn(move || {
            if let Err(e) = apply_update(&root, &url) {
                let mut u = upd.lock().unwrap();
                u.installing = false;
                u.error = e;
            }
        });
        return json!({ "status": 200, "body": { "ok": true, "latest": latest } });
    }
    if route == "/api/builds/import" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let kit_dir = PathBuf::from(&cfg.kit_path);
        if !kit_dir.is_dir() {
            return json!({ "status": 400, "body": { "error": "kit_invalid" } });
        }
        let raw = b.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if !(raw.starts_with("http://") || raw.starts_with("https://")) {
            return json!({ "status": 400, "body": { "error": "invalid_url" } });
        }
        let clean = raw.trim_end_matches('/').trim_end_matches(".git").trim_end_matches('/').to_string();
        let host_ok = clean
            .splitn(2, "://")
            .nth(1)
            .and_then(|r| r.split('/').next())
            .map(|h| h.contains('.'))
            .unwrap_or(false);
        if !host_ok {
            return json!({ "status": 400, "body": { "error": "invalid_url" } });
        }
        let cat_path = kit_dir.join("builds").join("catalog.txt");
        let cat_text = read_text(&cat_path);
        let mut ids: Vec<String> = Vec::new();
        for line in cat_text.lines() {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            let f: Vec<&str> = t.split('|').map(|x| x.trim()).collect();
            if f.is_empty() || f[0].is_empty() {
                continue;
            }
            ids.push(f[0].to_string());
            if let Some(u) = f.get(2) {
                let cu = u.trim_end_matches('/').trim_end_matches(".git").to_lowercase();
                if cu == clean.to_lowercase() {
                    return json!({ "status": 400, "body": { "error": "exists", "name": f[0] } });
                }
            }
        }
        let seg = clean.rsplit('/').next().unwrap_or("build").to_string();
        let slug: String = seg
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let base_id = {
            let s = slug.trim_matches('-').to_string();
            if s.is_empty() { "build".to_string() } else { s }
        };
        let mut id = base_id.clone();
        let mut n = 2;
        while ids.contains(&id) {
            id = format!("{}-{}", base_id, n);
            n += 1;
        }
        let display = seg.replace(|c| c == '-' || c == '_', " ");
        let line = format!("{}|{}|{}||?|auto", id, display, raw);
        let mut text = cat_text.clone();
        if !text.is_empty() && !text.ends_with('\n') {
            text.push_str("\r\n");
        }
        text.push_str(&line);
        text.push_str("\r\n");
        write_text(&cat_path, &text);
        return json!({ "status": 200, "body": { "ok": true, "build": { "id": id, "name": display, "url": raw, "version": "" }, "state": state_payload(&state) } });
    }
    if route == "/api/builds/queue" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let kit_dir = PathBuf::from(&cfg.kit_path);
        let kit = inspect_kit(&cfg.kit_path);
        if !kit["valid"].as_bool().unwrap_or(false) {
            return json!({ "status": 400, "body": { "error": "kit_invalid" } });
        }
        let id = b.get("id").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let action = b.get("action").and_then(|x| x.as_str()).unwrap_or("add");
        if id.is_empty() {
            return json!({ "status": 400, "body": { "error": "missing_build_info" } });
        }
        let qp = kit_dir.join("queue.txt");
        if action == "remove" {
            let text = read_text(&qp);
            let kept: Vec<&str> = text
                .lines()
                .filter(|l| {
                    let t = l.trim();
                    if t.is_empty() || t.starts_with('#') {
                        return true;
                    }
                    t.split('|').next().unwrap_or("").trim() != id
                })
                .collect();
            write_text(&qp, &(kept.join("\r\n") + "\r\n"));
        } else {
            let builds_dir = PathBuf::from(kit["buildsDir"].as_str().unwrap_or(""));
            if let Err(e) = add_build_to_queue(&kit_dir, &builds_dir, &id) {
                return json!({ "status": 400, "body": { "error": "not_installed", "message": e } });
            }
        }
        return json!({ "status": 200, "body": { "ok": true, "state": state_payload(&state) } });
    }
    if route == "/api/kit/setup" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let cmd_file = Path::new(&cfg.kit_path).join("1 - Setup.cmd");
        if !cmd_file.is_file() {
            return json!({ "status": 400, "body": { "error": "setup_missing" } });
        }
        let res = Command::new("cmd.exe")
            .args(["/c", "start", "", "cmd.exe", "/c", &cmd_file.to_string_lossy()])
            .current_dir(&cfg.kit_path)
            .spawn();
        return match res {
            Ok(_) => json!({ "status": 200, "body": { "ok": true } }),
            Err(e) => json!({ "status": 500, "body": { "error": "spawn_failed", "message": e.to_string() } }),
        };
    }
    if route == "/api/builds/local" && m == "POST" {
        let p = b.get("path").and_then(|x| x.as_str()).unwrap_or("").trim();
        let resolved = PathBuf::from(p);
        if p.is_empty() || !resolved.exists() {
            return json!({ "status": 400, "body": { "error": "not_found" } });
        }
        let name = resolved
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "build".into());
        let id = name.to_lowercase().replace(' ', "-");
        let entry = LocalBuild {
            id,
            name,
            path: resolved.to_string_lossy().to_string(),
            added: Utc::now().to_rfc3339(),
        };
        let mut cfg = state.config.lock().unwrap();
        cfg.local_builds.push(entry.clone());
        save_config(&state.root, &cfg);
        drop(cfg);
        return json!({ "status": 200, "body": { "ok": true, "build": entry, "state": state_payload(&state) } });
    }
    if route == "/api/builds/delete-local" && m == "POST" {
        let id = b.get("id").and_then(|x| x.as_str()).unwrap_or("");
        let mut cfg = state.config.lock().unwrap();
        cfg.local_builds.retain(|x| x.id != id);
        save_config(&state.root, &cfg);
        drop(cfg);
        return json!({ "status": 200, "body": { "ok": true, "state": state_payload(&state) } });
    }
    if route == "/api/zips/open" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let kit = PathBuf::from(&cfg.kit_path);
        if !kit.is_dir() {
            return json!({ "status": 400, "body": { "error": "kit_invalid" } });
        }
        let dir = kit.join("zips");
        let _ = fs::create_dir_all(&dir);
        let name = b.get("name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let res = if name.is_empty() {
            Command::new("explorer.exe").arg(&dir).spawn()
        } else {
            let ok_name = !name.contains('/')
                && !name.contains('\\')
                && !name.contains("..")
                && name.to_lowercase().ends_with(".zip");
            if !ok_name {
                return json!({ "status": 400, "body": { "error": "bad_name" } });
            }
            let file = dir.join(&name);
            if !file.is_file() {
                return json!({ "status": 404, "body": { "error": "not_found" } });
            }
            Command::new("explorer.exe").arg("/select,").arg(&file).spawn()
        };
        return match res {
            Ok(_) => json!({ "status": 200, "body": { "ok": true } }),
            Err(e) => json!({ "status": 500, "body": { "error": "open_failed", "message": e.to_string() } }),
        };
    }
    if route == "/api/run" && m == "POST" {
        let cfg = state.config.lock().unwrap().clone();
        let kit = PathBuf::from(&cfg.kit_path);
        // Start-Bench.ps1 is the kit entry point (it calls scripts\run_bench.ps1 and bench.ps1 with all parameters).
        let script = kit.join("Start-Bench.ps1");
        if !script.is_file() {
            return json!({ "status": 400, "body": { "error": "kit_invalid" } });
        }
        {
            let mut j = state.job.lock().unwrap();
            if j.running {
                return json!({ "status": 400, "body": { "error": "already_running" } });
            }
            *j = JobState {
                running: true,
                kind: "bench".into(),
                started_at: Some(Utc::now().to_rfc3339()),
                ended_at: None,
                exit_code: None,
                log: vec!["Starting benchmark...".into()],
            };
        }
        let code = b.get("code").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        let script_s = script.to_string_lossy().to_string();
        let mut args: Vec<String> = vec![
            "-NoProfile".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-File".into(),
            script_s,
        ];
        if !code.is_empty() {
            args.push("-Code".into());
            args.push(code);
        }
        let child_res = Command::new("powershell.exe")
            .args(&args)
            .current_dir(&kit)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        match child_res {
            Ok(mut ch) => {
                let stdout = ch.stdout.take();
                *state.child.lock().unwrap() = Some(ch);
                let job_arc = Arc::clone(&state.job);
                let child_arc = Arc::clone(&state.child);
                thread::spawn(move || {
                    if let Some(out) = stdout {
                        for line in BufReader::new(out).lines().flatten() {
                            let mut j = job_arc.lock().unwrap();
                            j.log.push(line);
                            if j.log.len() > 2000 {
                                let drain = j.log.len() - 2000;
                                j.log.drain(0..drain);
                            }
                        }
                    }
                    let code = child_arc
                        .lock()
                        .unwrap()
                        .take()
                        .and_then(|mut c| c.wait().ok())
                        .and_then(|s| s.code());
                    let mut j = job_arc.lock().unwrap();
                    j.running = false;
                    j.exit_code = code;
                    j.ended_at = Some(Utc::now().to_rfc3339());
                });
                json!({ "status": 200, "body": { "ok": true } })
            }
            Err(e) => {
                let mut j = state.job.lock().unwrap();
                j.running = false;
                j.ended_at = Some(Utc::now().to_rfc3339());
                j.log.push(format!("Failed to start: {}", e));
                json!({ "status": 500, "body": { "error": "spawn_failed", "message": e.to_string() } })
            }
        }
    } else if route == "/api/stop" && m == "POST" {
        if let Some(mut c) = state.child.lock().unwrap().take() {
            let _ = c.kill();
        }
        let mut j = state.job.lock().unwrap();
        j.running = false;
        j.ended_at = Some(Utc::now().to_rfc3339());
        j.log.push("Stopped by user.".into());
        json!({ "status": 200, "body": { "ok": true } })
    } else {
        json!({ "status": 404, "body": { "error": "not_found" } })
    }
}

pub fn run() {
    let root = app_root();
    let cfg = load_config(&root);
    let activity = Arc::new(Mutex::new(load_activity_cache(&root)));
    ensure_activity_fresh(&root, &activity, false);
    tauri::Builder::default()
        .manage(AppState {
            root,
            config: Mutex::new(cfg),
            job: Arc::new(Mutex::new(JobState::default())),
            child: Arc::new(Mutex::new(None)),
            update: Arc::new(Mutex::new(UpdateState::default())),
            activity,
        })
        .invoke_handler(tauri::generate_handler![api_call])
        .run(tauri::generate_context!())
        .expect("error while running sol");
}
