# Working guide

Read `README.md` for usage and `ARCHITECTURAL.md` for runtime boundaries.
`src/prompts.ts` owns the shared generation brief used by headless and
interactive runs. Headless mode does not automatically load workspace
context files; preserve the existing resource and sandbox controls.
Keep the configured checker, claimed-versus-verified completion distinction,
sandbox isolation, and per-workspace writer locking intact.

## Working approach

Choose one next objective and the smallest useful change. Merge duplicate decisions and
remove nonfunctional scaffolding; preserve checks of distinct boundaries and outcomes.

For nontrivial work, scale prepare/attempt/record to risk. Combine staging and identity
checks in one preparation operation. Acceptance experiments can establish their outcome
without proving success beforehand. Routine edits need no new plan, checklist,
framework, or test ritual.

Reuse relevant evidence until code, inputs, configuration, or environment change; rerun
affected checks. Before live work, freshly verify target identity/scope, effective
route/egress, and stop conditions. Give shared live state one owner.

Existing authorization persists within its scope; it does not expand permissions. Name
exact blockers and continue independent authorized work.

Keep one current operational summary when needed; preserve historical evidence and
correct interpretations without rewriting receipts. Label claims by the evidence
obtained; distinguish unit or mocked results from live sandbox and runtime
results. Keep raw captures, credentials, and signing material private; cite
restricted paths and hashes.
