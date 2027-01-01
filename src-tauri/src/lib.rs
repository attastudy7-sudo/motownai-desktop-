//! The desktop window. It starts the local server (`motown-core`), then opens the web app
//! from it. Everything else, saving packs and working offline, happens in the core.

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    tauri::Builder::default()
        // Opening the app again focuses the window that's already open (one copy of the data).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Updates are switched on by the release build, which adds the signing key to the
            // config (see "Automatic updates" in the README). Without it there is nothing to check.
            if app.config().plugins.0.contains_key("updater") {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = update(handle, false).await {
                        tracing::warn!("update check failed: {e}");
                    }
                });
            }

            let data_dir = app.path().app_data_dir()?;
            let secret = motown_core::random_secret();
            // The site's CSS, JS, fonts and images, shipped inside the installer.
            let bundle_dir = app.path().resource_dir().ok().map(|d| d.join("static")).filter(|d| d.is_dir());
            let cfg = motown_core::Config {
                upstream: motown_core::Config::upstream_from_env(),
                data_dir,
                port: 0,
                secret: Some(secret),
                bundle_dir,
            };
            // The local server lives on Tauri's async runtime for the life of the app.
            let started = tauri::async_runtime::block_on(motown_core::start(cfg))?;
            let local_origin = format!("http://{}", started.addr);
            let boot: url::Url = started.boot_url.parse()?;

            let upstream = motown_core::Config::upstream_from_env();
            let handle = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(boot))
                .title("Motown AI")
                .inner_size(1280.0, 820.0)
                .min_inner_size(900.0, 600.0)
                .center()
                // Let the page receive dropped files itself.
                .disable_drag_drop_handler()
                .on_navigation(move |url| navigate(&handle, url, &local_origin, &upstream));
            // The app's menu bar doubles as the title bar.
            #[cfg(not(target_os = "macos"))]
            let window = window.decorations(false);
            #[cfg(target_os = "macos")]
            let window = window.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
            window.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Motown AI");
}

/// "Check for updates" in Settings. The Store build has no updater: the Store looks after it.
fn check_now(app: tauri::AppHandle) {
    if !app.config().plugins.0.contains_key("updater") {
        return tell(&app, "Updates for this copy come from the Microsoft Store.");
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = update(app.clone(), true).await {
            tracing::warn!("update check failed: {e}");
            tell(&app, "Could not check for updates. Check your internet and try again.");
        }
    });
}

fn tell(app: &tauri::AppHandle, message: &str) {
    app.dialog().message(message).title("Motown AI").show(|_| {});
}

/// Look for a newer release, at launch and when asked. Nothing is installed until the student
/// says yes. Only someone who asked is told there is nothing new.
async fn update(app: tauri::AppHandle, asked_for: bool) -> Result<(), Box<dyn std::error::Error>> {
    let Some(update) = app.updater()?.check().await? else {
        if asked_for {
            tell(&app, &format!("You have the latest version, {}.", app.package_info().version));
        }
        return Ok(());
    };
    let (answer, asked) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!("Motown AI {} is ready. Install it now? The app will restart.", update.version))
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Later".into()))
        .show(move |yes| {
            let _ = answer.send(yes);
        });
    if asked.await.unwrap_or(false) {
        update.download_and_install(|_, _| {}, || {}).await?;
        app.restart();
    }
    Ok(())
}

/// Show or hide the operating system's own title bar.
fn frame(app: &tauri::AppHandle, system: bool) {
    let Some(w) = app.get_webview_window("main") else { return };
    #[cfg(not(target_os = "macos"))]
    let _ = w.set_decorations(system);
    #[cfg(target_os = "macos")]
    let _ = w.set_title_bar_style(if system { tauri::TitleBarStyle::Visible } else { tauri::TitleBarStyle::Overlay });
}

/// Where the window may go. The app itself stays on the local server; the site's own absolute
/// links (and Google sign-in coming back to motownai.com) are sent through it too; other sites
/// open in the student's normal browser. Google's sign-in pages stay in the window so the
/// session lands in the app.
fn navigate(app: &tauri::AppHandle, url: &url::Url, local_origin: &str, upstream: &url::Url) -> bool {
    let origin = url.origin().ascii_serialization();
    if origin == local_origin && url.path() == "/__desktop/check-update" {
        check_now(app.clone());
        return false;
    }
    // The video player inside the Videos tab: a frame, not somewhere the window is going.
    if matches!(url.host_str(), Some("www.youtube.com" | "www.youtube-nocookie.com")) && url.path().starts_with("/embed/") {
        return true;
    }
    // Only our own screens draw window buttons. Anything else shown in the window (Google
    // sign-in, a page from the site) gets the normal title bar back, so it can still be closed.
    if matches!(url.scheme(), "http" | "https") {
        frame(app, origin != local_origin || !url.path().starts_with("/__desktop/"));
    }
    if origin == local_origin || url.scheme() == "about" || url.scheme() == "data" || url.scheme() == "blob" {
        return true;
    }
    let host = url.host_str().unwrap_or("");
    let ours = url.origin() == upstream.origin() || host == "motownai.com" || host == "www.motownai.com";
    if ours {
        let mut local = format!("{local_origin}{}", url.path());
        if let Some(q) = url.query() {
            local.push('?');
            local.push_str(q);
        }
        if let (Some(w), Ok(u)) = (app.get_webview_window("main"), local.parse::<url::Url>()) {
            let _ = w.navigate(u);
        }
        return false;
    }
    if host == "accounts.google.com" || host.ends_with(".google.com") && url.path().starts_with("/o/oauth2") {
        return true;
    }
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = open::that_detached(url.as_str());
    }
    false
}
