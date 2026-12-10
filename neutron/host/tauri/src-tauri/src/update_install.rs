//! Task 17 (CAP-18): real OS install / restart / restore / uninstall.
//!
//! **Binary-only** (`mod update_install` is declared in `main.rs`, never in
//! `lib.rs`): these touch real bundles and the process table, so they are
//! never compiled into the lib or the harness. `NEEDS-HARDWARE` —
//! untestable on this VM; the contract suite covers the driver against the
//! fake installer instead.
//!
//! OS code signing / notarization is Task 22 (deferred pending Juan's
//! certificates): artifacts installed here are minisign-verified by the
//! driver but NOT OS-signed.

use neutron::contracts_gen::NeutronError;
use neutron::ports::{err_result, io_failed, ok_result};
use neutron::updater::PlatformInstaller;
use neutron::wire::NeutronResult;
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows", test))]
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(any(target_os = "macos", target_os = "windows", test))]
static HELPER_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Real platform installer. Constructed once in `main.rs` setup.
pub struct OsPlatformInstaller;

fn to_wire(res: Result<(), NeutronError>) -> NeutronResult<()> {
    match res {
        Ok(()) => ok_result(()),
        Err(e) => err_result(e),
    }
}

#[async_trait::async_trait]
impl PlatformInstaller for OsPlatformInstaller {
    async fn install_staged(&self, staged_artifact: &Path, backup_dir: &Path) -> NeutronResult<()> {
        to_wire(install_staged_inner(staged_artifact, backup_dir).await)
    }

    async fn restart(&self) -> NeutronResult<()> {
        to_wire(restart_inner().await)
    }

    async fn restore_backup(&self, backup_dir: &Path) -> NeutronResult<()> {
        to_wire(restore_backup_inner(backup_dir).await)
    }

    async fn uninstall(&self) -> NeutronResult<()> {
        to_wire(uninstall_inner().await)
    }
}

// ---------------------------------------------------------------------------
// macOS (and cross-device atomic swap helper, tested on all targets)
// ---------------------------------------------------------------------------

/// `true` iff `err` represents POSIX `EXDEV` (cross-device link).
#[cfg(any(target_os = "macos", test))]
fn is_exdev(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::CrossesDevices || err.raw_os_error() == Some(18)
}

/// Move `src` to `dst`, handling `EXDEV` (cross-device link) and existing `dst`
/// by staging into a temp directory on `dst`'s target volume and atomically
/// swapping via same-volume `std::fs::rename` (AUDIT-06).
///
/// Parameterized over `rename_fn` and `copy_fn` so production uses
/// `std::fs::rename` + `/bin/cp -pR` while tests can deterministically inject
/// `EXDEV` on a single filesystem.
#[cfg(any(target_os = "macos", test))]
fn move_dir_with_exdev_fallback<R, C>(
    op: &str,
    src: &Path,
    dst: &Path,
    rename_fn: R,
    copy_fn: C,
) -> Result<(), NeutronError>
where
    R: Fn(&Path, &Path) -> std::io::Result<()>,
    C: Fn(&Path, &Path) -> Result<(), NeutronError>,
{
    if !dst.exists() {
        match rename_fn(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) if is_exdev(&e) => {}
            Err(e) => {
                return Err(io_failed(op, format!("rename {}: {e}", dst.display())));
            }
        }
    }

    let parent = dst
        .parent()
        .ok_or_else(|| io_failed(op, format!("target has no parent dir: {}", dst.display())))?;
    let dst_name = dst
        .file_name()
        .ok_or_else(|| io_failed(op, format!("target has no file name: {}", dst.display())))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| io_failed(op, format!("create target parent: {e}")))?;

    let seq = HELPER_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_dir = parent.join(format!(".neutron-swap-{}-{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir)
        .map_err(|e| io_failed(op, format!("create swap dir on target volume: {e}")))?;
    let staged = tmp_dir.join(dst_name);

    let moved_from_src = match rename_fn(src, &staged) {
        Ok(()) => true,
        Err(e) if is_exdev(&e) => {
            if let Err(copy_err) = copy_fn(src, &staged) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err(copy_err);
            }
            false
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(io_failed(op, format!("stage bundle on target volume: {e}")));
        }
    };

    // Both `staged` and `dst` now live on `parent`'s volume, so `std::fs::rename`
    // is an atomic same-volume swap and cannot fail with EXDEV.
    if dst.exists() {
        let displaced = tmp_dir.join("displaced");
        if let Err(e) = std::fs::rename(dst, &displaced) {
            if moved_from_src {
                let _ = rename_fn(&staged, src);
            }
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(io_failed(op, format!("displace existing target: {e}")));
        }
        if let Err(e) = std::fs::rename(&staged, dst) {
            let _ = std::fs::rename(&displaced, dst);
            if moved_from_src {
                let _ = rename_fn(&staged, src);
            }
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(io_failed(op, format!("commit swapped target: {e}")));
        }
    } else if let Err(e) = std::fs::rename(&staged, dst) {
        if moved_from_src {
            let _ = rename_fn(&staged, src);
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(io_failed(op, format!("commit target: {e}")));
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
    if !moved_from_src {
        let remove_res = if src.is_dir() {
            std::fs::remove_dir_all(src)
        } else {
            std::fs::remove_file(src)
        };
        if let Err(e) = remove_res {
            tracing::warn!(
                event = "update.install.cleanup_source_failed",
                path = %src.display(),
                error = %e,
                "failed to remove source after cross-volume swap"
            );
        }
    }
    Ok(())
}

/// `…/Neutron.app/Contents/MacOS/neutron` → `…/Neutron.app`.
#[cfg(target_os = "macos")]
fn current_bundle() -> Result<std::path::PathBuf, NeutronError> {
    let exe = std::env::current_exe()
        .map_err(|e| io_failed("update.install", format!("current_exe: {e}")))?;
    exe.ancestors()
        .nth(3)
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            io_failed(
                "update.install",
                "exe is not inside a .app bundle".to_string(),
            )
        })
}

/// Run a command to completion; non-zero exit becomes `io_failed`.
#[cfg(target_os = "macos")]
fn run(op: &str, mut cmd: std::process::Command) -> Result<(), NeutronError> {
    let out = cmd
        .output()
        .map_err(|e| io_failed(op, format!("spawn: {e}")))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(io_failed(
            op,
            format!(
                "exit {}: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ))
    }
}

/// Copy a macOS `.app` bundle preserving symlinks, permissions, and timestamps.
#[cfg(target_os = "macos")]
fn copy_bundle_macos(op: &str, src: &Path, dst: &Path) -> Result<(), NeutronError> {
    let mut cp = std::process::Command::new("/bin/cp");
    cp.args(["-pR", &src.to_string_lossy(), &dst.to_string_lossy()]);
    run(op, cp)
}

#[cfg(target_os = "macos")]
#[allow(clippy::redundant_closure)]
fn move_bundle_exdev_safe(op: &str, src: &Path, dst: &Path) -> Result<(), NeutronError> {
    move_dir_with_exdev_fallback(
        op,
        src,
        dst,
        // A closure, not `std::fs::rename` by name: the generic fn item pins
        // one lifetime and fails the helper's `Fn(&Path, &Path)` bound.
        |s, d| std::fs::rename(s, d),
        |s, d| copy_bundle_macos(op, s, d),
    )
}

#[cfg(target_os = "macos")]
async fn install_staged_inner(
    staged_artifact: &Path,
    backup_dir: &Path,
) -> Result<(), NeutronError> {
    let bundle = current_bundle()?;
    let bundle_parent = bundle
        .parent()
        .ok_or_else(|| io_failed("update.install", "bundle has no parent dir".to_string()))?;
    let bundle_name = bundle
        .file_name()
        .ok_or_else(|| io_failed("update.install", "bundle has no name".to_string()))?;
    let mount = std::env::temp_dir().join(format!("neutron-update-{}", std::process::id()));
    std::fs::create_dir_all(&mount)
        .map_err(|e| io_failed("update.install", format!("mountpoint: {e}")))?;

    // 1. Mount the signed .dmg (verified by the driver before staging).
    let mut attach = std::process::Command::new("/usr/bin/hdiutil");
    attach.args([
        "attach",
        "-nobrowse",
        "-mountpoint",
        &mount.to_string_lossy(),
        &staged_artifact.to_string_lossy(),
    ]);
    if let Err(e) = run("update.install", attach) {
        let _ = std::fs::remove_dir(&mount);
        return Err(e);
    }
    let detach = || {
        let mut d = std::process::Command::new("/usr/bin/hdiutil");
        d.args(["detach", &mount.to_string_lossy()]);
        let _ = run("update.install", d);
        let _ = std::fs::remove_dir(&mount);
    };

    // 2. Find the .app inside.
    let app = std::fs::read_dir(&mount)
        .map_err(|e| io_failed("update.install", format!("read dmg: {e}")))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or_else(|| io_failed("update.install", "no .app in dmg".to_string()));
    let app = match app {
        Ok(a) => a,
        Err(e) => {
            detach();
            return Err(e);
        }
    };

    // 3. Stage the new .app into a temp directory ON THE TARGET VOLUME before
    //    touching the running bundle, then strip quarantine.
    let seq = HELPER_COUNTER.fetch_add(1, Ordering::Relaxed);
    let stage_dir = bundle_parent.join(format!(
        ".neutron-update-stage-{}-{seq}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&stage_dir);
    if let Err(e) = std::fs::create_dir_all(&stage_dir) {
        detach();
        return Err(io_failed("update.install", format!("stage dir: {e}")));
    }
    let staged_new_app = stage_dir.join(bundle_name);
    if let Err(e) = copy_bundle_macos("update.install", &app, &staged_new_app) {
        let _ = std::fs::remove_dir_all(&stage_dir);
        detach();
        return Err(e);
    }
    let mut xattr = std::process::Command::new("/usr/bin/xattr");
    xattr.args([
        "-dr",
        "com.apple.quarantine",
        &staged_new_app.to_string_lossy(),
    ]);
    let _ = run("update.install", xattr);

    // 4. Back up the current bundle (EXDEV-safe when backup_dir is on another
    //    volume), then atomically swap staged_new_app into place on the target
    //    volume.
    if backup_dir.exists() {
        let _ = std::fs::remove_dir_all(backup_dir);
    }
    if let Err(e) = std::fs::create_dir_all(backup_dir) {
        let _ = std::fs::remove_dir_all(&stage_dir);
        detach();
        return Err(io_failed("update.install", format!("backup dir: {e}")));
    }
    let backup_app = backup_dir.join(bundle_name);
    match std::fs::rename(&bundle, &backup_app) {
        Ok(()) => {
            if let Err(e) = std::fs::rename(&staged_new_app, &bundle) {
                let _ = move_bundle_exdev_safe("update.install", &backup_app, &bundle);
                let _ = std::fs::remove_dir_all(&stage_dir);
                detach();
                return Err(io_failed("update.install", format!("commit bundle: {e}")));
            }
        }
        Err(e) if is_exdev(&e) => {
            // Cross-device: copy the current bundle into a temp path on
            // backup_dir's volume and rename atomically to backup_app, then
            // swap on bundle_parent's volume (guaranteed same volume).
            let backup_tmp = backup_dir.join(format!(".backup-tmp-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&backup_tmp);
            if let Err(copy_err) = copy_bundle_macos("update.install", &bundle, &backup_tmp) {
                let _ = std::fs::remove_dir_all(&backup_tmp);
                let _ = std::fs::remove_dir_all(&stage_dir);
                detach();
                return Err(copy_err);
            }
            if let Err(ren_err) = std::fs::rename(&backup_tmp, &backup_app) {
                let _ = std::fs::remove_dir_all(&backup_tmp);
                let _ = std::fs::remove_dir_all(&stage_dir);
                detach();
                return Err(io_failed(
                    "update.install",
                    format!("commit backup: {ren_err}"),
                ));
            }
            let displaced = stage_dir.join("displaced.app");
            if let Err(disp_err) = std::fs::rename(&bundle, &displaced) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                detach();
                return Err(io_failed(
                    "update.install",
                    format!("displace bundle: {disp_err}"),
                ));
            }
            if let Err(commit_err) = std::fs::rename(&staged_new_app, &bundle) {
                let _ = std::fs::rename(&displaced, &bundle);
                let _ = std::fs::remove_dir_all(&stage_dir);
                detach();
                return Err(io_failed(
                    "update.install",
                    format!("commit bundle: {commit_err}"),
                ));
            }
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&stage_dir);
            detach();
            return Err(io_failed("update.install", format!("backup bundle: {e}")));
        }
    }

    let _ = std::fs::remove_dir_all(&stage_dir);
    detach();
    Ok(())
}

#[cfg(target_os = "macos")]
async fn restart_inner() -> Result<(), NeutronError> {
    let bundle = current_bundle()?;
    std::process::Command::new("/usr/bin/open")
        .args(["-n", &bundle.to_string_lossy()])
        .spawn()
        .map_err(|e| io_failed("update.restart", format!("relaunch: {e}")))?;
    // The old process must go away now; the new bundle is running.
    std::process::exit(0);
}

#[cfg(target_os = "macos")]
async fn restore_backup_inner(backup_dir: &Path) -> Result<(), NeutronError> {
    let bundle = current_bundle()?;
    let bundle_name = bundle
        .file_name()
        .ok_or_else(|| io_failed("update.rollback", "bundle has no name".to_string()))?;
    let backup_app = backup_dir.join(bundle_name);
    if !backup_app.exists() {
        return Err(io_failed(
            "update.rollback",
            "no backup to restore".to_string(),
        ));
    }
    // EXDEV-safe atomic swap: stages backup onto bundle's volume before
    // displacing the broken bundle, so a cross-volume error never deletes the
    // only copy on disk.
    move_bundle_exdev_safe("update.rollback", &backup_app, &bundle)
}

#[cfg(target_os = "macos")]
async fn uninstall_inner() -> Result<(), NeutronError> {
    let bundle = current_bundle()?;
    // The data directory is deliberately left alone (notes survive).
    std::fs::remove_dir_all(&bundle)
        .map_err(|e| io_failed("system.uninstall", format!("remove bundle: {e}")))?;
    std::process::exit(0);
}

// ---------------------------------------------------------------------------
// Windows (detached post-exit apply / rollback / uninstall helpers, AUDIT-06)
// ---------------------------------------------------------------------------

/// Safely single-quote a string literal for PowerShell (`'...'` expands no
/// variables or commands; embedded single quotes are doubled). Rejects NUL
/// and line breaks so paths can never break out of the script line.
#[cfg(any(target_os = "windows", test))]
fn ps_single_quote(s: &str) -> Result<String, NeutronError> {
    if s.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return Err(io_failed(
            "update.install",
            "path contains illegal control characters".to_string(),
        ));
    }
    Ok(format!("'{}'", s.replace('\'', "''")))
}

/// Build a detached PowerShell helper script that waits for `parent_pid` to
/// exit (unlocking the app's exe), runs the verified NSIS installer silently
/// (`/S`), restores `backup_dir` if the installer fails, relaunches
/// `relaunch_exe`, and deletes itself.
#[cfg(any(target_os = "windows", test))]
fn build_windows_apply_script(
    parent_pid: u32,
    staged_artifact: &Path,
    backup_dir: &Path,
    install_dir: &Path,
    relaunch_exe: &Path,
) -> Result<String, NeutronError> {
    let installer = ps_single_quote(&staged_artifact.to_string_lossy())?;
    let backup = ps_single_quote(&backup_dir.to_string_lossy())?;
    let install = ps_single_quote(&install_dir.to_string_lossy())?;
    let exe = ps_single_quote(&relaunch_exe.to_string_lossy())?;
    Ok(format!(
        "$ErrorActionPreference = 'Stop'\r\n\
$parentPid = {parent_pid}\r\n\
$installer = {installer}\r\n\
$backupDir = {backup}\r\n\
$installDir = {install}\r\n\
$exe = {exe}\r\n\
$scriptPath = $MyInvocation.MyCommand.Path\r\n\
for ($i = 0; $i -lt 300; $i++) {{\r\n\
    if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
    Start-Sleep -Milliseconds 200\r\n\
}}\r\n\
try {{\r\n\
    $proc = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru\r\n\
    if ($proc.ExitCode -ne 0) {{\r\n\
        throw \"installer exited with code $($proc.ExitCode)\"\r\n\
    }}\r\n\
}} catch {{\r\n\
    if (Test-Path -LiteralPath $backupDir) {{\r\n\
        if (Test-Path -LiteralPath $installDir) {{\r\n\
            Get-ChildItem -LiteralPath $installDir -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue\r\n\
        }} else {{\r\n\
            New-Item -ItemType Directory -Path $installDir -Force | Out-Null\r\n\
        }}\r\n\
        Get-ChildItem -LiteralPath $backupDir -Force | Copy-Item -Destination $installDir -Recurse -Force\r\n\
    }}\r\n\
}} finally {{\r\n\
    if (Test-Path -LiteralPath $exe) {{\r\n\
        Start-Process -FilePath $exe\r\n\
    }}\r\n\
    if ($scriptPath -and (Test-Path -LiteralPath $scriptPath)) {{\r\n\
        Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue\r\n\
    }}\r\n\
}}\r\n"
    ))
}

/// Build a detached PowerShell helper script that waits for `parent_pid` to
/// exit before replacing `install_dir` from `backup_dir`, relaunching
/// `relaunch_exe`, and deleting itself.
#[cfg(any(target_os = "windows", test))]
fn build_windows_rollback_script(
    parent_pid: u32,
    backup_dir: &Path,
    install_dir: &Path,
    relaunch_exe: &Path,
) -> Result<String, NeutronError> {
    let backup = ps_single_quote(&backup_dir.to_string_lossy())?;
    let install = ps_single_quote(&install_dir.to_string_lossy())?;
    let exe = ps_single_quote(&relaunch_exe.to_string_lossy())?;
    Ok(format!(
        "$ErrorActionPreference = 'Stop'\r\n\
$parentPid = {parent_pid}\r\n\
$backupDir = {backup}\r\n\
$installDir = {install}\r\n\
$exe = {exe}\r\n\
$scriptPath = $MyInvocation.MyCommand.Path\r\n\
for ($i = 0; $i -lt 300; $i++) {{\r\n\
    if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
    Start-Sleep -Milliseconds 200\r\n\
}}\r\n\
try {{\r\n\
    if (Test-Path -LiteralPath $backupDir) {{\r\n\
        if (Test-Path -LiteralPath $installDir) {{\r\n\
            Get-ChildItem -LiteralPath $installDir -Force | Remove-Item -Recurse -Force\r\n\
        }} else {{\r\n\
            New-Item -ItemType Directory -Path $installDir -Force | Out-Null\r\n\
        }}\r\n\
        Get-ChildItem -LiteralPath $backupDir -Force | Copy-Item -Destination $installDir -Recurse -Force\r\n\
    }}\r\n\
}} finally {{\r\n\
    if (Test-Path -LiteralPath $exe) {{\r\n\
        Start-Process -FilePath $exe\r\n\
    }}\r\n\
    if ($scriptPath -and (Test-Path -LiteralPath $scriptPath)) {{\r\n\
        Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue\r\n\
    }}\r\n\
}}\r\n"
    ))
}

/// Build a detached PowerShell helper script that waits for `parent_pid` to
/// exit before running `Uninstall.exe /S` (if present) and removing
/// `install_dir` without touching the user's data directory.
#[cfg(any(target_os = "windows", test))]
fn build_windows_uninstall_script(
    parent_pid: u32,
    uninstaller: &Path,
    install_dir: &Path,
) -> Result<String, NeutronError> {
    let uninst = ps_single_quote(&uninstaller.to_string_lossy())?;
    let install = ps_single_quote(&install_dir.to_string_lossy())?;
    Ok(format!(
        "$ErrorActionPreference = 'SilentlyContinue'\r\n\
$parentPid = {parent_pid}\r\n\
$uninstaller = {uninst}\r\n\
$installDir = {install}\r\n\
$scriptPath = $MyInvocation.MyCommand.Path\r\n\
for ($i = 0; $i -lt 300; $i++) {{\r\n\
    if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
    Start-Sleep -Milliseconds 200\r\n\
}}\r\n\
try {{\r\n\
    if (Test-Path -LiteralPath $uninstaller) {{\r\n\
        Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait\r\n\
    }}\r\n\
    if (Test-Path -LiteralPath $installDir) {{\r\n\
        Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue\r\n\
    }}\r\n\
}} finally {{\r\n\
    if ($scriptPath -and (Test-Path -LiteralPath $scriptPath)) {{\r\n\
        Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue\r\n\
    }}\r\n\
}}\r\n"
    ))
}

/// Set when `install_staged_inner` or `restore_backup_inner` has already
/// spawned a detached post-exit helper that will relaunch the app's exe.
/// `restart_inner` then exits immediately instead of spawning a competing
/// instance that would re-lock the app's exe.
#[cfg(target_os = "windows")]
static DETACHED_RELAUNCH_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Install dir = the directory containing the running .exe (per-user NSIS
/// install, e.g. `%LOCALAPPDATA%\Spark`).
#[cfg(target_os = "windows")]
fn install_dir() -> Result<std::path::PathBuf, NeutronError> {
    let exe = std::env::current_exe()
        .map_err(|e| io_failed("update.install", format!("current_exe: {e}")))?;
    exe.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| io_failed("update.install", "exe has no parent dir".to_string()))
}

/// The binary the post-update / rollback helper relaunches: the one running
/// now, so the name tauri.conf.json's `mainBinaryName` gives it never matters.
#[cfg(target_os = "windows")]
fn relaunch_exe() -> Result<std::path::PathBuf, NeutronError> {
    std::env::current_exe().map_err(|e| io_failed("update.install", format!("current_exe: {e}")))
}

#[cfg(target_os = "windows")]
fn powershell_exe() -> std::path::PathBuf {
    if let Ok(root) = std::env::var("SystemRoot") {
        let candidate = Path::new(&root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    std::path::PathBuf::from("powershell.exe")
}

/// Write `script` to a temp `.ps1` file and launch it detached without a
/// console window so it outlives the current process.
#[cfg(target_os = "windows")]
fn launch_detached_ps_script(op: &str, prefix: &str, script: &str) -> Result<(), NeutronError> {
    use std::os::windows::process::CommandExt as _;
    use std::process::Stdio;

    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let seq = HELPER_COUNTER.fetch_add(1, Ordering::Relaxed);
    let script_path =
        std::env::temp_dir().join(format!("{prefix}-{}-{seq}.ps1", std::process::id()));
    std::fs::write(&script_path, script)
        .map_err(|e| io_failed(op, format!("write helper script: {e}")))?;

    let mut cmd = std::process::Command::new(powershell_exe());
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ])
    .arg(&script_path)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);

    if let Err(e) = cmd.spawn() {
        let _ = std::fs::remove_file(&script_path);
        return Err(io_failed(op, format!("spawn detached helper: {e}")));
    }
    Ok(())
}

/// Recursive directory copy (reading a running `.exe` for backup is permitted
/// on Windows, unlike overwriting or deleting it).
#[cfg(target_os = "windows")]
fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), to)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
async fn install_staged_inner(
    staged_artifact: &Path,
    backup_dir: &Path,
) -> Result<(), NeutronError> {
    let dir = install_dir()?;
    // 1. Back up the current install while still running (read-only copy).
    if backup_dir.exists() {
        std::fs::remove_dir_all(backup_dir)
            .map_err(|e| io_failed("update.install", format!("clear backup: {e}")))?;
    }
    copy_dir(&dir, backup_dir)
        .map_err(|e| io_failed("update.install", format!("backup install: {e}")))?;

    // 2. Spawn a detached post-exit helper that waits for this PID to exit
    //    (unlocking the app's exe), runs the verified NSIS installer silently,
    //    restores backup on failure, and relaunches the app's exe.
    let exe = relaunch_exe()?;
    let script =
        build_windows_apply_script(std::process::id(), staged_artifact, backup_dir, &dir, &exe)?;
    launch_detached_ps_script("update.install", "neutron-update-apply", &script)?;
    DETACHED_RELAUNCH_SCHEDULED.store(true, Ordering::SeqCst);
    Ok(())
}

#[cfg(target_os = "windows")]
async fn restart_inner() -> Result<(), NeutronError> {
    if DETACHED_RELAUNCH_SCHEDULED.swap(false, Ordering::SeqCst) {
        // Exit immediately so the detached apply/rollback helper sees our PID
        // terminate, performs the unlocked file swap, and relaunches the app's exe.
        std::process::exit(0);
    }
    let exe = relaunch_exe()?;
    std::process::Command::new(&exe)
        .spawn()
        .map_err(|e| io_failed("update.restart", format!("relaunch: {e}")))?;
    std::process::exit(0);
}

#[cfg(target_os = "windows")]
async fn restore_backup_inner(backup_dir: &Path) -> Result<(), NeutronError> {
    if !backup_dir.exists() {
        return Err(io_failed(
            "update.rollback",
            "no backup to restore".to_string(),
        ));
    }
    let dir = install_dir()?;
    let exe = relaunch_exe()?;
    let script = build_windows_rollback_script(std::process::id(), backup_dir, &dir, &exe)?;
    launch_detached_ps_script("update.rollback", "neutron-update-rollback", &script)?;
    DETACHED_RELAUNCH_SCHEDULED.store(true, Ordering::SeqCst);
    Ok(())
}

#[cfg(target_os = "windows")]
async fn uninstall_inner() -> Result<(), NeutronError> {
    let dir = install_dir()?;
    let uninstaller = dir.join("Uninstall.exe");
    // Detached post-exit helper waits for this PID to exit before running
    // Uninstall.exe /S and removing install_dir; data dir is untouched.
    let script = build_windows_uninstall_script(std::process::id(), &uninstaller, &dir)?;
    launch_detached_ps_script("system.uninstall", "neutron-uninstall", &script)?;
    std::process::exit(0);
}

// ---------------------------------------------------------------------------
// Any other OS (Linux is dropped per steering; this is unreachable in the
// release matrix but keeps the binary compiling if mis-targeted).
// ---------------------------------------------------------------------------

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn install_staged_inner(_staged: &Path, _backup: &Path) -> Result<(), NeutronError> {
    Err(io_failed(
        "update.install",
        "unsupported platform".to_string(),
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn restart_inner() -> Result<(), NeutronError> {
    Err(io_failed(
        "update.restart",
        "unsupported platform".to_string(),
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn restore_backup_inner(_backup: &Path) -> Result<(), NeutronError> {
    Err(io_failed(
        "update.rollback",
        "unsupported platform".to_string(),
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn uninstall_inner() -> Result<(), NeutronError> {
    Err(io_failed(
        "system.uninstall",
        "unsupported platform".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn copy_dir_test(src: &Path, dst: &Path) -> Result<(), NeutronError> {
        fn rec(s: &Path, d: &Path) -> std::io::Result<()> {
            std::fs::create_dir_all(d)?;
            for entry in std::fs::read_dir(s)? {
                let entry = entry?;
                let to = d.join(entry.file_name());
                if entry.file_type()?.is_dir() {
                    rec(&entry.path(), &to)?;
                } else {
                    std::fs::copy(entry.path(), to)?;
                }
            }
            Ok(())
        }
        rec(src, dst).map_err(|e| io_failed("test.copy", e.to_string()))
    }

    #[test]
    fn is_exdev_detects_cross_device_errors() {
        assert!(is_exdev(&std::io::Error::from(
            std::io::ErrorKind::CrossesDevices
        )));
        assert!(is_exdev(&std::io::Error::from_raw_os_error(18)));
        assert!(!is_exdev(&std::io::Error::from(
            std::io::ErrorKind::PermissionDenied
        )));
        assert!(!is_exdev(&std::io::Error::from(
            std::io::ErrorKind::NotFound
        )));
    }

    #[test]
    fn exdev_fallback_copies_to_target_volume_and_swaps_atomically() {
        let root = std::env::temp_dir().join(format!("neutron-exdev-test-{}", ulid::Ulid::new()));
        let src = root.join("vol_a/Spark.app");
        let dst = root.join("vol_b/Spark.app");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("version.txt"), b"v2").unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(dst.join("version.txt"), b"v1").unwrap();

        // Simulate cross-device EXDEV on every rename from `src`.
        move_dir_with_exdev_fallback(
            "update.install",
            &src,
            &dst,
            |_, _| Err(std::io::Error::from_raw_os_error(18)),
            copy_dir_test,
        )
        .expect("EXDEV fallback must swap cleanly");

        assert_eq!(std::fs::read(dst.join("version.txt")).unwrap(), b"v2");
        assert!(!src.exists(), "source removed after cross-volume swap");

        // Failure during cross-volume copy must leave existing dst untouched.
        let src2 = root.join("vol_a/Spark2.app");
        std::fs::create_dir_all(&src2).unwrap();
        std::fs::write(src2.join("version.txt"), b"v3").unwrap();
        let err = move_dir_with_exdev_fallback(
            "update.install",
            &src2,
            &dst,
            |_, _| Err(std::io::Error::from_raw_os_error(18)),
            |_, _| Err(io_failed("update.install", "disk full")),
        );
        assert!(err.is_err());
        assert_eq!(
            std::fs::read(dst.join("version.txt")).unwrap(),
            b"v2",
            "existing target preserved when cross-volume copy fails"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ps_single_quote_escapes_special_chars_and_rejects_control_chars() {
        assert_eq!(
            ps_single_quote(r"C:\Users\O'Connor\$env:PATH\Spark").unwrap(),
            r"'C:\Users\O''Connor\$env:PATH\Spark'"
        );
        assert!(ps_single_quote("bad\nline").is_err());
        assert!(ps_single_quote("bad\rline").is_err());
        assert!(ps_single_quote("bad\0nul").is_err());
    }

    /// The relaunch target must be the running binary, whatever name
    /// `mainBinaryName` gave it, or an update leaves the app closed.
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_relaunch_target_is_the_running_binary() {
        let exe = super::relaunch_exe().unwrap();
        assert_eq!(exe, std::env::current_exe().unwrap());
    }

    #[test]
    fn windows_detached_helper_scripts_wait_for_pid_and_relaunch() {
        let staged = PathBuf::from(r"C:\Users\O'Connor\AppData\Local\Spark\staging\setup.exe");
        let backup = PathBuf::from(r"C:\Users\O'Connor\AppData\Local\Spark\previous");
        let install = PathBuf::from(r"C:\Users\O'Connor\AppData\Local\Spark");
        let exe = install.join("Spark.exe");

        let apply = build_windows_apply_script(4242, &staged, &backup, &install, &exe).unwrap();
        assert!(apply.contains("$parentPid = 4242"));
        assert!(apply.contains("Get-Process -Id $parentPid"));
        assert!(apply.contains("O''Connor"));
        assert!(apply.contains("'/S'"));
        assert!(apply.contains("Copy-Item"));
        assert!(apply.contains("Start-Process -FilePath $exe"));
        assert!(apply.contains("Remove-Item -LiteralPath $scriptPath"));

        let rollback = build_windows_rollback_script(4242, &backup, &install, &exe).unwrap();
        assert!(rollback.contains("$parentPid = 4242"));
        assert!(rollback.contains("Get-Process -Id $parentPid"));
        assert!(rollback.contains("Copy-Item"));
        assert!(rollback.contains("Start-Process -FilePath $exe"));

        let uninstaller = install.join("Uninstall.exe");
        let uninstall = build_windows_uninstall_script(4242, &uninstaller, &install).unwrap();
        assert!(uninstall.contains("$parentPid = 4242"));
        assert!(uninstall.contains("Uninstall.exe"));
        assert!(uninstall.contains("Remove-Item -LiteralPath $installDir"));
    }
}
