# Implementation plan

1. Extend Jobs with bounded parallel execution, inactivity skipping and cancellation tests.
2. Add explicit credential viewing, group listing and corresponding management operations.
3. Add background maintenance with a private Worker channel and revision-checked native
   credential replacement, persistent settings/cooldowns, cancellation and recovery tests.
4. Extend the plugin UI with concurrency, timeout, group selection, credential dialog,
   automatic recovery control/status and selection among parallel human-interaction tasks.
5. Add the default-off RS multi-agent instruction settings to storage, validation, UI and
   actual OpenAI request preparation; cover preserved request semantics with focused tests.
6. Review independently, run Worker/Rust/frontend/browser validation, then package matching
   plugin and companion artifacts. Back up and deploy only verified matching artifacts,
   preserving the vault key, ciphertext, plugin instance state and network topology.
7. Verify real production settings save/readback, account UI and Worker reachability.
   Report any end-to-end authorization that could not be exercised with suitable fixtures.
