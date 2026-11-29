# EYELINE decision journal: proof bundle

A copy of EYELINE Desk's decision journal (`2026-11-26.jsonl`, `2026-11-27.jsonl`, `2026-11-28.jsonl`, `2026-11-29.jsonl`) and its anchors (`anchors.jsonl`), taken 2026-11-29 11:43 UTC.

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

- 73 anchors: every transaction the wallet had sent when this copy was taken.
- 2026-11-26: 62 entries, 1-62 pinned (longest wait for an anchor: 25.1 h)
- 2026-11-27: 136 entries, 1-136 pinned (longest wait for an anchor: 7.9 h)
- 2026-11-28: 514 entries, 1-514 pinned (longest wait for an anchor: 20 min)
- 2026-11-29: 59 entries, 1-59 pinned (longest wait for an anchor: 15 min)
- anchor: [block 65071929](https://sepolia.basescan.org/tx/0x328f4e0ed6255b07688e813066e90f827b69b08d95f167613ba9f339f7506d83), 2026-11-29 07:10 UTC
- anchor: [block 65089956](https://sepolia.basescan.org/tx/0x0240edde48fdedb73cb4cbda9035f1614329ff1302d053f995d41e57a65ddbf4), 2026-11-29 08:11 UTC
- anchor: [block 65107979](https://sepolia.basescan.org/tx/0x3f8c7b6dadbe1522edbc358d5a2ae300320acc858b01f448b630596a5e0448bd), 2026-11-29 09:11 UTC
- anchor: [block 65125990](https://sepolia.basescan.org/tx/0x2230ac06ea6ca93ab117a96f4924b99287ce2a46ad3f99d9c8f00e329c213df1), 2026-11-29 10:11 UTC
- anchor: [block 65144018](https://sepolia.basescan.org/tx/0x57697db8c94c0293fbf30e190d7f8f4ddf4f1141ac180aa2147180074613c34d), 2026-11-29 11:11 UTC

Result: OK.
