//! Private local stdio transport. Never listens on a network interface.
use crate::managed::{
    Context, Error, ManagedStore, ReadDb, WriteDb,
    typescript::{InvocationLimits, execute_direct_operation, schema_from_descriptor},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Stdin, Stdout},
    sync::Mutex,
};
use uuid::Uuid;
const PROTOCOL_VERSION: u32 = 2;
const MAX_FRAME: u64 = 66 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Protocol {
        version: u32,
    },
    Init {
        url: String,
        namespace: String,
        schema: Value,
        #[serde(default)]
        scope: Uuid,
        #[serde(default)]
        initialize: bool,
        #[serde(default)]
        migration: Option<bool>,
        #[serde(default)]
        limits: InvocationLimits,
        #[serde(default)]
        development: bool,
    },
    Execute {
        mode: Mode,
        operation: Value,
    },
    Begin {
        mode: Mode,
    },
    Operation {
        id: u64,
        operation: Value,
    },
    Commit,
    Rollback,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Read,
    Write,
}
enum Reply {
    Closed,
    Transaction,
    Statement(Vec<u8>),
}
struct Io {
    input: BufReader<Stdin>,
    output: Stdout,
    operation: Option<u64>,
    expired: bool,
    frame_bytes: usize,
}
impl Io {
    async fn receive(&mut self) -> Result<Option<Command>, Error> {
        let mut bytes = Vec::new();
        let count = (&mut self.input)
            .take((self.frame_bytes + 1) as u64)
            .read_until(b'\n', &mut bytes)
            .await
            .map_err(|_| Error::FunctionExecution)?;
        if count == 0 {
            return Ok(None);
        }
        if count > self.frame_bytes || !bytes.ends_with(b"\n") {
            return Err(Error::InvalidInput(
                "database protocol frame exceeds limit or is incomplete".into(),
            ));
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| Error::InvalidInput("invalid database protocol command".into()))
    }
    fn encode(&self, value: Value) -> Result<Vec<u8>, Error> {
        let mut bytes = serde_json::to_vec(&value).map_err(|_| Error::FunctionExecution)?;
        bytes.push(b'\n');
        if bytes.len() > self.frame_bytes {
            return Err(Error::InvalidInput(
                "database result exceeds the transport budget".into(),
            ));
        }
        Ok(bytes)
    }
    async fn send(&mut self, value: Value) -> Result<(), Error> {
        self.flush(&self.encode(value)?).await
    }
    async fn flush(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.output
            .write_all(bytes)
            .await
            .map_err(|_| Error::FunctionExecution)?;
        self.output
            .flush()
            .await
            .map_err(|_| Error::FunctionExecution)
    }
}
fn failure(error: &Error, id: Option<u64>) -> Value {
    let (code, message) = match error {
        Error::InvalidInput(message) => ("invalid_input", message.as_str()),
        Error::RowExpectationFailed => (
            "row_expectation_failed",
            "write affected an unexpected number of rows",
        ),
        Error::Validation(_) => (
            "validation_failed",
            "database value failed schema validation",
        ),
        Error::Forbidden => ("read_only", "writes are unavailable in a read transaction"),
        Error::Conflict => (
            "constraint_violation",
            "database uniqueness or row constraint conflict",
        ),
        Error::ReferenceViolation => (
            "reference_violation",
            "database reference constraint failed",
        ),
        Error::NotFound => ("not_found", "database row or scope does not exist"),
        Error::SchemaMismatch => (
            "schema_mismatch",
            "installed schema differs; inspect hulla-db migrate before serving",
        ),
        Error::TransactionDeadline => (
            "execution_limit",
            "Database invocation exceeded its execution budget",
        ),
        Error::QuotaExceeded => ("quota_exceeded", "database scope quota exceeded"),
        Error::CommitOutcomeUnknown => (
            "commit_outcome_unknown",
            "commit outcome could not be confirmed; do not replay automatically",
        ),
        Error::Database(error)
            if matches!(
                error.code(),
                Some(
                    &tokio_postgres::error::SqlState::T_R_SERIALIZATION_FAILURE
                        | &tokio_postgres::error::SqlState::T_R_DEADLOCK_DETECTED
                )
            ) =>
        {
            (
                "serialization_conflict",
                "database serialization conflict; transaction was rolled back",
            )
        }
        _ => ("database_failed", "database operation failed"),
    };
    // A driver transport failure also makes rollback acknowledgement uncertain.
    let rolled_back = !matches!(
        error,
        Error::CommitOutcomeUnknown | Error::Database(_) | Error::ConnectionDeadline
    ) || matches!(error, Error::Database(error) if error.as_db_error().is_some());
    json!({"type":"error", "id":id, "error":{"code":code,"message":message}, "rolledBack":rolled_back})
}
// Direct transactions share a budget across every exchange. Account for the
// encoded operation and result, excluding only the private transport envelope.
struct Budget {
    remaining: InvocationLimits,
    deadline: tokio::time::Instant,
}

struct ByteCounter(usize);
impl std::io::Write for ByteCounter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0 += data.len();
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn charge(available: &mut usize, value: &Value) -> Result<(), Error> {
    let mut counter = ByteCounter(0);
    serde_json::to_writer(&mut counter, value).map_err(|_| Error::FunctionExecution)?;
    *available = available
        .checked_sub(counter.0)
        .ok_or(Error::TransactionDeadline)?;
    Ok(())
}

impl Budget {
    fn check_time(&self) -> Result<(), Error> {
        if tokio::time::Instant::now() >= self.deadline {
            return Err(Error::TransactionDeadline);
        }
        Ok(())
    }

    async fn execute(
        &mut self,
        request: Value,
        read: ReadDb<'_>,
        write: Option<&WriteDb<'_, ()>>,
    ) -> Result<Value, Error> {
        charge(&mut self.remaining.input_bytes, &request)?;
        let batch = request["method"] == "batch";
        let operations = if batch {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Batch {
                #[serde(rename = "method")]
                _method: String,
                operations: Vec<Value>,
            }
            let batch: Batch = serde_json::from_value(request)
                .map_err(|_| Error::InvalidInput("invalid batch".into()))?;
            if batch.operations.is_empty() {
                return Err(Error::InvalidInput("empty batch".into()));
            }
            // JSON array brackets and separators.
            self.remaining.output_bytes = self
                .remaining
                .output_bytes
                .checked_sub(batch.operations.len() + 1)
                .ok_or(Error::TransactionDeadline)?;
            batch.operations
        } else {
            vec![request]
        };
        self.remaining.operations = self
            .remaining
            .operations
            .checked_sub(operations.len())
            .ok_or(Error::TransactionDeadline)?;
        let mut results = Vec::with_capacity(if batch { operations.len() } else { 0 });
        for operation in operations {
            self.check_time()?;
            let result = execute_direct_operation(operation, read, write).await?;
            charge(&mut self.remaining.output_bytes, &result)?;
            self.check_time()?;
            if !batch {
                return Ok(result);
            }
            results.push(result);
        }
        Ok(Value::Array(results))
    }
}

async fn run() -> Result<(), Error> {
    let io = Arc::new(Mutex::new(Io {
        input: BufReader::new(tokio::io::stdin()),
        output: tokio::io::stdout(),
        operation: None,
        expired: false,
        frame_bytes: MAX_FRAME as usize,
    }));
    // Negotiate before accepting credentials or a potentially mutating init.
    if !matches!(
        io.lock().await.receive().await?,
        Some(Command::Protocol {
            version: PROTOCOL_VERSION
        })
    ) {
        return Err(Error::InvalidInput("incompatible database protocol".into()));
    }
    io.lock()
        .await
        .send(json!({"type":"protocol","version":PROTOCOL_VERSION}))
        .await?;
    let Some(Command::Init {
        url,
        namespace,
        schema,
        scope,
        initialize,
        migration,
        limits,
        development,
    }) = io.lock().await.receive().await?
    else {
        return Err(Error::InvalidInput("database init must be first".into()));
    };
    let limits = limits.validate()?;
    io.lock().await.frame_bytes = limits.frame_bytes();
    // Enforced by PostgreSQL even when the JavaScript host or native process is
    // frozen. Callback awaits cannot retain an idle transaction indefinitely.
    let mut config: tokio_postgres::Config = url.parse()?;
    let options = format!(
        "{} -c idle_in_transaction_session_timeout={} -c idle_session_timeout=60000",
        config.get_options().unwrap_or(""),
        limits.execution_ms
    );
    config.options(&options);
    let mut store =
        ManagedStore::connect_config(config, schema_from_descriptor(&namespace, schema)?).await?;
    if let Some(apply) = migration {
        if initialize {
            return Err(Error::InvalidInput(
                "initialization and migration are separate commands".into(),
            ));
        }
        let plan = store.plan_migration().await?;
        if apply {
            store.apply_migration(&plan).await?;
        }
        io.lock()
            .await
            .send(json!({"type":"ready","migration":plan}))
            .await?;
        return Ok(());
    }
    if initialize {
        store.initialize().await?;
    } else {
        store.verify().await?;
    }
    let context = Context {
        scope,
        principal: Uuid::nil(),
        authorization_scope: Uuid::nil(),
        identity: (),
    };
    match store.managed_head(&context).await {
        Ok(_) => {}
        Err(Error::NotFound) if initialize => {
            match store.create_scope(scope).await {
                Ok(()) => {}
                // A concurrent explicit initializer may have created the scope.
                Err(Error::Conflict) => {
                    store.managed_head(&context).await?;
                }
                Err(error) => return Err(error),
            }
        }
        Err(error) => return Err(error),
    }
    io.lock().await.send(json!({"type":"ready"})).await?;
    loop {
        // Idle native processes also retire if the JavaScript event loop stops.
        let received = tokio::time::timeout(Duration::from_secs(30), async {
            io.lock().await.receive().await
        })
        .await;
        let Some(command) = (match received {
            Ok(command) => command?,
            Err(_) => return Ok(()),
        }) else {
            return Ok(());
        };
        let (mode, statement) = match command {
            Command::Begin { mode } => (mode, None),
            Command::Execute { mode, operation } => (mode, Some(operation)),
            _ => return Err(Error::InvalidInput("expected begin or execute".into())),
        };
        let callback_io = io.clone();
        io.lock().await.operation = None;
        let result = store
            .direct_transaction(scope, matches!(mode, Mode::Write), move |read, write| {
                Box::pin(async move {
                    let mut io = callback_io.lock().await;
                    read.transaction_limits(limits.execution_ms).await?;
                    read.set_read_limits(limits.read_rows,limits.read_bytes)?;
                    let started = tokio::time::Instant::now();
                    let mut budget = Budget { remaining: limits, deadline: started + Duration::from_millis(limits.execution_ms) };
                    if let Some(operation) = statement {
                        // Check the response budget while rollback is still possible.
                        // Publish the prepared frame only after commit succeeds.
                        let result = budget.execute(operation, read, write.as_ref()).await?;
                        let bytes = io.encode(json!({"type":"executed","result":result}))?;
                        budget.check_time()?;
                        return Ok((Reply::Statement(bytes), true));
                    }
                    io.send(json!({"type":"begun"})).await?;
                    loop {
                        io.operation = None;
                        let command =
                            match tokio::time::timeout_at(budget.deadline, io.receive()).await
                            {
                                Ok(command) => command?,
                                Err(_) => {
                                    io.expired = true;
                                    return Err(Error::InvalidInput(
                                        "transaction callback exceeded the 30-second idle limit"
                                            .into(),
                                    ));
                                }
                            };
                        match command {
                            Some(Command::Operation { id, operation }) => {
                                io.operation = Some(id);
                                let result =
                                    budget.execute(operation, read, write.as_ref())
                                        .await?;
                                io.send(json!({"type":"operation_result","id":id,"result":result}))
                                    .await?;
                            }
                            Some(Command::Commit) => {
                                budget.check_time()?;
                                if development {
                                    let (read_rows,read_bytes) = read.read_usage()?;
                                    for (name,used,maximum) in [("executionMs",started.elapsed().as_millis() as usize,limits.execution_ms as usize),("operations",limits.operations - budget.remaining.operations,limits.operations),("readRows",read_rows,limits.read_rows),("readBytes",read_bytes,limits.read_bytes)] {
                                        if used.saturating_mul(5) >= maximum.saturating_mul(4) { eprintln!("[hulla/db] direct transaction: {name} {used}/{maximum}"); }
                                    }
                                }
                                return Ok((Reply::Transaction, true));
                            },
                            Some(Command::Rollback) => return Ok((Reply::Transaction, false)),
                            None => return Ok((Reply::Closed, false)),
                            _ => {
                                return Err(Error::InvalidInput(
                                    "unexpected transaction command".into(),
                                ));
                            }
                        }
                    }
                })
            })
            .await;
        match result {
            Ok((Reply::Closed, _)) => return Ok(()),
            Ok((Reply::Statement(bytes), _)) => io
                .lock()
                .await
                .flush(&bytes)
                .await
                .map_err(|_| Error::CommitOutcomeUnknown)?,
            Ok((Reply::Transaction, committed)) => io
                .lock()
                .await
                .send(json!({"type":if committed { "committed" } else { "rolled_back" }}))
                .await
                .map_err(|error| {
                    if committed {
                        Error::CommitOutcomeUnknown
                    } else {
                        error
                    }
                })?,
            Err(error) => {
                let mut io = io.lock().await;
                let frame = failure(&error, io.operation);
                let reusable = frame["rolledBack"] == true;
                io.send(frame).await?;
                if io.expired || !reusable || store.is_closed() {
                    return Ok(());
                }
            }
        }
    }
}
pub async fn main() {
    if let Err(error) = run().await {
        // stdout stays protocol-only; driver diagnostics and credentials never escape.
        let mut output = tokio::io::stdout();
        if let Ok(mut bytes) = serde_json::to_vec(&failure(&error, None)) {
            bytes.push(b'\n');
            let _ = output.write_all(&bytes).await;
            let _ = output.flush().await;
        }
        std::process::exit(1);
    }
    // Tokio stdin may have a blocking read outstanding after idle retirement.
    // Runtime shutdown waits for that worker; process exit closes the pipes now.
    std::process::exit(0);
}
