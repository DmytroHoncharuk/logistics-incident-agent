# Recorded workflow examples

These synthetic live-model runs are historical development captures. Use the [current replay guide](../TESTING.md#manual-verification) for clean setup, requests and fresh IDs.

| Recorded case | Incident status | Runs | Tool records | Input tokens | Output tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| [INC-101](incident-101/README.md) | ESCALATED | 1 | 3 | 21,101 | 1,516 |
| [INC-201](incident-201/README.md) | RESOLVED | 3 | 13 | 90,738 | 3,634 |
| [INC-301](incident-301/README.md) | ESCALATED | 1 | 2 | 15,632 | 1,204 |
| [INC-401](incident-401/README.md) | RESOLVED | 3 | 10 | 84,199 | 3,099 |
| [INC-501](incident-501/README.md) | RESOLVED | 8 | 25 | 208,890 | 9,029 |
| [INC-606](incident-606/README.md) | ESCALATED | 1 | 9 | 77,008 | 2,059 |

Totals come from the run history included in each final snapshot. The separate optimized initial traces are excluded.

## Inspect a capture

- `result.json` is the latest recorded structured decision.
- `trace.json` is the historical incident detail with runs, tool executions, messages and actions. Replay keys and option tokens are redacted.
- `input.json` shows report fields extracted from the snapshot. Posting it to `POST /incidents` creates a new incident with a new ID. Use the seeded incident run endpoint to retain the fixture's history.
- `messages.json`, where present, reconstructs inbound messages with the archived action IDs and timestamps. Follow the linked current walkthrough to submit new replies.
- `optimized-initial-trace.json`, where present, is a separate later initial run after selective retrieval and batching changes.

The [raw JSON captures](../../examples/) are stored in the repository’s examples directory.
