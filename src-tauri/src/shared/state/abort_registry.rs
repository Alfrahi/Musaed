//! Abort-handle registries mapping request/model/project IDs to cancellation tokens.

use dashmap::DashMap;
use std::sync::Arc;
use std::sync::LazyLock;
use tokio_util::sync::CancellationToken;

/// Map of request_id -> CancellationToken for aborting active chat streams.
pub static ABORT_HANDLES: LazyLock<DashMap<String, Arc<CancellationToken>>> =
    LazyLock::new(DashMap::new);

/// Map of model name -> CancellationToken for aborting active model pulls.
pub static PULL_ABORT_HANDLES: LazyLock<DashMap<String, Arc<CancellationToken>>> =
    LazyLock::new(DashMap::new);

/// Map of project_id -> CancellationToken for aborting active RAG indexing.
pub static RAG_INDEX_ABORT_HANDLES: LazyLock<DashMap<String, Arc<CancellationToken>>> =
    LazyLock::new(DashMap::new);

/// Removes abort-handle entries whose token is already cancelled. A cancelled
/// token means the owning stream has finished or been aborted, so the handle
/// is dead weight. Live tasks retain their entries until their cleanup guard
/// (or normal completion path) removes them, so this sweep never evicts an
/// active, uncancelled operation.
pub fn sweep_stale_abort_handles() {
    ABORT_HANDLES.retain(|_, token| !token.is_cancelled());
    PULL_ABORT_HANDLES.retain(|_, token| !token.is_cancelled());
    RAG_INDEX_ABORT_HANDLES.retain(|_, token| !token.is_cancelled());
}

/// Which registry an [`AbortHandleGuard`] owns an entry in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbortHandleRegistry {
    Chat,
    Pull,
    RagIndex,
}

/// Removes its registry entry when dropped, including during panic unwinding.
///
/// A spawned stream/index task normally removes its handle explicitly. If the
/// task panics before that removal, the handle would otherwise remain in the
/// registry forever with an uncancelled token. Moving a guard into the task
/// makes cleanup unconditional at task exit.
#[derive(Debug)]
pub struct AbortHandleGuard {
    key: String,
    registry: AbortHandleRegistry,
}

impl AbortHandleGuard {
    pub fn new(key: impl Into<String>, registry: AbortHandleRegistry) -> Self {
        Self {
            key: key.into(),
            registry,
        }
    }
}

impl Drop for AbortHandleGuard {
    fn drop(&mut self) {
        match self.registry {
            AbortHandleRegistry::Chat => {
                ABORT_HANDLES.remove(&self.key);
            }
            AbortHandleRegistry::Pull => {
                PULL_ABORT_HANDLES.remove(&self.key);
            }
            AbortHandleRegistry::RagIndex => {
                RAG_INDEX_ABORT_HANDLES.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-chat";
        ABORT_HANDLES.insert(key.to_string(), Arc::new(CancellationToken::new()));
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::Chat);
        }
        assert!(!ABORT_HANDLES.contains_key(key));
    }

    #[test]
    fn pull_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-pull";
        PULL_ABORT_HANDLES.insert(key.to_string(), Arc::new(CancellationToken::new()));
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::Pull);
        }
        assert!(!PULL_ABORT_HANDLES.contains_key(key));
    }

    #[test]
    fn rag_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-rag";
        RAG_INDEX_ABORT_HANDLES.insert(key.to_string(), Arc::new(CancellationToken::new()));
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::RagIndex);
        }
        assert!(!RAG_INDEX_ABORT_HANDLES.contains_key(key));
    }
}
