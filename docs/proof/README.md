# EYELINE decision journal: proof bundle

A copy of EYELINE Desk's decision journal (`2026-11-26.jsonl`, `2026-11-27.jsonl`) and its anchors (`anchors.jsonl`), taken 2026-11-27 11:10 UTC.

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
- 2026-11-27: 74 entries, 1-74 pinned (longest wait for an anchor: 7.9 h)
- anchor: [block 64224929](https://sepolia.basescan.org/tx/0xac87fe380c0edb0ca22288686ef281f07e4f209bea602b377700b61e4935c4dd), 2026-11-27 08:07 UTC
- anchor: [block 64233940](https://sepolia.basescan.org/tx/0x5acb8db4abd3e609548d47faa2fdc49923062f2f6a136b68a091a19ae32a8903), 2026-11-27 08:37 UTC
- anchor: [block 64242200](https://sepolia.basescan.org/tx/0xd62a73daaf477397fabd0cb2551c7d50c0db8674bf451a15d5c4821767e26fd8), 2026-11-27 09:05 UTC
- anchor: [block 64260200](https://sepolia.basescan.org/tx/0xe8e8f22290037b8e18a34f696d16ab782b6c663c4bfab92bf272d2bb38141732), 2026-11-27 10:05 UTC
- anchor: [block 64278200](https://sepolia.basescan.org/tx/0x95be03a1d15d12b7dea3ca12661941d75ee5e2dcd793975bb1ef47c8236edb48), 2026-11-27 11:05 UTC

Result: OK.
