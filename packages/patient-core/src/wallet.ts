import {
  ApiError,
  type Client,
  ConditionalGetCache,
  conditionalCacheKey,
  createClient,
  type FeedEntry,
  type LinkResult,
  OrganizationKeys,
  type RelinkResult,
  type RelinkTicket,
} from "@glanis/api-contract";
import {
  type AuditCheckpoint,
  type AuditEvent,
  base64urlDecode,
  base64urlEncode,
  type CategoryId,
  type ChainedOrgKey,
  type ClinicianId,
  type ClinicianLabel,
  type CryptoShape,
  type DeliveryBinding,
  type DeliveryBundle,
  type DeviceRevocation,
  type DiscoveryManifest,
  deliveryReceipt,
  disclosureKeys,
  discoverableCategories,
  evaluateVerifiedGrant,
  followOrgKeyChain,
  type Grant,
  GrantId,
  type HeldRecordSummary,
  isSignedBy,
  type KeyId,
  makeCryptoNoble,
  manifestCategories,
  newId,
  OrganizationId,
  type OrgKeyRotation,
  type PatientKeyRotation,
  type PublicKey,
  type Purpose,
  parseJson,
  preselectedCategories,
  type RequestDecline,
  type RequestId,
  type Revocation,
  relinkCodeNamesKey,
  type Signed,
  statusKey,
  TAXONOMY_VERSION,
  type Typed,
  trustedOrgKeys,
  utf8Encode,
  type VerifiedEvaluationContext,
  verifyLinkStatement,
  verifyOrgKeyRotation,
  verifyRecordVersion,
  type WithheldWarning,
  withheldWarnings,
  type RecordVersionHeader,
} from "@glanis/domain";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { filterDeliveryBatch, packDeliveryBatches } from "./delivery-batches";
import {
  bindingKey,
  bucket,
  checkpointKey,
  compositeKey,
  rowValue,
  stateFromRows,
  type WalletChange,
  type WalletTable,
} from "./rows";
import { makePatientScheduling, type PatientScheduling } from "./scheduling";
import {
  type AttachmentStoreShape,
  type KeyVaultShape,
  type VaultKeyInfo,
  type WalletRepoShape,
  WalletStorageError,
} from "./services";
import type {
  Connection,
  HoldingState,
  PendingRelinkRecord,
  StoredAttachment,
  StoredGrant,
  StoredRequest,
  WalletMeta,
  WalletState,
} from "./state";

export type GrantStatus = "pending" | "active" | "revocation-pending" | "revoked" | "replaced" | "expired";

export interface ApprovalChoices {
  categories: CategoryId[];
  includeSensitive: ClinicianLabel[];
  durationDays: number;
  /** Narrow the grant to the requesting clinician instead of the whole care team. */
  requesterOnly?: boolean | undefined;
}

export interface WalletOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  /** Per-request deadline in milliseconds. */
  requestTimeoutMs?: number;
  /** Cryptography backend. */
  crypto?: CryptoShape;
}

export interface WalletServices {
  readonly repo: WalletRepoShape;
  readonly vault: KeyVaultShape;
  readonly attachments: AttachmentStoreShape;
}

/** One shared noble instance, so its verification cache serves every wallet in the process. */
let defaultCrypto: CryptoShape | undefined;

const DAY_MS = 86_400_000;
const MAX_CHECKPOINTS = 1000;
const FEED_PAGE = 500;
/** How long background sync leaves a refused record alone before offering it to the clinic again. */
const REFUSED_RETRY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** How often an organization's key directory is re-read even when every signature verifies. */
const ORG_KEYS_REFRESH_MS = 60 * 60 * 1000;
/**
 * How long a poll with no news may reuse the checkpoint already held. Past it the wallet asks for a new
 * one, so its evidence of the clinic's audit log keeps up with the log.
 */
const CHECKPOINT_REFRESH_MS = 60 * 60 * 1000;
/** Feed entries applied between yields to the event loop during a sync. */
const VERIFY_CHUNK = 8;
/**
 * How long a saved re-link recovery proof outlives its code's expiry by the phone's clock. The phone
 * and Core clocks can disagree, so a proof for a code Core may still have consumed is kept well past
 * the expiry this device observes.
 */
const RELINK_PROOF_RETENTION_MS = 24 * 60 * 60 * 1000;
const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Enforces HTTPS for all remote clinic node URLs (CWE-319). Plain `http://` is permitted only for
 * local loopback development/test endpoints (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function assertSafeNodeUrl(raw: string): void {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid clinic address: ${raw}`);
  }
  if (parsed.protocol === "https:") return;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  if (parsed.protocol === "http:" && isLoopback) return;
  throw new Error(`Clinic address must use https:// (got ${parsed.protocol}//${parsed.host})`);
}

/** The node answered and refused (4xx): retrying the same object will not help. */
function isRejection(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500;
}

/** The wallet was locked: its storage is closed and its keys are gone until the next unlock. */
export class WalletLockedError extends Data.TaggedError("WalletLockedError")<{ readonly message: string }> {
  constructor() {
    super({ message: "The wallet is locked" });
  }
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** The clinic key chain a re-link adopts together with the new link, never before it verifies. */
interface RelinkOrgTrust {
  readonly chain: ChainedOrgKey[];
  /** Keys whose revocation justified replacing the pin. */
  readonly revoked: readonly KeyId[];
  /** The key that replaces the pinned one, after a revocation. */
  readonly newPin?: PublicKey;
}

/**
 * The patient's side of Glanis: a local replica of every linked organization's
 * records, the patient's keys (in the `KeyVault`), and every consent decision. Storage is incremental:
 * each change writes only its own rows, in one `WalletRepo` transaction, and a sync that learns
 * nothing writes nothing.
 */
export class PatientWallet {
  private readonly crypto: CryptoShape;
  /** Rows changed since the last commit. */
  private readonly dirty = new Map<string, { table: WalletTable; key: string }>();
  /** The latest checkpoint of a poll that brought no news: evidence kept in memory only. */
  private readonly latestCheckpoint = new Map<string, { checkpoint: Signed<AuditCheckpoint>; receivedAt: string }>();
  private readonly polledAt = new Map<string, string>();
  private readonly orgKeysCheckedAt = new Map<string, number>();
  /** Keep publication in issue order, independently of feed reads and other clinics. */
  private readonly manifestLocks = new Map<string, Promise<unknown>>();
  private readonly manifestLastIssuedMs = new Map<string, number>();
  private readonly requestLocks = new Map<string, Promise<void>>();
  /** Deduplicates concurrent `relink()` calls for the same `(nodeUrl, code)` so only one POST runs. */
  private readonly inflightRelinks = new Map<string, Promise<Connection>>();
  /** `(nodeUrl, codeHash)` of recovery proofs whose `POST /relinks` is being prepared or is in flight: never pruned. */
  private readonly inflightProofs = new Set<string>();
  /** Serializes same-clinic consent signing/queueing with re-link adoption (`vault.activate` + commit). */
  private readonly orgMutationLocks = new Map<string, Promise<void>>();
  /** One feed pull per organization at a time: a stale page must never land after a newer one. */
  private readonly pullLocks = new Map<string, Promise<unknown>>();
  /** Organizations whose `vault.activate` succeeded but whose local adoption commit failed (must retry re-link). */
  private readonly failedAdoptionOrgs = new Set<string>();
  /** In-memory conditional-GET cache (`ETag` / `304`); wiped immediately when the wallet locks. */
  private readonly conditionalCache = new ConditionalGetCache();
  /** Cached HTTP API clients reused across requests (wiped on lock). */
  private readonly publicClients = new Map<string, Client>();
  private readonly deviceClients = new Map<string, Client>();
  /** Per grant, when the clinic last refused each version. In memory only: unlocking tries again. */
  private readonly refusedAt = new Map<string, Map<string, number>>();
  private readonly aborter = new AbortController();
  private closed = false;

  private constructor(
    private readonly state: WalletState,
    private readonly services: WalletServices,
    private readonly options: WalletOptions,
  ) {
    defaultCrypto ??= options.crypto ? undefined : makeCryptoNoble();
    this.crypto = options.crypto ?? (defaultCrypto as CryptoShape);
  }

  static async open(services: WalletServices, options: WalletOptions = {}): Promise<PatientWallet> {
    const rows = await run(services.repo.load);
    const wallet = new PatientWallet(stateFromRows(rows), services, options);
    wallet.restoreAdoptionGuards(await run(services.vault.keys));
    return wallet;
  }

  /**
   * Rebuilds the re-link recovery guard after unlock: a connection whose stored key is no longer
   * usable while another key of its organization is active means a re-link activated K'_O but never
   * committed the replacement connection. Same-clinic consent signing stays blocked with the recovery
   * message until a re-link adoption succeeds; a connection whose stored key is still active is untouched.
   */
  private restoreAdoptionGuards(keys: readonly VaultKeyInfo[]): void {
    for (const conn of Object.values(this.state.connections)) {
      const own = keys.find((k) => k.organizationId === conn.organizationId && k.keyId === conn.keyId);
      const replaced = keys.some(
        (k) => k.organizationId === conn.organizationId && k.status === "active" && k.keyId !== conn.keyId,
      );
      if (own?.status !== "active" && replaced) this.failedAdoptionOrgs.add(conn.organizationId);
    }
  }

  /**
   * Locks the wallet: aborts requests in flight, waits for the commit in progress, and
   * refuses every later write. The caller then closes the database and drops the keys.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.aborter.abort();
    this.conditionalCache.clear();
    this.publicClients.clear();
    this.deviceClients.clear();
    this.refusedAt.clear();
    await this.saving;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get snapshot(): Readonly<WalletState> {
    return this.state;
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  connections(): Connection[] {
    return Object.values(this.state.connections);
  }

  /**
   * Booking and self-check-in at a linked clinic, with this device's credential. A refused
   * credential marks the connection `device-revoked`, as for every other device call.
   */
  scheduling(organizationId: string): PatientScheduling {
    // Async, so an unlinked or revoked connection rejects instead of throwing synchronously.
    return makePatientScheduling(async (call) => {
      const conn = this.activeConnection(organizationId);
      return this.asDevice(conn, () => call(this.deviceClient(conn).patientScheduling));
    });
  }

  /** The last time this organization's feed was read, news or not. */
  lastSyncedAt(organizationId: string): string | null {
    return this.polledAt.get(organizationId) ?? this.state.connections[organizationId]?.lastSyncedAt ?? null;
  }

  /** Signed checkpoints held as evidence, including the latest one of a poll with no news. */
  checkpoints(organizationId: string): Signed<AuditCheckpoint>[] {
    const stored = this.state.checkpoints[organizationId] ?? [];
    const latest = this.latestCheckpoint.get(organizationId)?.checkpoint;
    return latest && latest.body.seq !== stored.at(-1)?.body.seq ? [...stored, latest] : [...stored];
  }

  /**
   * True when the clinic revoked the newest key this wallet could follow: nothing the clinic signs now
   * can be trusted until the patient enters a re-link code.
   */
  clinicKeyRevoked(organizationId: string): boolean {
    return this.state.orgKeys[organizationId]?.at(-1)?.status === "revoked";
  }

  /** The organization's key chain as the wallet trusts it. */
  organizationKeys(organizationId: string): readonly ChainedOrgKey[] {
    return this.state.orgKeys[organizationId] ?? [];
  }

  records() {
    // Keep the signed chain for provenance. Only current, valid versions are visible,
    // discoverable and eligible for delivery. A retraction never revives an older version.
    const records = Object.values(this.state.records);
    const superseded = new Set<string>();
    /** For two versions signed in the same instant: whether the first one's chain is complete without the other. */
    const startsBefore = (first: RecordVersionHeader, other: RecordVersionHeader) => {
      let at: RecordVersionHeader | undefined = first;
      while (at && at.versionId !== other.versionId) {
        if (at.previousVersionId === null) return true;
        at = this.state.records[at.previousVersionId]?.version.header.body;
      }
      return false;
    };
    for (const r of records) {
      const h = r.version.header.body;
      const previous = h.previousVersionId && this.state.records[h.previousVersionId]?.version.header.body;
      if (
        previous &&
        previous.organizationId === h.organizationId &&
        previous.recordId === h.recordId &&
        previous.subject === h.subject
      )
        superseded.add(previous.versionId);
      // The clinic never released the version in between, so this one replaces every earlier version of the record.
      else if (h.previousVersionId && !previous)
        for (const { version } of records) {
          const older = version.header.body;
          if (
            older.organizationId === h.organizationId &&
            older.recordId === h.recordId &&
            older.subject === h.subject &&
            (older.signedOffAt < h.signedOffAt || (older.signedOffAt === h.signedOffAt && startsBefore(older, h)))
          )
            superseded.add(older.versionId);
        }
    }
    return records
      .filter((r) => !r.enteredInError && !superseded.has(r.version.header.body.versionId))
      .sort((a, b) => b.version.header.body.signedOffAt.localeCompare(a.version.header.body.signedOffAt));
  }

  pendingRequests() {
    return Object.values(this.state.requests).filter((r) => r.state === "pending");
  }

  grantStatus(g: StoredGrant): GrantStatus {
    if (g.revocation) return g.revocationAppliedAt ? "revoked" : "revocation-pending";
    if (g.replacedBy) return "replaced";
    if (Date.parse(this.now()) >= Date.parse(g.grant.body.expiresAt)) return "expired";
    return g.appliedAt ? "active" : "pending";
  }

  grants() {
    return Object.values(this.state.grants).map((g) => ({ ...g, status: this.grantStatus(g) }));
  }

  activity(organizationId?: string) {
    const all = organizationId
      ? (this.state.activity[organizationId] ?? [])
      : Object.values(this.state.activity).flat();
    return [...all].sort((a, b) => b.at.localeCompare(a.at));
  }

  get meta(): Readonly<WalletMeta> {
    return this.state.meta;
  }

  /** What discovery and approval screens need about each record. */
  heldSummaries(): HeldRecordSummary[] {
    return this.records().map((r) => ({
      organizationId: r.version.header.body.organizationId,
      category: r.version.header.body.category,
      labels: r.version.header.body.labels,
    }));
  }

  discoveryPreview(organizationId: string) {
    const conn = this.connection(organizationId);
    return {
      categories: discoverableCategories(this.heldSummaries(), conn.organizationId),
      shared: manifestCategories(this.heldSummaries(), conn.organizationId, conn.discovery),
      preferences: conn.discovery,
    };
  }

  /** Warnings for the approval screen. */
  approvalWarnings(
    organizationId: string,
    choices: Pick<ApprovalChoices, "categories" | "includeSensitive">,
  ): WithheldWarning[] {
    return withheldWarnings(
      { ...choices, grantee: { organizationId: OrganizationId.make(organizationId) } },
      this.heldSummaries(),
    );
  }

  /** Default choices for answering a request: never `encounters`, no sensitive scopes unless asked. */
  defaultChoices(requestId: string): ApprovalChoices {
    const r = this.request(requestId).request.body;
    return {
      categories: preselectedCategories(r.categories),
      includeSensitive: [],
      durationDays: r.requestedDurationDays,
      requesterOnly: false,
    };
  }

  /** Links to an organization with a one-time code, creating a fresh key K_O in the vault. */
  async link(nodeUrl: string, code: string): Promise<Connection> {
    this.assertOpen();
    // The organization is unknown until the code is redeemed: the key is bound to it afterwards.
    const key = await run(this.services.vault.generate(UNBOUND, "pending"));
    const res = await this.client(nodeUrl).public.link({
      payload: { code: code.trim().toUpperCase(), patientKey: key.publicKey },
    });
    const org = res.organization;
    if (this.state.connections[org.id]) throw new Error(`Already linked to ${org.name}`);
    this.checkLinkResult(res, key.publicKey, [org.publicKey]);
    const bound = await run(this.services.vault.bind(UNBOUND, key.keyId, org.id));
    const conn: Connection = {
      organizationId: org.id,
      organizationName: org.name,
      organizationKey: org.publicKey,
      nodeUrl,
      nodeId: res.nodeId,
      subject: res.subject,
      keyId: bound.keyId,
      publicKey: bound.publicKey,
      linkGeneration: res.linkGeneration,
      linkStatement: res.linkStatement,
      deviceToken: res.deviceToken,
      status: "active",
      lastSyncedAt: null,
      discovery: { include: [], exclude: [] },
      manifest: null,
    };
    this.state.connections[org.id] = conn;
    this.touch("connections", org.id);
    this.setOrgChain(org.id, [
      { keyId: this.crypto.keyIdOf(org.publicKey), publicKey: org.publicKey, status: "active", rotation: null },
    ]);
    this.state.cursors[org.id] = { cursor: 0, lastNewsSeq: null };
    this.touch("cursors", org.id);
    await this.flush();
    // The clinic is linked and its code used up: a failed first read is retried by the next sync.
    await this.sync().catch(() => undefined);
    return conn;
  }

  /** A saved proof is kept while its POST may be in flight and for a retention window past expiry. */
  private keepPendingRelink(p: PendingRelinkRecord, nowMs: number): boolean {
    return (
      this.inflightProofs.has(`${p.nodeUrl}\u0000${p.codeHash}`) ||
      Date.parse(p.expiresAt) + RELINK_PROOF_RETENTION_MS > nowMs
    );
  }

  private findSavedPendingRelink(nodeUrl: string, normalizedCode: string): PendingRelinkRecord | null {
    const codeHash = base64urlEncode(this.crypto.hash(utf8Encode(normalizedCode)));
    const nowMs = Date.parse(this.now());
    const saved = this.state.meta.pendingRelinks ?? [];
    return (
      saved.find((p) => p.nodeUrl === nodeUrl && p.codeHash === codeHash && this.keepPendingRelink(p, nowMs)) ?? null
    );
  }

  private upsertPendingRelink(record: PendingRelinkRecord): void {
    const nowMs = Date.parse(this.now());
    const kept = (this.state.meta.pendingRelinks ?? []).filter(
      (p) => this.keepPendingRelink(p, nowMs) && !(p.nodeUrl === record.nodeUrl && p.codeHash === record.codeHash),
    );
    this.state.meta.pendingRelinks = [...kept, record];
    this.touch("meta", "wallet");
  }

  private removePendingRelinkIn(
    state: WalletState,
    nodeUrl: string,
    codeHash: string,
    touch: (table: WalletTable, key: string) => void,
  ): void {
    const before = state.meta.pendingRelinks;
    if (!before?.length) return;
    const nowMs = Date.parse(this.now());
    const after = before.filter(
      (p) => this.keepPendingRelink(p, nowMs) && !(p.nodeUrl === nodeUrl && p.codeHash === codeHash),
    );
    if (after.length !== before.length) {
      state.meta.pendingRelinks = after;
      touch("meta", "wallet");
    }
  }

  /**
   * Shows what a re-link code is for before anything is signed: the organization,
   * the subject, the current link generation and the key being replaced.
   * Falls back to a persisted unexpired recovery attempt for `(nodeUrl, code)` when Core already
   * committed and consumed the code before the device received its reply.
   */
  async redeemRelinkCode(nodeUrl: string, code: string): Promise<RelinkTicket> {
    this.assertOpen();
    const normalized = normalizeCode(code);
    try {
      return await this.client(nodeUrl).public.redeemRelink({ payload: { code: normalized } });
    } catch (e) {
      const saved = this.findSavedPendingRelink(nodeUrl, normalized);
      if (!saved) throw e;
      return {
        organization: {
          id: saved.organizationId,
          name: saved.organizationName,
          publicKey: saved.organizationPublicKey,
        },
        nodeId: saved.nodeId,
        subject: saved.subject,
        linkGeneration: saved.linkGeneration,
        oldKeyId: saved.oldKeyId,
        expiresAt: saved.expiresAt,
      };
    }
  }

  /**
   * Transfers authority at an organization to a fresh key K'_O after device loss:
   * redeems the clinician's re-link code, signs a `patient-key-rotation` with K'_O (and, as evidence
   * only, with the old key if a backup restored it), and adopts the new link and device token.
   */
  async relink(nodeUrl: string, code: string): Promise<Connection> {
    this.assertOpen();
    assertSafeNodeUrl(nodeUrl);
    const normalized = normalizeCode(code);
    const attemptKey = `${nodeUrl}\u0000${normalized}`;
    const inflight = this.inflightRelinks.get(attemptKey);
    if (inflight) return inflight;
    const promise = this.relinkOnce(nodeUrl, normalized).finally(() => this.inflightRelinks.delete(attemptKey));
    this.inflightRelinks.set(attemptKey, promise);
    return promise;
  }

  /**
   * Decides whether a re-link may trust `orgKey`, the key a clinic this wallet already knows presents.
   * Returns null when the stored chain already trusts it, or the chain to adopt with the new link.
   */
  private async orgTrustForRelink(
    existing: Connection,
    nodeUrl: string,
    orgKey: PublicKey,
    code: string,
  ): Promise<RelinkOrgTrust | null> {
    const sameNode = nodeUrl === existing.nodeUrl;
    if (sameNode && this.trustedKeys(existing.organizationId).includes(orgKey)) return null;
    const directory = await this.client(nodeUrl).public.organizationKeys({
      params: { organizationId: existing.organizationId },
    });
    const replacement = this.replacementOrgTrust(existing, directory, orgKey, code);
    if (replacement) return replacement;
    if (!sameNode) return { chain: this.buildCandidateOrgChain(existing, directory, orgKey), revoked: [] };
    throw new Error(
      this.clinicKeyRevoked(existing.organizationId)
        ? `This code does not match the key ${existing.organizationName} presents. Ask the clinic for a new re-link code`
        : `${existing.organizationName}'s current key does not chain to the key this wallet pinned`,
    );
  }

  /**
   * The chain that replaces a pin broken by a revocation, or null if the pin must stay. It needs both:
   * - the pinned key, or a later key in its chain, is revoked, so no rotation can introduce a new key;
   * - the re-link code, received in person, names the new key: a server at the clinic's address cannot
   *   substitute its own.
   * The revocation flags are unsigned, but on their own they never make a key trusted.
   */
  private replacementOrgTrust(
    existing: Connection,
    directory: OrganizationKeys,
    orgKey: PublicKey,
    code: string,
  ): RelinkOrgTrust | null {
    const { organizationId } = existing;
    const revoked = new Set<string>([
      ...(existing.revokedOrgKeys ?? []),
      ...directory.keys.filter((k) => k.status === "revoked").map((k) => k.keyId),
    ]);
    const followed = followOrgKeyChain(
      this.crypto,
      organizationId,
      existing.organizationKey,
      directory.rotations,
      revoked,
    );
    const newKeyId = this.crypto.keyIdOf(orgKey);
    if (followed.at(-1)?.status !== "revoked") return null;
    if (revoked.has(newKeyId) || followed.some((k) => k.keyId === newKeyId)) return null;
    if (!relinkCodeNamesKey(this.crypto, code, organizationId, orgKey)) return null;
    const fresh = this.freshOrgChain(directory, organizationId, orgKey, revoked);
    // Keys followed before the revoked one still verify what they signed.
    const kept = followed
      .filter((k) => k.status !== "revoked" && !fresh.some((f) => f.keyId === k.keyId))
      .map((k) => ({ ...k, status: "retired" as const }));
    return {
      chain: [...kept, ...fresh],
      revoked: followed.filter((k) => k.status === "revoked").map((k) => k.keyId),
      newPin: orgKey,
    };
  }

  private buildCandidateOrgChain(
    existing: Connection,
    directory: OrganizationKeys,
    expectedOrgKey: PublicKey,
  ): ChainedOrgKey[] {
    // Only trust revocations already persisted from the previously pinned origin; never accept
    // unauthenticated `status: "revoked"` flags from an untrusted candidate directory.
    const priorRevoked = new Set<string>(existing.revokedOrgKeys ?? []);
    const forward = followOrgKeyChain(
      this.crypto,
      existing.organizationId,
      existing.organizationKey,
      directory.rotations,
      priorRevoked,
    );
    const chain = this.prependVerifiedPredecessors(
      directory,
      existing.organizationId,
      existing.organizationKey,
      forward,
      priorRevoked,
    );
    if (!trustedOrgKeys(chain).includes(expectedOrgKey)) {
      throw new Error(`${existing.organizationName}'s current key does not chain to the key this wallet pinned`);
    }
    return chain;
  }

  private async relinkOnce(nodeUrl: string, normalized: string): Promise<Connection> {
    const codeHash = base64urlEncode(this.crypto.hash(utf8Encode(normalized)));
    // While this attempt runs, its proof is protected from pruning by any concurrent proof update.
    const proofKey = `${nodeUrl}\u0000${codeHash}`;
    this.inflightProofs.add(proofKey);
    try {
      return await this.relinkAttempt(nodeUrl, normalized, codeHash);
    } finally {
      this.inflightProofs.delete(proofKey);
    }
  }

  private async relinkAttempt(nodeUrl: string, normalized: string, codeHash: string): Promise<Connection> {
    const vault = this.services.vault;
    const keys = await run(vault.keys);

    const matchingSaved = this.findSavedPendingRelink(nodeUrl, normalized);

    let ticket: RelinkTicket;
    let rotation: Signed<PatientKeyRotation>;
    let freshKeyId: PendingRelinkRecord["freshKeyId"];
    let freshPublicKey: PendingRelinkRecord["freshPublicKey"];
    let savedProof: PendingRelinkRecord;
    // The key chain to adopt with the link: for a replacement nodeUrl, or a key that replaces a revoked one.
    let orgTrust: RelinkOrgTrust | null = null;

    try {
      // Call the server's redeem endpoint directly here so a committed-code 404 falls into our
      // saved-proof recovery branch rather than re-signing a fresh rotation.
      ticket = await this.client(nodeUrl).public.redeemRelink({ payload: { code: normalized } });
      const org = ticket.organization;
      const existing = this.state.connections[org.id];
      if (existing && existing.subject !== ticket.subject) {
        throw new Error(`This code is for another patient record at ${org.name}`);
      }
      // A known organization must still be the one this wallet pinned, through its key chain or, after a
      // revocation, through the key the code names. For an unknown one the code is the only evidence.
      if (existing) {
        if (nodeUrl === existing.nodeUrl) await this.refreshOrgKeys(existing, true);
        orgTrust = await this.orgTrustForRelink(existing, nodeUrl, org.publicKey, normalized);
      } else if (!relinkCodeNamesKey(this.crypto, normalized, org.id, org.publicKey)) {
        throw new Error(`This code does not match the key ${org.name} presents. Ask the clinic for a new re-link code`);
      }
      // Skip any pending key that matches ticket.oldKeyId: Core already installed it on an earlier
      // attempt whose response was lost, so a new re-link code needs a fresh key.
      const pending = keys.find(
        (k) => k.organizationId === org.id && k.status === "pending" && k.keyId !== ticket.oldKeyId,
      );
      const fresh = pending ?? (await run(vault.generate(org.id, "pending")));
      freshKeyId = fresh.keyId;
      freshPublicKey = fresh.publicKey;
      const body: PatientKeyRotation = {
        type: "patient-key-rotation",
        organizationId: org.id,
        subject: ticket.subject,
        linkGeneration: ticket.linkGeneration,
        oldKeyId: ticket.oldKeyId,
        newPublicKey: freshPublicKey,
        issuedAt: this.now(),
      };
      const signatures = [await run(vault.sign(org.id, freshKeyId, body))];
      // Historical evidence only: never required, never a substitute for proofing.
      if (keys.some((k) => k.organizationId === org.id && k.keyId === ticket.oldKeyId)) {
        signatures.push(await run(vault.sign(org.id, ticket.oldKeyId, body)));
      }
      rotation = { body, signatures };
      savedProof = {
        nodeUrl,
        codeHash,
        organizationId: org.id,
        organizationName: org.name,
        organizationPublicKey: org.publicKey,
        nodeId: ticket.nodeId,
        subject: ticket.subject,
        linkGeneration: ticket.linkGeneration,
        oldKeyId: ticket.oldKeyId,
        expiresAt: ticket.expiresAt,
        freshKeyId,
        freshPublicKey,
        rotation,
      };
      // Persist the bounded recovery proof per `(nodeUrl, codeHash)` in encrypted storage before
      // POST /relinks so retries survive lock/reopen and never clobber another clinic's proof.
      this.upsertPendingRelink(savedProof);
      await this.flush();
    } catch (e) {
      // If redeem failed because a previous POST /relinks committed on the server before the
      // response arrived (or before local adoption finished), retry with the persisted rotation.
      if (!matchingSaved) throw e;
      savedProof = matchingSaved;
      ticket = {
        organization: {
          id: matchingSaved.organizationId,
          name: matchingSaved.organizationName,
          publicKey: matchingSaved.organizationPublicKey,
        },
        nodeId: matchingSaved.nodeId,
        subject: matchingSaved.subject,
        linkGeneration: matchingSaved.linkGeneration,
        oldKeyId: matchingSaved.oldKeyId,
        expiresAt: matchingSaved.expiresAt,
      };
      freshKeyId = matchingSaved.freshKeyId;
      freshPublicKey = matchingSaved.freshPublicKey;
      rotation = matchingSaved.rotation;
      // Commit the exact proof about to be submitted: one left dirty by an earlier failed commit (or
      // replaced in memory by a failed attempt) must be durable before POST /relinks, or a dropped
      // response would lose the proof for a consumed code. If this commit fails, nothing is sent.
      this.upsertPendingRelink(savedProof);
      await this.flush();
    }

    const org = ticket.organization;
    const existing = this.state.connections[org.id];
    // On a saved-proof retry, rebuild the staged key chain so the returned link statement (signed by a
    // rotated or replaced org key) can verify.
    if (existing && !orgTrust) {
      orgTrust = await this.orgTrustForRelink(existing, nodeUrl, org.publicKey, normalized);
    }
    // The proof committed above must still be the one in storage: never send a rotation whose
    // recovery proof is not durable.
    const durable = (this.state.meta.pendingRelinks ?? []).some(
      (p) => p.nodeUrl === nodeUrl && p.codeHash === codeHash && p.freshKeyId === freshKeyId,
    );
    if (!durable || [...this.dirty.values()].some((d) => d.table === "meta")) await this.flush();
    if (!(this.state.meta.pendingRelinks ?? []).some((p) => p.nodeUrl === nodeUrl && p.codeHash === codeHash)) {
      throw new Error("The re-link recovery proof could not be saved; nothing was sent");
    }
    const res = await this.client(nodeUrl).public.relink({
      payload: { code: normalized, rotation },
    });
    if (res.organization.id !== org.id || res.subject !== ticket.subject) {
      throw new Error("The organization answered for another link");
    }
    // The link statement does not carry a generation, so bind it through this device's own signed
    // rotation: Core installs exactly the next generation after the one the rotation names, and the
    // link statement binds the clinic to K'_O. A relay cannot inflate the generation stored here.
    if (res.linkGeneration !== rotation.body.linkGeneration + 1) {
      throw new Error("The organization answered with an unexpected link generation");
    }
    const verifyOrgKeys = existing
      ? orgTrust
        ? trustedOrgKeys(orgTrust.chain)
        : this.trustedKeys(org.id)
      : [org.publicKey];
    this.checkLinkResult(res, freshPublicKey, verifyOrgKeys);

    // Serialize same-clinic consent signing/queueing with `vault.activate` + `commitStaged` so:
    // - an already-in-flight `revoke()`/`decline()` finishes queueing first and is re-signed under K'_O;
    // - a concurrent consent action started after adoption waits and signs with K'_O (or fails cleanly
    //   if adoption fails after key activation).
    const committedConn = await this.withOrgMutationLock(
      org.id,
      async () => {
        let activated = false;
        try {
          // A delayed response for an older generation must never reactivate a retired key or overwrite
          // a newer adopted connection. Same-generation recovery with the matching key stays allowed.
          const current = this.state.connections[org.id];
          if (
            current &&
            (current.linkGeneration > res.linkGeneration ||
              (current.linkGeneration === res.linkGeneration && current.keyId !== freshKeyId))
          ) {
            throw new Error(`A newer re-link already replaced this one at ${org.name}`);
          }
          // The newest activation is recorded durably before each `vault.activate`, so it survives a
          // failed adoption commit and a reopen. Reject only responses superseded by a NEWER activation:
          // an older activation retiring this pending key does not make this transfer stale.
          const newestActivated = this.state.meta.activatedRelinks?.[org.id];
          if (
            newestActivated &&
            (newestActivated.linkGeneration > res.linkGeneration ||
              (newestActivated.linkGeneration === res.linkGeneration && newestActivated.keyId !== freshKeyId))
          ) {
            throw new Error(`A newer re-link already replaced this one at ${org.name}`);
          }
          const freshVaultKey = (await run(vault.keys)).find(
            (k) => k.organizationId === org.id && k.keyId === freshKeyId,
          );
          if (!freshVaultKey) throw new Error(`The key for this re-link at ${org.name} is missing`);
          // Already durably adopted (e.g. a duplicate response for the same rotation): never reapply
          // this response's older consent snapshot over state recorded since.
          if (
            current &&
            current.linkGeneration === res.linkGeneration &&
            current.keyId === freshKeyId &&
            !this.failedAdoptionOrgs.has(org.id)
          ) {
            this.removePendingRelinkIn(this.state, nodeUrl, codeHash, (t, k) => this.touch(t, k));
            await this.flush();
            return current;
          }
          this.state.meta.activatedRelinks = {
            ...this.state.meta.activatedRelinks,
            [org.id]: { linkGeneration: res.linkGeneration, keyId: freshKeyId },
          };
          this.touch("meta", "wallet");
          // Durable before activation; if this commit fails, the vault is left untouched.
          await this.flush();
          await run(vault.activate(org.id, freshKeyId));
          activated = true;

          // Complete ALL async preparation (org chain fetch, vault key listing, re-signing pending
          // revocations & declines) BEFORE staging adoption, so no intermediate flush can persist
          // a half-adopted connection.
          const freshChain = !existing ? await this.buildFreshOrgChain(nodeUrl, org.id, org.publicKey) : null;
          const currentVaultKeys = await run(vault.keys);

          const conn: Connection = {
            ...(existing ?? {
              organizationId: org.id,
              organizationKey: org.publicKey,
              discovery: { include: [], exclude: [] },
              lastSyncedAt: null,
            }),
            ...(orgTrust?.newPin ? { organizationKey: orgTrust.newPin } : {}),
            organizationName: org.name,
            nodeUrl,
            nodeId: res.nodeId,
            subject: res.subject,
            keyId: freshKeyId,
            publicKey: freshPublicKey,
            linkGeneration: res.linkGeneration,
            linkStatement: res.linkStatement,
            deviceToken: res.deviceToken,
            status: "active",
            // Published again under K'_O on the next sync.
            manifest: null,
            orgKeysEtag: undefined,
          };
          let resultConn = conn;

          // Pre-sign pending revocations and declines under the newly activated K'_O before staging state.
          const reconciledGrantIds = new Set(res.grants.map((rg) => rg.grant.body.id));
          const resignedRevocations = new Map<string, Signed<Revocation>>();
          for (const g of Object.values(this.state.grants)) {
            if (g.grant.body.grantee.organizationId !== conn.organizationId) continue;
            if (g.revocation && !g.revocationAppliedAt) {
              const rg = res.grants.find((x) => x.grant.body.id === g.grant.body.id);
              if (rg?.revocationAppliedAt) continue;
              resignedRevocations.set(
                g.grant.body.id,
                await this.signAs(conn, { ...g.revocation.body, patientRef: conn.subject, issuedAt: this.now() }),
              );
            }
          }
          const resignedDeclines = new Map<string, Signed<RequestDecline>>();
          for (const r of Object.values(this.state.requests)) {
            if (r.request.body.organizationId !== conn.organizationId || !r.decline || r.declineAppliedAt) continue;
            const rr = res.requests.find((x) => x.request.body.id === r.request.body.id);
            if (rr && rr.status !== "pending") continue;
            resignedDeclines.set(
              r.request.body.id,
              await this.signAs(conn, { ...r.decline.body, patientRef: conn.subject, issuedAt: this.now() }),
            );
          }

          await this.commitStaged((draft, stageTouch) => {
            const beforeDiscovery = this.state.connections[org.id]?.discovery;
            const beforeDiscoveryJson = beforeDiscovery ? JSON.stringify(beforeDiscovery) : null;
            const draftInitialGrantIds = new Set(Object.keys(draft.grants));
            const stagedRevoked = new Set<KeyId>([
              ...(conn.revokedOrgKeys ?? []),
              ...(draft.connections[org.id]?.revokedOrgKeys ?? []),
              ...(orgTrust?.revoked ?? []),
            ]);
            const stagedConn: Connection = {
              ...conn,
              discovery: draft.connections[org.id]?.discovery ?? conn.discovery,
              ...(stagedRevoked.size > 0 ? { revokedOrgKeys: [...stagedRevoked] } : {}),
            };
            if (existing && orgTrust) {
              const candidateChain = orgTrust.chain.map((k) =>
                stagedRevoked.has(k.keyId) ? { ...k, status: "revoked" as const } : k,
              );
              this.setOrgChainIn(draft, org.id, candidateChain, stageTouch);
            }
            draft.connections[org.id] = stagedConn;
            stageTouch("connections", org.id);
            if (!existing && freshChain) {
              this.setOrgChainIn(draft, org.id, freshChain, stageTouch);
              draft.cursors[org.id] = { cursor: 0, lastNewsSeq: null };
              stageTouch("cursors", org.id);
            }
            this.reconcileRelinkConsent(draft, stagedConn, res, currentVaultKeys, stageTouch);
            this.applyAdoptNewKey(
              draft,
              stagedConn,
              resignedRevocations,
              resignedDeclines,
              reconciledGrantIds,
              stageTouch,
            );
            this.removePendingRelinkIn(draft, nodeUrl, codeHash, stageTouch);

            return () => {
              const liveConn = this.state.connections[org.id];
              const liveDiscovery = liveConn?.discovery;
              const discoveryChangedConcurrently =
                liveDiscovery !== undefined && JSON.stringify(liveDiscovery) !== beforeDiscoveryJson;
              // Preserve accepted revocations recorded on the live connection while commit was pending,
              // without ever adding unsigned revocation flags from a candidate directory.
              const mergedAcceptedRevoked = new Set<KeyId>([
                ...(stagedConn.revokedOrgKeys ?? []),
                ...(liveConn?.revokedOrgKeys ?? []),
              ]);
              resultConn = {
                ...stagedConn,
                ...(discoveryChangedConcurrently ? { discovery: structuredClone(liveDiscovery) } : {}),
                ...(mergedAcceptedRevoked.size > 0 ? { revokedOrgKeys: [...mergedAcceptedRevoked] } : {}),
              };
              this.state.connections[org.id] = resultConn;
              const baseChain =
                existing && orgTrust
                  ? (draft.orgKeys[org.id] ?? orgTrust.chain)
                  : !existing && freshChain
                    ? (draft.orgKeys[org.id] ?? freshChain)
                    : null;
              if (baseChain) {
                this.state.orgKeys[org.id] = baseChain.map((k) =>
                  mergedAcceptedRevoked.has(k.keyId) ? { ...k, status: "revoked" as const } : k,
                );
                if (existing && orgTrust) this.orgKeysCheckedAt.set(org.id, Date.parse(this.now()));
                if (!existing && freshChain) {
                  this.state.cursors[org.id] = draft.cursors[org.id] ?? { cursor: 0, lastNewsSeq: null };
                }
              }
              // Delete ONLY grants that existed in `draft` and were explicitly removed by adoption,
              // preserving any new grants added outside this organization's adoption batch.
              for (const id of draftInitialGrantIds) {
                if (!(id in draft.grants)) {
                  delete this.state.grants[id];
                }
              }
              for (const [id, g] of Object.entries(draft.grants)) {
                if (g.grant.body.grantee.organizationId !== org.id) continue;
                this.state.grants[id] = g;
              }
              for (const [id, r] of Object.entries(draft.requests)) {
                if (r.request.body.organizationId !== org.id) continue;
                this.state.requests[id] = r;
              }
              for (const [key, b] of Object.entries(this.state.bindings)) {
                if (b.body.source.organizationId === org.id || b.body.target.organizationId === org.id) {
                  delete this.state.bindings[key];
                }
              }
              // Remove ONLY this attempt's proof from `this.state.meta.pendingRelinks` without clobbering
              // concurrent `meta` mutations (such as another clinic's newly staged recovery proof).
              const currentPending = this.state.meta.pendingRelinks ?? [];
              const nowMs = Date.parse(this.now());
              this.state.meta.pendingRelinks = currentPending.filter(
                (r) => this.keepPendingRelink(r, nowMs) && !(r.nodeUrl === nodeUrl && r.codeHash === codeHash),
              );
            };
          });
          this.failedAdoptionOrgs.delete(org.id);
          return resultConn;
        } catch (e) {
          if (activated) this.failedAdoptionOrgs.add(org.id);
          throw e;
        }
      },
      { allowAfterFailedAdoption: true },
    );
    this.retryRefused();
    try {
      await this.sync();
    } catch {
      // Re-linked: whatever failed is retried on the next sync.
    }
    return committedConn;
  }

  /**
   * Walks backwards from `anchorPublicKey` through dual-signed `org-key-rotation` statements in
   * `directory` to prepend verified, non-revoked retired clinic predecessors before `forwardChain`.
   * Preserves verification of historical records/link statements across directory refreshes while
   * keeping revoked clinic keys strictly excluded.
   */
  private prependVerifiedPredecessors(
    directory: OrganizationKeys,
    organizationId: OrganizationId,
    anchorPublicKey: PublicKey,
    forwardChain: ChainedOrgKey[],
    revoked: ReadonlySet<string>,
  ): ChainedOrgKey[] {
    const anchorKeyId = this.crypto.keyIdOf(anchorPublicKey);
    if (revoked.has(anchorKeyId) || forwardChain.length === 0) return forwardChain;
    const keyById = new Map(directory.keys.map((k) => [k.keyId, k]));
    const seen = new Set<string>(forwardChain.map((k) => k.keyId));
    const predecessorsReversed: ChainedOrgKey[] = [];
    let currentKeyId = anchorKeyId;
    let currentPublicKey = anchorPublicKey;
    let firstRotation: Signed<OrgKeyRotation> | null = null;

    while (true) {
      const incoming = directory.rotations.filter(
        (r) =>
          r.body.organizationId === organizationId &&
          r.body.newKeyId === currentKeyId &&
          r.body.newPublicKey === currentPublicKey &&
          isSignedBy(this.crypto, r, currentPublicKey),
      );
      let matchedPrev: { keyId: KeyId; publicKey: PublicKey; rotation: Signed<OrgKeyRotation> } | null = null;
      for (const rot of incoming) {
        for (const sig of rot.signatures) {
          if (sig.keyId === currentKeyId || seen.has(sig.keyId)) continue;
          const prevInfo = keyById.get(sig.keyId);
          if (prevInfo?.status !== "retired" || revoked.has(prevInfo.keyId)) continue;
          if (verifyOrgKeyRotation(this.crypto, rot, prevInfo.publicKey)) {
            if (matchedPrev && matchedPrev.keyId !== prevInfo.keyId) return forwardChain;
            matchedPrev = { keyId: prevInfo.keyId, publicKey: prevInfo.publicKey, rotation: rot };
          }
        }
      }
      if (!matchedPrev) break;
      if (predecessorsReversed.length === 0) {
        firstRotation = matchedPrev.rotation;
      } else {
        const last = predecessorsReversed.at(-1) as ChainedOrgKey;
        predecessorsReversed[predecessorsReversed.length - 1] = { ...last, rotation: matchedPrev.rotation };
      }
      seen.add(matchedPrev.keyId);
      predecessorsReversed.push({
        keyId: matchedPrev.keyId,
        publicKey: matchedPrev.publicKey,
        status: "retired",
        rotation: null,
      });
      currentKeyId = matchedPrev.keyId;
      currentPublicKey = matchedPrev.publicKey;
    }

    if (predecessorsReversed.length === 0) return forwardChain;
    const [anchorEntry, ...restForward] = forwardChain as [ChainedOrgKey, ...ChainedOrgKey[]];
    return [...predecessorsReversed.reverse(), { ...anchorEntry, rotation: firstRotation }, ...restForward];
  }

  /**
   * Builds an authenticated organization key chain backwards from a freshly pinned active key `O_n`
   * using dual-signed `org-key-rotation` statements (`O_{i-1} -> O_i`). Stops immediately before
   * any revoked key so revoked clinic keys are never trusted.
   */
  private async buildFreshOrgChain(
    nodeUrl: string,
    organizationId: OrganizationId,
    activePublicKey: PublicKey,
  ): Promise<ChainedOrgKey[]> {
    // Propagate key-directory fetch failures so `relinkOnce` leaves the persisted recovery proof
    // intact instead of skipping historical grants and clearing the proof before reconciliation.
    const directory = await this.client(nodeUrl).public.organizationKeys({ params: { organizationId } });
    const revoked = new Set<string>(directory.keys.filter((k) => k.status === "revoked").map((k) => k.keyId));
    return this.freshOrgChain(directory, organizationId, activePublicKey, revoked);
  }

  private freshOrgChain(
    directory: OrganizationKeys,
    organizationId: OrganizationId,
    activePublicKey: PublicKey,
    revoked: ReadonlySet<string>,
  ): ChainedOrgKey[] {
    const base: ChainedOrgKey[] = [
      { keyId: this.crypto.keyIdOf(activePublicKey), publicKey: activePublicKey, status: "active", rotation: null },
    ];
    return this.prependVerifiedPredecessors(directory, organizationId, activePublicKey, base, revoked);
  }

  /**
   * Reconciles grants and access requests returned atomically by `POST /relinks` so a new device
   * without a backup (or with a stale backup) sees every accepted grant and can revoke or replace
   * it under `K'_O`. Every grant and revocation is signature-checked against verified
   * patient keys (local vault history and organization-signed historical link statements) before
   * being stored or treated as verified.
   */
  private reconcileRelinkConsent(
    target: WalletState,
    conn: Connection,
    res: RelinkResult,
    vaultKeys: readonly VaultKeyInfo[],
    touch: (table: WalletTable, key: string) => void,
  ): void {
    const trustedOrg = this.trustedKeysIn(target, conn.organizationId);
    const verifiedPatientKeys = new Set<PublicKey>([conn.publicKey]);
    for (const k of vaultKeys) {
      if (k.organizationId === conn.organizationId) verifiedPatientKeys.add(k.publicKey);
    }
    for (const ls of res.patientKeyHistory ?? []) {
      const ok = trustedOrg.some((orgKey) =>
        verifyLinkStatement(this.crypto, ls, orgKey, {
          organizationId: conn.organizationId,
          subject: conn.subject,
        }),
      );
      if (ok) verifiedPatientKeys.add(ls.body.patientKey);
    }
    const signedByPatient = (signed: Signed<Typed>): boolean =>
      [...verifiedPatientKeys].some((pk) => isSignedBy(this.crypto, signed, pk));

    const grantByRequest = new Map<string, string>();
    for (const rg of res.grants) {
      const g = rg.grant;
      if (g.body.grantee.organizationId !== conn.organizationId || g.body.patientRef !== conn.subject) continue;
      if (!signedByPatient(g)) continue;
      const verifiedRevocation = rg.revocation && signedByPatient(rg.revocation) ? rg.revocation : null;
      if (g.body.sourceRequestId) grantByRequest.set(g.body.sourceRequestId, g.body.id);
      const local = target.grants[g.body.id];
      target.grants[g.body.id] = {
        grant: g,
        appliedAt: rg.appliedAt,
        revocation: verifiedRevocation ?? local?.revocation ?? null,
        revocationAppliedAt: verifiedRevocation
          ? (rg.revocationAppliedAt ?? local?.revocationAppliedAt ?? null)
          : (local?.revocationAppliedAt ?? null),
        replacedBy: rg.replacedBy ?? local?.replacedBy ?? null,
        delivered: local?.delivered ?? [],
      };
      touchGrantIn(touch, g.body.id);
    }
    for (const rr of res.requests) {
      const r = rr.request;
      if (r.body.organizationId !== conn.organizationId || r.body.patientRef !== conn.subject) continue;
      if (!trustedOrg.some((k) => isSignedBy(this.crypto, r, k))) continue;
      const local = target.requests[r.body.id];
      const mappedState = rr.status === "granted" ? "approved" : rr.status;
      // Preserve an unacknowledged local decline while the node still reports the request pending
      // so `applyAdoptNewKey` re-signs and submits it under K'_O.
      const keepQueuedDecline = mappedState === "pending" && Boolean(local?.decline && !local.declineAppliedAt);
      target.requests[r.body.id] = {
        request: r,
        state: keepQueuedDecline ? "declined" : mappedState,
        decidedAt: keepQueuedDecline ? (local?.decidedAt ?? null) : (rr.decidedAt ?? local?.decidedAt ?? null),
        // Never keep a stale local grantId when the clinic already declined the request, so
        // applyAdoptNewKey's undoGrant cleanup cannot reopen a declined request.
        grantId: mappedState === "declined" ? null : (grantByRequest.get(r.body.id) ?? local?.grantId ?? null),
        decline: keepQueuedDecline || mappedState === "declined" ? (local?.decline ?? null) : null,
        declineAppliedAt: keepQueuedDecline
          ? null
          : mappedState === "declined"
            ? (rr.decidedAt ?? local?.declineAppliedAt ?? null)
            : null,
      };
      touch("requests", r.body.id);
    }
  }

  /**
   * Synchronously applies key-adoption mutations onto `target` after all re-signing awaits have
   * completed, so connection, reconciled consent, undone grants, re-signed revocations/declines,
   * and proof removal commit together in one single atomic transaction.
   */
  private applyAdoptNewKey(
    target: WalletState,
    conn: Connection,
    resignedRevocations: ReadonlyMap<string, Signed<Revocation>>,
    resignedDeclines: ReadonlyMap<string, Signed<RequestDecline>>,
    reconciledGrantIds: ReadonlySet<string>,
    touch: (table: WalletTable, key: string) => void,
  ): void {
    for (const g of Object.values(target.grants)) {
      if (g.grant.body.grantee.organizationId !== conn.organizationId) continue;
      if (!g.appliedAt && !g.revocation && !reconciledGrantIds.has(g.grant.body.id)) {
        this.undoGrantIn(target, g, touch);
        continue;
      }
      if (g.revocation && !g.revocationAppliedAt) {
        const resigned = resignedRevocations.get(g.grant.body.id);
        if (resigned) {
          g.revocation = resigned;
          touchGrantIn(touch, g.grant.body.id);
        }
      }
    }
    for (const r of Object.values(target.requests)) {
      if (r.request.body.organizationId !== conn.organizationId || !r.decline || r.declineAppliedAt) continue;
      const resigned = resignedDeclines.get(r.request.body.id);
      if (resigned) {
        r.decline = resigned;
        touch("requests", r.request.body.id);
      }
    }
    for (const key of Object.keys(target.bindings)) {
      const b = target.bindings[key];
      if (
        b &&
        (b.body.source.organizationId === conn.organizationId || b.body.target.organizationId === conn.organizationId)
      ) {
        delete target.bindings[key];
        touch("bindings", key);
      }
    }
  }

  /**
   * Serializes same-organization signing/queueing mutations with re-link adoption (`vault.activate`
   * + `commitStaged`). Distinct organizations run concurrently; lock ordering is acyclic
   * (`requestLocks` -> `orgMutationLocks` -> `this.saving`).
   */
  private async withOrgMutationLock<T>(
    organizationId: string,
    fn: () => Promise<T>,
    options: { readonly allowAfterFailedAdoption?: boolean } = {},
  ): Promise<T> {
    const prev = this.orgMutationLocks.get(organizationId) ?? Promise.resolve();
    let release!: () => void;
    const slot = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => slot);
    this.orgMutationLocks.set(organizationId, tail);
    await prev;
    try {
      this.assertOpen();
      if (!options.allowAfterFailedAdoption && this.failedAdoptionOrgs.has(organizationId)) {
        throw new Error("Re-link recovery did not finish; retry re-link recovery before signing new consent actions");
      }
      return await fn();
    } finally {
      release();
      if (this.orgMutationLocks.get(organizationId) === tail) {
        this.orgMutationLocks.delete(organizationId);
      }
    }
  }

  /**
   * Remote kill: revokes the device credentials at an organization, signed with the
   * link's current key as restored from a backup. Used before any new device is set up.
   */
  async revokeLostDevice(organizationId: string, targetGeneration: number): Promise<{ revokedAt: string }> {
    this.assertOpen();
    // Bound to the generation the patient saw when choosing to kill: if a re-link adoption has
    // replaced it since (even before the screen re-rendered), the replacement device is never revoked.
    const { nodeUrl, revocation } = await this.withOrgMutationLock(
      organizationId,
      async () => {
        const conn = this.connection(organizationId);
        if (conn.linkGeneration !== targetGeneration) {
          throw new Error("The lost device has already been replaced by a newer link generation");
        }
        const body: DeviceRevocation = {
          type: "device-revocation",
          organizationId: conn.organizationId,
          subject: conn.subject,
          linkGeneration: conn.linkGeneration,
          issuedAt: this.now(),
        };
        const signed = await this.signAs(conn, body, { allowRetired: true });
        return { nodeUrl: conn.nodeUrl, revocation: signed };
      },
      { allowAfterFailedAdoption: true },
    );
    const res = await this.client(nodeUrl).public.revokeDevice({ payload: { revocation } });
    return { revokedAt: res.revokedAt };
  }

  private checkLinkResult(res: LinkResult, patientKey: PublicKey, orgKeys: readonly PublicKey[]): void {
    const ok =
      orgKeys.some((k) =>
        verifyLinkStatement(this.crypto, res.linkStatement, k, {
          organizationId: res.organization.id,
          subject: res.subject,
        }),
      ) && res.linkStatement.body.patientKey === patientKey;
    if (!ok) throw new Error("The organization's link statement does not verify");
  }

  private trustedKeysIn(state: WalletState, organizationId: string): PublicKey[] {
    const revoked = new Set<string>(state.connections[organizationId]?.revokedOrgKeys ?? []);
    const chain = state.orgKeys[organizationId];
    if (chain?.length) {
      // Stop at the first revoked key so downstream keys are never trusted through a broken chain.
      const trusted: PublicKey[] = [];
      for (const k of chain) {
        if (k.status === "revoked" || revoked.has(k.keyId)) break;
        trusted.push(k.publicKey);
      }
      return trusted;
    }
    const pinned = state.connections[organizationId]?.organizationKey;
    return pinned && !revoked.has(this.crypto.keyIdOf(pinned)) ? [pinned] : [];
  }

  private trustedKeys(organizationId: string): PublicKey[] {
    return this.trustedKeysIn(this.state, organizationId);
  }

  private signedByOrg(organizationId: string, signed: Signed<Typed>): boolean {
    return this.trustedKeys(organizationId).some((k) => isSignedBy(this.crypto, signed, k));
  }

  private setOrgChainIn(
    state: WalletState,
    organizationId: string,
    chain: ChainedOrgKey[],
    touch: (table: WalletTable, key: string) => void,
  ): void {
    const before = state.orgKeys[organizationId] ?? [];
    const same =
      before.length === chain.length &&
      before.every((k, i) => k.keyId === chain[i]?.keyId && k.status === chain[i]?.status);
    if (same) return;
    for (const k of before) touch("orgKeys", compositeKey(organizationId, k.keyId));
    state.orgKeys[organizationId] = chain;
    for (const k of chain) touch("orgKeys", compositeKey(organizationId, k.keyId));
  }

  private setOrgChain(organizationId: string, chain: ChainedOrgKey[]): void {
    this.setOrgChainIn(this.state, organizationId, chain, (t, k) => this.touch(t, k));
  }

  private async fetchOrganizationKeysConditional(
    nodeUrl: string,
    organizationId: string,
    ifNoneMatch?: string,
  ): Promise<{ notModified: true } | { notModified: false; directory: OrganizationKeys; etag: string | undefined }> {
    assertSafeNodeUrl(nodeUrl);
    const url = `${nodeUrl.replace(/\/$/, "")}/v1/organizations/${encodeURIComponent(organizationId)}/keys`;
    const headers: Record<string, string> = {};
    if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;
    const res = await this.fetchWithTimeout(url, { method: "GET", headers });
    if (res.status === 304) return { notModified: true };
    const buf = new Uint8Array(await res.arrayBuffer());
    if (res.status !== 200) {
      let msg = `HTTP ${res.status}`;
      let code = res.status >= 400 && res.status < 500 ? "request_failed" : "invalid_response";
      try {
        const err = parseJson(buf) as { code?: string; message?: string };
        if (typeof err?.code === "string") code = err.code;
        if (typeof err?.message === "string") msg = err.message;
      } catch {
        // Keep generic message
      }
      throw new ApiError(res.status, code, msg);
    }
    const parsed = parseJson(buf);
    const directory = decodeOrganizationKeys(parsed, { onExcessProperty: "error" });
    return { notModified: false, directory, etag: res.headers.get("etag") ?? undefined };
  }

  /** Re-reads the organization's key directory and follows its rotations from the pinned key. */
  private async refreshOrgKeys(conn: Connection, force = false): Promise<void> {
    const last = this.orgKeysCheckedAt.get(conn.organizationId) ?? 0;
    if (!force && Date.parse(this.now()) - last < ORG_KEYS_REFRESH_MS) return;
    const ifNoneMatch = force ? undefined : conn.orgKeysEtag;
    const fetched = await this.fetchOrganizationKeysConditional(conn.nodeUrl, conn.organizationId, ifNoneMatch);
    this.orgKeysCheckedAt.set(conn.organizationId, Date.parse(this.now()));
    if (fetched.notModified) return;
    const { directory } = fetched;
    if (fetched.etag && fetched.etag !== conn.orgKeysEtag) {
      conn.orgKeysEtag = fetched.etag;
      this.touch("connections", conn.organizationId);
    }
    // Revocations are monotonic and persisted independently of the current chain on `conn.revokedOrgKeys`,
    // so neither an omitted rotation nor a stale/replayed directory response can restore trust in a revoked key.
    const priorRevoked = [
      ...(conn.revokedOrgKeys ?? []),
      ...(this.state.orgKeys[conn.organizationId] ?? []).filter((k) => k.status === "revoked").map((k) => k.keyId),
    ];
    const newlyRevoked = directory.keys.filter((k) => k.status === "revoked").map((k) => k.keyId);
    const revoked = new Set<string>([...priorRevoked, ...newlyRevoked]);
    const persisted = new Set<string>(conn.revokedOrgKeys ?? []);
    let added = false;
    for (const id of revoked) {
      if (!persisted.has(id)) {
        persisted.add(id);
        added = true;
      }
    }
    if (added) {
      conn.revokedOrgKeys = [...persisted] as NonNullable<Connection["revokedOrgKeys"]>;
      this.touch("connections", conn.organizationId);
      // Persist newly observed revocations immediately, before chain follow or checkpoint validation
      // can fail and exit `pull()`, so revocations survive close/reopen even on rejected syncs.
      await this.flush();
    }
    const forward = followOrgKeyChain(
      this.crypto,
      conn.organizationId,
      conn.organizationKey,
      directory.rotations,
      revoked,
    );
    let chain = this.prependVerifiedPredecessors(
      directory,
      conn.organizationId,
      conn.organizationKey,
      forward,
      revoked,
    );
    // Retain previously verified, non-revoked predecessors from our stored chain even if a
    // stale or incomplete directory response omits their rotation statement.
    const priorChain = this.state.orgKeys[conn.organizationId] ?? [];
    const earliest = chain[0];
    if (earliest && !revoked.has(earliest.keyId)) {
      const priorIdx = priorChain.findIndex((k) => k.keyId === earliest.keyId);
      if (priorIdx > 0) {
        const retained: ChainedOrgKey[] = [];
        for (let i = priorIdx - 1; i >= 0; i--) {
          const prev = priorChain[i];
          if (!prev || prev.status === "revoked" || revoked.has(prev.keyId)) break;
          retained.push(prev);
        }
        if (retained.length > 0) {
          const priorMatch = priorChain[priorIdx];
          chain = [
            ...retained.reverse(),
            { ...earliest, rotation: earliest.rotation ?? priorMatch?.rotation ?? null },
            ...chain.slice(1),
          ];
        }
      }
    }
    // A re-link replaced the pin while the directory was read: this chain follows the old one.
    const live = this.state.connections[conn.organizationId];
    if (live && live.organizationKey !== conn.organizationKey) return;
    this.setOrgChain(conn.organizationId, chain);
  }

  private checkpointError(conn: Connection): Error {
    return new Error(
      this.clinicKeyRevoked(conn.organizationId)
        ? `${conn.organizationName} changed its security key. Ask the clinic for a re-link code`
        : `Audit checkpoint from ${conn.organizationName} does not verify`,
    );
  }

  /**
   * Pulls every feed, then does the follow-up work the patient app owns:
   * retrying unacknowledged revocations, refreshing discovery manifests, and
   * delivering to active grants (a grant is a subscription for its lifetime).
   * A record the clinic refused in the last few minutes waits, unless `retryRefused` was called.
   */
  async sync(): Promise<void> {
    this.assertOpen();
    // Each step is attempted independently: one unreachable organization must
    // not hold back another's revocation or deliveries.
    const errors: string[] = [];
    const attempt = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof WalletLockedError || this.closed) throw new WalletLockedError();
        errors.push(e instanceof Error ? e.message : String(e));
      }
    };
    const active = (organizationId: string) => this.state.connections[organizationId]?.status === "active";
    // Revocations first: they stop sharing and don't depend on a fresh feed.
    await Promise.all(
      Object.values(this.state.grants)
        .filter((g) => g.revocation && !g.revocationAppliedAt && active(g.grant.body.grantee.organizationId))
        .map((g) => attempt(() => this.submitRevocation(g))),
    );
    // Per organization: the node's signed time at which its whole feed was read.
    // Independent clinics pull concurrently so multi-clinic sync latency stays bounded by max(RTT).
    const readAt = new Map<string, string>();
    const refreshed = new Set<Connection>();
    await Promise.all(
      this.connections()
        .filter((conn) => conn.status === "active")
        .map((conn) =>
          attempt(async () => {
            readAt.set(conn.organizationId, await this.pull(conn));
            refreshed.add(conn);
          }),
        ),
    );
    await Promise.all(
      Object.values(this.state.grants)
        .filter((g) => active(g.grant.body.grantee.organizationId))
        .map((g) =>
          attempt(async () => {
            if (this.grantStatus(g) === "pending") {
              await this.submitGrant(g);
              return;
            }
            // Never acknowledged in a feed the node read for us at or after the grant's expiry: the node
            // acks in the same transaction it applies a grant, refuses expired ones, and serializes both
            // with feed reads, so this grant never took effect and never can.
            const nodeTime = readAt.get(g.grant.body.grantee.organizationId);
            const live = this.state.grants[g.grant.body.id];
            const neverApplied =
              live !== undefined &&
              !live.appliedAt &&
              nodeTime !== undefined &&
              Date.parse(nodeTime) >= Date.parse(live.grant.body.expiresAt);
            // Revoked or not, it never existed at the node: forget it, re-open its request and
            // restore any grant it was meant to replace.
            if (neverApplied) await this.undoGrant(live);
          }),
        ),
    );
    // A grant acknowledged in this pull may have a revocation waiting on it; run post-pull
    // revocations, pending declines, and discovery manifest refreshes concurrently across clinics.
    await Promise.all([
      ...Object.values(this.state.grants)
        .filter(
          (g) => g.revocation && !g.revocationAppliedAt && g.appliedAt && active(g.grant.body.grantee.organizationId),
        )
        .map((g) => attempt(() => this.submitRevocation(g))),
      ...Object.values(this.state.requests)
        .filter((r) => r.decline && !r.declineAppliedAt && active(r.request.body.organizationId))
        .map((r) => attempt(() => this.submitDecline(r))),
      ...this.connections()
        .filter((conn) => conn.status === "active")
        .map((conn) => attempt(() => this.refreshManifest(conn.organizationId))),
    ]);
    // Serialize deliveries per recipient organization so overlapping active grants to the same
    // clinic do not upload the same version concurrently; keep distinct recipients parallel.
    const grantsByRecipient = new Map<string, ReturnType<PatientWallet["grants"]>>();
    for (const g of this.grants()) {
      const recipientId = g.grant.body.grantee.organizationId;
      if (g.status !== "active" || !active(recipientId)) continue;
      const list = grantsByRecipient.get(recipientId) ?? [];
      list.push(g);
      grantsByRecipient.set(recipientId, list);
    }
    // Recipient audit events survive a lost delivery response, a re-link and grant expiry.
    // Only relay a signed notice to a clinic that already knows its exact identifiers.
    const notices = this.connections().flatMap((source) => source.notices ?? []);
    await Promise.all(
      this.connections()
        .filter((target) => target.status === "active")
        .map(async (target) => {
          if (notices.length && refreshed.has(target)) {
            const disclosed = new Set<string>();
            const acknowledged = new Set<string>();
            for (const event of this.activityLog(target.organizationId)) {
              if (event.type === "records-delivered" && Array.isArray(event.details.receipts)) {
                for (const receipt of event.details.receipts) {
                  if (typeof receipt !== "string") continue;
                  const keys = target.expectedReceipts?.[receipt];
                  if (Array.isArray(keys)) for (const key of keys) disclosed.add(key);
                }
              }
              if (event.type === "record-status-received" && typeof event.details.statusKey === "string")
                acknowledged.add(event.details.statusKey);
            }
            for (const notice of notices) {
              const key = statusKey(notice.body);
              if (!disclosed.has(key) || acknowledged.has(key)) continue;
              await attempt(async () => {
                await this.asDevice(target, () => this.deviceClient(target).device.receiveStatus({ payload: notice }));
              });
            }
          }
          for (const g of grantsByRecipient.get(target.organizationId) ?? []) {
            await attempt(() => this.deliverFrom(g.grant.body.id, refreshed));
          }
        }),
    );
    if (errors.length) throw new Error([...new Set(errors)].join("; "));
  }

  /**
   * Reads the whole feed; returns the node's signed time for the final page. Pulls of one organization
   * run one at a time, so an older response can never re-insert a record a newer page retracted.
   */
  private pull(conn: Connection): Promise<string> {
    return this.inOrder(this.pullLocks, conn.organizationId, () => this.pullLocked(conn));
  }

  /** Each caller sees its own error. A failed request cannot stall the next one. */
  private inOrder<T>(locks: Map<string, Promise<unknown>>, org: string, work: () => Promise<T>): Promise<T> {
    const prev = locks.get(org) ?? Promise.resolve();
    const run = prev.then(work);
    const tail = run.catch(() => undefined);
    locks.set(org, tail);
    void tail.then(() => {
      if (locks.get(org) === tail) locks.delete(org);
    });
    return run;
  }

  /** True when the wallet has a signed grant for `organizationId` not yet acknowledged by the node. */
  private hasUnappliedGrant(organizationId: string): boolean {
    return Object.values(this.state.grants).some(
      (g) => g.grant.body.grantee.organizationId === organizationId && !g.appliedAt,
    );
  }

  /** The newest checkpoint held, and when this device received it (by its own clock). */
  private heldCheckpoint(organizationId: string) {
    const latest = this.latestCheckpoint.get(organizationId);
    if (latest) return latest;
    // A stored checkpoint came with news, which is when `lastSyncedAt` is written.
    const checkpoint = this.state.checkpoints[organizationId]?.at(-1);
    const receivedAt = this.state.connections[organizationId]?.lastSyncedAt;
    return checkpoint && receivedAt ? { checkpoint, receivedAt } : undefined;
  }

  /**
   * True when a feed poll must bring a new signed checkpoint, not a `304`: to prove an unacknowledged
   * grant expired, or because the one held is missing or too old. Its age is measured on this device's
   * clock alone, so a skewed clock neither disables the `304` nor stretches it; a clock set back refreshes.
   */
  private needsFreshCheckpoint(organizationId: string): boolean {
    if (this.hasUnappliedGrant(organizationId)) return true;
    const held = this.heldCheckpoint(organizationId);
    if (!held) return true;
    const age = Date.parse(this.now()) - Date.parse(held.receivedAt);
    return !(age >= 0 && age < CHECKPOINT_REFRESH_MS);
  }

  private feedCacheKey(conn: Connection, cursor: number): string {
    return conditionalCacheKey(conn.deviceToken, `${conn.nodeUrl.replace(/\/$/, "")}/v1/feed?after=${cursor}`);
  }

  /** Pre-seeds the conditional-GET cache for an idle feed poll from the last verified checkpoint. */
  private seedIdleFeedCache(conn: Connection, cursor: number, checkpoint: Signed<AuditCheckpoint>): void {
    if (!conn.deviceToken) return;
    const signedBy = checkpoint.signatures[0]?.keyId;
    if (!signedBy) return;
    const key = this.feedCacheKey(conn, cursor);
    const etag = `W/"${checkpoint.body.seq}:${checkpoint.body.head}:${signedBy}"`;
    if (this.conditionalCache.get(key)?.etag === etag) return;
    this.conditionalCache.set(key, {
      etag,
      body: utf8Encode(JSON.stringify({ entries: [], checkpoint })),
      contentType: "application/json",
    });
  }

  private async pullLocked(conn: Connection): Promise<string> {
    this.assertOpen();
    const client = this.deviceClient(conn);
    // Overlap periodic/cold org-key refresh with the first feed fetch, but await it BEFORE
    // verifying the checkpoint or applying any entry so newly revoked org keys always take effect first.
    let keysRefresh: Promise<void> | null = this.refreshOrgKeys(conn).catch(() => undefined);
    while (true) {
      if (this.state.connections[conn.organizationId] !== conn)
        throw new Error(`${conn.organizationName} changed during sync`);
      const stored = this.state.cursors[conn.organizationId];
      const cursor = stored ?? { cursor: 0, lastNewsSeq: null };
      const held = this.heldCheckpoint(conn.organizationId);
      if (held && !this.needsFreshCheckpoint(conn.organizationId)) {
        this.seedIdleFeedCache(conn, cursor.cursor, held.checkpoint);
      }
      const res = await this.asDevice(conn, () => client.device.feed({ query: { after: cursor.cursor } }));
      if (keysRefresh) {
        await keysRefresh;
        keysRefresh = null;
      }
      // A re-link may have replaced the connection or reset its cursor meanwhile: never apply this page
      // over it, nor move the cursor back.
      if (this.state.connections[conn.organizationId] !== conn)
        throw new Error(`${conn.organizationName} changed during sync`);
      if (this.state.cursors[conn.organizationId] !== stored) continue;
      const checkpointOk = () =>
        res.checkpoint.body.organizationId === conn.organizationId &&
        this.signedByOrg(conn.organizationId, res.checkpoint);
      // A checkpoint by a key this wallet has not seen yet: follow the rotation chain, then check again.
      if (!checkpointOk()) await this.refreshOrgKeys(conn, true);
      if (!checkpointOk()) throw this.checkpointError(conn);
      // A record or request by a key this wallet does not trust may only mean the first directory read
      // failed. Applying the page would move the cursor past it for good, so a failure here must throw.
      let signers = await this.entrySigners(conn, res.entries);
      if (!signers) {
        this.conditionalCache.delete(this.feedCacheKey(conn, cursor.cursor));
        await this.refreshOrgKeys(conn, true);
        if (!checkpointOk()) throw this.checkpointError(conn);
        signers = await this.entrySigners(conn, res.entries, true);
      }
      // Verify withdrawals before applying any of the page. A bad assertion must leave the
      // cursor retryable and the issuer out of this delivery pass.
      const assertions = res.entries.filter((entry) => entry.kind === "status-assertion");
      const statusesValid = () =>
        assertions.every(
          ({ payload }) =>
            payload.body.organizationId === conn.organizationId && this.signedByOrg(conn.organizationId, payload),
        );
      if (!statusesValid()) {
        this.conditionalCache.delete(this.feedCacheKey(conn, cursor.cursor));
        await this.refreshOrgKeys(conn, true);
        if (!checkpointOk() || !statusesValid())
          throw new Error(`Status assertion from ${conn.organizationName} does not verify`);
      }
      if (this.state.connections[conn.organizationId] !== conn)
        throw new Error(`${conn.organizationName} changed during sync`);
      if (this.state.cursors[conn.organizationId] !== stored) continue;
      for (const entry of res.entries) this.apply(conn, entry, signers.get(entry));
      const now = this.now();
      this.polledAt.set(conn.organizationId, now);
      if (res.entries.length > 0) {
        // Keep every distinct checkpoint that brought news, deduplicating identical witnesses.
        const existing = this.state.checkpoints[conn.organizationId] ?? [];
        const cpKey = checkpointKey(conn.organizationId, res.checkpoint);
        const already = existing.some((c) => checkpointKey(conn.organizationId, c) === cpKey);
        const kept = already ? existing : [...existing, res.checkpoint];
        for (const dropped of kept.slice(0, Math.max(0, kept.length - MAX_CHECKPOINTS))) {
          this.touch("checkpoints", checkpointKey(conn.organizationId, dropped));
        }
        this.state.checkpoints[conn.organizationId] = kept.slice(-MAX_CHECKPOINTS);
        this.touch("checkpoints", cpKey);
        const nextCursor = Math.max(cursor.cursor, res.entries.at(-1)?.seq ?? cursor.cursor);
        this.state.cursors[conn.organizationId] = {
          cursor: nextCursor,
          lastNewsSeq: res.checkpoint.body.seq,
        };
        this.touch("cursors", conn.organizationId);
        conn.lastSyncedAt = now;
        this.touch("connections", conn.organizationId);
        this.latestCheckpoint.delete(conn.organizationId);
        // Prime the next idle poll at the new cursor so it can answer 304 immediately.
        this.seedIdleFeedCache(conn, nextCursor, res.checkpoint);
      } else {
        // An empty poll changes nothing stored: its checkpoint stays in memory (zero writes).
        // A `304` replays the one already held, which keeps its age.
        const cpKey = checkpointKey(conn.organizationId, res.checkpoint);
        if (!held || checkpointKey(conn.organizationId, held.checkpoint) !== cpKey) {
          this.latestCheckpoint.set(conn.organizationId, { checkpoint: res.checkpoint, receivedAt: now });
        }
      }
      await this.flush();
      if (res.entries.length < FEED_PAGE) return res.checkpoint.body.at;
    }
  }

  /**
   * The trusted key that signed each record and access request this wallet would store. Null when one
   * has none, unless `skipUnknown`: after a successful directory read, such an entry is not trusted.
   */
  private entrySigners(
    conn: Connection,
    entries: readonly FeedEntry[],
    skipUnknown: true,
  ): Promise<Map<FeedEntry, PublicKey>>;
  private entrySigners(conn: Connection, entries: readonly FeedEntry[]): Promise<Map<FeedEntry, PublicKey> | null>;
  private async entrySigners(conn: Connection, entries: readonly FeedEntry[], skipUnknown = false) {
    const keys = this.trustedKeys(conn.organizationId);
    const signers = new Map<FeedEntry, PublicKey>();
    for (const [i, entry] of entries.entries()) {
      // ML-DSA-87 verification is synchronous and slow on Hermes: let the UI run between chunks.
      if (i % VERIFY_CHUNK === VERIFY_CHUNK - 1) await yieldToEventLoop();
      let signer: PublicKey | undefined;
      if (entry.kind === "record-version") {
        const v = entry.payload;
        const h = v.header.body;
        // Only accept records about this patient's subject at the organization. One already held stays.
        if (h.organizationId !== conn.organizationId || h.subject !== conn.subject) continue;
        if (this.state.records[h.versionId]) continue;
        signer = keys.find((k) => verifyRecordVersion(this.crypto, v, k));
      } else if (entry.kind === "access-request") {
        const r = entry.payload;
        if (r.body.organizationId !== conn.organizationId || r.body.patientRef !== conn.subject) continue;
        if (this.state.requests[r.body.id]) continue;
        signer = keys.find((k) => isSignedBy(this.crypto, r, k));
      } else continue;
      if (signer) signers.set(entry, signer);
      else if (!skipUnknown) return null;
    }
    return signers;
  }

  /** `signer` is the key `entrySigners` found; it is checked again in case it was revoked meanwhile. */
  private apply(conn: Connection, entry: FeedEntry, signer: PublicKey | undefined): void {
    const signed = signer !== undefined && this.trustedKeys(conn.organizationId).includes(signer);
    switch (entry.kind) {
      case "record-version": {
        const v = entry.payload;
        const h = v.header.body;
        // Version IDs are unique per author: another organization can never replace this one's record.
        if (!signed || this.state.records[h.versionId]) return;
        this.state.records[h.versionId] = { version: v, sourceOrganizationId: conn.organizationId };
        this.touch("records", h.versionId);
        return;
      }
      case "status-assertion": {
        const status = entry.payload.body;
        conn.notices ??= [];
        const notices = conn.notices;
        if (!notices.some((n) => statusKey(n.body) === statusKey(status))) {
          notices.push(entry.payload);
          this.touch("connections", conn.organizationId);
        }
        for (const r of Object.values(this.state.records)) {
          const h = r.version.header.body;
          if (h.organizationId !== conn.organizationId || h.subject !== conn.subject || h.recordId !== status.recordId)
            continue;
          if (status.status === "entered-in-error") {
            if (h.versionId !== status.versionId) continue;
            r.enteredInError = true;
          } else {
            // Wrong-patient content must leave the wallet, including earlier versions.
            delete this.state.records[h.versionId];
          }
          this.touch("records", h.versionId);
        }
        return;
      }
      case "access-request": {
        const r = entry.payload;
        if (!signed || this.state.requests[r.body.id]) return;
        this.state.requests[r.body.id] = {
          request: r,
          state: "pending",
          decidedAt: null,
          grantId: null,
          decline: null,
          declineAppliedAt: null,
        };
        this.touch("requests", r.body.id);
        return;
      }
      case "consent-ack": {
        const a = entry.payload;
        // An organization can only acknowledge its own grants and requests.
        const g = this.state.grants[a.id];
        const ownGrant = g?.grant.body.grantee.organizationId === conn.organizationId ? g : undefined;
        const r = this.state.requests[a.id];
        const ownRequest = r?.request.body.organizationId === conn.organizationId ? r : undefined;
        if (a.objectType === "grant") {
          if (ownGrant && !ownGrant.appliedAt) {
            ownGrant.appliedAt = a.appliedAt;
            this.touchGrant(a.id);
          }
        } else if (a.objectType === "revocation") {
          if (ownGrant?.revocation && !ownGrant.revocationAppliedAt) {
            ownGrant.revocationAppliedAt = a.appliedAt;
            this.touchGrant(a.id);
          }
        } else if (a.objectType === "decline") {
          if (ownRequest?.decline && !ownRequest.declineAppliedAt) {
            ownRequest.declineAppliedAt = a.appliedAt;
            this.touch("requests", a.id);
          }
        } else if (a.objectType === "manifest" && conn.manifest?.issuedAt === a.id && !conn.manifest.acknowledged) {
          conn.manifest.acknowledged = true;
          this.touch("connections", conn.organizationId);
        }
        return;
      }
      case "audit-event": {
        const e = entry.payload;
        if (e.organizationId !== conn.organizationId) return;
        const log = this.activityLog(conn.organizationId);
        if (!log.some((x) => x.seq === e.seq)) {
          log.push(e);
          this.touch("auditEvents", compositeKey(conn.organizationId, e.seq));
        }
        const versionId = typeof e.details.versionId === "string" ? e.details.versionId : null;
        if (e.type === "records-delivered" && Array.isArray(e.details.versionIds)) {
          for (const v of e.details.versionIds) {
            if (typeof v === "string" && v.length > 0) this.setHolding(conn.organizationId, v, "held");
          }
        } else if (versionId && e.type === "record-sealed") this.setHolding(conn.organizationId, versionId, "sealed");
        else if (versionId && e.type === "record-deleted") this.setHolding(conn.organizationId, versionId, "deleted");
        else if (versionId && e.type === "record-unsealed") this.setHolding(conn.organizationId, versionId, "held");
        return;
      }
    }
  }

  async setDiscoveryPreferences(organizationId: string, prefs: { include: CategoryId[]; exclude: CategoryId[] }) {
    this.assertOpen();
    this.connection(organizationId).discovery = prefs;
    this.touch("connections", organizationId);
    await this.flush();
    await this.refreshManifest(organizationId, true);
  }

  /** Publishes the manifest if its categories changed. */
  private refreshManifest(organizationId: string, force = false): Promise<void> {
    return this.inOrder(this.manifestLocks, organizationId, () => this.refreshManifestLocked(organizationId, force));
  }

  private async refreshManifestLocked(organizationId: string, force: boolean): Promise<void> {
    this.assertOpen();
    const conn = this.connection(organizationId);
    if (conn.status !== "active") return;
    const categories = manifestCategories(this.heldSummaries(), conn.organizationId, conn.discovery);
    const same =
      conn.manifest?.acknowledged &&
      conn.manifest.categories.length === categories.length &&
      conn.manifest.categories.every((c, i) => c === categories[i]);
    if (same && !force) return;
    // Keep issue times strictly increasing even if the device clock stands still or moves back.
    const previous = Math.max(
      conn.manifest ? Date.parse(conn.manifest.issuedAt) : 0,
      this.manifestLastIssuedMs.get(organizationId) ?? 0,
    );
    const issuedMs = Math.max(Date.parse(this.now()), previous + 1);
    this.manifestLastIssuedMs.set(organizationId, issuedMs);
    const issuedAt = new Date(issuedMs).toISOString();
    conn.manifest = { categories, issuedAt, acknowledged: false };
    this.touch("connections", organizationId);
    const manifest: Signed<DiscoveryManifest> = await this.signAs(conn, {
      type: "discovery-manifest",
      organizationId: conn.organizationId,
      patientRef: conn.subject,
      taxonomyVersion: TAXONOMY_VERSION,
      categories,
      issuedAt,
    });
    await this.flush();
    await this.asDevice(conn, () => this.deviceClient(conn).device.putManifest({ payload: { manifest } }));
    // A late response must not mark a newer manifest as acknowledged.
    if (conn.manifest?.issuedAt === issuedAt) {
      conn.manifest.acknowledged = true;
      this.touch("connections", organizationId);
      await this.flush();
    }
  }

  private async withRequestLock<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.requestLocks.get(requestId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.requestLocks.set(requestId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.requestLocks.get(requestId) === next) {
        this.requestLocks.delete(requestId);
      }
    }
  }

  /** Approves (fully or partially) a request: signs a grant with K_B and submits it. */
  async approve(requestId: string, choices: ApprovalChoices): Promise<GrantId> {
    return this.withRequestLock(requestId, async () => {
      this.assertOpen();
      const orgId = this.request(requestId).request.body.organizationId;
      const storedGrant = await this.withOrgMutationLock(orgId, async () => {
        const stored = this.request(requestId);
        if (stored.state !== "pending") throw new Error(`Request is already ${stored.state}`);
        const r = stored.request.body;
        // An approval can narrow a request, never widen it.
        if (choices.durationDays > r.requestedDurationDays) {
          throw new Error(`The clinic asked for ${r.requestedDurationDays} days at most`);
        }
        if (r.categories.length > 0 && choices.categories.some((c) => !r.categories.includes(c))) {
          throw new Error("Only categories the clinic asked for can be shared in answer to this request");
        }
        if (choices.includeSensitive.some((l) => !r.sensitivityScopes.includes(l))) {
          throw new Error("Only sensitive scopes the clinic asked for can be included");
        }
        return this.signAndQueueGrantLocked(r.organizationId, choices, r.purpose, {
          sourceRequestId: r.id,
          clinicianId: choices.requesterOnly ? r.requester.clinicianId : undefined,
        });
      });
      return this.deliverQueuedGrant(storedGrant.grant.body.id);
    });
  }

  /** A grant without a request, e.g. "share my allergies with this clinic". */
  async share(organizationId: string, choices: ApprovalChoices, purpose: Purpose): Promise<GrantId> {
    this.assertOpen();
    const storedGrant = await this.withOrgMutationLock(organizationId, () =>
      this.signAndQueueGrantLocked(organizationId, choices, purpose, {}),
    );
    return this.deliverQueuedGrant(storedGrant.grant.body.id);
  }

  /** Changes a grant by replacing it (via `replaces`). */
  async replace(grantId: string, choices: ApprovalChoices): Promise<GrantId> {
    this.assertOpen();
    const orgId = this.grant(grantId).grant.body.grantee.organizationId;
    const storedGrant = await this.withOrgMutationLock(orgId, async () => {
      // Re-read the original grant inside the org lock so a replacement is never queued if
      // adoption removed an unapplied grant while we waited.
      const old = this.grant(grantId);
      const g = old.grant.body;
      return this.signAndQueueGrantLocked(g.grantee.organizationId, choices, g.purpose, {
        replaces: g.id,
        clinicianId: choices.requesterOnly ? g.grantee.clinicianId : undefined,
      });
    });
    return this.deliverQueuedGrant(storedGrant.grant.body.id);
  }

  private async signAndQueueGrantLocked(
    organizationId: string,
    choices: ApprovalChoices,
    purpose: Purpose,
    extra: { sourceRequestId?: RequestId; replaces?: GrantId; clinicianId?: ClinicianId | undefined },
  ): Promise<StoredGrant> {
    if (choices.categories.length === 0) throw new Error("Choose at least one category");
    if (!(choices.durationDays > 0)) throw new Error("A grant must expire");
    const conn = this.activeConnection(organizationId);
    const issuedAt = this.now();
    const grantee = conn.organizationId;
    const grant: Signed<Grant> = await this.signAs(conn, {
      type: "grant",
      id: GrantId.make(newId()),
      patientRef: conn.subject,
      grantee: extra.clinicianId
        ? { organizationId: grantee, clinicianId: extra.clinicianId }
        : { organizationId: grantee },
      categories: [...new Set(choices.categories)],
      taxonomyVersion: TAXONOMY_VERSION,
      includeSensitive: [...new Set(choices.includeSensitive)],
      purpose,
      issuedAt,
      expiresAt: new Date(Date.parse(issuedAt) + choices.durationDays * DAY_MS).toISOString(),
      ...(extra.replaces ? { replaces: extra.replaces } : {}),
      ...(extra.sourceRequestId ? { sourceRequestId: extra.sourceRequestId } : {}),
    });
    const stored: StoredGrant = {
      grant,
      appliedAt: null,
      revocation: null,
      revocationAppliedAt: null,
      replacedBy: null,
      delivered: [],
    };
    // The decision is made once signed: record it before talking to the node, so it
    // survives being offline and is retried on sync.
    this.state.grants[grant.body.id] = stored;
    this.touchGrant(grant.body.id);
    if (extra.sourceRequestId) {
      const request = this.request(extra.sourceRequestId);
      request.state = "approved";
      request.decidedAt = issuedAt;
      request.grantId = grant.body.id;
      this.touch("requests", extra.sourceRequestId);
    }
    // A replacement counts locally from the moment it is signed.
    if (extra.replaces) {
      this.grant(extra.replaces).replacedBy = grant.body.id;
      this.touchGrant(extra.replaces);
    }
    await this.flush();
    return stored;
  }

  private async deliverQueuedGrant(grantId: GrantId): Promise<GrantId> {
    const current = this.state.grants[grantId];
    if (!current) return grantId;
    try {
      await this.submitGrant(current);
      await this.deliver(grantId);
    } catch (e) {
      if (isRejection(e)) throw e;
      // Unreachable node: the grant stays pending and is retried on the next sync.
    }
    return grantId;
  }

  /**
   * Submits a signed grant. If the node refuses it outright, the local decision is undone, but only
   * while the grant row is still unapplied and the link generation it was submitted under is current:
   * a stale retry must never delete a grant that re-link reconciliation has since recorded as applied.
   */
  private async submitGrant(snapshot: StoredGrant): Promise<void> {
    const id = snapshot.grant.body.id;
    // Re-read the row: a caller may hold a copy that re-link reconciliation has since replaced.
    const g = this.state.grants[id];
    if (!g || g.appliedAt) return;
    if (g.revocation) return; // Cancelled before it reached the node.
    const conn = this.connection(g.grant.body.grantee.organizationId);
    const submittedGeneration = conn.linkGeneration;
    try {
      const res = await this.asDevice(conn, () =>
        this.deviceClient(conn).device.submitGrant({ payload: { grant: g.grant } }),
      );
      const live = this.state.grants[id];
      if (live && !live.appliedAt) {
        live.appliedAt = res.appliedAt;
        this.touchGrant(id);
      }
    } catch (e) {
      if (!isRejection(e) || isUnauthorized(e)) throw e;
      const live = this.state.grants[id];
      const sameLink = this.state.connections[conn.organizationId]?.linkGeneration === submittedGeneration;
      if (live && !live.appliedAt && sameLink) await this.undoGrant(live);
      throw e;
    }
    await this.flush();
    // Revoked while this submission was in flight: make sure the node hears about it.
    if (g.revocation) {
      g.revocationAppliedAt = null;
      this.touchGrant(g.grant.body.id);
      await this.submitRevocation(g);
    }
  }

  /** Synchronous in-memory grant undo without flushing (for atomic batched commits). */
  private undoGrantIn(target: WalletState, g: StoredGrant, touch: (table: WalletTable, key: string) => void): void {
    const id = g.grant.body.id;
    delete target.grants[id];
    touchGrantIn(touch, id);
    const request = g.grant.body.sourceRequestId ? target.requests[g.grant.body.sourceRequestId] : undefined;
    if (request?.grantId === id && request.state === "approved") {
      Object.assign(request, { state: "pending", decidedAt: null, grantId: null });
      touch("requests", request.request.body.id);
    }
    const replaced = g.grant.body.replaces ? target.grants[g.grant.body.replaces] : undefined;
    if (replaced?.replacedBy === id) {
      replaced.replacedBy = null;
      touchGrantIn(touch, replaced.grant.body.id);
    }
  }

  /** Forgets a grant that never took effect at the node, re-opening what it answered. */
  private async undoGrant(g: StoredGrant): Promise<void> {
    this.undoGrantIn(this.state, g, (t, k) => this.touch(t, k));
    await this.flush();
  }

  async decline(requestId: string): Promise<void> {
    return this.withRequestLock(requestId, async () => {
      this.assertOpen();
      const orgId = this.request(requestId).request.body.organizationId;
      const stored = await this.withOrgMutationLock(orgId, async () => {
        const current = this.request(requestId);
        if (current.state !== "pending") throw new Error(`Request is already ${current.state}`);
        const r = current.request.body;
        const conn = this.activeConnection(r.organizationId);
        const decline: Signed<RequestDecline> = await this.signAs(conn, {
          type: "request-decline",
          requestId: r.id,
          organizationId: r.organizationId,
          patientRef: conn.subject,
          issuedAt: this.now(),
        });
        current.state = "declined";
        current.decidedAt = decline.body.issuedAt;
        current.decline = decline;
        this.touch("requests", requestId);
        await this.flush();
        return current;
      });
      const latest = this.state.requests[requestId] ?? stored;
      try {
        await this.submitDecline(latest);
      } catch (e) {
        if (isRejection(e)) throw e;
        // Offline: retried on the next sync.
      }
    });
  }

  private async submitDecline(r: StoredRequest): Promise<void> {
    if (!r.decline) return;
    const conn = this.connection(r.request.body.organizationId);
    try {
      // Replays are idempotent at the node, so a lost response is safe to retry.
      const res = await this.asDevice(conn, () =>
        this.deviceClient(conn).device.submitDecline({ payload: { decline: r.decline as Signed<RequestDecline> } }),
      );
      r.declineAppliedAt = res.appliedAt;
      this.touch("requests", r.request.body.id);
    } catch (e) {
      if (!isRejection(e) || isUnauthorized(e)) throw e;
      // The node refused (e.g. the request was decided otherwise): the decline never took effect.
      Object.assign(r, { state: "pending", decidedAt: null, decline: null });
      this.touch("requests", r.request.body.id);
      await this.flush();
      throw e;
    }
    await this.flush();
  }

  /**
   * Revokes a grant. Sharing stops the moment the revocation is signed here;
   * the node enforces it once it has durably applied it. If the
   * node can't be reached, the revocation stays pending and is retried on sync.
   * After a re-link, K'_O revokes grants that K_O signed.
   */
  async revoke(grantId: string): Promise<{ applied: boolean; sealed: string[]; deleted: string[] }> {
    this.assertOpen();
    const orgId = this.grant(grantId).grant.body.grantee.organizationId;
    const g = await this.withOrgMutationLock(orgId, async () => {
      const current = this.grant(grantId);
      if (!current.revocation) {
        const conn = this.activeConnection(current.grant.body.grantee.organizationId);
        const revocation: Signed<Revocation> = await this.signAs(conn, {
          type: "revocation",
          grantId: current.grant.body.id,
          patientRef: conn.subject,
          issuedAt: this.now(),
        });
        current.revocation = revocation;
        this.touchGrant(grantId);
        await this.flush();
      }
      return current;
    });
    const latest = this.state.grants[grantId] ?? g;
    try {
      const res = await this.submitRevocation(latest);
      return { applied: latest.revocationAppliedAt !== null, ...res };
    } catch {
      return { applied: false, sealed: [], deleted: [] };
    }
  }

  private async submitRevocation(g: StoredGrant) {
    if (!g.revocation) throw new Error("No revocation to submit");
    const revocation = g.revocation;
    const conn = this.connection(g.grant.body.grantee.organizationId);
    let res: { readonly appliedAt: string; readonly sealed: readonly string[]; readonly deleted: readonly string[] };
    try {
      res = await this.asDevice(conn, () =>
        this.deviceClient(conn).device.submitRevocation({ payload: { revocation } }),
      );
    } catch (e) {
      // 404 for a grant never acknowledged: a submission may still land, so the revocation stays
      // pending. It is re-sent once the grant's acknowledgement arrives, or settles once the
      // grant has expired unacknowledged (see sync).
      if (e instanceof ApiError && e.status === 404 && !g.appliedAt) return { sealed: [], deleted: [] };
      throw e;
    }
    g.revocationAppliedAt = res.appliedAt;
    this.touchGrant(g.grant.body.id);
    for (const v of res.sealed) this.setHolding(conn.organizationId, v, "sealed");
    for (const v of res.deleted) this.setHolding(conn.organizationId, v, "deleted");
    await this.flush();
    return { sealed: [...res.sealed], deleted: [...res.deleted] };
  }

  /**
   * The evaluation context as the app sees it. Every fact in it was verified when the
   * wallet stored it: records against the organization's key chain, grants and revocations because
   * this wallet signed them, under whichever of its keys was current then.
   */
  private context(): VerifiedEvaluationContext {
    const grants = Object.values(this.state.grants);
    return {
      now: this.now(),
      grantVerified: true,
      granteeLinkVerified: true,
      revokedGrantIds: new Set(grants.filter((g) => g.revocation).map((g) => g.grant.body.id)),
      replacedGrantIds: new Set(grants.filter((g) => g.replacedBy).map((g) => g.grant.body.id)),
      labelAssertions: [],
      restrictions: [],
      liftedRestrictionIds: new Set(),
      supersededVersionIds: new Set(),
      enteredInErrorVersionIds: new Set(),
      retractedRecordIds: new Set(),
      verifiedKnownVersions: this.records().map((r) => r.version),
    };
  }

  /** The binding for the current keys at both ends; one made with an older key is signed again. */
  private async binding(source: Connection, target: Connection): Promise<Signed<DeliveryBinding>> {
    const key = bindingKey(source.organizationId, target.organizationId);
    const existing = this.state.bindings[key];
    if (
      existing &&
      existing.body.source.patientKey === source.publicKey &&
      existing.body.target.patientKey === target.publicKey &&
      existing.body.source.subject === source.subject &&
      existing.body.target.subject === target.subject
    ) {
      return existing;
    }
    const body: DeliveryBinding = {
      type: "delivery-binding",
      source: { organizationId: source.organizationId, subject: source.subject, patientKey: source.publicKey },
      target: { organizationId: target.organizationId, subject: target.subject, patientKey: target.publicKey },
      issuedAt: this.now(),
    };
    const binding: Signed<DeliveryBinding> = {
      body,
      signatures: [
        await run(this.services.vault.sign(source.organizationId, source.keyId, body)),
        await run(this.services.vault.sign(target.organizationId, target.keyId, body)),
      ],
    };
    this.state.bindings[key] = binding;
    this.touch("bindings", key);
    return binding;
  }

  /**
   * Pushes every record the grant covers that the organization doesn't hold
   * yet. The app filters with `grantCovers`; the node checks again.
   */
  async deliver(
    grantId: string,
  ): Promise<{ accepted: string[]; rejected: { versionId: string; reasons: string[] }[] }> {
    this.assertOpen();
    // Approval and explicit delivery run outside sync. Refresh each issuing clinic
    // before allowing its cached content to leave this device.
    const grant = this.grant(grantId);
    const recipient = grant.grant.body.grantee.organizationId;
    if (this.grantStatus(grant) !== "active" || this.connection(recipient).status !== "active")
      return { accepted: [], rejected: [] };
    const refreshed = new Set<Connection>();
    const issuers = new Set(this.records().map((r) => r.version.header.body.organizationId));
    await Promise.all(
      this.connections()
        .filter(
          (source) =>
            source.status === "active" && source.organizationId !== recipient && issuers.has(source.organizationId),
        )
        .map(async (source) => {
          try {
            await this.pull(source);
            refreshed.add(source);
          } catch (error) {
            if (error instanceof WalletLockedError || this.closed) throw new WalletLockedError();
            // Leave this source pending for sync. Other issuers can still deliver.
          }
        }),
    );
    this.refusedAt.delete(grantId);
    return this.deliverFrom(grantId, refreshed);
  }

  /** Offers every refused record again on the next sync: the patient asked for it, or a link changed. */
  retryRefused(): void {
    this.refusedAt.clear();
  }

  private async deliverFrom(grantId: string, refreshed: ReadonlySet<Connection>) {
    this.assertOpen();
    const g = this.grant(grantId);
    if (this.grantStatus(g) !== "active") return { accepted: [], rejected: [] };
    const target = this.connection(g.grant.body.grantee.organizationId);
    if (target.status !== "active") return { accepted: [], rejected: [] };
    const ctx = this.context();
    const holdings = this.state.holdings[target.organizationId] ?? {};
    // Held for the whole delivery: if the patient asks for a retry meanwhile, this map is dropped
    // and a refusal still in flight cannot hold that retry back.
    const refusedAt = this.refusedAt.get(grantId) ?? new Map<string, number>();
    this.refusedAt.set(grantId, refusedAt);
    const nowMs = Date.parse(this.now());
    const bundles: DeliveryBundle[] = [];
    for (const r of this.records()) {
      const h = r.version.header.body;
      if (g.delivered.includes(h.versionId) || holdings[h.versionId] === "held") continue;
      // A negative age means the clock was set back: retry instead of waiting for the old time.
      const refusedAge = nowMs - (refusedAt.get(h.versionId) ?? Number.NEGATIVE_INFINITY);
      if (refusedAge >= 0 && refusedAge < REFUSED_RETRY_MS) continue;
      const source = this.state.connections[h.organizationId];
      if (
        !source ||
        !refreshed.has(source) ||
        source.organizationId === target.organizationId ||
        source.status !== "active"
      )
        continue;
      const verified = {
        version: r.version,
        recordVerified: true,
        sourceChainVerified: true,
        labelAssertions: [],
        restrictions: [],
      };
      if (!evaluateVerifiedGrant(g.grant, verified, ctx, "delivery").covered) continue;
      bundles.push({
        version: r.version,
        sourceLink: source.linkStatement,
        binding: await this.binding(source, target),
        labelAssertions: [],
        restrictions: [],
      });
    }
    const result = { accepted: [] as string[], rejected: [] as { versionId: string; reasons: string[] }[] };
    if (bundles.length === 0) return result;
    for (const selected of packDeliveryBatches(bundles)) {
      // Persist the authorized batch before lock can interrupt a committed delivery.
      // Relay still requires the recipient's acceptance of the same identifiers.
      target.expectedReceipts ??= {};
      for (const { version } of selected.bundles)
        target.expectedReceipts[deliveryReceipt(this.crypto, grantId, version.header)] = disclosureKeys(
          version.header.body,
        );
      this.touch("connections", target.organizationId);
      await this.flush();
      this.assertOpen();
      // Re-check right before sending: a revocation may have been signed, or a sync may have
      // retracted, corrected or removed a selected version meanwhile.
      if (this.grantStatus(g) !== "active" || this.state.connections[target.organizationId] !== target) break;
      if (target.status !== "active") break;
      const current = new Set(this.records().map((r) => r.version.header.body.versionId as string));
      const batch = filterDeliveryBatch(selected, (item) => {
        const h = item.version.header.body;
        const source = this.state.connections[h.organizationId];
        return source?.status === "active" && refreshed.has(source) && current.has(h.versionId);
      });
      if (batch.bundles.length === 0) continue;
      const res = await this.asDevice(target, () =>
        this.deviceClient(target).device.deliver({
          payload: { grantId: g.grant.body.id, ...batch },
        }),
      );
      g.delivered = [...new Set([...g.delivered, ...res.accepted])];
      this.touchGrant(g.grant.body.id);
      for (const v of res.accepted) this.setHolding(target.organizationId, v, "held");
      const refusedMs = Date.parse(this.now());
      for (const v of res.rejected) refusedAt.set(v.versionId, refusedMs);
      await this.flush();
      result.accepted.push(...res.accepted);
      result.rejected.push(...res.rejected.map((r) => ({ versionId: r.versionId, reasons: [...r.reasons] })));
    }
    return result;
  }

  /** Stores a file encrypted under its own key; the key is kept in the wallet row. */
  async addAttachment(bytes: Uint8Array, mediaType: string): Promise<StoredAttachment> {
    this.assertOpen();
    const { id, key } = await run(this.services.attachments.put(bytes));
    const row: StoredAttachment = {
      id,
      key: base64urlEncode(key),
      mediaType,
      size: bytes.length,
      createdAt: this.now(),
    };
    this.state.attachments[id] = row;
    this.touch("attachments", id);
    await this.flush();
    return row;
  }

  async attachment(id: string): Promise<Uint8Array> {
    this.assertOpen();
    const row = this.state.attachments[id];
    if (!row) throw new Error(`Unknown attachment ${id}`);
    return run(this.services.attachments.get(id, base64urlDecode(row.key)));
  }

  /** Records wallet-level facts (recovery code changes, backups) shown in the settings screen. */
  async updateMeta(changes: Partial<WalletMeta>): Promise<void> {
    this.assertOpen();
    Object.assign(this.state.meta, changes);
    this.touch("meta", "wallet");
    await this.flush();
  }

  /** The services, for the backup writer in this package. */
  get internals(): {
    readonly services: WalletServices;
    readonly state: Readonly<WalletState>;
    readonly lockSignal: AbortSignal;
  } {
    return { services: this.services, state: this.state, lockSignal: this.aborter.signal };
  }

  private assertOpen(): void {
    if (this.closed) throw new WalletLockedError();
  }

  private async signAs<T extends Typed>(
    conn: Connection,
    body: T,
    options: { allowRetired?: boolean } = {},
  ): Promise<Signed<T>> {
    if (conn.status !== "active" && !options.allowRetired) {
      throw new Error(`${conn.organizationName} must be re-linked before this device can sign for it`);
    }
    return { body, signatures: [await run(this.services.vault.sign(conn.organizationId, conn.keyId, body))] };
  }

  /** A device call: an Unauthorized answer means this device's credential was revoked. */
  private async asDevice<A>(conn: Connection, call: () => Promise<A>): Promise<A> {
    try {
      return await call();
    } catch (e) {
      if (isUnauthorized(e) && conn.status === "active") {
        conn.status = "device-revoked";
        this.touch("connections", conn.organizationId);
        await this.flush();
      }
      throw e;
    }
  }

  private setHolding(organizationId: string, versionId: string, state: HoldingState): void {
    const holdings = bucket(this.state.holdings, organizationId, () => ({}));
    if (holdings[versionId] === state) return;
    holdings[versionId] = state;
    this.touch("holdings", compositeKey(organizationId, versionId));
  }

  private activityLog(organizationId: string): AuditEvent[] {
    this.state.activity[organizationId] ??= [];
    return this.state.activity[organizationId];
  }

  private connection(organizationId: string): Connection {
    const c = this.state.connections[organizationId];
    if (!c) throw new Error(`Not linked to organization ${organizationId}`);
    return c;
  }

  private activeConnection(organizationId: string): Connection {
    const c = this.connection(organizationId);
    if (c.status === "relink-required") throw new Error(`${c.organizationName} must be re-linked first`);
    if (c.status === "device-revoked") {
      throw new Error(`This device's access at ${c.organizationName} was revoked: ask the clinic for a re-link code`);
    }
    return c;
  }

  private request(id: string) {
    const r = this.state.requests[id];
    if (!r) throw new Error(`Unknown request ${id}`);
    return r;
  }

  private grant(id: string) {
    const g = this.state.grants[id];
    if (!g) throw new Error(`Unknown grant ${id}`);
    return g;
  }

  private client(baseUrl: string): Client {
    assertSafeNodeUrl(baseUrl);
    const cached = this.publicClients.get(baseUrl);
    if (cached) return cached;
    const created = createClient({
      baseUrl,
      fetch: this.fetchWithTimeout,
      conditionalCache: this.conditionalCache,
    });
    this.publicClients.set(baseUrl, created);
    return created;
  }

  private deviceClient(conn: Connection): Client {
    if (!conn.deviceToken) throw new Error(`${conn.organizationName} must be re-linked first`);
    assertSafeNodeUrl(conn.nodeUrl);
    const key = `${conn.organizationId}\u0000${conn.nodeUrl}\u0000${conn.deviceToken}`;
    const cached = this.deviceClients.get(key);
    if (cached) return cached;
    const orgId = conn.organizationId;
    const created = createClient({
      baseUrl: conn.nodeUrl,
      token: conn.deviceToken,
      fetch: this.fetchWithTimeout,
      conditionalCache: this.conditionalCache,
      skipConditionalGet: (url) => url.includes("/v1/feed") && this.needsFreshCheckpoint(orgId),
    });
    this.deviceClients.set(key, created);
    return created;
  }

  /** Every request has a deadline, so one stalled clinic cannot hold up the others; locking aborts all. */
  private readonly fetchWithTimeout: typeof fetch = async (input, init) => {
    if (this.closed) throw new WalletLockedError();
    const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    assertSafeNodeUrl(targetUrl);
    const base = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.aborter.signal.addEventListener("abort", abort);
    const timer = setTimeout(abort, this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    try {
      // Disable automatic redirects so 307/308 cannot forward one-time codes or bearer tokens (CWE-319).
      const res = await base(input, { ...init, redirect: "error", signal: controller.signal });
      // `new Response(...)` refuses a body for these statuses.
      const isNullBody = res.status === 204 || res.status === 205 || res.status === 304;
      // Raw bytes: decoding here would hide invalid UTF-8 from the strict parser.
      const body = isNullBody ? null : await res.arrayBuffer();
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally {
      clearTimeout(timer);
      this.aborter.signal.removeEventListener("abort", abort);
    }
  };

  private touch(table: WalletTable, key: string): void {
    this.dirty.set(`${table}\u0000${key}`, { table, key });
  }

  private touchGrant(id: string): void {
    touchGrantIn((table, key) => this.touch(table, key), id);
  }

  private saving: Promise<void> = Promise.resolve();

  /**
   * Stages a multi-row transaction onto a private clone of `this.state` and commits ONLY the
   * staged changes inside the serialized `this.saving` queue. `this.state` and `this.dirty` are
   * NEVER modified until `repo.commit(changes)` succeeds, so:
   * - concurrent readers never observe uncommitted replacement connections or reconciled grants,
   * - a failed commit needs no rollback and never drops concurrent callers' dirty markers, and
   * - locking the wallet before `repo.commit` starts aborts cleanly without mutating state.
   */
  private commitStaged(
    stage: (draft: WalletState, touch: (table: WalletTable, key: string) => void) => () => void,
  ): Promise<void> {
    const next = this.saving.then(async () => {
      if (this.closed) throw new WalletLockedError();
      const draft = structuredClone(this.state);
      const stagedDirty = new Map<string, { table: WalletTable; key: string }>();
      const stageTouch = (table: WalletTable, key: string) => {
        stagedDirty.set(`${table}\u0000${key}`, { table, key });
      };
      const applyCommitted = stage(draft, stageTouch);
      if (stagedDirty.size === 0) return;
      const changes: WalletChange[] = [...stagedDirty.values()].map(({ table, key }) => ({
        table,
        key,
        value: rowValue(draft, table, key),
      }));
      try {
        await run(this.services.repo.commit(changes));
      } catch (e) {
        if (e instanceof WalletStorageError && e.reason === "closed") throw new WalletLockedError();
        throw e;
      }
      applyCommitted();
    });
    this.saving = next.catch(() => undefined);
    return next;
  }

  /**
   * Commits the rows changed since the last commit, in one transaction. Commits are serialized,
   * and nothing changed means nothing written. A failed commit keeps its rows dirty for the next.
   */
  private flush(): Promise<void> {
    const next = this.saving.then(async () => {
      if (this.dirty.size === 0) return;
      if (this.closed) throw new WalletLockedError();
      const pending = [...this.dirty.values()];
      this.dirty.clear();
      const changes: WalletChange[] = pending.map(({ table, key }) => ({
        table,
        key,
        value: rowValue(this.state, table, key),
      }));
      try {
        await run(this.services.repo.commit(changes));
      } catch (e) {
        for (const p of pending) this.dirty.set(`${p.table}\u0000${p.key}`, p);
        if (e instanceof WalletStorageError && e.reason === "closed") throw new WalletLockedError();
        throw e;
      }
    });
    this.saving = next.catch(() => undefined);
    return next;
  }
}

const decodeOrganizationKeys = Schema.decodeUnknownSync(OrganizationKeys);

/** The organization a freshly generated link key belongs to until the link names one. */
const UNBOUND = OrganizationId.make("glanis:unbound");

const touchGrantIn = (touch: (table: WalletTable, key: string) => void, id: string) => {
  touch("grants", id);
  touch("revocations", id);
};

/** Codes are shown in groups: the separators are not part of the code. */
const normalizeCode = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();

const isUnauthorized = (e: unknown) => e instanceof ApiError && e.status === 401;
