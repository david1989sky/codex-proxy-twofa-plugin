# Authorization automation

The administrator requested parallel authorizations, credential inspection, import groups,
background recovery from credential 401 failures, and unattended timeout skipping.
Background recovery must continue with the management page closed.

## Contracts

- Task options: `authorizationConcurrency` (1-5, default 2) and
  `inactivityTimeoutSeconds` (5-600, default 30), distinct from RS request concurrency.
- A changed login stage or accepted human input renews inactivity. Screen polling does not.
  Timeout skips only the affected item; committing account mutations finish truthfully.
- Existing list/task APIs never return credentials. Explicit `viewCredentials` returns
  email, password, totpSecret, totpCode, totpExpiresAt, refreshToken, fullCredentials.
  Secrets are masked initially and cleared when the credential dialog closes.
- `getAccountGroups` returns `{items:[{id,name,color,enabled}]}` and selected IDs flow
  through the existing `settings.groupIds` import contract.
- `getAutomation` / `updateAutomation` manage enabled, authorizationConcurrency,
  inactivityTimeoutSeconds and report running jobs, last check/error, bounded per-account status.
- Background work uses RS plugin maintenance and native credential callbacks, never a
  stored administrator password or expiring browser admin session. Use revision-checked
  replacement of the original account and preserve its identity, group, and proxy.
- Retry only eligible enabled OpenAI OAuth credential failures with saved matching login
  credentials. Limit attempts and cool down failures; human challenges remain manual.
- Workers and foreground jobs share a bounded browser capacity. Account target locks,
  cancellation, plugin disable and shutdown apply to background tasks as well.

The additional RS system-settings feature injects a global multi-agent instruction into
supported OpenAI requests, with configurable child model and concurrency (default 30,
maximum 100), disabled by default. This is a separate host feature and must preserve
existing provider settings and request body semantics.
