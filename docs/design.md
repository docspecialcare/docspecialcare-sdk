# DocSpecialCare design

This document explains what DocSpecialCare puts on-chain and what it keeps off-chain, how records and chat are encrypted, how access control works, and what the server can and cannot see. It covers three repositories:

| Repo | Paths referenced below |
|---|---|
| [docspecialcare-contracts](https://github.com/docspecialcare/docspecialcare-contracts) | `contracts/docspecialcare/src/*.rs` |
| [docspecialcare-sdk](https://github.com/docspecialcare/docspecialcare-sdk) | `src/crypto/*.ts`, `src/records/*.ts`, `src/client.ts` |
| [docspecialcare-web](https://github.com/docspecialcare/docspecialcare-web) | `app/api/**`, `lib/*.ts`, `components/*.tsx` |

Status: testnet prototype, not audited. Do not use it with real patient data or real funds.

## 1. Overview

Actors:

- **Patient**: books and pays, owns their records, grants and revokes access.
- **Physician**: takes consultations, writes notes, refers, orders lab tests, prescribes.
- **Specialist**: same as a physician, but can only be booked with a referral.
- **Laboratory**: receives lab orders, posts results.
- **Pharmacy**: quotes and dispenses prescriptions.
- **Admin**: verifies providers, manages the payment-token allow list, upgrades the contract.

Care pathway (`lib.rs` module doc): book a physician (fee escrowed), physician completes (fee released), physician refers to a specialist, patient books the specialist with the referral, specialist orders a lab test, patient pays the lab (escrowed), lab submits the result (fee released), specialist issues a prescription, patient picks a pharmacy, pharmacy quotes, patient pays (escrowed), pharmacy dispenses once (released).

```
 Browser (patient / provider)                      Next.js API (docspecialcare-web)
 ┌────────────────────────────────┐   ciphertext,   ┌───────────────────────────────┐
 │ @docspecialcare/sdk            │   wrapped keys, │ /api/records, /api/chat       │
 │  - x25519 key (wallet-derived) │   sealed chat   │  checks can_access / parties  │
 │  - seal / open records         │ ──────────────▶ │  by simulation (read-only)    │
 │  - seal / open chat            │                 └──────────────┬────────────────┘
 │  - Freighter or demo signer    │                                │ JSON objects
 └───────────────┬────────────────┘                                ▼
                 │ signed transactions          Vercel Blob (private) or ./data
                 │ (hashes, ids, access lists,
                 │  payments)
                 ▼
 Stellar testnet: DocSpecialCare Soroban contract + token contracts (XLM, USDC)

 Video: both browsers open https://meet.jit.si/<derived room name>
```

## 2. What is on-chain

Everything in Soroban contract storage is publicly readable, whether or not a view function exposes it. Types are in `types.rs`.

| Entity | Fields stored | Created by |
|---|---|---|
| `Provider` | account, role, name, specialty, license_id, fee_token, fee, verified, registered_at | `register_provider` (`providers.rs`) |
| Encryption key | 32-byte x25519 public key per account | `set_encryption_key` (`providers.rs`) |
| `Consultation` | id, patient, provider, provider_role, token, fee, slot_start, referral_id, status, created_at, closed_at | `book_consultation` (`consultations.rs`) |
| `Referral` | id, consultation_id, patient, from_provider, to_specialist, letter_record_id, created_at, used_by_consultation | `refer_to_specialist` (`referrals.rs`) |
| `LabOrder` | id, consultation_id, patient, ordered_by, lab, token, fee, order_record_id, status, result_record_id, created_at, completed_at | `order_lab_test` (`labs.rs`) |
| `Prescription` | id, consultation_id, patient, prescriber, record_id, details_hash, issued_at, expires_at, pharmacy, token, price, status, dispensed_at | `issue_prescription` (`prescriptions.rs`) |
| `Record` | id, patient, kind, uploaded_by, content_hash (sha-256 of ciphertext), consultation_id, viewers (max 20), created_at | `records::insert` (`records.rs`) |

**Never stored on-chain:** consultation notes, referral letters, which tests were ordered, lab results, prescription contents, patient uploads, chat messages, and any encryption secret. The contract holds only record ids, ciphertext hashes and access lists. Events (`events.rs`) carry ids, accounts, amounts and record kinds, never content.

**Access lists.** Each record has a `viewers` list. The care flow sets it automatically: referral letter → patient, referrer, specialist; lab order and lab result → patient, ordering provider, lab; prescription → patient, prescriber, then the pharmacy the patient assigns (`assign_pharmacy` removes a previously assigned pharmacy); consult note → patient and provider; patient upload → patient. Only the patient can call `grant_access` / `revoke_access`, and the patient cannot be removed (`CannotRevokePatient`). `can_access(record_id, account)` is the check the server uses.

**Provider verification.** Booking, referring to a specialist, ordering from a lab and assigning a pharmacy require a verified provider (`providers::load_verified`). The admin sets `verified` with `verify_provider`. With `auto_verify` on, every registration is verified immediately; the public testnet deployment has it on, so anyone can act as any provider there.

**Escrow.** Payments use Stellar Asset Contract tokens. The admin manages the allow list with `set_token_allowed` (`lib.rs`); it is checked when a provider registers, at booking, when a lab test is ordered, and when a pharmacy quotes. Removing a token blocks new items but lets escrowed ones settle. Transfers are in `storage::escrow_in` / `escrow_out`.

| Flow | Paid in (by patient) | Released to provider | Refunded to patient |
|---|---|---|---|
| Consultation | `book_consultation`, at the provider's current fee and token | `complete_consultation`, by the provider, not before `slot_start` | `cancel_consultation`: provider at any time; patient before `slot_start` or after a 24 h no-show grace (`NO_SHOW_GRACE_SECS`). A used referral becomes usable again. |
| Lab test | `pay_lab_order`, at the lab's fee fixed when ordered | `submit_lab_result`, by the assigned lab | No refund path ([contracts#1](https://github.com/docspecialcare/docspecialcare-contracts/issues/1)) |
| Prescription | `pay_prescription`, at the pharmacy's quote | `dispense_prescription`, by the assigned pharmacy, once | No refund path ([contracts#2](https://github.com/docspecialcare/docspecialcare-contracts/issues/2)) |

## 3. Record encryption

Library: [tweetnacl](https://github.com/dchest/tweetnacl-js). SHA-256 comes from WebCrypto. Code: `src/crypto/seal.ts`.

**Sealing** (`seal`):

1. Generate a random 32-byte record key and 24-byte nonce.
2. Encrypt `JSON.stringify(body)` with `nacl.secretbox` (XSalsa20-Poly1305).
3. For each reader, wrap the record key with `wrapKey`: a fresh ephemeral x25519 keypair and `nacl.box` (x25519 + XSalsa20-Poly1305) to the reader's published public key.
4. Compute `sha256(ciphertext)` over the raw secretbox output.

Sealed format (`SealedRecord`, all binary fields base64):

```
{ v: 1, ciphertext, nonce, keys: { "<G... account>": { box, nonce, eph } } }
```

**Integrity.** The hash goes on-chain as `content_hash` (or `details_hash` for prescriptions) in the same transaction that creates the record, signed by the uploader. `open` recomputes the hash and returns `verified: true` only if it matches. A mismatch does not throw: `readRecord` still returns the body with `verified: false`, and the web app shows a warning (`RecordBodyView` in `components/shared.tsx`). A tampered nonce or wrapped key makes decryption fail outright (Poly1305).

**Flows** (`src/records/records.ts`):

- `prepareRecord` looks up every reader's public key on-chain (`get_encryption_key`; fails with `MissingEncryptionKeyError` if one is missing), seals, picks a random id (`newRecordId`: `<prefix>-<16 hex>`), and uploads to the `RecordStore`. The caller then passes the id and hash to the contract call. Readers must match what the contract will put on the access list.
- `readRecord` fetches the on-chain record and the stored view (ciphertext plus the caller's own wrapped key) in parallel, unwraps, decrypts and verifies. With no wrapped key it throws `KeyNotSharedError`.
- `syncShares` runs in the patient's browser (`PatientDashboard`, `components/patient.tsx`, on load and when the record count changes). For each record where the account is the patient, it re-wraps the record key (`rewrap`) for every on-chain viewer that has no wrapped key yet and has published a public key. This is how a pharmacy or a newly granted doctor gets the key.

**Grant and revoke.** Granting is two steps: the patient's transaction adds the viewer on-chain, then the patient's browser uploads a wrapped key for them. Revoking (`revoke_access`) removes the viewer from the on-chain list. After that the server refuses to serve the record to that account (it checks `can_access`). Nothing else changes: the stored wrapped key is not deleted (the store is write-once), the record key is not rotated and the record is not re-encrypted. Anyone who already fetched the ciphertext and their wrapped key can still decrypt it. Revocation stops future delivery; it cannot take back what was already shared.

## 4. Keys

Each account has one x25519 keypair (`src/crypto/keys.ts`).

**Wallet-derived key (web app default).** The user signs this message with Freighter `signMessage` (SEP-53), built by `keyDerivationMessage(account, contractId)`:

```
DocSpecialCare encryption key v1
account: <G... account>
contract: <C... contract id>
Signing this creates your private records key. It does not move funds.
```

`keypairFromSignature` sets the x25519 secret key to `sha256("docspecialcare/x25519/v1" || signature)`. Ed25519 signatures are deterministic, so the same wallet derives the same key on any device with nothing to back up. Consequences: anyone who sees that signature can rebuild the key, so it must never leave the browser; and the contract id is part of the message, so a new deployment means a new key. The web app caches the derived secret in `localStorage` under `dsc:enc:<account>` (`deriveWalletKey`, `components/session.tsx`); signing out does not remove it.

**Random local key.** The SDK also offers `loadOrCreateKeypair` with a `KeyStore` (for example `localStorageKeyStore`). The web app does not use it.

**Publishing.** `set_encryption_key(account, public_key)` stores the public half on-chain. The web app prompts for it in `KeyBanner` (`app/app/page.tsx`) and warns when the browser's key differs from the on-chain one. Republishing a different key makes records wrapped for the old key unreadable with the new one (key rotation is not implemented yet).

**Demo personas.** `demoKeypair(label)` sets the secret to `sha256("docspecialcare-demo-only:" + label)`, and the web app uses the persona's address as the label. Anyone can recompute these keys, so all demo data is public by design. Demo personas are a shared testnet sandbox with made-up data.

## 5. Chat and video

**Chat** (`src/crypto/chat.ts`). `sealMessage` encrypts with `nacl.box` from the sender's secret key to the other party's public key, with a random 24-byte nonce. Both directions use the same x25519 shared secret, so either party can open every message. The key pair is static: there is no forward secrecy, and a leaked secret key exposes all past chats with that account. The server stores `{ from, box, nonce, at }` per message, with `at` set by the server (`appendChat`, `lib/store.ts`). Messages are not bound to a consultation id or a sequence number, so the server can drop, reorder or replay them.

**Video.** `videoRoomName(consultationId, mine, theirPublicKey)` returns `"DocSpecialCare-" + hex(sha256(shared_secret || "room:<id>"))[0..32]`, a 128-bit unguessable name that both parties compute independently. `ConsultRoom` (`components/shared.tsx`) links to `https://meet.jit.si/<room>`. Limits:

- It runs on the public meet.jit.si service. The app does not enable Jitsi's end-to-end encryption option, so the media path goes through that service.
- There is no lobby or password: anyone who has the link can join.
- Demo persona room names are computable by anyone, because their keys are public.

## 6. Server (web API routes)

Storage (`lib/store.ts`) is Vercel Blob with private access when `BLOB_READ_WRITE_TOKEN` is set, otherwise local files under `./data`. Every object is write-once. On-chain checks (`lib/chain-server.ts`) are read-only simulations; the server holds no signing key except the demo signer's (section 7).

| Route | Stores / returns | On-chain check |
|---|---|---|
| `POST /api/records` | Writes `records/<id>/data.json` (ciphertext, nonce, created_at) and `records/<id>/keys/<account>.json` per wrapped key. Max ~4.4 MB, at most 20 key holders, id matches `[A-Za-z0-9_-]{1,80}`. | None. Anyone can upload. |
| `GET /api/records/[id]?account=G...` | Ciphertext, nonce, that account's wrapped key, and the list of all key holders. | `can_access(id, account)` must be true. |
| `POST /api/records/[id]/keys` | Adds a wrapped key for `account`. Never overwrites an existing one. | `can_access(id, account)` must be true. |
| `GET /api/chat/[cid]` | Up to the 300 most recent messages: sender, ciphertext, nonce, timestamp. | **None.** |
| `POST /api/chat/[cid]` | Appends one sealed message. | `from` must be the patient or provider of consultation `cid`. |
| `POST /api/demo/sign` | Signs a demo transaction (section 7). | n/a |

**What the server can see:** record ids and sizes, which accounts hold a key for which record, which account asks for which record and when, chat senders, timestamps and message sizes per consultation, plus client IP addresses and request times. **What it cannot see:** record or chat plaintext, record keys, or users' secret keys. It cannot alter a record without the hash check failing, but it can withhold or delete data.

**Known gaps.** Requests are not authenticated with a wallet signature. The account in `GET /api/records/[id]?account=`, `POST /api/records/[id]/keys` and `POST /api/chat/[cid]` is whatever the caller names, and `GET /api/chat/[cid]` has no check at all, so anyone can list the senders and timestamps of any consultation's chat. None of this exposes plaintext: ciphertext and wrapped keys are useless without the recipient's secret key, and forged chat messages fail to decrypt. It does leak metadata and lets anyone fill the store. A related consequence: because a key upload is accepted from anyone and never overwritten, a third party could upload a junk wrapped key for a newly granted viewer before the patient's `syncShares` does, which would block that viewer from that record. Tracked in [docspecialcare-web#1: Authenticate API requests with a wallet signature](https://github.com/docspecialcare/docspecialcare-web/issues/1).

## 7. Demo mode signer

`signDemoTransaction` (`lib/demo-server.ts`) lets visitors try every role without a wallet. The browser builds and simulates the transaction as usual; the server signs it with the persona's secret from the `DEMO_SECRETS` environment variable, only if all of these hold:

- the transaction source is one of the demo personas, and it is not a fee-bump transaction;
- the fee is at most 10 XLM (`MAX_FEE`, 100,000,000 stroops);
- it has exactly one operation, an `invokeHostFunction` contract call, whose operation source (if set) is the persona;
- the target is the configured DocSpecialCare contract;
- the method is in `DEMO_METHODS` (the patient, provider and record functions plus `set_encryption_key`; no admin functions);
- every authorization entry uses source-account credentials, so the signature cannot authorize anything for another account.

The transaction is parsed with the testnet network passphrase (`lib/config.ts` overrides only the contract id and RPC URL), so the signatures are valid on testnet only. Personas are shared: anyone can act as them and spend their test funds.

## 8. Threat model summary

| Adversary | Can learn or do | Mitigation / limitation |
|---|---|---|
| Public chain observer | Who consulted whom and when, the provider's role and specialty, fees, tokens, referrals, which lab and pharmacy, prescription validity, record kinds and counts, access grants and revocations. | Limitation: this metadata is public by design. No clinical content, test names or results are on-chain. |
| Storage / server operator | Ciphertext, wrapped keys, key holders, request patterns, chat metadata. Can withhold, delete, drop or reorder chat messages, or serve a different blob. | End-to-end encryption; on-chain ciphertext hash (`verified` flag, with a warning rather than a hard failure); write-once storage. Availability is not protected. |
| Other user (unauthenticated) | Fetch ciphertext by naming a viewer's account; list any consultation's chat metadata; post junk chat messages or records; pre-empt a wrapped-key upload for a new viewer. | No plaintext exposure. Known gap, [docspecialcare-web#1](https://github.com/docspecialcare/docspecialcare-web/issues/1). |
| Compromised wallet | Sign the derivation message and rebuild the encryption key: read every record and chat for that account; grant access, cancel or pay as that account. | None beyond wallet security. Key rotation is not implemented. |
| Compromised browser (XSS, device access) | Read the cached secret from `localStorage` (`dsc:enc:<account>`). | Limitation: listed in docspecialcare-web `SECURITY.md`. |
| Malicious provider | Keep copies of records it was given; post misleading records (attributed to it by `uploaded_by`); complete a consultation after `slot_start` without delivering it; a lab or pharmacy can take paid work and never deliver. On testnet, anyone can register as a verified provider. | Revocation stops future delivery only. No dispute process. Refund paths for labs and prescriptions are open issues ([contracts#1](https://github.com/docspecialcare/docspecialcare-contracts/issues/1), [contracts#2](https://github.com/docspecialcare/docspecialcare-contracts/issues/2)). On a real deployment `auto_verify` must be off. |
| Anyone with a video link | Join the Jitsi call. | Room name is unguessable (128 bits) but acts as a password; no lobby. |

## 9. Non-goals and limitations

- Testnet prototype; the contract, SDK and app are not audited.
- Hiding who consulted whom, when and for how much is a non-goal: that metadata is on-chain (section 8).
- Not yet built: API authentication, encryption key rotation, refunds for paid lab orders and prescriptions, forward secrecy for chat.
- Losing the wallet means losing the encryption key; recovery is the wallet's own recovery.
- The admin can replace the contract code (`upgrade` in `lib.rs`, storage is kept) and change the token allow list, with no timelock or multisig.
