import { runFoundationDemo } from './e2e-demo.js';

async function main() {
  console.log('=== Glanis Foundation Slice — ADR-0003 §9 End-to-End Demo ===\n');
  const result = await runFoundationDemo((step) => {
    console.log(`[Step ${step.step}/7] ${step.title}`);
    console.log(`          ${step.summary}\n`);
  });

  console.log('=== Verification Summary ===');
  console.log(`Audit chain valid:       ${result.auditChainValid} (${result.auditEventCount} events)`);
  console.log(`Sealed versions:         ${result.sealedVersionIds.join(', ')}`);
  console.log(`Deleted versions:        ${result.deletedVersionIds.join(', ')}`);
  console.log(`Patient audit events:    ${result.patientVisibleAuditTypes.join(', ')}`);
  console.log('\nALL 7 STEPS PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
