use super::{HostState, pool::PoolError};
use crate::managed::{Context, RoundLimits, RoundQuery};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    time::Instant,
};
use uuid::Uuid;

#[derive(Hash, PartialEq, Eq)]
struct Key {
    scope: Uuid,
    principal: Uuid,
    authorization_scope: Uuid,
    source: Uuid,
    queries: String,
}

/// Scope-wide signals carry only an invalidation generation. Results stay in
/// groups keyed by the authenticated context, source, and captured queries.
#[derive(Default)]
pub(super) struct ScopeSignals(Mutex<HashMap<Uuid, Weak<ScopeSignal>>>);

impl ScopeSignals {
    pub fn acquire(&self, scope: Uuid) -> Arc<ScopeSignal> {
        let mut scopes = self.0.lock().expect("scope signal map lock poisoned");
        if let Some(signal) = scopes.get(&scope).and_then(Weak::upgrade) {
            return signal;
        }
        scopes.retain(|_, signal| signal.strong_count() > 0);
        let signal = Arc::new(ScopeSignal {
            generation: watch::Sender::new(0),
            head: AsyncMutex::new(None),
        });
        scopes.insert(scope, Arc::downgrade(&signal));
        signal
    }

    pub fn committed(&self, scope: Uuid) {
        let scopes = self.0.lock().expect("scope signal map lock poisoned");
        if let Some(signal) = scopes.get(&scope).and_then(Weak::upgrade) {
            signal
                .generation
                .send_modify(|value| *value = value.wrapping_add(1));
        }
    }
}

pub(super) struct ScopeSignal {
    generation: watch::Sender<u64>,
    head: AsyncMutex<Option<Head>>,
}

struct Head {
    source: Uuid,
    revision: i64,
    generation: u64,
    next_poll: Instant,
}

impl ScopeSignal {
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.generation.subscribe()
    }

    async fn head<I>(
        &self,
        state: &HostState<I>,
        context: &Context<I>,
    ) -> Result<(Uuid, i64, Instant), PoolError> {
        let mut cached = self.head.lock().await;
        let generation = *self.generation.borrow();
        if let Some(head) = cached.as_ref()
            && generation == head.generation
            && Instant::now() < head.next_poll
        {
            return Ok((head.source, head.revision, head.next_poll));
        }
        let mut store = state.pool.get().await?;
        super::metrics::increment(&state.metrics.subscription_head_checks, 1);
        let (source, revision) = store.managed_head(context).await?;
        let next_poll = Instant::now() + state.options.budgets.poll_interval;
        *cached = Some(Head {
            source,
            revision: revision.sequence,
            generation,
            next_poll,
        });
        Ok((source, revision.sequence, next_poll))
    }
}

/// Weak entries never keep a disconnected query or its results alive. Admission
/// is bounded by the existing stream permits before a group can be acquired.
pub(super) struct Subscriptions<I>(Mutex<HashMap<Key, Weak<Group<I>>>>);
impl<I> Default for Subscriptions<I> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}
impl<I> Subscriptions<I> {
    pub fn len(&self) -> usize {
        self.0
            .lock()
            .expect("subscription map lock poisoned")
            .values()
            .filter(|group| group.strong_count() > 0)
            .count()
    }
    pub fn acquire(
        &self,
        context: &Context<I>,
        source: Uuid,
        queries: &[RoundQuery],
    ) -> Arc<Group<I>> {
        let key = Key {
            scope: context.scope,
            principal: context.principal,
            authorization_scope: context.authorization_scope,
            source,
            queries: serde_json::to_string(
                &queries
                    .iter()
                    .map(|q| (&q.key, &q.operation, &q.input, &q.page))
                    .collect::<Vec<_>>(),
            )
            .expect("JSON query inputs"),
        };
        let mut groups = self.0.lock().expect("subscription map lock poisoned");
        groups.retain(|_, group| group.strong_count() > 0);
        if let Some(group) = groups.get(&key).and_then(Weak::upgrade) {
            return group;
        }
        let group = Arc::new(Group(AsyncMutex::new(Current {
            snapshot: None,
            _identity: std::marker::PhantomData,
            next_poll: None,
        })));
        groups.insert(key, Arc::downgrade(&group));
        group
    }
}

pub(super) struct Group<I>(AsyncMutex<Current<I>>);
struct Current<I> {
    snapshot: Option<Arc<Value>>,
    _identity: std::marker::PhantomData<I>,
    next_poll: Option<Instant>,
}
impl<I: Clone + Send + Sync + 'static> Group<I> {
    /// Driven by consumers, so no background job survives the last stream or
    /// runs ahead of backpressure. Concurrent refreshes coalesce under this lock.
    pub async fn refresh(
        &self,
        state: &HostState<I>,
        context: &Context<I>,
        signal: &ScopeSignal,
        source: Uuid,
        queries: &[RoundQuery],
        joining: bool,
    ) -> Result<(Arc<Value>, Instant), PoolError> {
        let mut current = self.0.lock().await;
        let next_poll = if joining {
            // The joining round always checks policy using the joining credentials.
            Instant::now() + state.options.budgets.poll_interval
        } else {
            let (head_source, revision, next_poll) = signal.head(state, context).await?;
            if head_source != source {
                return Err(crate::managed::Error::SourceMismatch.into());
            }
            if let Some(snapshot) = &current.snapshot
                && snapshot["revision"]
                    .as_str()
                    .and_then(|value| value.parse::<i64>().ok())
                    .is_some_and(|cached| cached >= revision)
            {
                let counter = if current.next_poll == Some(next_poll) {
                    &state.metrics.coalesced_refreshes
                } else {
                    &state.metrics.unchanged_refreshes
                };
                super::metrics::increment(counter, 1);
                let snapshot = snapshot.clone();
                current.next_poll = Some(next_poll);
                return Ok((snapshot, next_poll));
            }
            next_poll
        };
        let mut store = state.pool.get().await?;
        // Clear the published result before awaiting. A cancelled/failed refresh
        // leaves no cached delivery path for another consumer.
        let previous = current.snapshot.take();
        super::metrics::increment(&state.metrics.subscription_refreshes, 1);
        let snapshot = store
            .query_round(
                &state.registry,
                context,
                source,
                queries,
                RoundLimits {
                    max_queries: 128,
                    max_result_bytes: (state.options.budgets.max_body_bytes
                        - (state.options.budgets.max_body_bytes / 8).min(2 * 1024 * 1024))
                    .min(64 * 1024 * 1024),
                    timeout: state
                        .options
                        .budgets
                        .operation_timeout
                        .min(std::time::Duration::from_secs(60)),
                },
            )
            .await?;
        let snapshot = super::transport::round_json(snapshot);
        if snapshot.to_string().len() > state.options.budgets.max_body_bytes {
            return Err(PoolError::Budget);
        }
        if previous
            .as_ref()
            .is_some_and(|old| old.as_ref() == &snapshot)
        {
            super::metrics::increment(&state.metrics.unchanged_refreshes, 1);
        }
        let snapshot = previous
            .filter(|previous| previous.as_ref() == &snapshot)
            .unwrap_or_else(|| Arc::new(snapshot));
        if !joining {
            current.next_poll = Some(next_poll);
        }
        current.snapshot = Some(snapshot.clone());
        Ok((snapshot, next_poll))
    }
}
