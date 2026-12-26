# Recorded upstream answers for the panel's browser tests

Only the open-platform model catalogue answers live here now. The plugin-side
login / quota / check-in / queue answers are plugin logic and are covered by
each plugin's own `test/` suite, not by panel E2E.

| Fixture | Notes |
| --- | --- |
| `catalog-models.json` | Recorded `GET /v1/models` answer, scrubbed. Used by open-platform catalogue tests. |
| `catalog-models-efforts.json` | Synthetic shape: model entries with `supported_efforts`, for the effort-level path. |
| `catalog-models-billing.json` | Synthetic shape: model entries with billing prices, for the billing-display path. |
