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

/// Removes the entry for `key` from `registry` only when it still maps to
/// `token` (compared by pointer identity), returning `true` when it removed
/// the entry.
///
/// Registry slots are keyed by a stable identifier (request id, model name,
/// project id) and can be re-registered while an older owner is still
/// exiting. Identity-checked removal is what makes cleanup side-effect-free
/// for a superseded owner: an exiting task can only ever remove the handle
/// its own task registered, never the successor's live one.
pub fn remove_abort_handle_if_current(
    registry: AbortHandleRegistry,
    key: &str,
    token: &Arc<CancellationToken>,
) -> bool {
    match registry {
        AbortHandleRegistry::Chat => ABORT_HANDLES
            .remove_if(key, |_, t| Arc::ptr_eq(t, token))
            .is_some(),
        AbortHandleRegistry::Pull => PULL_ABORT_HANDLES
            .remove_if(key, |_, t| Arc::ptr_eq(t, token))
            .is_some(),
        AbortHandleRegistry::RagIndex => RAG_INDEX_ABORT_HANDLES
            .remove_if(key, |_, t| Arc::ptr_eq(t, token))
            .is_some(),
    }
}

/// Removes its registry entry when dropped, including during panic unwinding.
///
/// A spawned stream/index task normally removes its handle explicitly. If the
/// task panics before that removal, the handle would otherwise remain in the
/// registry forever with an uncancelled token. Moving a guard into the task
/// makes cleanup unconditional at task exit.
///
/// The guard carries the token its task registered and removes the entry only
/// when it still maps to that exact token (see
/// [`remove_abort_handle_if_current`]): a slot re-registered by a newer run
/// must survive an older owner's cleanup.
#[derive(Debug)]
pub struct AbortHandleGuard {
    key: String,
    registry: AbortHandleRegistry,
    token: Arc<CancellationToken>,
}

impl AbortHandleGuard {
    pub fn new(
        key: impl Into<String>,
        registry: AbortHandleRegistry,
        token: Arc<CancellationToken>,
    ) -> Self {
        Self {
            key: key.into(),
            registry,
            token,
        }
    }
}

impl Drop for AbortHandleGuard {
    fn drop(&mut self) {
        remove_abort_handle_if_current(self.registry, &self.key, &self.token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-chat";
        let token = Arc::new(CancellationToken::new());
        ABORT_HANDLES.insert(key.to_string(), token.clone());
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::Chat, token);
        }
        assert!(!ABORT_HANDLES.contains_key(key));
    }

    #[test]
    fn pull_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-pull";
        let token = Arc::new(CancellationToken::new());
        PULL_ABORT_HANDLES.insert(key.to_string(), token.clone());
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::Pull, token);
        }
        assert!(!PULL_ABORT_HANDLES.contains_key(key));
    }

    #[test]
    fn rag_guard_removes_its_entry_when_dropped() {
        let key = "guard-test-rag";
        let token = Arc::new(CancellationToken::new());
        RAG_INDEX_ABORT_HANDLES.insert(key.to_string(), token.clone());
        {
            let _guard = AbortHandleGuard::new(key, AbortHandleRegistry::RagIndex, token);
        }
        assert!(!RAG_INDEX_ABORT_HANDLES.contains_key(key));
    }

    /// A slot re-registered by a newer owner while the older guard is still
    /// alive must survive that guard's drop: the exiting owner may only ever
    /// remove the token it registered itself.
    #[test]
    fn rag_guard_drop_leaves_a_superseding_token_in_place() {
        let key = "guard-supersede-test";
        let superseded = Arc::new(CancellationToken::new());
        let superseding = Arc::new(CancellationToken::new());
        RAG_INDEX_ABORT_HANDLES.insert(key.to_string(), superseded.clone());
        {
            let _guard =
                AbortHandleGuard::new(key, AbortHandleRegistry::RagIndex, superseded.clone());
            // A newer run supersedes: the slot now holds its token while the
            // old guard is still alive.
            RAG_INDEX_ABORT_HANDLES.insert(key.to_string(), superseding.clone());
        }
        assert!(
            RAG_INDEX_ABORT_HANDLES.contains_key(key),
            "the superseding run's handle must survive the superseded guard's drop"
        );
        // Identity-checked cleanup with the live token removes exactly it.
        assert!(remove_abort_handle_if_current(
            AbortHandleRegistry::RagIndex,
            key,
            &superseding
        ));
        assert!(!RAG_INDEX_ABORT_HANDLES.contains_key(key));
    }

    /// Identity-checked removal with a token that no longer owns the slot is
    /// a no-op — the exiting owner of a replaced token cannot evict the new
    /// entry even through the explicit cleanup path.
    #[test]
    fn identity_checked_removal_ignores_a_replaced_token() {
        let key = "remove-if-current-test";
        let replaced = Arc::new(CancellationToken::new());
        let live = Arc::new(CancellationToken::new());
        RAG_INDEX_ABORT_HANDLES.insert(key.to_string(), live.clone());
        assert!(!remove_abort_handle_if_current(
            AbortHandleRegistry::RagIndex,
            key,
            &replaced
        ));
        assert!(
            RAG_INDEX_ABORT_HANDLES.contains_key(key),
            "a removal carrying a stale token must not evict the live entry"
        );
        assert!(remove_abort_handle_if_current(
            AbortHandleRegistry::RagIndex,
            key,
            &live
        ));
        assert!(!RAG_INDEX_ABORT_HANDLES.contains_key(key));
    }
}
