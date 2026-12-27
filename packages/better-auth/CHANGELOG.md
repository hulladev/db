# @hulla/db-better-auth

## 0.6.0

### Patch Changes

- Updated dependencies [702ef4e]
- Updated dependencies [8a2f0a6]
- Updated dependencies [75ac6b9]
  - @hulla/db@0.6.0

## 0.5.0

### Minor Changes

- bceb30a: Add offset reads and affected-row counts across storage providers. Better Auth uses these operations for pagination and bulk writes. Embedded SQLite updates replica membership incrementally and tracks live query dependencies. PostgreSQL shares live revision checks and initializes pooled connections on demand. On an existing PostgreSQL installation, reapply one configured row or byte quota during maintenance to seed the counters for all affected scopes.

### Patch Changes

- Updated dependencies [2802b09]
- Updated dependencies [bceb30a]
  - @hulla/db@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [81eecde]
  - @hulla/db@0.4.0

## 0.3.4

### Patch Changes

- Updated dependencies [ceaacaa]
  - @hulla/db@0.3.4

## 0.3.3

### Patch Changes

- Updated dependencies [f367864]
  - @hulla/db@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [934027c]
  - @hulla/db@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [c36898c]
  - @hulla/db@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies [55f1c06]
  - @hulla/db@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [e809066]
- Updated dependencies [c58b4db]
  - @hulla/db@0.2.0

## 0.1.4

### Patch Changes

- 03ef176: Retry internal bulk updates and deletes after confirmed serialization rollbacks, so concurrent Better Auth guarded counters can settle without replaying application transaction callbacks.
- @hulla/db@0.1.4

## 0.1.3

### Patch Changes

- Updated dependencies [ead583e]
  - @hulla/db@0.1.3
