# Local usage stats

The bridge's stats engine (`packages/bridge/src/stats/`) reads every coding agent's own files on this Mac and answers
`stats.*` requests with tokens and API-equivalent cost: what the same calls would cost at each vendor's list prices,
whatever plan actually paid for them. Nothing leaves the machine.

## Layout

- **`stats/core/`** reads and prices; it is pure (it imports only itself, its JSON and `node:` built-ins, enforced by
  `bun run check:layers`) and holds no storage, so another tool can vendor it unchanged (a copy pinned by a sha256 per
  file) and count every call the same way. A vendored copy is never edited: change it here and copy it again.
  - `call.ts`: `UsageCall`, one billed model call, as every reader reports it.
  - `readers/`: pi, Claude Code, OpenCode (databases and legacy JSON), Antigravity (databases, brain transcripts, a
    protobuf decoder). Each turns an agent's records into calls with a stable `key`: the same call read from two
    files has the same key.
  - `prices/`: `data/` is each vendor's own pricing page, dated (`from`/`to` periods, prompt-size tiers, speeds, US-only
    and peak-hour multipliers, web-search fees), each with the page and a quoted sentence `verify` re-reads.
    `snapshot.json` is LiteLLM and models.dev merged, for models no curated page covers. `book.ts` resolves a call:
    curated page, then the provider's own catalog row, the vendor's row, a first-party row, the free rules; anything
    else is unpriced, never a near match.
- **`stats/` around it** is Broski's host: `scanner.ts` walks the sources, `scan-writer.ts` prices and places calls,
  `store*.ts` is the SQLite ledger, `query.ts` answers the contract, `pricing.ts` refreshes the catalogs daily.

## Rules

- **One row per call per source.** A re-read replaces what the source held; copies of a call in several files (forks,
  resumes, a sub-agent's file and its parent's copy) share a key and the `best` copy counts. Aggregates are derived
  from the calls, never added to, and rolled up through the `dirty` table in the same transaction as the write.
- **Money policy.** pi's recorded cost stands (it is pi's own price at the time), except where pi is known to have
  priced wrong (`trustStored` in `readers/pi.ts`). Claude Code, OpenCode and Antigravity are always priced from the
  book. A model nothing prices falls back to the agent's recorded cost, else it is unpriced.
- **Turns** are main and sub-agent calls only; compaction, cache pings, ledgers and a tool's own model work are spend.
- **Other programs' databases** are opened read-only, or `?immutable=1` when no `-wal` exists (an idle WAL database
  cannot be opened read-only); they are never copied.

## Prices

`bun scripts/prices.ts verify` re-reads every curated page and compares each price with both catalogs;
`bun scripts/prices.ts snapshot` rebuilds the bundled catalog (`--check` only reports what changed). The weekly
`prices-drift.yml` workflow runs both. A price change goes into `data/<vendor>.ts` as a new dated period, never an edit
of the old one, so history keeps the price it was billed at; the engine re-prices stored calls on its own.
