import {
  ApiError,
  type Client,
  createClient,
  type FeedEntry,
  type LinkResult,
  type OrganizationKeys,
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
  preselectedCategories,
  type RequestDecline,
  type RequestId,
  type Revocation,
  type Signed,
  TAXONOMY_VERSION,
  type Typed,
  utf8Encode,
  type VerifiedEvaluationContext,
  verifyLinkStatement,
  verifyOrgKeyRotation,
  verifyRecordVersion,
  type WithheldWarning,
  withheldWarnings,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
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
import {
  AttachmentStore,
  type AttachmentStoreShape,
  KeyVault,
  type KeyVaultShape,
  type VaultKeyInfo,
  WalletRepo,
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
  requesterOnly?: boolean;
}

export interface WalletOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  /** Per-request deadline in milliseconds (default 15 s). */
  requestTimeoutMs?: number;
  /** Cryptography backend (default: `@noble/*`, which runs on Hermes and in browsers). */
  crypto?: CryptoShape;
}

/** The services a wallet runs on (ADR-0008 §3). */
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
const REQUEST_TIMEOUT_MS = 15_000;
/** How often an organization's key directory is re-read even when every signature verifies. */
const ORG_KEYS_REFRESH_MS = 60 * 60 * 1000;
/** The API accepts at most 500 bundles per delivery. */
const DELIVERY_BATCH = 500;
/**
 * Bytes of bundles per request, well under the node's 32 MiB body limit: each
 * bundle carries several ML-DSA-87 signatures and keys (~30 KB) on top of its
 * record, so 500 large records no longer fit in one request.
 */
const DELIVERY_BATCH_BYTES = 16 * 1024 * 1024;

/** Splits bundles into requests bounded by count and by serialized size. A lone oversized bundle goes alone. */
export function deliveryBatches<T>(bundles: readonly T[], maxBytes = DELIVERY_BATCH_BYTES): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const bundle of bundles) {
    const size = utf8Encode(JSON.stringify(bundle)).length;
    if (current.length > 0 && (current.length === DELIVERY_BATCH || bytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(bundle);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Feed entries applied between yields to the event loop during a sync. */
const VERIFY_CHUNK = 8;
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
export class WalletLockedError extends Error {
  constructor() {
    super("The wallet is locked");
    this.name = "WalletLockedError";
  }
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/**
 * The patient's side of Glanis (ADR-0002, ADR-0003): a local replica of every linked organization's
 * records, the patient's keys (in the `KeyVault`), and every consent decision. Storage is incremental:
 * each change writes only its own rows, in one `WalletRepo` transaction, and a sync that learns
 * nothing writes nothing.
 */
export class PatientWallet {
  private readonly crypto: CryptoShape;
  /** Rows changed since the last commit. */
  private readonly dirty = new Map<string, { table: WalletTable; key: string }>();
  /** The latest checkpoint of a poll that brought no news: evidence kept in memory only. */
  private readonly latestCheckpoint = new Map<string, Signed<AuditCheckpoint>>();
  private readonly polledAt = new Map<string, string>();
  private readonly orgKeysCheckedAt = new Map<string, number>();
  private readonly manifestLastIssuedMs = new Map<string, number>();
  private readonly requestLocks = new Map<string, Promise<void>>();
  /** Deduplicates concurrent `relink()` calls for the same `(nodeUrl, code)` so only one POST runs. */
  private readonly inflightRelinks = new Map<string, Promise<Connection>>();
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
    return new PatientWallet(stateFromRows(rows), services, options);
  }

  /** Opens the wallet on the services of the current Effect context. */
  static readonly make = (
    options: WalletOptions = {},
  ): Effect.Effect<PatientWallet, WalletStorageError, WalletRepo | KeyVault | AttachmentStore> =>
    Effect.gen(function* () {
      const services = { repo: yield* WalletRepo, vault: yield* KeyVault, attachments: yield* AttachmentStore };
      const rows = yield* services.repo.load;
      return new PatientWallet(stateFromRows(rows), services, options);
    });

  /**
   * Locks the wallet (ADR-0010 §2): aborts requests in flight, waits for the commit in progress, and
   * refuses every later write. The caller then closes the database and drops the keys.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.aborter.abort();
    await this.saving;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // ── Reading ───────────────────────────────────────────────────────────

  get snapshot(): Readonly<WalletState> {
    return this.state;
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  connections(): Connection[] {
    return Object.values(this.state.connections);
  }

  /** The last time this organization's feed was read, news or not. */
  lastSyncedAt(organizationId: string): string | null {
    return this.polledAt.get(organizationId) ?? this.state.connections[organizationId]?.lastSyncedAt ?? null;
  }

  /** Signed checkpoints held as evidence, including the latest one of a poll with no news. */
  checkpoints(organizationId: string): Signed<AuditCheckpoint>[] {
    const stored = this.state.checkpoints[organizationId] ?? [];
    const latest = this.latestCheckpoint.get(organizationId);
    return latest && latest.body.seq !== stored.at(-1)?.body.seq ? [...stored, latest] : [...stored];
  }

  /** The organization's key chain as the wallet trusts it (ADR-0010 §1). */
  organizationKeys(organizationId: string): readonly ChainedOrgKey[] {
    return this.state.orgKeys[organizationId] ?? [];
  }

  records() {
    return Object.values(this.state.records).sort((a, b) =>
      b.version.header.body.signedOffAt.localeCompare(a.version.header.body.signedOffAt),
    );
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

  /** Warnings for the approval screen (ADR-0003 §5). */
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

  // ── Linking ───────────────────────────────────────────────────────────

  /** Links to an organization with a one-time code (ADR-0007), creating a fresh key K_O in the vault. */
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
    await this.sync();
    return conn;
  }

  /**
   * Shows what a re-link code is for before anything is signed (ADR-0010 §4): the organization,
   * the subject, the current link generation and the key being replaced.
   */
  async redeemRelinkCode(nodeUrl: string, code: string): Promise<RelinkTicket> {
    this.assertOpen();
    return this.client(nodeUrl).public.redeemRelink({ payload: { code: normalizeCode(code) } });
  }

  /**
   * Transfers authority at an organization to a fresh key K'_O after device loss (ADR-0010 §4):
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
    const promise = this.relinkOnce(nodeUrl, normalized).finally(() => {
      if (this.inflightRelinks.get(attemptKey) === promise) {
        this.inflightRelinks.delete(attemptKey);
      }
    });
    this.inflightRelinks.set(attemptKey, promise);
    return promise;
  }

  private async relinkOnce(nodeUrl: string, normalized: string): Promise<Connection> {
    const codeHash = base64urlEncode(this.crypto.hash(utf8Encode(normalized)));
    const vault = this.services.vault;
    const keys = await run(vault.keys);

    const saved = this.state.meta.pendingRelink;
    const matchingSaved =
      saved &&
      saved.nodeUrl === nodeUrl &&
      saved.codeHash === codeHash &&
      Date.parse(saved.expiresAt) > Date.parse(this.now())
        ? saved
        : null;

    let ticket: RelinkTicket;
    let rotation: Signed<PatientKeyRotation>;
    let freshKeyId: PendingRelinkRecord["freshKeyId"];
    let freshPublicKey: PendingRelinkRecord["freshPublicKey"];
    // When re-linking an existing org through a replacement nodeUrl, defer persisting the
    // candidate directory's revocations until the endpoint proves possession of a chained key.
    let candidateOrgKeys: { readonly directory: OrganizationKeys; readonly chain: ChainedOrgKey[] } | null = null;

    try {
      ticket = await this.redeemRelinkCode(nodeUrl, normalized);
      const org = ticket.organization;
      const existing = this.state.connections[org.id];
      if (existing && existing.subject !== ticket.subject) {
        throw new Error(`This code is for another patient record at ${org.name}`);
      }
      // A known organization must still be the one this wallet pinned, through its key chain.
      if (existing) {
        if (nodeUrl === existing.nodeUrl) {
          await this.refreshOrgKeys(existing, true, nodeUrl);
          if (!this.trustedKeys(org.id).includes(org.publicKey)) {
            throw new Error(`${org.name}'s current key does not chain to the key this wallet pinned`);
          }
        } else {
          const directory = await this.client(nodeUrl).public.organizationKeys({
            params: { organizationId: existing.organizationId },
          });
          const priorRevoked = new Set<string>(existing.revokedOrgKeys ?? []);
          const candidateRevoked = new Set<string>([
            ...priorRevoked,
            ...directory.keys.filter((k) => k.status === "revoked").map((k) => k.keyId),
          ]);
          const chain = followOrgKeyChain(
            this.crypto,
            existing.organizationId,
            existing.organizationKey,
            directory.rotations,
            candidateRevoked,
          );
          const candidateTrusted: PublicKey[] = [];
          for (const k of chain) {
            if (k.status === "revoked" || candidateRevoked.has(k.keyId)) break;
            candidateTrusted.push(k.publicKey);
          }
          if (!candidateTrusted.includes(org.publicKey)) {
            throw new Error(`${org.name}'s current key does not chain to the key this wallet pinned`);
          }
          candidateOrgKeys = { directory, chain };
        }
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
      // Persist the bounded recovery proof in encrypted storage before POST /relinks so a retry
      // with the same code recovers the committed transfer even after wallet lock/reopen.
      this.state.meta.pendingRelink = {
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
      this.touch("meta", "wallet");
      await this.flush();
    } catch (e) {
      // If redeem failed because a previous POST /relinks committed on the server before the
      // response arrived (or before local adoption finished), retry with the persisted rotation.
      if (!matchingSaved) throw e;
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
    }

    const org = ticket.organization;
    const existing = this.state.connections[org.id];
    const res = await this.client(nodeUrl).public.relink({
      payload: { code: normalized, rotation },
    });
    if (res.organization.id !== org.id || res.subject !== ticket.subject) {
      throw new Error("The organization answered for another link");
    }
    const verifyOrgKeys = existing
      ? candidateOrgKeys
        ? candidateOrgKeys.chain.filter((k) => k.status !== "revoked").map((k) => k.publicKey)
        : this.trustedKeys(org.id)
      : [org.publicKey];
    this.checkLinkResult(res, freshPublicKey, verifyOrgKeys);
    await run(vault.activate(org.id, freshKeyId));

    // Only after the candidate endpoint proved possession of a chained key do we persist its
    // key chain and observed revocations (prevents unauthenticated revocation DoS, CWE-345).
    if (existing && candidateOrgKeys) {
      const mergedRevoked = new Set<string>([
        ...(existing.revokedOrgKeys ?? []),
        ...candidateOrgKeys.directory.keys.filter((k) => k.status === "revoked").map((k) => k.keyId),
      ]);
      if (mergedRevoked.size > (existing.revokedOrgKeys?.length ?? 0)) {
        existing.revokedOrgKeys = [...mergedRevoked] as Connection["revokedOrgKeys"];
      }
      this.setOrgChain(org.id, candidateOrgKeys.chain);
      this.orgKeysCheckedAt.set(org.id, Date.now());
    }

    const conn: Connection = {
      ...(existing ?? {
        organizationId: org.id,
        organizationKey: org.publicKey,
        discovery: { include: [], exclude: [] },
        lastSyncedAt: null,
      }),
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
    };
    this.state.connections[org.id] = conn;
    this.touch("connections", org.id);
    if (!existing) {
      // On a fresh phone without a backup, authenticate non-revoked retired clinic predecessors
      // backwards from the pinned active key via dual-signed rotations so historical patient key
      // link statements (and grants) from before a clinic key rotation verify cleanly.
      const freshChain = await this.buildFreshOrgChain(nodeUrl, org.id, org.publicKey);
      this.setOrgChain(org.id, freshChain);
      this.state.cursors[org.id] = { cursor: 0, lastNewsSeq: null };
      this.touch("cursors", org.id);
    }
    // Reconcile the organization's authoritative consent state BEFORE adopting K'_O, so grants
    // accepted before a device loss or after a stale backup are visible, revocable, and never undone.
    const currentVaultKeys = await run(vault.keys);
    this.reconcileRelinkConsent(conn, res, currentVaultKeys);
    await this.adoptNewKey(conn);
    // Clear the persisted recovery proof atomically in the same transaction that commits `conn`.
    if (this.state.meta.pendingRelink?.codeHash === codeHash) {
      this.state.meta.pendingRelink = null;
      this.touch("meta", "wallet");
    }
    await this.flush();
    try {
      await this.sync();
    } catch {
      // Re-linked: whatever failed is retried on the next sync.
    }
    return conn;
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
    const activeKeyId = this.crypto.keyIdOf(activePublicKey);
    const fallback: ChainedOrgKey[] = [
      { keyId: activeKeyId, publicKey: activePublicKey, status: "active", rotation: null },
    ];
    let directory: OrganizationKeys;
    try {
      directory = await this.client(nodeUrl).public.organizationKeys({ params: { organizationId } });
    } catch {
      return fallback;
    }
    const keyById = new Map(directory.keys.map((k) => [k.keyId, k]));
    const chainReversed: ChainedOrgKey[] = [
      { keyId: activeKeyId, publicKey: activePublicKey, status: "active", rotation: null },
    ];
    const seen = new Set<string>([activeKeyId]);
    let currentKeyId = activeKeyId;
    let currentPublicKey = activePublicKey;
    for (;;) {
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
          if (prevInfo?.status !== "retired") continue;
          if (verifyOrgKeyRotation(this.crypto, rot, prevInfo.publicKey)) {
            if (matchedPrev && matchedPrev.keyId !== prevInfo.keyId) return fallback;
            matchedPrev = { keyId: prevInfo.keyId, publicKey: prevInfo.publicKey, rotation: rot };
          }
        }
      }
      if (!matchedPrev) break;
      // Attach the verified rotation onto the successor entry and prepend the retired predecessor.
      const head = chainReversed[chainReversed.length - 1] as ChainedOrgKey;
      chainReversed[chainReversed.length - 1] = { ...head, rotation: matchedPrev.rotation };
      seen.add(matchedPrev.keyId);
      chainReversed.push({
        keyId: matchedPrev.keyId,
        publicKey: matchedPrev.publicKey,
        status: "retired",
        rotation: null,
      });
      currentKeyId = matchedPrev.keyId;
      currentPublicKey = matchedPrev.publicKey;
    }
    return chainReversed.reverse();
  }

  /**
   * Reconciles grants and access requests returned atomically by `POST /relinks` so a new device
   * without a backup (or with a stale backup) sees every accepted grant and can revoke or replace
   * it under `K'_O` (ADR-0010 §4). Every grant and revocation is signature-checked against verified
   * patient keys (local vault history and organization-signed historical link statements) before
   * being stored or treated as verified.
   */
  private reconcileRelinkConsent(conn: Connection, res: RelinkResult, vaultKeys: readonly VaultKeyInfo[]): void {
    const trustedOrg = this.trustedKeys(conn.organizationId);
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
    const signedByPatient = (signed: Signed<Typed>): boolean => {
      for (const pk of verifiedPatientKeys) {
        if (isSignedBy(this.crypto, signed, pk)) return true;
      }
      return false;
    };

    const grantByRequest = new Map<string, string>();
    for (const rg of res.grants) {
      const g = rg.grant;
      if (g.body.grantee.organizationId !== conn.organizationId || g.body.patientRef !== conn.subject) continue;
      if (!signedByPatient(g)) continue;
      const verifiedRevocation = rg.revocation && signedByPatient(rg.revocation) ? rg.revocation : null;
      if (g.body.sourceRequestId) grantByRequest.set(g.body.sourceRequestId, g.body.id);
      const local = this.state.grants[g.body.id];
      this.state.grants[g.body.id] = {
        grant: g,
        appliedAt: rg.appliedAt,
        revocation: verifiedRevocation ?? local?.revocation ?? null,
        revocationAppliedAt: verifiedRevocation
          ? (rg.revocationAppliedAt ?? local?.revocationAppliedAt ?? null)
          : (local?.revocationAppliedAt ?? null),
        replacedBy: rg.replacedBy ?? local?.replacedBy ?? null,
        delivered: local?.delivered ?? [],
      };
      this.touchGrant(g.body.id);
    }
    for (const rr of res.requests) {
      const r = rr.request;
      if (r.body.organizationId !== conn.organizationId || r.body.patientRef !== conn.subject) continue;
      if (!this.signedByOrg(conn.organizationId, r)) continue;
      const local = this.state.requests[r.body.id];
      const mappedState = rr.status === "granted" ? "approved" : rr.status;
      // Preserve an unacknowledged local decline while the node still reports the request pending
      // so `adoptNewKey` re-signs and submits it under K'_O.
      const keepQueuedDecline = mappedState === "pending" && Boolean(local?.decline && !local.declineAppliedAt);
      this.state.requests[r.body.id] = {
        request: r,
        state: keepQueuedDecline ? "declined" : mappedState,
        decidedAt: keepQueuedDecline ? (local?.decidedAt ?? null) : (rr.decidedAt ?? local?.decidedAt ?? null),
        // Never keep a stale local grantId when the clinic already declined the request, so
        // adoptNewKey's undoGrant cleanup cannot reopen a declined request.
        grantId: mappedState === "declined" ? null : (grantByRequest.get(r.body.id) ?? local?.grantId ?? null),
        decline: keepQueuedDecline || mappedState === "declined" ? (local?.decline ?? null) : null,
        declineAppliedAt: keepQueuedDecline
          ? null
          : mappedState === "declined"
            ? (rr.decidedAt ?? local?.declineAppliedAt ?? null)
            : null,
      };
      this.touch("requests", r.body.id);
    }
  }

  /**
   * After a key rotation, nothing signed by K_O is accepted at the organization any more
   * (ADR-0010 §4). Decisions the node never acknowledged are carried over to K'_O: a pending
   * revocation or decline is signed again, an unacknowledged grant is withdrawn (its request
   * re-opens), and delivery bindings are re-signed on the next delivery.
   */
  private async adoptNewKey(conn: Connection): Promise<void> {
    for (const g of Object.values(this.state.grants)) {
      if (g.grant.body.grantee.organizationId !== conn.organizationId) continue;
      if (!g.appliedAt && !g.revocation) {
        await this.undoGrant(g);
        continue;
      }
      if (g.revocation && !g.revocationAppliedAt) {
        g.revocation = await this.signAs(conn, {
          ...g.revocation.body,
          patientRef: conn.subject,
          issuedAt: this.now(),
        });
        this.touchGrant(g.grant.body.id);
      }
    }
    for (const r of Object.values(this.state.requests)) {
      if (r.request.body.organizationId !== conn.organizationId || !r.decline || r.declineAppliedAt) continue;
      r.decline = await this.signAs(conn, { ...r.decline.body, patientRef: conn.subject, issuedAt: this.now() });
      this.touch("requests", r.request.body.id);
    }
    for (const key of Object.keys(this.state.bindings)) {
      const b = this.state.bindings[key];
      if (
        b &&
        (b.body.source.organizationId === conn.organizationId || b.body.target.organizationId === conn.organizationId)
      ) {
        delete this.state.bindings[key];
        this.touch("bindings", key);
      }
    }
  }

  /**
   * Remote kill (ADR-0010 §4): revokes the device credentials at an organization, signed with the
   * link's current key as restored from a backup. Used before any new device is set up.
   */
  async revokeLostDevice(organizationId: string): Promise<{ revokedAt: string }> {
    this.assertOpen();
    const conn = this.connection(organizationId);
    const body: DeviceRevocation = {
      type: "device-revocation",
      organizationId: conn.organizationId,
      subject: conn.subject,
      linkGeneration: conn.linkGeneration,
      issuedAt: this.now(),
    };
    const revocation = await this.signAs(conn, body, { allowRetired: true });
    const res = await this.client(conn.nodeUrl).public.revokeDevice({ payload: { revocation } });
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

  // ── Organization keys (ADR-0010 §1) ───────────────────────────────────

  private trustedKeys(organizationId: string): PublicKey[] {
    const revoked = new Set<string>(this.state.connections[organizationId]?.revokedOrgKeys ?? []);
    const chain = this.state.orgKeys[organizationId];
    if (chain?.length) {
      // Stop at the first revoked key so downstream keys are never trusted through a broken chain.
      const trusted: PublicKey[] = [];
      for (const k of chain) {
        if (k.status === "revoked" || revoked.has(k.keyId)) break;
        trusted.push(k.publicKey);
      }
      return trusted;
    }
    const pinned = this.state.connections[organizationId]?.organizationKey;
    return pinned && !revoked.has(this.crypto.keyIdOf(pinned)) ? [pinned] : [];
  }

  private signedByOrg(organizationId: string, signed: Signed<Typed>): boolean {
    return this.trustedKeys(organizationId).some((k) => isSignedBy(this.crypto, signed, k));
  }

  private setOrgChain(organizationId: string, chain: ChainedOrgKey[]): void {
    const before = this.state.orgKeys[organizationId] ?? [];
    const same =
      before.length === chain.length &&
      before.every((k, i) => k.keyId === chain[i]?.keyId && k.status === chain[i]?.status);
    if (same) return;
    for (const k of before) this.touch("orgKeys", compositeKey(organizationId, k.keyId));
    this.state.orgKeys[organizationId] = chain;
    for (const k of chain) this.touch("orgKeys", compositeKey(organizationId, k.keyId));
  }

  /** Re-reads the organization's key directory and follows its rotations from the pinned key. */
  private async refreshOrgKeys(conn: Connection, force = false, nodeUrl = conn.nodeUrl): Promise<void> {
    const last = this.orgKeysCheckedAt.get(conn.organizationId) ?? 0;
    if (!force && Date.now() - last < ORG_KEYS_REFRESH_MS) return;
    const directory: OrganizationKeys = await this.client(nodeUrl).public.organizationKeys({
      params: { organizationId: conn.organizationId },
    });
    this.orgKeysCheckedAt.set(conn.organizationId, Date.now());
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
      conn.revokedOrgKeys = [...persisted] as Connection["revokedOrgKeys"];
      this.touch("connections", conn.organizationId);
      // Persist newly observed revocations immediately, before chain follow or checkpoint validation
      // can fail and exit `pull()`, so revocations survive close/reopen even on rejected syncs.
      await this.flush();
    }
    const chain = followOrgKeyChain(
      this.crypto,
      conn.organizationId,
      conn.organizationKey,
      directory.rotations,
      revoked,
    );
    this.setOrgChain(conn.organizationId, chain);
  }

  // ── Sync ──────────────────────────────────────────────────────────────

  /**
   * Pulls every feed, then does the follow-up work the patient app owns:
   * retrying unacknowledged revocations, refreshing discovery manifests, and
   * delivering to active grants (a grant is a subscription for its lifetime).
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
    for (const g of Object.values(this.state.grants)) {
      if (g.revocation && !g.revocationAppliedAt && active(g.grant.body.grantee.organizationId)) {
        await attempt(() => this.submitRevocation(g));
      }
    }
    // Per organization: the node's signed time at which its whole feed was read.
    const readAt = new Map<string, string>();
    for (const conn of this.connections()) {
      if (conn.status !== "active") continue;
      await attempt(async () => {
        readAt.set(conn.organizationId, await this.pull(conn));
      });
    }
    for (const g of Object.values(this.state.grants)) {
      if (!active(g.grant.body.grantee.organizationId)) continue;
      if (this.grantStatus(g) === "pending") {
        await attempt(() => this.submitGrant(g));
        continue;
      }
      // Never acknowledged in a feed the node read for us at or after the grant's expiry: the node
      // acks in the same transaction it applies a grant, refuses expired ones, and serializes both
      // with feed reads, so this grant never took effect and never can.
      const nodeTime = readAt.get(g.grant.body.grantee.organizationId);
      const neverApplied =
        !g.appliedAt && nodeTime !== undefined && Date.parse(nodeTime) >= Date.parse(g.grant.body.expiresAt);
      // Revoked or not, it never existed at the node: forget it, re-open its request and
      // restore any grant it was meant to replace.
      if (neverApplied) await attempt(() => this.undoGrant(g));
    }
    // A grant acknowledged in this pull may have a revocation waiting on it.
    for (const g of Object.values(this.state.grants)) {
      if (g.revocation && !g.revocationAppliedAt && g.appliedAt && active(g.grant.body.grantee.organizationId)) {
        await attempt(() => this.submitRevocation(g));
      }
    }
    for (const r of Object.values(this.state.requests)) {
      if (r.decline && !r.declineAppliedAt && active(r.request.body.organizationId)) {
        await attempt(() => this.submitDecline(r));
      }
    }
    for (const conn of this.connections()) {
      if (conn.status === "active") await attempt(() => this.refreshManifest(conn.organizationId));
    }
    for (const g of this.grants()) {
      if (g.status === "active" && active(g.grant.body.grantee.organizationId)) {
        await attempt(() => this.deliver(g.grant.body.id));
      }
    }
    if (errors.length) throw new Error([...new Set(errors)].join("; "));
  }

  /** Reads the whole feed; returns the node's signed time for the final page. */
  private async pull(conn: Connection): Promise<string> {
    const client = this.deviceClient(conn);
    await this.refreshOrgKeys(conn).catch(() => undefined);
    for (;;) {
      const cursor = this.state.cursors[conn.organizationId] ?? { cursor: 0, lastNewsSeq: null };
      const res = await this.asDevice(conn, () => client.device.feed({ query: { after: cursor.cursor } }));
      const checkpointOk = () =>
        res.checkpoint.body.organizationId === conn.organizationId &&
        this.signedByOrg(conn.organizationId, res.checkpoint);
      // A checkpoint by a key this wallet has not seen yet: follow the rotation chain, then check again.
      if (!checkpointOk()) await this.refreshOrgKeys(conn, true);
      if (!checkpointOk()) throw new Error(`Audit checkpoint from ${conn.organizationName} does not verify`);
      for (const [i, entry] of res.entries.entries()) {
        this.apply(conn, entry);
        // ML-DSA-87 verification is synchronous and slow on Hermes: let the UI run between chunks.
        if (i % VERIFY_CHUNK === VERIFY_CHUNK - 1) await yieldToEventLoop();
      }
      const now = this.now();
      this.polledAt.set(conn.organizationId, now);
      if (res.entries.length > 0) {
        // Keep every distinct checkpoint that brought news (ADR-0002 §5), deduplicating identical witnesses.
        const existing = this.state.checkpoints[conn.organizationId] ?? [];
        const cpKey = checkpointKey(conn.organizationId, res.checkpoint);
        const already = existing.some((c) => checkpointKey(conn.organizationId, c) === cpKey);
        const kept = already ? existing : [...existing, res.checkpoint];
        for (const dropped of kept.slice(0, Math.max(0, kept.length - MAX_CHECKPOINTS))) {
          this.touch("checkpoints", checkpointKey(conn.organizationId, dropped));
        }
        this.state.checkpoints[conn.organizationId] = kept.slice(-MAX_CHECKPOINTS);
        this.touch("checkpoints", cpKey);
        this.state.cursors[conn.organizationId] = {
          cursor: res.entries.at(-1)?.seq ?? cursor.cursor,
          lastNewsSeq: res.checkpoint.body.seq,
        };
        this.touch("cursors", conn.organizationId);
        conn.lastSyncedAt = now;
        this.touch("connections", conn.organizationId);
        this.latestCheckpoint.delete(conn.organizationId);
      } else {
        // An empty poll changes nothing stored: its checkpoint stays in memory (zero writes).
        this.latestCheckpoint.set(conn.organizationId, res.checkpoint);
      }
      await this.flush();
      if (res.entries.length < FEED_PAGE) return res.checkpoint.body.at;
    }
  }

  private apply(conn: Connection, entry: FeedEntry): void {
    switch (entry.kind) {
      case "record-version": {
        const v = entry.payload;
        const h = v.header.body;
        // Only accept records signed by the organization's chain, about this patient's subject there.
        if (h.organizationId !== conn.organizationId || h.subject !== conn.subject) return;
        if (!this.trustedKeys(conn.organizationId).some((k) => verifyRecordVersion(this.crypto, v, k))) return;
        // Version IDs are unique per author: another organization can never replace this one's record.
        const held = this.state.records[h.versionId];
        if (held && held.version.header.body.organizationId !== h.organizationId) return;
        this.state.records[h.versionId] = { version: v, sourceOrganizationId: conn.organizationId };
        this.touch("records", h.versionId);
        return;
      }
      case "access-request": {
        const r = entry.payload;
        if (r.body.organizationId !== conn.organizationId || r.body.patientRef !== conn.subject) return;
        if (!this.signedByOrg(conn.organizationId, r)) return;
        if (this.state.requests[r.body.id]) return;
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

  // ── Discovery ─────────────────────────────────────────────────────────

  async setDiscoveryPreferences(organizationId: string, prefs: { include: CategoryId[]; exclude: CategoryId[] }) {
    this.assertOpen();
    this.connection(organizationId).discovery = prefs;
    this.touch("connections", organizationId);
    await this.flush();
    await this.refreshManifest(organizationId, true);
  }

  /** Publishes the manifest if its categories changed (ADR-0003 §3). */
  private async refreshManifest(organizationId: string, force = false): Promise<void> {
    const conn = this.connection(organizationId);
    if (conn.status !== "active") return;
    const categories = manifestCategories(this.heldSummaries(), conn.organizationId, conn.discovery);
    const same =
      conn.manifest?.acknowledged &&
      conn.manifest.categories.length === categories.length &&
      conn.manifest.categories.every((c, i) => c === categories[i]);
    if (same && !force) return;
    // Strictly increasing per organization: reserve before awaiting signAs so overlapping
    // refreshes never share an issuedAt and a stale response cannot acknowledge a newer manifest.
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

  // ── Consent ───────────────────────────────────────────────────────────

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

  /** Approves (fully or partially) a request: signs a grant with K_B and submits it (ADR-0003 §5). */
  async approve(requestId: string, choices: ApprovalChoices): Promise<GrantId> {
    return this.withRequestLock(requestId, async () => {
      const stored = this.request(requestId);
      if (stored.state !== "pending") throw new Error(`Request is already ${stored.state}`);
      const r = stored.request.body;
      // An approval can narrow a request, never widen it (§5 "partially approve").
      if (choices.durationDays > r.requestedDurationDays) {
        throw new Error(`The clinic asked for ${r.requestedDurationDays} days at most`);
      }
      if (r.categories.length > 0 && choices.categories.some((c) => !r.categories.includes(c))) {
        throw new Error("Only categories the clinic asked for can be shared in answer to this request");
      }
      if (choices.includeSensitive.some((l) => !r.sensitivityScopes.includes(l))) {
        throw new Error("Only sensitive scopes the clinic asked for can be included");
      }
      return this.issueGrant(r.organizationId, choices, r.purpose, {
        sourceRequestId: r.id,
        clinicianId: choices.requesterOnly ? r.requester.clinicianId : undefined,
      });
    });
  }

  /** A grant without a request, e.g. "share my allergies with this clinic". */
  async share(organizationId: string, choices: ApprovalChoices, purpose: Purpose): Promise<GrantId> {
    return this.issueGrant(organizationId, choices, purpose, {});
  }

  /** Changes a grant by replacing it (ADR-0003 §5 `replaces`). */
  async replace(grantId: string, choices: ApprovalChoices): Promise<GrantId> {
    const old = this.grant(grantId);
    const g = old.grant.body;
    return this.issueGrant(g.grantee.organizationId, choices, g.purpose, {
      replaces: g.id,
      clinicianId: choices.requesterOnly ? g.grantee.clinicianId : undefined,
    });
  }

  private async issueGrant(
    organizationId: string,
    choices: ApprovalChoices,
    purpose: Purpose,
    extra: { sourceRequestId?: RequestId; replaces?: GrantId; clinicianId?: ClinicianId | undefined },
  ): Promise<GrantId> {
    this.assertOpen();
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
    // A replacement counts locally from the moment it is signed (ADR-0003 §5 rule 2).
    if (extra.replaces) {
      this.grant(extra.replaces).replacedBy = grant.body.id;
      this.touchGrant(extra.replaces);
    }
    await this.flush();
    try {
      await this.submitGrant(stored);
      await this.deliver(grant.body.id);
    } catch (e) {
      if (isRejection(e)) throw e;
      // Unreachable node: the grant stays pending and is retried on the next sync.
    }
    return grant.body.id;
  }

  /** Submits a signed grant. If the node refuses it outright, the local decision is undone. */
  private async submitGrant(g: StoredGrant): Promise<void> {
    if (g.revocation) return; // Cancelled before it reached the node.
    const conn = this.connection(g.grant.body.grantee.organizationId);
    try {
      const res = await this.asDevice(conn, () =>
        this.deviceClient(conn).device.submitGrant({ payload: { grant: g.grant } }),
      );
      g.appliedAt = res.appliedAt;
      this.touchGrant(g.grant.body.id);
    } catch (e) {
      if (!isRejection(e) || isUnauthorized(e)) throw e;
      await this.undoGrant(g);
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

  /** Forgets a grant that never took effect at the node, re-opening what it answered. */
  private async undoGrant(g: StoredGrant): Promise<void> {
    const id = g.grant.body.id;
    delete this.state.grants[id];
    this.touchGrant(id);
    const request = g.grant.body.sourceRequestId ? this.state.requests[g.grant.body.sourceRequestId] : undefined;
    if (request?.grantId === id && request.state === "approved") {
      Object.assign(request, { state: "pending", decidedAt: null, grantId: null });
      this.touch("requests", request.request.body.id);
    }
    const replaced = g.grant.body.replaces ? this.state.grants[g.grant.body.replaces] : undefined;
    if (replaced?.replacedBy === id) {
      replaced.replacedBy = null;
      this.touchGrant(replaced.grant.body.id);
    }
    await this.flush();
  }

  async decline(requestId: string): Promise<void> {
    return this.withRequestLock(requestId, async () => {
      this.assertOpen();
      const stored = this.request(requestId);
      if (stored.state !== "pending") throw new Error(`Request is already ${stored.state}`);
      const r = stored.request.body;
      const conn = this.activeConnection(r.organizationId);
      const decline: Signed<RequestDecline> = await this.signAs(conn, {
        type: "request-decline",
        requestId: r.id,
        organizationId: r.organizationId,
        patientRef: conn.subject,
        issuedAt: this.now(),
      });
      stored.state = "declined";
      stored.decidedAt = decline.body.issuedAt;
      stored.decline = decline;
      this.touch("requests", requestId);
      await this.flush();
      try {
        await this.submitDecline(stored);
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
   * the node enforces it once it has durably applied it (ADR-0002 §3). If the
   * node can't be reached, the revocation stays pending and is retried on sync.
   * After a re-link, K'_O revokes grants that K_O signed (ADR-0010 §4).
   */
  async revoke(grantId: string): Promise<{ applied: boolean; sealed: string[]; deleted: string[] }> {
    this.assertOpen();
    const g = this.grant(grantId);
    if (!g.revocation) {
      const conn = this.activeConnection(g.grant.body.grantee.organizationId);
      const revocation: Signed<Revocation> = await this.signAs(conn, {
        type: "revocation",
        grantId: g.grant.body.id,
        patientRef: conn.subject,
        issuedAt: this.now(),
      });
      g.revocation = revocation;
      this.touchGrant(grantId);
      await this.flush();
    }
    try {
      const res = await this.submitRevocation(g);
      return { applied: g.revocationAppliedAt !== null, ...res };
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

  // ── Delivery ──────────────────────────────────────────────────────────

  /**
   * The evaluation context as the app sees it (ADR-0003 §5). Every fact in it was verified when the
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
   * yet (ADR-0003 §6). The app filters with `grantCovers`; the node checks again.
   */
  async deliver(
    grantId: string,
  ): Promise<{ accepted: string[]; rejected: { versionId: string; reasons: string[] }[] }> {
    this.assertOpen();
    const g = this.grant(grantId);
    if (this.grantStatus(g) !== "active") return { accepted: [], rejected: [] };
    const target = this.connection(g.grant.body.grantee.organizationId);
    if (target.status !== "active") return { accepted: [], rejected: [] };
    const ctx = this.context();
    const holdings = this.state.holdings[target.organizationId] ?? {};
    const bundles: DeliveryBundle[] = [];
    for (const r of this.records()) {
      const h = r.version.header.body;
      if (g.delivered.includes(h.versionId) || holdings[h.versionId] === "held") continue;
      const source = this.state.connections[h.organizationId];
      if (!source || source.organizationId === target.organizationId || source.status !== "active") continue;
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
    await this.flush();
    for (const batch of deliveryBatches(bundles)) {
      // Re-check right before sending: a revocation may have been signed meanwhile.
      if (this.grantStatus(g) !== "active") break;
      const res = await this.asDevice(target, () =>
        this.deviceClient(target).device.deliver({ payload: { grantId: g.grant.body.id, bundles: batch } }),
      );
      g.delivered = [...new Set([...g.delivered, ...res.accepted])];
      this.touchGrant(g.grant.body.id);
      for (const v of res.accepted) this.setHolding(target.organizationId, v, "held");
      await this.flush();
      result.accepted.push(...res.accepted);
      result.rejected.push(...res.rejected.map((r) => ({ versionId: r.versionId, reasons: [...r.reasons] })));
    }
    return result;
  }

  // ── Attachments ───────────────────────────────────────────────────────

  /** Stores a file encrypted under its own key (ADR-0010 §2); the key is kept in the wallet row. */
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

  async removeAttachment(id: string): Promise<void> {
    this.assertOpen();
    if (!this.state.attachments[id]) return;
    delete this.state.attachments[id];
    this.touch("attachments", id);
    await this.flush();
    await run(this.services.attachments.remove(id));
  }

  /** Records wallet-level facts (recovery code changes, backups) shown in the settings screen. */
  async updateMeta(changes: Partial<WalletMeta>): Promise<void> {
    this.assertOpen();
    Object.assign(this.state.meta, changes);
    this.touch("meta", "wallet");
    await this.flush();
  }

  /** The services, for the backup writer in this package. */
  get internals(): { readonly services: WalletServices; readonly state: Readonly<WalletState> } {
    return { services: this.services, state: this.state };
  }

  // ── Internals ─────────────────────────────────────────────────────────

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
    return createClient({ baseUrl, fetch: this.fetchWithTimeout });
  }

  private deviceClient(conn: Connection): Client {
    if (!conn.deviceToken) throw new Error(`${conn.organizationName} must be re-linked first`);
    assertSafeNodeUrl(conn.nodeUrl);
    return createClient({ baseUrl: conn.nodeUrl, token: conn.deviceToken, fetch: this.fetchWithTimeout });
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
      // Raw bytes: decoding here would hide invalid UTF-8 from the strict parser.
      const body = await res.arrayBuffer();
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
    this.touch("grants", id);
    this.touch("revocations", id);
  }

  private saving: Promise<void> = Promise.resolve();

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

/** The organization a freshly generated link key belongs to until the link names one. */
const UNBOUND = OrganizationId.make("glanis:unbound");

const normalizeCode = (code: string) => code.trim().toUpperCase();

const isUnauthorized = (e: unknown) => e instanceof ApiError && e.status === 401;
