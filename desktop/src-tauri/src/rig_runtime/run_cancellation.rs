use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::Notify;

/// Cooperative cancellation state shared by the Tauri cancel command and an active run.
/// Network/tool futures are dropped at their next await boundary after this flag is raised.
#[derive(Debug, Default)]
pub(crate) struct RunCancellation {
    cancelled: AtomicBool,
    notify: Notify,
}

impl RunCancellation {
    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        // There is only one active cancellation wait at a time for each run. `notify_one`
        // retains a permit when cancellation races just ahead of the next await boundary.
        self.notify.notify_one();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(crate) async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        self.notify.notified().await;
    }
}

static ACTIVE_RUNS: OnceLock<Mutex<HashMap<String, Arc<RunCancellation>>>> = OnceLock::new();

fn active_runs() -> &'static Mutex<HashMap<String, Arc<RunCancellation>>> {
    ACTIVE_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn register_run(run_id: &str) -> Arc<RunCancellation> {
    let cancellation = Arc::new(RunCancellation::default());
    if let Ok(mut runs) = active_runs().lock() {
        runs.insert(run_id.to_string(), Arc::clone(&cancellation));
    }
    cancellation
}

pub(crate) fn request_cancel(run_id: &str) -> bool {
    let cancellation = active_runs()
        .lock()
        .ok()
        .and_then(|runs| runs.get(run_id).cloned());
    if let Some(cancellation) = cancellation {
        cancellation.cancel();
        true
    } else {
        false
    }
}

pub(crate) fn unregister_run(run_id: &str) {
    if let Ok(mut runs) = active_runs().lock() {
        runs.remove(run_id);
    }
}

#[cfg(all(
    feature = "gepa-lab",
    any(target_os = "windows", target_os = "android")
))]
pub(crate) fn is_run_registered(run_id: &str) -> bool {
    active_runs()
        .lock()
        .is_ok_and(|runs| runs.contains_key(run_id))
}
