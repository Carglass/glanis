import { describe, expect, it } from 'vitest';
import { runFoundationDemo } from './e2e-demo.js';

describe('ADR-0003 §9 Foundation End-to-End Demonstration', () => {
  it('executes all 7 steps over HTTP with real Ed25519 signatures, grant enforcement, sealing/deletion, and audit verification', async () => {
    const result = await runFoundationDemo();
    expect(result.steps).toHaveLength(7);
    expect(result.auditChainValid).toBe(true);
    expect(result.sealedVersionIds).toHaveLength(1);
    expect(result.deletedVersionIds).toHaveLength(1);
    expect(result.patientVisibleAuditTypes).toEqual(
      expect.arrayContaining([
        'grant-applied',
        'record-delivered',
        'record-accessed',
        'grant-revoked',
        'record-sealed',
        'record-deleted',
      ]),
    );
  });
});
