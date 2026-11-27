# EYELINE decision journal: proof bundle

A copy of EYELINE Desk's decision journal (`2026-11-26.jsonl`, `2026-11-27.jsonl`) and its anchors (`anchors.jsonl`), taken 2026-11-27 12:52 UTC.

Each anchor is a 0 ETH transaction from EYELINE's Coinbase wallet to itself on **Base Sepolia, a testnet**, whose input is the journal's head hashes in plain text (BaseScan: "View Input As > UTF-8"). Wallet: [`0xc05a91031e1f580071035573dbb0485b35cdf005`](https://sepolia.basescan.org/address/0xc05a91031e1f580071035573dbb0485b35cdf005).

## Check it (no keys, no account)

```bash
npm run journal:proof -- --dir docs/proof
# optional: --rpc <your own Base Sepolia node>
```

It recomputes every day's SHA-256 chain, reads each anchor from the chain, and requires every transaction the wallet has ever sent to be a listed anchor. A rewritten day fails even when its new chain is internally consistent.

## What it proves, and what it does not

- Proves: entries 1..N of a day existed exactly as they are, no later than the block that pinned them.
- Does not prove that the journal is complete or that the events are true, and says nothing about entries newer than the last anchor.
- It dates when an entry was **written** (its `at`), not when the event happened. Example: a liquidation that happened at 03:10 can be booked at 06:30; `data.at` carries the event time.
- Anchoring started on 2026-11-27; entries written before the first anchor are dated from that anchor on, not from when they were written.

## At the time of this copy

- 2026-11-26: 62 entries, 1-62 pinned (longest wait for an anchor: 25.1 h)
- 2026-11-27: 81 entries, 1-81 pinned (longest wait for an anchor: 7.9 h)
- anchor: [block 64260200](https://sepolia.basescan.org/tx/0xe8e8f22290037b8e18a34f696d16ab782b6c663c4bfab92bf272d2bb38141732), 2026-11-27 10:05 UTC
- anchor: [block 64278200](https://sepolia.basescan.org/tx/0x95be03a1d15d12b7dea3ca12661941d75ee5e2dcd793975bb1ef47c8236edb48), 2026-11-27 11:05 UTC
- anchor: [block 64296215](https://sepolia.basescan.org/tx/0x9bd9baf179f4cba998fda1e439df9a50a77ac991c7d8160ebe9d78a9d6eeab4c), 2026-11-27 12:05 UTC
- anchor: [block 64300709](https://sepolia.basescan.org/tx/0x9248b28468a6f743f56491cc094894e43223680afc9956ef6fd7a34767d61fd9), 2026-11-27 12:20 UTC
- anchor: [block 64305205](https://sepolia.basescan.org/tx/0x2d710b60c02bed5709a986e9ba1b04e1d9e7757a905378f4bde6535b6eb451d9), 2026-11-27 12:35 UTC

Result: OK.
