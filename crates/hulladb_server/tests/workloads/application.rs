use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::time::Instant;

/// Real managed host, in-process HTTP streams, and an independent PostgreSQL writer.
/// Time includes commit through delivery to the last distinct query group.
#[tokio::test]
#[ignore = "application workload; requires a disposable PostgreSQL database"]
async fn idle_and_live_fanout() {
    let schema = ManagedSchema::new(
        format!("workload_{}", Uuid::now_v7().simple()),
        generated::schema().unwrap(),
    )
    .unwrap();
    let mut store = ManagedStore::connect(&url(), schema.clone()).await.unwrap();
    store.initialize().await.unwrap();
    let context = Context {
        scope: Uuid::now_v7(),
        principal: Uuid::now_v7(),
        authorization_scope: Uuid::now_v7(),
        identity: "reader".to_owned(),
    };
    store.create_scope(context.scope).await.unwrap();
    let credentials = Arc::new(Credentials(Mutex::new(HashMap::from([(
        "reader".into(),
        context.clone(),
    )]))));
    let calls = Arc::new(AtomicUsize::new(0));
    let mut queries = Registry::new();
    queries
        .query("counted", CountedList(calls.clone()), Policy)
        .unwrap();
    let mut writes = Registry::new();
    writes
        .mutation("create", Create { fail: false }, Policy)
        .unwrap();
    const WATCHERS: usize = 12;
    const SAMPLES: usize = 31;
    const WARMUPS: usize = 5;
    let host = ManagedHost::connect(
        &url(),
        schema.clone(),
        queries,
        credentials,
        Options {
            budgets: HostOptions {
                poll_interval: Duration::from_millis(100),
                credential_check_interval: Duration::from_secs(30),
                operation_timeout: Duration::from_secs(5),
                database_connections: 4,
                max_inflight_requests: 64,
                max_subscriptions: WATCHERS + 1,
                max_body_bytes: 256 * 1024,
            },
            cors_origins: vec![],
            principal_quotas: None,
        },
    )
    .await
    .unwrap();

    let start = Instant::now();
    let before = host.stats();
    tokio::time::sleep(Duration::from_secs(3)).await;
    let idle = host.stats();
    println!(
        "{}",
        json!({"workload":"idle-managed-host","seconds":start.elapsed().as_secs_f64(),
        "cleanup_passes":idle.admission_cleanup_passes - before.admission_cleanup_passes,
        "head_checks":idle.subscription_head_checks - before.subscription_head_checks})
    );
    assert_eq!(
        idle.subscription_head_checks,
        before.subscription_head_checks
    );

    let router = host.router();
    let (source, _) = store.managed_head(&context).await.unwrap();
    let mut streams = Vec::new();
    for index in 0..WATCHERS {
        let mut stream = managed_watch(&router, "reader", source, json!({"index":index})).await;
        stream.snapshot().await;
        streams.push(stream);
    }
    let mut elapsed = Vec::new();
    let mut measured = host.stats();
    let mut handler_calls = calls.load(Ordering::Relaxed);
    for sample in 0..(SAMPLES + WARMUPS) {
        if sample == WARMUPS {
            measured = host.stats();
            handler_calls = calls.load(Ordering::Relaxed);
        }
        let start = Instant::now();
        let receipt = store
            .mutate(
                &writes,
                &context,
                Uuid::now_v7(),
                "create",
                json!({"title":format!("item {sample}"),"ordinal":sample.to_string()}),
            )
            .await
            .unwrap();
        let frames =
            futures_util::future::join_all(streams.iter_mut().map(ManagedEvents::snapshot)).await;
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        for frame in frames {
            assert_eq!(
                frame["round"]["revision"],
                receipt.revision.sequence.to_string()
            );
        }
        if sample >= WARMUPS {
            elapsed.push(ms);
        }
    }
    elapsed.sort_by(f64::total_cmp);
    let after = host.stats();
    println!(
        "{}",
        json!({"workload":"external-commit-to-all-watchers","groups":WATCHERS,
        "poll_interval_ms":100,"samples":SAMPLES,"p95_ms":elapsed[(SAMPLES * 95).div_ceil(100) - 1],
        "snapshot_bytes":after.snapshot_bytes-measured.snapshot_bytes,
        "snapshots":after.snapshots_delivered-measured.snapshots_delivered,
        "head_checks":after.subscription_head_checks-measured.subscription_head_checks,
        "handler_calls":calls.load(Ordering::Relaxed)-handler_calls})
    );
    drop(streams);
    host.stop();
    let (client, conn) = tokio_postgres::connect(&url(), tokio_postgres::NoTls)
        .await
        .unwrap();
    let connection = tokio::spawn(conn);
    client
        .batch_execute(&format!("DROP SCHEMA \"{}\" CASCADE", schema.namespace()))
        .await
        .unwrap();
    drop(client);
    connection.await.unwrap().unwrap();
}

#[tokio::test]
#[ignore = "application workload; requires a disposable PostgreSQL database"]
async fn one_row_write_with_storage_quota() {
    use hulladb_postgres::managed::{Predicate, ScopeQuota, WriteExpression, WriteValues};
    let schema = ManagedSchema::new(
        format!("quota_workload_{}", Uuid::now_v7().simple()),
        generated::schema().unwrap(),
    )
    .unwrap();
    let mut store = ManagedStore::connect(&url(), schema.clone()).await.unwrap();
    store.initialize().await.unwrap();
    let (client, conn) = tokio_postgres::connect(&url(), tokio_postgres::NoTls)
        .await
        .unwrap();
    let connection = tokio::spawn(conn);
    for size in [100, 5000] {
        let scope = Uuid::now_v7();
        store.create_scope(scope).await.unwrap();
        let target_id = Uuid::now_v7();
        let seed = format!(
            r#"INSERT INTO "{}".t0 (_scope,_version,f0,f1,f2,f3)
            SELECT $1,1,'item '||i,'owner',0,CASE WHEN i=1 THEN $3 ELSE gen_random_uuid() END
            FROM generate_series(1,$2) i"#,
            schema.namespace()
        );
        client
            .execute(&seed, &[&scope, &size, &target_id])
            .await
            .unwrap();
        store
            .set_scope_quota(
                scope,
                ScopeQuota {
                    max_rows: Some(i64::from(size)),
                    max_data_bytes: Some(16 * 1024 * 1024),
                    ..ScopeQuota::default()
                },
            )
            .await
            .unwrap();
        let mut elapsed = Vec::new();
        let filters: Vec<Predicate> = serde_json::from_value(json!([
            {"kind":"compare","field":"id","operator":"=","operand":{"kind":"value","value": target_id}}
        ])).unwrap();
        for i in 0..36 {
            let filters = filters.clone();
            let patch = WriteValues::from([(
                "ordinal".into(),
                WriteExpression::Value {
                    value: json!(i.to_string()),
                },
            )]);
            let start = Instant::now();
            store
                .direct_transaction(scope, true, move |_, write| {
                    Box::pin(async move {
                        assert_eq!(
                            write
                                .unwrap()
                                .update_where_count("entries", &filters, patch)
                                .await?,
                            1
                        );
                        Ok(((), true))
                    })
                })
                .await
                .unwrap();
            if i >= 5 {
                elapsed.push(start.elapsed().as_secs_f64() * 1000.0);
            }
        }
        elapsed.sort_by(f64::total_cmp);
        println!(
            "{}",
            json!({"workload":"one-row-mutation-with-storage-quotas","engine":"postgres",
            "rows":size,"samples":elapsed.len(),"p95_ms":elapsed[(elapsed.len()*95).div_ceil(100)-1]})
        );
    }
    client
        .batch_execute(&format!("DROP SCHEMA \"{}\" CASCADE", schema.namespace()))
        .await
        .unwrap();
    drop(client);
    connection.await.unwrap().unwrap();
}
