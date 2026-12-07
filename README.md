# @docspecialcare/sdk

[![CI](https://github.com/docspecialcare/docspecialcare-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/docspecialcare/docspecialcare-sdk/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) [![Live demo](https://img.shields.io/badge/demo-testnet-0f766e.svg)](https://docspecialcare-web.vercel.app) [![Stellar Wave](https://img.shields.io/badge/Drips-Stellar%20Wave-6b21a8.svg)](https://www.drips.network/wave/stellar)

TypeScript SDK for **DocSpecialCare** on Stellar. It provides:

- a **typed client** for the DocSpecialCare Soroban contract, generated from its spec, with `submit` / `read` helpers that turn contract errors into typed `CareContractError`s;
- **client-side end-to-end encryption** for medical records and consultation chat, so plaintext never reaches the chain or the storage server;
- **record flows** that link the two: encrypt and upload, put the hash on-chain, then read and verify, and share keys with new viewers.

| Repo | What it is |
|---|---|
| [docspecialcare-contracts](https://github.com/docspecialcare/docspecialcare-contracts) | Soroban contract (Rust) |
| **docspecialcare-sdk** (this) | TypeScript bindings and encryption |
| [docspecialcare-web](https://github.com/docspecialcare/docspecialcare-web) | Next.js app |

> Status: early development, **testnet only**. The cryptography uses audited primitives (tweetnacl), but this SDK has not been audited. Do not use it for real patient data yet.

## Install

Not on npm yet. Install from GitHub:

```bash
npm install github:docspecialcare/docspecialcare-sdk
```

Requires Node 22.12+ or a modern browser. It works with any bundler (Next.js, Vite, …).

## Quick start

```ts
import { createCareClient, submit, read, parseAmount, toUnixSeconds, TESTNET } from "@docspecialcare/sdk";
import { signTransaction } from "@stellar/freighter-api";

const care = createCareClient({ publicKey, signTransaction }); // TESTNET by default

// read
const doctors = await read(care.list_providers({ role: 0 /* Role.Physician */, verified_only: true, offset: 0, limit: 20 }));

// write: simulates, asks the wallet to sign, sends, waits, returns the value
const consultationId = await submit(
  care.book_consultation({
    patient: publicKey,
    provider: doctors[0].account,
    slot_start: toUnixSeconds(new Date("2027-01-10T09:00:00Z")),
    referral_id: null,
  }),
);
```

Contract errors thrown by `submit` or `read` are `CareContractError`s with a `code`, an `errorName` (for example `"SlotTaken"`) and a plain-language `message`. `explainError(e)` gives you a message for anything thrown, including a rejection in the wallet.

Amounts are base units as `bigint`. XLM and Stellar USDC both use 7 decimals. Use `parseAmount("1.5")` to get `15000000n` and `formatAmount(15000000n)` to get `"1.5"`.

## Encryption model

```
patient's browser                                 storage server         Stellar
─────────────────                                 ──────────────         ───────
record body ──secretbox(random key)──▶ ciphertext ───────────────▶ stored
random key ──box(eph, reader pubkey)─▶ wrapped key per reader ───▶ stored
sha256(ciphertext) ─────────────────────────────────────────────────────▶ content_hash + access list
```

- Each user has an **x25519 encryption keypair**. The public half is published on-chain with `set_encryption_key`. The secret half stays on the device.
- A record is sealed with a fresh key (XSalsa20-Poly1305). That key is wrapped separately for each reader the contract lists.
- The **ciphertext hash goes on-chain**, so `readRecord` can confirm the blob wasn't swapped (`verified: true`).
- When the patient grants access (`grant_access`, `assign_pharmacy`, …), the patient's app re-wraps the record key for the new viewer with `syncShares`. The storage server never holds a key it can use.

### Getting a keypair

Option 1, **derived from the wallet** (recommended). The same wallet produces the same key on every device, so there's nothing to back up:

```ts
import { keyDerivationMessage, keypairFromSignature, signatureBytes, TESTNET } from "@docspecialcare/sdk";
import { signMessage } from "@stellar/freighter-api";

const msg = keyDerivationMessage(publicKey, TESTNET.contractId);
const { signedMessage } = await signMessage(msg, { address: publicKey });
const keypair = await keypairFromSignature(signatureBytes(signedMessage));
```

Ed25519 signatures are deterministic, so the key can be rebuilt later. Anyone who sees that signature can rebuild the key too, so never send it anywhere.

Option 2, a **random key kept on the device**: `loadOrCreateKeypair(account, localStorageKeyStore())`. Offer users an export (`exportSecret`), because clearing browser data loses the key.

`demoKeypair(label)` is **insecure on purpose**: anyone can recompute it. It's only for public demo personas with fake data.

### Records

```ts
import { careReader, prepareRecord, readRecord, syncShares, HttpRecordStore, RecordKind } from "@docspecialcare/sdk";

const reader = careReader(care);
const store = new HttpRecordStore({ baseUrl: "/api" });

// 1. encrypt + upload, for everyone the contract will grant
const { id, hash } = await prepareRecord({ reader, store, prefix: "upload", body: { title, text }, readers: [patient] });
// 2. register it on-chain
await submit(care.add_record({ caller: patient, record_id: id, patient, kind: RecordKind.PatientUpload, content_hash: hash, consultation_id: null }));
// 3. read it back (any viewer)
const { body, verified } = await readRecord({ reader, store, id, account: patient, keypair });
// patient app: share keys with viewers added on-chain since last time
await syncShares({ reader, store, account: patient, keypair });
```

`RecordStore` is an interface, so the blobs can live anywhere. The SDK ships `MemoryRecordStore` for tests and `HttpRecordStore`, a client for the docspecialcare-web API routes. A server behind `HttpRecordStore` should check `can_access` on-chain before it returns a wrapped key.

### Chat and video

`sealMessage` / `openMessage` box messages between the patient's and the provider's keys. `videoRoomName(consultationId, mine, theirPub)` gives both parties the same unguessable room name, for example for Jitsi.

## Development

```bash
npm install
npm run typecheck
npm test                 # unit tests
npm run test:testnet     # end-to-end on Stellar testnet (funds throwaway accounts with friendbot)
npm run build            # ESM + CJS + .d.ts in dist/
```

### Regenerating the contract bindings

`src/generated/` is produced from the contract's wasm. Don't edit it by hand. After a contract change:

```bash
# in docspecialcare-contracts
stellar contract build
# here
npm run bindings         # WASM=path/to/docspecialcare.wasm to use another build
```

`src/generated/WASM_SHA256` records which build the bindings came from.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Issues labelled `good first issue` are scoped for newcomers.

## Design

How records, keys, chat and the server fit together, and the threat model: [docs/design.md](docs/design.md).

## Roadmap

See the [project roadmap](https://github.com/docspecialcare/.github/blob/main/ROADMAP.md) and the issues labelled `good first issue`.

## License

[Apache-2.0](LICENSE)
