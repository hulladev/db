//! Parameterized PostgreSQL plans. The executor owns transactions, budgets,
//! read tracking, key generation, and committing revisions.
use super::{Error, InsertConflict, InsertConflictAction, ManagedSchema, ReadDb, db::parameter};
use hulladb_schema::{RecordValues, TableContract};
use std::collections::BTreeSet;
use tokio_postgres::types::ToSql;
use uuid::Uuid;

type Parameters = Vec<Box<dyn ToSql + Sync + Send>>;
pub(super) struct Statement<'a> {
    pub contract: &'a TableContract,
    pub sql: String,
    pub parameters: Parameters,
}

pub(super) struct Compiler<'a> {
    schema: &'a ManagedSchema,
    scope: Uuid,
}
impl<'a> Compiler<'a> {
    pub fn new(read: ReadDb<'a>) -> Self {
        Self {
            schema: read.schema,
            scope: read.scope,
        }
    }
    pub fn select(
        &self,
        contract: &'a TableContract,
        filters: &[super::Predicate],
        limit: Option<i64>,
        order: &[super::Order],
        projection: Option<&[String]>,
        offset: i64,
    ) -> Result<Statement<'a>, Error> {
        if !(0..=9_007_199_254_740_991).contains(&offset) {
            return Err(Error::InvalidInput(
                "query offset must be a nonnegative safe integer".into(),
            ));
        }
        if limit.is_some_and(|value| !(1..=9_007_199_254_740_991).contains(&value)) {
            return Err(Error::InvalidInput(
                "query limit must be a positive safe integer".into(),
            ));
        }
        let columns = projection_columns(self.schema, contract, projection)?;
        let mut parameters: Parameters = vec![Box::new(self.scope)];
        let predicates =
            super::predicate::compile(self.schema, contract, filters, &mut parameters)?;
        let mut sql = format!(
            "SELECT {columns} FROM {} WHERE {} ORDER BY {}",
            self.schema.table_relation(contract),
            predicates,
            super::predicate::ordering(self.schema, contract, order)?,
        );
        if let Some(limit) = limit {
            parameters.push(Box::new(limit));
            sql.push_str(&format!(" LIMIT ${}", parameters.len()));
        }
        if offset != 0 {
            parameters.push(Box::new(offset));
            sql.push_str(&format!(" OFFSET ${}", parameters.len()));
        }

        Ok(Statement {
            contract,
            sql,
            parameters,
        })
    }
    pub fn filtered_write(
        &self,
        table: &str,
        filters: &[super::Predicate],
        update: Option<super::WriteValues>,
    ) -> Result<Statement<'a>, Error> {
        let contract = self.schema.table(table)?;
        let mut parameters: Parameters = vec![Box::new(self.scope)];
        let predicates =
            super::predicate::compile(self.schema, contract, filters, &mut parameters)?;
        let relation = self.schema.table_relation(contract);
        let sql = if let Some(values) = update {
            let mut assignments = super::write_expression::assignments(
                self.schema,
                contract,
                &values,
                false,
                &mut parameters,
            )?;
            assignments.push("_version=current._version+1".into());
            format!(
                "UPDATE {relation} AS current SET {} WHERE {predicates}",
                assignments.join(",")
            )
        } else {
            format!("DELETE FROM {relation} WHERE {predicates}")
        };

        Ok(Statement {
            contract,
            sql,
            parameters,
        })
    }
}

/// Accumulate bound values while the executor prepares generated keys.
pub(super) struct Insert<'a> {
    contract: &'a TableContract,
    parameters: Parameters,
    tuples: Vec<String>,
    returning: String,
}
impl<'a> Insert<'a> {
    pub fn new(contract: &'a TableContract, capacity: usize, returning: String) -> Self {
        Self {
            contract,
            returning,
            parameters: Vec::new(),
            tuples: Vec::with_capacity(capacity),
        }
    }
    pub fn push(&mut self, scope: Uuid, values: &RecordValues) -> Result<(), Error> {
        let contract = self.contract;
        let parameters = &mut self.parameters;
        let mut placeholders = Vec::with_capacity(contract.fields().len() + 2);
        parameters.push(Box::new(scope));
        placeholders.push(format!("${}", parameters.len()));
        for field in contract.fields() {
            parameters.push(parameter(field, &values[&field.name])?);
            placeholders.push(format!("${}", parameters.len()));
        }
        placeholders.push("1".into());

        self.tuples.push(format!("({})", placeholders.join(",")));
        Ok(())
    }
    pub fn compile(
        self,
        schema: &ManagedSchema,
        conflict: Option<&InsertConflict>,
    ) -> Result<Option<Statement<'a>>, Error> {
        let Self {
            contract,
            mut parameters,
            tuples,
            returning,
        } = self;
        let mut columns = vec!["_scope".to_owned()];
        columns.extend((0..contract.fields().len()).map(|index| format!("f{index}")));
        columns.push("_version".into());
        let conflict_sql = if let Some(conflict) = conflict {
            let fields: BTreeSet<_> = conflict.fields.iter().collect();
            let primary =
                conflict.fields.len() == 1 && conflict.fields[0] == contract.primary_key().name;
            let unique = contract
                .unique_constraints()
                .iter()
                .any(|key| key.fields().iter().collect::<BTreeSet<_>>() == fields);
            if fields.is_empty() || fields.len() != conflict.fields.len() || !(primary || unique) {
                return Err(Error::InvalidInput(
                    "conflict target must be a complete primary or unique key".into(),
                ));
            }
            let mut target = vec!["_scope".to_owned()];
            for field in &conflict.fields {
                target.push(schema.column(contract, field)?);
            }
            let action = match &conflict.action {
                InsertConflictAction::Skip => "DO NOTHING".to_owned(),
                InsertConflictAction::Update { values } => {
                    let mut assignments = super::write_expression::assignments(
                        schema,
                        contract,
                        values,
                        true,
                        &mut parameters,
                    )?;
                    assignments.push("_version=current._version+1".into());
                    format!("DO UPDATE SET {}", assignments.join(","))
                }
            };
            format!(" ON CONFLICT ({}) {action}", target.join(","))
        } else {
            String::new()
        };
        if tuples.is_empty() {
            return Ok(None);
        }
        if parameters.len() > 65_535 {
            return Err(Error::InvalidInput(
                "insert has too many bound values".into(),
            ));
        }
        let sql = format!(
            "INSERT INTO {} AS current ({}) VALUES {}{conflict_sql} RETURNING {returning}",
            schema.table_relation(contract),
            columns.join(","),
            tuples.join(",")
        );

        Ok(Some(Statement {
            contract,
            sql,
            parameters,
        }))
    }
}

pub(super) fn projection_columns(
    schema: &ManagedSchema,
    table: &TableContract,
    projection: Option<&[String]>,
) -> Result<String, Error> {
    let mut columns = vec!["_version".to_owned()];
    if let Some(fields) = projection {
        if fields.is_empty() || fields.len() > table.fields().len() {
            return Err(Error::InvalidInput(
                "projection must select declared columns".into(),
            ));
        }
        let mut seen = BTreeSet::new();
        for field in fields {
            if !seen.insert(field) {
                return Err(Error::InvalidInput("duplicate projection column".into()));
            }
            columns.push(schema.column(table, field)?);
        }
    } else {
        columns.extend((0..table.fields().len()).map(|index| format!("f{index}")));
    }
    Ok(columns.join(","))
}
