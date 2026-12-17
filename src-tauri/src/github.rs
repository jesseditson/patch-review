use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
};
use tauri::{AppHandle, Manager};

const GITHUB: &str = "https://github.com/";

/// Apps opened from Finder get a PATH without Homebrew, so `gh` is looked up by location first.
fn gh_path() -> Result<&'static Path, String> {
    static GH: OnceLock<Option<PathBuf>> = OnceLock::new();
    GH.get_or_init(|| {
        ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]
            .iter()
            .map(PathBuf::from)
            .find(|p| p.exists())
            .or_else(|| {
                let out = Command::new("/bin/zsh")
                    .args(["-lc", "command -v gh"])
                    .output()
                    .ok()?;
                let found = PathBuf::from(String::from_utf8(out.stdout).ok()?.trim());
                found.is_absolute().then_some(found)
            })
    })
    .as_deref()
    .ok_or_else(|| {
        "GitHub CLI not found. Install it with `brew install gh`, then run `gh auth login`.".into()
    })
}

/// `~/.cache` can be a link to another volume, which macOS asks permission to read. Giving `gh` the
/// app's own cache keeps it off there.
fn command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    if let Some(home) = std::env::var_os("HOME") {
        cmd.env(
            "XDG_CACHE_HOME",
            Path::new(&home).join("Library/Caches/com.jesseditson.app-review"),
        );
    }
    cmd
}

fn gh() -> Result<Command, String> {
    gh_path().map(command)
}

struct Output {
    ok: bool,
    stdout: Vec<u8>,
    stderr: String,
}

fn run(cmd: &mut Command, stdin: Option<&[u8]>) -> Result<Output, String> {
    let mut child = cmd
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(input).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok(Output {
        ok: out.status.success(),
        stdout: out.stdout,
        stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
    })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

fn check_repo(repo: &str) -> Result<(), String> {
    let valid = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    match repo.split_once('/') {
        Some((owner, name)) if valid(owner) && valid(name) => Ok(()),
        _ => Err(format!("Not a repository name: {repo}")),
    }
}

fn check_sha(sha: &str) -> Result<(), String> {
    if sha.len() >= 40 && sha.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(format!("Not a commit: {sha}"))
    }
}

fn post_graphql(query: &str, variables: &Value) -> Result<(Value, String), String> {
    let body = json!({ "query": query, "variables": variables }).to_string();
    let out = run(
        gh()?.args(["api", "graphql", "--input", "-"]),
        Some(body.as_bytes()),
    )?;
    let response = serde_json::from_slice(&out.stdout).unwrap_or(Value::Null);
    Ok((response, out.stderr))
}

/// Returns the raw response. One repository refusing access fails `gh` but still carries
/// everyone else's results, so a response with data is returned whatever the exit status.
#[tauri::command]
pub async fn graphql(query: String, variables: Value) -> Result<Value, String> {
    blocking(move || {
        let (response, stderr) = post_graphql(&query, &variables)?;
        if response["data"].is_object() {
            Ok(response["data"].clone())
        } else {
            Err(stderr)
        }
    })
    .await
}

/// A refused mutation still returns data, with its field null, so any error fails it.
#[tauri::command]
pub async fn mutate(query: String, variables: Value) -> Result<Value, String> {
    blocking(move || {
        let (response, stderr) = post_graphql(&query, &variables)?;
        let errors: Vec<&str> = response["errors"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["message"].as_str())
            .collect();
        if !errors.is_empty() {
            Err(errors.join("\n"))
        } else if response["data"].is_object() {
            Ok(response["data"].clone())
        } else {
            Err(stderr)
        }
    })
    .await
}

#[tauri::command]
pub async fn pr_diff(
    app: AppHandle,
    repo: String,
    number: u64,
    base: String,
    head: String,
) -> Result<String, String> {
    check_repo(&repo)?;
    check_sha(&base)?;
    check_sha(&head)?;
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    blocking(move || {
        let out = run(
            gh()?.args([
                "api",
                "-H",
                "Accept: application/vnd.github.diff",
                &format!("repos/{repo}/pulls/{number}"),
            ]),
            None,
        )?;
        if out.ok {
            return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
        }
        if out.stderr.contains("HTTP 406") {
            return fetched_diff(&cache, &repo, &base, &head);
        }
        Err(out.stderr)
    })
    .await
}

/// GitHub refuses to render diffs over 300 files or 20,000 lines. For those, fetch only the two
/// commits involved and let git diff them.
fn fetched_diff(cache: &Path, repo: &str, base: &str, head: &str) -> Result<String, String> {
    let compare = run(
        gh()?.args([
            "api",
            &format!("repos/{repo}/compare/{base}...{head}?per_page=1"),
            "--jq",
            ".merge_base_commit.sha",
        ]),
        None,
    )?;
    if !compare.ok {
        return Err(compare.stderr);
    }
    let merge_base = String::from_utf8_lossy(&compare.stdout).trim().to_string();
    check_sha(&merge_base)?;

    let dir = cache.join("repos").join(repo);
    let helper = format!(
        "credential.helper=!'{}' auth git-credential",
        gh_path()?.display()
    );
    let git = |args: &[&str]| -> Result<String, String> {
        let out = run(
            command(Path::new("git"))
                .arg("-C")
                .arg(&dir)
                .args(["-c", "credential.helper=", "-c", &helper])
                .args(args),
            None,
        )?;
        if out.ok {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(out.stderr)
        }
    };
    if !dir.join("HEAD").exists() {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        git(&["init", "-q", "--bare"])?;
        git(&[
            "config",
            "remote.origin.url",
            &format!("{GITHUB}{repo}.git"),
        ])?;
        git(&["config", "remote.origin.promisor", "true"])?;
        git(&["config", "remote.origin.partialclonefilter", "blob:none"])?;
    }
    git(&[
        "fetch",
        "-q",
        "--depth=1",
        "--filter=blob:none",
        "origin",
        &merge_base,
        head,
    ])?;
    git(&[
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U3",
        "-M",
        &merge_base,
        head,
    ])
}

#[tauri::command]
pub async fn post_comment(repo: String, number: u64, comment: Value) -> Result<String, String> {
    check_repo(&repo)?;
    blocking(move || {
        let out = run(
            gh()?.args([
                "api",
                &format!("repos/{repo}/pulls/{number}/comments"),
                "--input",
                "-",
                "--jq",
                ".html_url",
            ]),
            Some(comment.to_string().as_bytes()),
        )?;
        if out.ok {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        } else {
            Err(out.stderr)
        }
    })
    .await
}

fn rest_json(out: Output) -> Result<Value, String> {
    if out.ok {
        serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
    } else {
        Err(out.stderr)
    }
}

#[tauri::command]
pub async fn merge_async(repo: String, number: u64, request: Value) -> Result<Value, String> {
    check_repo(&repo)?;
    blocking(move || {
        rest_json(run(
            gh()?.args([
                "api",
                "-X",
                "PUT",
                &format!("repos/{repo}/pulls/{number}/merge-async"),
                "--input",
                "-",
            ]),
            Some(request.to_string().as_bytes()),
        )?)
    })
    .await
}

#[tauri::command]
pub async fn merge_async_status(repo: String, number: u64, uuid: String) -> Result<Value, String> {
    check_repo(&repo)?;
    if uuid.is_empty() || !uuid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err(format!("Not a merge request id: {uuid}"));
    }
    blocking(move || {
        rest_json(run(
            gh()?.args([
                "api",
                &format!("repos/{repo}/pulls/{number}/merge-async/{uuid}"),
            ]),
            None,
        )?)
    })
    .await
}

#[tauri::command]
pub async fn open_on_github(url: String) -> Result<(), String> {
    if !url.starts_with(GITHUB) {
        return Err(format!("Not a GitHub link: {url}"));
    }
    blocking(move || run(Command::new("/usr/bin/open").arg(&url), None).map(|_| ())).await
}
