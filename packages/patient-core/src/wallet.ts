import { ApiError, type Client, createClient, type FeedEntry } from "@glanis/api-contract";
import {
  type AuditEvent,
  type CategoryId,
  type ClinicianId,
  type ClinicianLabel,
  type CryptoShape,
  type DeliveryBinding,
  type DeliveryBundle,
  type DiscoveryManifest,
  discoverableCategories,
  type EvaluationContext,
  evaluateGrant,
  type Grant,
  GrantId,
  type HeldRecordSummary,
  isSignedBy,
  makeCryptoNoble,
  manifestCategories,
  newId,
  OrganizationId,
  type Purpose,
  preselectedCategories,
  type RequestDecline,
  type RequestId,
  type Revocation,
  type Signed,
  sign,
  TAXONOMY_VERSION,
  utf8Encode,
  verifyLinkStatement,
  verifyRecordVersion,
  type WithheldWarning,
  withheldWarnings,
} from "@glanis/domain";
import {
  type Connection,
  emptyWallet,
  type HoldingState,
  type StoredGrant,
  type StoredRequest,
  type WalletState,
} from "./state";
import type { WalletStorage } from "./storage";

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

/** One shared noble instance, so its verification cache serves every wallet in the process. */
let defaultCrypto: CryptoShape | undefined;

const DAY_MS = 86_400_000;
const MAX_CHECKPOINTS = 1000;
const FEED_PAGE = 500;
const REQUEST_TIMEOUT_MS = 15_000;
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

/** The node answered and refused (4xx): retrying the same object will not help. */
function isRejection(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500;
}

/**
 * The patient's side of Glanis (ADR-0002, ADR-0003): a local replica of every
 * linked organization's records, the patient's keys, and every consent decision.
 * Platform-agnostic: the app supplies storage and fetch.
 */
export class PatientWallet {
  private readonly crypto: CryptoShape;

  private constructor(
    private state: WalletState,
    private readonly storage: WalletStorage,
    private readonly options: WalletOptions,
  ) {
    defaultCrypto ??= options.crypto ? undefined : makeCryptoNoble();
    this.crypto = options.crypto ?? (defaultCrypto as CryptoShape);
  }

  static async open(storage: WalletStorage, options: WalletOptions = {}): Promise<PatientWallet> {
    const stored = await storage.load();
    // Wallets older than format 2 hold Ed25519 keys and records that no longer verify (ADR-0009 §8).
    const state = stored && (stored as { format: unknown }).format === emptyWallet().format ? stored : emptyWallet();
    return new PatientWallet(state, storage, options);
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

  // ── Linking and sync ──────────────────────────────────────────────────

  /** Links to an organization with a one-time code (ADR-0007), creating a fresh key K_O. */
  async link(nodeUrl: string, code: string): Promise<Connection> {
    const keys = this.crypto.generateSigningKeyPair();
    const res = await this.client(nodeUrl).public.link({
      payload: { code: code.trim().toUpperCase(), patientKey: keys.publicKey },
    });
    const org = res.organization;
    if (this.state.connections[org.id]) throw new Error(`Already linked to ${org.name}`);
    const ok =
      verifyLinkStatement(this.crypto, res.linkStatement, org.publicKey, {
        organizationId: org.id,
        subject: res.subject,
      }) && res.linkStatement.body.patientKey === keys.publicKey;
    if (!ok) throw new Error("The organization's link statement does not verify");
    const conn: Connection = {
      organizationId: org.id,
      organizationName: org.name,
      organizationKey: org.publicKey,
      nodeUrl,
      nodeId: res.nodeId,
      subject: res.subject,
      keys,
      linkStatement: res.linkStatement,
      deviceToken: res.deviceToken,
      cursor: 0,
      lastSyncedAt: null,
      checkpoints: [],
      discovery: { include: [], exclude: [] },
      manifest: null,
    };
    this.state.connections[org.id] = conn;
    await this.persist();
    await this.sync();
    return conn;
  }

  /**
   * Pulls every feed, then does the follow-up work the patient app owns:
   * retrying unacknowledged revocations, refreshing discovery manifests, and
   * delivering to active grants (a grant is a subscription for its lifetime).
   */
  async sync(): Promise<void> {
    // Each step is attempted independently: one unreachable organization must
    // not hold back another's revocation or deliveries.
    const errors: string[] = [];
    const attempt = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    };
    // Revocations first: they stop sharing and don't depend on a fresh feed.
    for (const g of Object.values(this.state.grants)) {
      if (g.revocation && !g.revocationAppliedAt) await attempt(() => this.submitRevocation(g));
    }
    // Per organization: the node's signed time at which its whole feed was read.
    const readAt = new Map<string, string>();
    for (const conn of this.connections()) {
      await attempt(async () => {
        readAt.set(conn.organizationId, await this.pull(conn));
      });
    }
    for (const g of Object.values(this.state.grants)) {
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
      if (neverApplied) await this.undoGrant(g);
    }
    // A grant acknowledged in this pull may have a revocation waiting on it.
    for (const g of Object.values(this.state.grants)) {
      if (g.revocation && !g.revocationAppliedAt && g.appliedAt) await attempt(() => this.submitRevocation(g));
    }
    for (const r of Object.values(this.state.requests)) {
      if (r.decline && !r.declineAppliedAt) await attempt(() => this.submitDecline(r));
    }
    for (const conn of this.connections()) await attempt(() => this.refreshManifest(conn.organizationId));
    for (const g of this.grants()) {
      if (g.status === "active") await attempt(() => this.deliver(g.grant.body.id));
    }
    if (errors.length) throw new Error([...new Set(errors)].join("; "));
  }

  /** Reads the whole feed; returns the node's signed time for the final page. */
  private async pull(conn: Connection): Promise<string> {
    const client = this.deviceClient(conn);
    for (;;) {
      const res = await client.device.feed({ query: { after: conn.cursor } });
      if (
        !isSignedBy(this.crypto, res.checkpoint, conn.organizationKey) ||
        res.checkpoint.body.organizationId !== conn.organizationId
      ) {
        throw new Error(`Audit checkpoint from ${conn.organizationName} does not verify`);
      }
      for (const [i, entry] of res.entries.entries()) {
        this.apply(conn, entry);
        // ML-DSA-87 verification is synchronous and slow on Hermes: let the UI run between chunks.
        if (i % VERIFY_CHUNK === VERIFY_CHUNK - 1) await yieldToEventLoop();
      }
      // Keep a checkpoint for every batch that brought news, plus the latest: polling alone must
      // not push older evidence out (ADR-0002 §5).
      const kept =
        conn.checkpoints.at(-1)?.body.seq === conn.lastNewsSeq ? conn.checkpoints : conn.checkpoints.slice(0, -1);
      conn.checkpoints = [...kept, res.checkpoint].slice(-MAX_CHECKPOINTS);
      if (res.entries.length) conn.lastNewsSeq = res.checkpoint.body.seq;
      if (res.entries.length) conn.cursor = res.entries.at(-1)?.seq ?? conn.cursor;
      conn.lastSyncedAt = this.now();
      await this.persist();
      if (res.entries.length < FEED_PAGE) return res.checkpoint.body.at;
    }
  }

  private apply(conn: Connection, entry: FeedEntry): void {
    switch (entry.kind) {
      case "record-version": {
        const v = entry.payload;
        const h = v.header.body;
        // Only accept records signed by the pinned key, about this patient's subject at that organization.
        if (h.organizationId !== conn.organizationId || h.subject !== conn.subject) return;
        if (!verifyRecordVersion(this.crypto, v, conn.organizationKey)) return;
        // Version IDs are unique per author: another organization can never replace this one's record.
        const held = this.state.records[h.versionId];
        if (held && held.version.header.body.organizationId !== h.organizationId) return;
        this.state.records[h.versionId] = { version: v, sourceOrganizationId: conn.organizationId };
        return;
      }
      case "access-request": {
        const r = entry.payload;
        if (r.body.organizationId !== conn.organizationId || r.body.patientRef !== conn.subject) return;
        if (!isSignedBy(this.crypto, r, conn.organizationKey)) return;
        this.state.requests[r.body.id] ??= {
          request: r,
          state: "pending",
          decidedAt: null,
          grantId: null,
          decline: null,
          declineAppliedAt: null,
        };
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
          if (ownGrant) ownGrant.appliedAt ??= a.appliedAt;
        } else if (a.objectType === "revocation") {
          if (ownGrant?.revocation) ownGrant.revocationAppliedAt ??= a.appliedAt;
        } else if (a.objectType === "decline") {
          if (ownRequest?.decline) ownRequest.declineAppliedAt ??= a.appliedAt;
        } else if (a.objectType === "manifest" && conn.manifest?.issuedAt === a.id) {
          conn.manifest.acknowledged = true;
        }
        return;
      }
      case "audit-event": {
        const e = entry.payload;
        if (e.organizationId !== conn.organizationId) return;
        const log = this.activityLog(conn.organizationId);
        if (!log.some((x) => x.seq === e.seq)) log.push(e);
        const versionId = typeof e.details.versionId === "string" ? e.details.versionId : null;
        const holdings = this.holdingsAt(conn.organizationId);
        if (e.type === "records-delivered" && Array.isArray(e.details.versionIds)) {
          for (const v of e.details.versionIds as string[]) holdings[v] = "held";
        } else if (versionId && e.type === "record-sealed") holdings[versionId] = "sealed";
        else if (versionId && e.type === "record-deleted") holdings[versionId] = "deleted";
        else if (versionId && e.type === "record-unsealed") holdings[versionId] = "held";
        return;
      }
    }
  }

  // ── Discovery ─────────────────────────────────────────────────────────

  async setDiscoveryPreferences(organizationId: string, prefs: { include: CategoryId[]; exclude: CategoryId[] }) {
    this.connection(organizationId).discovery = prefs;
    await this.persist();
    await this.refreshManifest(organizationId, true);
  }

  /** Publishes the manifest if its categories changed (ADR-0003 §3). */
  private async refreshManifest(organizationId: string, force = false): Promise<void> {
    const conn = this.connection(organizationId);
    const categories = manifestCategories(this.heldSummaries(), conn.organizationId, conn.discovery);
    const same =
      conn.manifest?.acknowledged &&
      conn.manifest.categories.length === categories.length &&
      conn.manifest.categories.every((c, i) => c === categories[i]);
    if (same && !force) return;
    // Strictly increasing per organization: the node applies manifests in issue order.
    const previous = conn.manifest ? Date.parse(conn.manifest.issuedAt) : 0;
    const issuedAt = new Date(Math.max(Date.parse(this.now()), previous + 1)).toISOString();
    const manifest: Signed<DiscoveryManifest> = sign(
      this.crypto,
      {
        type: "discovery-manifest",
        organizationId: conn.organizationId,
        patientRef: conn.subject,
        taxonomyVersion: TAXONOMY_VERSION,
        categories,
        issuedAt,
      },
      conn.keys.seed,
    );
    // Reserve this issue time before sending, so an overlapping refresh can't reuse it.
    conn.manifest = { categories, issuedAt, acknowledged: false };
    await this.persist();
    await this.deviceClient(conn).device.putManifest({ payload: { manifest } });
    // A late response must not mark a newer manifest as acknowledged.
    if (conn.manifest?.issuedAt === issuedAt) conn.manifest.acknowledged = true;
    await this.persist();
  }

  // ── Consent ───────────────────────────────────────────────────────────

  /** Approves (fully or partially) a request: signs a grant with K_B and submits it (ADR-0003 §5). */
  async approve(requestId: string, choices: ApprovalChoices): Promise<GrantId> {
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
    if (choices.categories.length === 0) throw new Error("Choose at least one category");
    if (!(choices.durationDays > 0)) throw new Error("A grant must expire");
    const conn = this.connection(organizationId);
    const issuedAt = this.now();
    const grantee = conn.organizationId;
    const grant: Signed<Grant> = sign(
      this.crypto,
      {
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
      },
      conn.keys.seed,
    );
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
    if (extra.sourceRequestId) {
      const request = this.request(extra.sourceRequestId);
      request.state = "approved";
      request.decidedAt = issuedAt;
      request.grantId = grant.body.id;
    }
    // A replacement counts locally from the moment it is signed (ADR-0003 §5 rule 2).
    if (extra.replaces) this.grant(extra.replaces).replacedBy = grant.body.id;
    await this.persist();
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
      const res = await this.deviceClient(conn).device.submitGrant({ payload: { grant: g.grant } });
      g.appliedAt = res.appliedAt;
    } catch (e) {
      if (!isRejection(e)) throw e;
      await this.undoGrant(g);
      throw e;
    }
    await this.persist();
    // Revoked while this submission was in flight: make sure the node hears about it.
    if (g.revocation) {
      g.revocationAppliedAt = null;
      await this.submitRevocation(g);
    }
  }

  /** Forgets a grant that never took effect at the node, re-opening what it answered. */
  private async undoGrant(g: StoredGrant): Promise<void> {
    const id = g.grant.body.id;
    delete this.state.grants[id];
    const request = g.grant.body.sourceRequestId ? this.state.requests[g.grant.body.sourceRequestId] : undefined;
    if (request?.grantId === id) Object.assign(request, { state: "pending", decidedAt: null, grantId: null });
    const replaced = g.grant.body.replaces ? this.state.grants[g.grant.body.replaces] : undefined;
    if (replaced?.replacedBy === id) replaced.replacedBy = null;
    await this.persist();
  }

  async decline(requestId: string): Promise<void> {
    const stored = this.request(requestId);
    if (stored.state !== "pending") throw new Error(`Request is already ${stored.state}`);
    const r = stored.request.body;
    const conn = this.connection(r.organizationId);
    const decline: Signed<RequestDecline> = sign(
      this.crypto,
      {
        type: "request-decline",
        requestId: r.id,
        organizationId: r.organizationId,
        patientRef: conn.subject,
        issuedAt: this.now(),
      },
      conn.keys.seed,
    );
    stored.state = "declined";
    stored.decidedAt = decline.body.issuedAt;
    stored.decline = decline;
    await this.persist();
    try {
      await this.submitDecline(stored);
    } catch (e) {
      if (isRejection(e)) throw e;
      // Offline: retried on the next sync.
    }
  }

  private async submitDecline(r: StoredRequest): Promise<void> {
    if (!r.decline) return;
    const conn = this.connection(r.request.body.organizationId);
    try {
      // Replays are idempotent at the node, so a lost response is safe to retry.
      const res = await this.deviceClient(conn).device.submitDecline({ payload: { decline: r.decline } });
      r.declineAppliedAt = res.appliedAt;
    } catch (e) {
      if (!isRejection(e)) throw e;
      // The node refused (e.g. the request was decided otherwise): the decline never took effect.
      Object.assign(r, { state: "pending", decidedAt: null, decline: null });
      await this.persist();
      throw e;
    }
    await this.persist();
  }

  /**
   * Revokes a grant. Sharing stops the moment the revocation is signed here;
   * the node enforces it once it has durably applied it (ADR-0002 §3). If the
   * node can't be reached, the revocation stays pending and is retried on sync.
   */
  async revoke(grantId: string): Promise<{ applied: boolean; sealed: string[]; deleted: string[] }> {
    const g = this.grant(grantId);
    if (!g.revocation) {
      const conn = this.connection(g.grant.body.grantee.organizationId);
      const revocation: Signed<Revocation> = sign(
        this.crypto,
        { type: "revocation", grantId: g.grant.body.id, patientRef: conn.subject, issuedAt: this.now() },
        conn.keys.seed,
      );
      g.revocation = revocation;
      await this.persist();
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
    const conn = this.connection(g.grant.body.grantee.organizationId);
    let res: { readonly appliedAt: string; readonly sealed: readonly string[]; readonly deleted: readonly string[] };
    try {
      res = await this.deviceClient(conn).device.submitRevocation({ payload: { revocation: g.revocation } });
    } catch (e) {
      // 404 for a grant never acknowledged: a submission may still land, so the revocation stays
      // pending. It is re-sent once the grant's acknowledgement arrives, or settles once the
      // grant has expired unacknowledged (see sync).
      if (e instanceof ApiError && e.status === 404 && !g.appliedAt) return { sealed: [], deleted: [] };
      throw e;
    }
    g.revocationAppliedAt = res.appliedAt;
    const holdings = this.holdingsAt(conn.organizationId);
    for (const v of res.sealed) holdings[v] = "sealed";
    for (const v of res.deleted) holdings[v] = "deleted";
    await this.persist();
    return { sealed: [...res.sealed], deleted: [...res.deleted] };
  }

  // ── Delivery ──────────────────────────────────────────────────────────

  /** The evaluation context as the app sees it: its local copy is the latest verified state (ADR-0003 §5). */
  private context(granteeOrganizationId: string): EvaluationContext {
    const conn = this.connection(granteeOrganizationId);
    const grants = Object.values(this.state.grants);
    return {
      crypto: this.crypto,
      now: this.now(),
      organizationKeys: Object.fromEntries(this.connections().map((c) => [c.organizationId, c.organizationKey])),
      granteeLink: conn.linkStatement,
      revocations: grants.flatMap((g) => (g.revocation ? [g.revocation] : [])),
      replacements: grants.map((g) => g.grant).filter((g) => g.body.replaces !== undefined),
      labelAssertions: [],
      restrictions: [],
      restrictionLifts: [],
      supersessions: [],
      statusAssertions: [],
      retractedRecordIds: new Set(),
      knownVersions: this.records().map((r) => r.version),
    };
  }

  private binding(source: Connection, target: Connection): Signed<DeliveryBinding> {
    const key = `${source.organizationId}→${target.organizationId}`;
    const existing = this.state.bindings[key];
    if (existing) return existing;
    const binding = sign(
      this.crypto,
      {
        type: "delivery-binding" as const,
        source: { organizationId: source.organizationId, subject: source.subject, patientKey: source.keys.publicKey },
        target: { organizationId: target.organizationId, subject: target.subject, patientKey: target.keys.publicKey },
        issuedAt: this.now(),
      },
      source.keys.seed,
      target.keys.seed,
    );
    this.state.bindings[key] = binding;
    return binding;
  }

  /**
   * Pushes every record the grant covers that the organization doesn't hold
   * yet (ADR-0003 §6). The app filters with `grantCovers`; the node checks again.
   */
  async deliver(
    grantId: string,
  ): Promise<{ accepted: string[]; rejected: { versionId: string; reasons: string[] }[] }> {
    const g = this.grant(grantId);
    if (this.grantStatus(g) !== "active") return { accepted: [], rejected: [] };
    const target = this.connection(g.grant.body.grantee.organizationId);
    const ctx = this.context(target.organizationId);
    const holdings = this.state.holdings[target.organizationId] ?? {};
    const bundles: DeliveryBundle[] = [];
    for (const r of this.records()) {
      const h = r.version.header.body;
      if (g.delivered.includes(h.versionId) || holdings[h.versionId] === "held") continue;
      const source = this.state.connections[h.organizationId];
      if (!source || source.organizationId === target.organizationId) continue;
      const bundle: DeliveryBundle = {
        version: r.version,
        sourceLink: source.linkStatement,
        binding: this.binding(source, target),
        labelAssertions: [],
        restrictions: [],
      };
      if (evaluateGrant(g.grant, bundle, ctx, "delivery").covered) bundles.push(bundle);
    }
    const result = { accepted: [] as string[], rejected: [] as { versionId: string; reasons: string[] }[] };
    if (bundles.length === 0) return result;
    await this.persist();
    for (const batch of deliveryBatches(bundles)) {
      // Re-check right before sending: a revocation may have been signed meanwhile.
      if (this.grantStatus(g) !== "active") break;
      const res = await this.deviceClient(target).device.deliver({
        payload: { grantId: g.grant.body.id, bundles: batch },
      });
      g.delivered = [...new Set([...g.delivered, ...res.accepted])];
      const held = this.holdingsAt(target.organizationId);
      for (const v of res.accepted) held[v] = "held";
      await this.persist();
      result.accepted.push(...res.accepted);
      result.rejected.push(...res.rejected.map((r) => ({ versionId: r.versionId, reasons: [...r.reasons] })));
    }
    return result;
  }

  // ── Internals ─────────────────────────────────────────────────────────

  private holdingsAt(organizationId: string): Record<string, HoldingState> {
    this.state.holdings[organizationId] ??= {};
    return this.state.holdings[organizationId];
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
    return createClient({ baseUrl, fetch: this.fetchWithTimeout });
  }

  private deviceClient(conn: Connection): Client {
    return createClient({ baseUrl: conn.nodeUrl, token: conn.deviceToken, fetch: this.fetchWithTimeout });
  }

  /** Every request has a deadline, so one stalled clinic cannot hold up the others. */
  private readonly fetchWithTimeout: typeof fetch = async (input, init) => {
    const base = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    try {
      // The deadline covers the whole exchange, body included.
      const res = await base(input, { ...init, signal: controller.signal });
      // Raw bytes: decoding here would hide invalid UTF-8 from the strict parser.
      const body = await res.arrayBuffer();
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally {
      clearTimeout(timer);
    }
  };

  private saving: Promise<void> = Promise.resolve();

  /** Saves are serialized: each writes the current state after the previous save finished. */
  private persist(): Promise<void> {
    const next = this.saving.then(() => this.storage.save(this.state));
    this.saving = next.catch(() => undefined);
    return next;
  }
}
