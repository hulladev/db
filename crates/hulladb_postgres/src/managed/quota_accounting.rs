//! Optional accounting installed by the operator when configuring application
//! storage quotas. Older namespaces retain exact scan-based enforcement until
//! this installation commits.

use super::{Error, ManagedSchema, operations::Usage};
use tokio_postgres::Transaction;
use uuid::Uuid;

pub(super) async fn installed(tx: &Transaction<'_>, schema: &ManagedSchema) -> Result<bool, Error> {
    Ok(tx
        .query_one(
            "SELECT to_regclass($1) IS NOT NULL",
            &[&schema.relation("quota_usage")],
        )
        .await?
        .get(0))
}

pub(super) async fn lock_application(
    tx: &Transaction<'_>,
    schema: &ManagedSchema,
    table_count: usize,
) -> Result<(), Error> {
    let tables: Vec<_> = schema.contract.tables()[..table_count]
        .iter()
        .map(|table| schema.table_relation(table))
        .collect();
    if !tables.is_empty() {
        tx.batch_execute(&format!(
            "LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE",
            tables.join(",")
        ))
        .await?;
    }
    Ok(())
}

pub(super) async fn install(tx: &Transaction<'_>, schema: &ManagedSchema) -> Result<(), Error> {
    let counter = schema.relation("quota_usage");
    let scopes = schema.relation("scopes");
    let quotas = schema.relation("quotas");
    let function = schema.relation("account_quota_usage");
    let namespace = schema.namespace();
    // A scalar subquery passes the packed composite to pg_column_size.
    // Measuring a trigger record directly, or aggregating a plain record
    // reference with GROUP BY, can expand short varlena headers.
    tx.batch_execute(&format!(
        "CREATE TABLE {counter} (
             scope uuid PRIMARY KEY REFERENCES {scopes}(id) ON DELETE CASCADE,
             rows bigint NOT NULL CHECK(rows>=0),
             data_bytes bigint NOT NULL CHECK(data_bytes>=0)
         );
         CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql
             SECURITY DEFINER SET search_path=pg_catalog AS $quota$
         BEGIN
             IF TG_TABLE_SCHEMA<>'{namespace}' OR TG_TABLE_NAME !~ '^t[0-9]+$' THEN
                 RAISE EXCEPTION 'quota accounting requires a managed application table';
             END IF;
             IF TG_OP='TRUNCATE' THEN
                 EXECUTE format(
                    'UPDATE %1$I.quota_usage q SET rows=q.rows-d.rows, data_bytes=q.data_bytes-d.bytes
                     FROM (SELECT _scope, count(*) rows, sum(pg_column_size((SELECT t))) bytes
                             FROM %1$I.%2$I t GROUP BY _scope) d WHERE q.scope=d._scope',
                    TG_TABLE_SCHEMA, TG_TABLE_NAME);
             ELSIF TG_OP='INSERT' THEN
                 UPDATE {counter} q SET rows=q.rows+d.rows, data_bytes=q.data_bytes+d.bytes
                   FROM (SELECT _scope, count(*) rows, sum(pg_column_size((SELECT t))) bytes
                           FROM quota_new_rows t GROUP BY _scope) d WHERE q.scope=d._scope;
             ELSIF TG_OP='DELETE' THEN
                 UPDATE {counter} q SET rows=q.rows-d.rows, data_bytes=q.data_bytes-d.bytes
                   FROM (SELECT _scope, count(*) rows, sum(pg_column_size((SELECT t))) bytes
                           FROM quota_old_rows t GROUP BY _scope) d WHERE q.scope=d._scope;
             ELSE
                 UPDATE {counter} q SET rows=q.rows+d.rows, data_bytes=q.data_bytes+d.bytes
                   FROM (
                     SELECT _scope, sum(rows) rows, sum(bytes) bytes FROM (
                       SELECT _scope, count(*) rows, sum(pg_column_size((SELECT t))) bytes
                         FROM quota_new_rows t GROUP BY _scope
                       UNION ALL
                       SELECT _scope, -count(*) rows, -sum(pg_column_size((SELECT t))) bytes
                         FROM quota_old_rows t GROUP BY _scope
                     ) changes GROUP BY _scope
                   ) d WHERE q.scope=d._scope AND (d.rows<>0 OR d.bytes<>0);
             END IF;
             RETURN NULL;
         END
         $quota$;
         REVOKE ALL ON FUNCTION {function}() FROM PUBLIC;"
    ))
    .await?;
    for row in tx
        .query(
            "SELECT CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         LEFT JOIN pg_roles r ON r.oid=a.grantee
         WHERE c.oid=to_regclass($1) AND a.grantee<>c.relowner",
            &[&counter],
        )
        .await?
    {
        let grantee: String = row.get(0);
        tx.batch_execute(&format!("REVOKE ALL ON {counter} FROM {grantee}"))
            .await?;
    }
    for row in tx
        .query(
            "SELECT CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         LEFT JOIN pg_roles r ON r.oid=a.grantee
         WHERE c.oid=to_regclass($1) AND a.grantee<>c.relowner AND a.privilege_type='SELECT'",
            &[&quotas],
        )
        .await?
    {
        let grantee: String = row.get(0);
        tx.batch_execute(&format!("GRANT SELECT ON {counter} TO {grantee}"))
            .await?;
    }
    for row in tx
        .query(
            "SELECT quote_ident(r.rolname) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
         JOIN pg_roles r ON r.oid=a.grantee
         WHERE p.oid=to_regprocedure($1) AND a.grantee<>p.proowner",
            &[&format!("{function}()")],
        )
        .await?
    {
        let grantee: String = row.get(0);
        tx.batch_execute(&format!(
            "REVOKE ALL ON FUNCTION {function}() FROM {grantee}"
        ))
        .await?;
    }
    let owner: String = tx
        .query_one(
            "SELECT quote_ident(pg_get_userbyid(relowner)) FROM pg_class WHERE oid=to_regclass($1)",
            &[&quotas],
        )
        .await?
        .get(0);
    tx.batch_execute(&format!(
        "ALTER TABLE {counter} OWNER TO {owner}; ALTER FUNCTION {function}() OWNER TO {owner}"
    ))
    .await?;
    attach(tx, schema, 0).await?;
    rebuild(tx, schema).await?;
    Ok(())
}

pub(super) async fn attach(
    tx: &Transaction<'_>,
    schema: &ManagedSchema,
    table_start: usize,
) -> Result<(), Error> {
    let function = schema.relation("account_quota_usage");
    for table in &schema.contract.tables()[table_start..] {
        let table = schema.table_relation(table);
        tx.batch_execute(&format!(
            "CREATE TRIGGER quota_usage_insert AFTER INSERT ON {table}
                REFERENCING NEW TABLE AS quota_new_rows
                FOR EACH STATEMENT EXECUTE FUNCTION {function}();
             CREATE TRIGGER quota_usage_update AFTER UPDATE ON {table}
                REFERENCING OLD TABLE AS quota_old_rows NEW TABLE AS quota_new_rows
                FOR EACH STATEMENT EXECUTE FUNCTION {function}();
             CREATE TRIGGER quota_usage_delete AFTER DELETE ON {table}
                REFERENCING OLD TABLE AS quota_old_rows
                FOR EACH STATEMENT EXECUTE FUNCTION {function}();
             CREATE TRIGGER quota_usage_truncate BEFORE TRUNCATE ON {table}
                FOR EACH STATEMENT EXECUTE FUNCTION {function}();"
        ))
        .await?;
    }
    Ok(())
}

pub(super) async fn clear(tx: &Transaction<'_>, schema: &ManagedSchema) -> Result<(), Error> {
    tx.batch_execute(&format!("TRUNCATE {}", schema.relation("quota_usage")))
        .await?;
    Ok(())
}

/// Called with application writes drained during installation or migration.
pub(super) async fn rebuild(tx: &Transaction<'_>, schema: &ManagedSchema) -> Result<(), Error> {
    let quotas = schema.relation("quotas");
    let scopes = tx
        .query(
            &format!("SELECT scope FROM {quotas} WHERE max_rows IS NOT NULL OR max_data_bytes IS NOT NULL"),
            &[],
        )
        .await?;
    for row in scopes {
        let scope = row.get(0);
        let usage = super::operations::application_usage(tx, schema, scope, true, true).await?;
        record(tx, schema, scope, usage).await?;
    }
    Ok(())
}

pub(super) async fn record(
    tx: &Transaction<'_>,
    schema: &ManagedSchema,
    scope: Uuid,
    usage: Usage,
) -> Result<(), Error> {
    tx.execute(
        &format!("INSERT INTO {} (scope,rows,data_bytes) VALUES ($1,$2,$3)
                  ON CONFLICT(scope) DO UPDATE SET rows=EXCLUDED.rows,data_bytes=EXCLUDED.data_bytes",
                  schema.relation("quota_usage")),
        &[&scope, &usage.rows, &usage.data_bytes],
    )
    .await?;
    Ok(())
}

pub(super) async fn disable_scope(
    tx: &Transaction<'_>,
    schema: &ManagedSchema,
    scope: Uuid,
) -> Result<(), Error> {
    tx.execute(
        &format!(
            "DELETE FROM {} WHERE scope=$1",
            schema.relation("quota_usage")
        ),
        &[&scope],
    )
    .await?;
    Ok(())
}

pub(super) async fn usage(
    tx: &Transaction<'_>,
    schema: &ManagedSchema,
    scope: Uuid,
) -> Result<Option<Usage>, Error> {
    Ok(tx
        .query_opt(
            &format!(
                "SELECT rows,data_bytes FROM {} WHERE scope=$1",
                schema.relation("quota_usage")
            ),
            &[&scope],
        )
        .await?
        .map(|r| Usage {
            rows: r.get(0),
            data_bytes: r.get(1),
            ..Usage::default()
        }))
}
