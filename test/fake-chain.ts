import {
  type CareReader,
  type ChainRecord,
  type EncryptionKeypair,
  RecordKind,
} from "../src/index.js";

/** Stands in for the contract: tracks encryption keys and record access lists. */
export class FakeChain implements CareReader {
  keys = new Map<string, Uint8Array>();
  records = new Map<string, ChainRecord>();
  index = new Map<string, string[]>();

  publish(account: string, kp: EncryptionKeypair) {
    this.keys.set(account, kp.publicKey);
  }

  addRecord(id: string, hash: Uint8Array, patient: string, viewers: string[]) {
    this.records.set(id, {
      id,
      patient,
      viewers,
      content_hash: hash,
      kind: RecordKind.PatientUpload,
      uploaded_by: patient,
      consultation_id: null,
      created_at: 0n,
    });
    for (const v of viewers) this.index.set(v, [...(this.index.get(v) ?? []), id]);
  }

  grant(id: string, account: string) {
    this.records.get(id)!.viewers.push(account);
    this.index.set(account, [...(this.index.get(account) ?? []), id]);
  }

  async getEncryptionKey(a: string) {
    return this.keys.get(a) ?? null;
  }
  async getRecord(id: string) {
    return this.records.get(id) ?? null;
  }
  async recordIndexLen(a: string) {
    return (this.index.get(a) ?? []).length;
  }
  async recordsFor(a: string, offset: number, limit: number) {
    const ids = [...(this.index.get(a) ?? [])].reverse().slice(offset, offset + limit);
    return ids.map((id) => this.records.get(id)!).filter((r) => r.viewers.includes(a));
  }
}
