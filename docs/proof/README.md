# EYELINE decision journal: proof bundle

A copy of EYELINE Desk's decision journal (`2026-11-26.jsonl`, `2026-11-27.jsonl`, `2026-11-28.jsonl`) and its anchors (`anchors.jsonl`), taken 2026-11-28 08:08 UTC.

Each anchor is a 0 ETH transaction from EYELINE's Coinbase wallet to itself on **Base Sepolia, a testnet**, whose input is the journal's head hashes in plain text (BaseScan: "View Input As > UTF-8"). Wallet: [`0xc05a91031e1f580071035573dbb0485b35cdf005`](https://sepolia.basescan.org/address/0xc05a91031e1f580071035573dbb0485b35cdf005).

## Check it (no keys, no account)

```bash
npm run journal:proof -- --dir docs/proof
# on a fresh clone (no .data/journal), plain `npm run journal:proof` checks this copy too
# optional: --rpc <your own Base Sepolia node>
```

It recomputes every day's SHA-256 chain, reads each anchor from the chain, and requires every transaction the wallet sent up to this copy's newest anchor to be one of the listed anchors, so none can be left out of it. The wallet keeps pinning after a copy is taken: those later transactions are counted in a note, not checked here. A rewritten day fails even when its new chain is internally consistent.

## What it proves, and what it does not

- Proves: entries 1..N of a day existed exactly as they are, no later than the block that pinned them.
- Does not prove that the journal is complete or that the events are true, and says nothing about entries newer than the last anchor.
- It dates when an entry was **written** (its `at`), not when the event happened. Example: a liquidation that happened at 03:10 can be booked at 06:30; `data.at` carries the event time.
- Anchoring started on 2026-11-27; entries written before the first anchor are dated from that anchor on, not from when they were written.

## At the time of this copy

- 43 anchors: every transaction the wallet had sent when this copy was taken.
- 2026-11-26: 62 entries, 1-62 pinned (longest wait for an anchor: 25.1 h)
- 2026-11-27: 136 entries, 1-136 pinned (longest wait for an anchor: 7.9 h)
- 2026-11-28: 420 entries, 1-419 pinned (longest wait for an anchor: 15 min), 1 newer not pinned yet
- anchor: [block 64638934](https://sepolia.basescan.org/tx/0xe9c5ed44a1d2e122bc5ceed7283fea6d5af851ef3bea28d9ddbf119533ee76f1), 2026-11-28 07:07 UTC
- anchor: [block 64643438](https://sepolia.basescan.org/tx/0x7b690a091bfee73a398f9eae9716f3439f3e9761f2c64c0191d836f93f392aea), 2026-11-28 07:22 UTC
- anchor: [block 64647941](https://sepolia.basescan.org/tx/0x5f1ebfc2ce1448836e952253a39cc7b085c798b9165631911b735142e2c76415), 2026-11-28 07:37 UTC
- anchor: [block 64652442](https://sepolia.basescan.org/tx/0x24dc03c2b007e072312d8a64600ef24f50644a18e1d6e9a641060a05606a9f19), 2026-11-28 07:52 UTC
- anchor: [block 64656942](https://sepolia.basescan.org/tx/0x50324a6cb617c715e54b5b042beb71f0ceaf7ae50d0e6664d5f2309729872cce), 2026-11-28 08:07 UTC

Result: OK.
