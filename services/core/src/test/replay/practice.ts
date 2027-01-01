/**
 * A simulated practice for the clinic replay: one node on disk, its patients' wallets on disk, and one
 * clock they all share. Staff and patients act only through the API and the wallet.
 *
 * Everything lives in one directory, so another process can carry on where this one stopped.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { type Client, createClient, SESSION_BINDING_HEADER } from "@glanis/api-contract";
import { ClinicianId, deriveDeviceKeys, makeCryptoNoble } from "@glanis/domain";
import {
  makeAttachmentStore,
  makeKeyVault,
  memoryBlobStore,
  openSqliteWalletDatabase,
  PatientWallet,
} from "@glanis/patient-core";
import { OrgSignerSealedFileLive } from "../../crypto/org-signer-sealed-file";
import { createNode, type GlanisNode } from "../../node";
import { sweepEndedSessions, sweepLoginStates } from "../../services/sessions";
import { ManualEffectClock, makeNodeSqliteDriver } from "../testing";
import { SimulatedLab } from "./lab";

const URL_OF_CLINIC = "https://harbor.test";

/** One line of `journal.jsonl`: what someone did and how it ended, or what could be observed. */
export type JournalEntry = { readonly at: string } & (
  | { readonly actor: string; readonly action: string; readonly result: string }
  | { readonly observed: unknown }
);

export const readJournal = (dir: string): JournalEntry[] => {
  const path = join(dir, "journal.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as JournalEntry);
};

/** Refuses every socket this process tries to open, and proves it. The replay calls the node in process. */
export async function blockNetwork(): Promise<void> {
  const blocked = new Error("The clinic replay blocks all network traffic");
  Socket.prototype.connect = () => {
    throw blocked;
  };
  const cause = await fetch("https://live-service.invalid").then(
    () => undefined,
    (e: unknown) => (e instanceof Error ? e.cause : e),
  );
  if (cause !== blocked) throw new Error("The clinic replay could not block network traffic", { cause });
}

/** What `e` answered: the HTTP status of an API refusal, or its message. */
const refusalOf = (e: unknown): string =>
  e instanceof Error && "status" in e ? `refused ${String(e.status)}` : e instanceof Error ? e.message : String(e);

export class Practice {
  private node: GlanisNode | undefined;
  private readonly crypto = makeCryptoNoble();
  private readonly clock: ManualEffectClock;
  /** The laboratory that takes the clinic's orders. */
  readonly lab: SimulatedLab;
  private readonly wallets = new Map<string, { wallet: PatientWallet; close: () => Promise<void> }>();

  constructor(
    private readonly dir: string,
    start: Date,
  ) {
    const last = readJournal(dir).at(-1);
    if (last && start < new Date(last.at)) throw new Error(`The replay cannot go back before ${last.at}`);
    this.clock = new ManualEffectClock(start);
    this.lab = new SimulatedLab(join(dir, "lab.jsonl"));
  }

  private record(entry: JournalEntry): void {
    appendFileSync(join(this.dir, "journal.jsonl"), `${JSON.stringify(entry)}\n`);
  }

  /** The clinic's current time. */
  readonly now = () => this.clock.now();

  /** Keeps a partner's credential on disk, as the partner would, for the next phase. */
  keep(name: string, secret: string): void {
    writeFileSync(join(this.dir, `partner-${name}`), secret);
  }
  readonly kept = (name: string) => readFileSync(join(this.dir, `partner-${name}`), "utf8");

  private readonly at = () => this.clock.now().toISOString();

  /** Does one step of the scenario and journals it. */
  async act<A>(actor: string, action: string, step: () => Promise<A>): Promise<A> {
    try {
      const value = await step();
      this.record({ at: this.at(), actor, action, result: "done" });
      return value;
    } catch (e) {
      this.record({ at: this.at(), actor, action, result: refusalOf(e) });
      throw e;
    }
  }

  /** Does one step that must fail with `expected`, such as `refused 403`. */
  async fails(actor: string, action: string, expected: string, step: () => Promise<unknown>): Promise<void> {
    const result = await step().then(() => "done", refusalOf);
    this.record({ at: this.at(), actor, action, result });
    if (result !== expected) throw new Error(`${actor}: ${action}: expected "${expected}", got "${result}"`);
  }

  /** Journals what someone could see, for comparison with other runs. Leave random ids out. */
  observe(observed: unknown): void {
    this.record({ at: this.at(), observed });
  }

  /** Starts the node on the database and signing keys in the replay's directory. */
  async open(): Promise<void> {
    this.node = await createNode({
      nodeId: "node-harbor-replay",
      databaseUrl: `pglite://${join(this.dir, "db")}`,
      clock: this.clock,
      seed: true,
      labGateway: this.lab,
      orgSignerLayer: OrgSignerSealedFileLive({
        path: join(this.dir, "org-keys.sealed.json"),
        kekSource: { mode: "raw-kek", kek: new Uint8Array(32).fill(7) },
      }),
      app: { dev: true, corsOrigin: [], webOrigins: [URL_OF_CLINIC] },
    });
  }

  /** Closes the wallets and the node, and leaves their files. */
  async close(): Promise<void> {
    for (const { close } of this.wallets.values()) await close();
    this.wallets.clear();
    await this.node?.close();
    this.node = undefined;
  }

  /** Moves the shared clock forward, runs the node's due sweeps, then syncs every open wallet. */
  async advanceTo(at: Date): Promise<void> {
    if (at < this.clock.now()) throw new Error(`The replay cannot go back to ${at.toISOString()}`);
    this.clock.set(at);
    if (!this.node) return;
    await this.node.sweep();
    await this.node.runEffect(sweepLoginStates);
    await this.node.runEffect(sweepEndedSessions);
    for (const { wallet } of this.wallets.values()) await wallet.sync();
  }

  private readonly fetch: typeof globalThis.fetch = (input, init) =>
    this.node ? this.node.fetch(new Request(input, init)) : Promise.reject(new TypeError("The clinic is closed"));

  /** A partner's connection, by the token the clinic gave it. */
  partner(token: string): Client["reportIntake"] {
    return createClient({ baseUrl: URL_OF_CLINIC, token, fetch: this.fetch }).reportIntake;
  }

  /** A member of staff, by development token. */
  staff(token: string): Client {
    return createClient({ baseUrl: URL_OF_CLINIC, token, fetch: this.fetch });
  }

  /** Signs in as the clinician web app does. The browser keeps its cookie on disk, for `returningBrowser`. */
  async signIn(clinicianId: string): Promise<Client> {
    const response = await this.fetch(`${URL_OF_CLINIC}/v1/auth/dev-login`, {
      method: "POST",
      headers: { origin: URL_OF_CLINIC, "content-type": "application/json" },
      body: JSON.stringify({ clinicianId: ClinicianId.make(clinicianId) }),
    });
    const { sessionId } = (await response.json()) as { sessionId: string };
    const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
    if (!response.ok || !cookie) throw new Error(`${clinicianId} could not sign in (${response.status})`);
    writeFileSync(join(this.dir, `browser-${clinicianId}.json`), JSON.stringify({ cookie, sessionId }));
    return this.returningBrowser(clinicianId);
  }

  /** The browser this clinician last signed in with, whether or not its session still stands. */
  returningBrowser(clinicianId: string): Client {
    const kept = readFileSync(join(this.dir, `browser-${clinicianId}.json`), "utf8");
    const { cookie, sessionId } = JSON.parse(kept) as { cookie: string; sessionId: string };
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      request.headers.set("cookie", cookie);
      request.headers.set("origin", URL_OF_CLINIC);
      request.headers.set(SESSION_BINDING_HEADER, sessionId);
      return this.fetch(request);
    };
    return createClient({ baseUrl: URL_OF_CLINIC, fetch });
  }

  /** Opens a patient's wallet from its files, or a new one. It syncs on every `advanceTo` from now on. */
  async wallet(name: string): Promise<PatientWallet> {
    const open = this.wallets.get(name);
    if (open) return open.wallet;
    const file = join(this.dir, `wallet-${name}`);
    if (!existsSync(`${file}.key`)) writeFileSync(`${file}.key`, this.crypto.randomBytes(32));
    const keys = deriveDeviceKeys(this.crypto, new Uint8Array(readFileSync(`${file}.key`)));
    const db = await openSqliteWalletDatabase(makeNodeSqliteDriver(`${file}.db`).driver, keys.sqlcipher);
    const wallet = await PatientWallet.open(
      {
        repo: db.repo,
        vault: makeKeyVault(db.vaultStore, keys.keyVault, this.crypto),
        attachments: makeAttachmentStore(memoryBlobStore(), this.crypto),
      },
      { crypto: this.crypto, now: () => this.clock.now(), fetch: this.fetch },
    );
    const close = async () => {
      await wallet.close();
      await db.close();
    };
    this.wallets.set(name, { wallet, close });
    return wallet;
  }

  /** Links a patient's wallet with the code the desk gave them. */
  async link(name: string, code: string): Promise<PatientWallet> {
    const wallet = await this.wallet(name);
    await wallet.link(URL_OF_CLINIC, code);
    return wallet;
  }
}
