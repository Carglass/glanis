export interface GenerationPointer {
  readonly seq: number;
  readonly generationId: string;
  readonly slotIndex: 0 | 1;
}

interface PointerStore {
  read(): Promise<{ pointer: GenerationPointer | null; hadReadError: boolean; malformedSlot?: 0 | 1 }>;
  stage(next: GenerationPointer): Promise<() => Promise<void>>;
}

/** The move may have committed. Neither generation can safely be discarded or used until a fresh unlock. */
export class UncertainPublication extends Error {
  constructor() {
    super("Could not verify which wallet is active. Both copies were preserved. Unlock again to check the wallet.");
  }
}

/** Called under the custody queue. Publication succeeds only when a clean A/B read selects the staged generation. */
export async function publishGeneration(
  store: PointerStore,
  generationId: string,
  previousId: string | undefined,
): Promise<void> {
  const { pointer: current, hadReadError, malformedSlot } = await store.read();
  // An explicit restore can replace a known torn slot. Never treat an I/O error as an empty slot.
  if ((hadReadError && malformedSlot === undefined) || current?.generationId !== previousId) {
    throw new Error("Could not confirm the current wallet. Unlock again before restoring.");
  }
  const seq = (current?.seq ?? 0) + 1;
  if (!Number.isSafeInteger(seq)) throw new Error("Wallet generation counter exhausted");
  const slotIndex = malformedSlot ?? (current?.slotIndex === 0 ? 1 : 0);
  const move = await store.stage({ seq, generationId, slotIndex });
  // Android can finish copying and then fail to unlink the temporary file. Conversely,
  // a reported success can leave a short write. Read back in both cases.
  await move().catch(() => undefined);
  const result = await store.read().catch(() => undefined);
  if (
    !result ||
    result.hadReadError ||
    result.pointer?.generationId !== generationId ||
    result.pointer.seq !== seq ||
    result.pointer.slotIndex !== slotIndex
  )
    throw new UncertainPublication();
}
