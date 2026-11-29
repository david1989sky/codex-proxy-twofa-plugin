# RS 3.59.0 Global Multi-Agent Settings

This optional host patch adds a default-off global multi-agent setting to the RS system settings page. It is separate from the 2FA plugin and companion Worker. Updating the 2FA plugin does not require applying this host patch.

## Exact Source

- Upstream: `zyycn/codex-proxy-rs`, tag `v3.59.0`
- Base commit: `4fc8f836be0b2a580350634a7a99c69909ea4d88`
- Patch: `rs-3.59.0-multi-agent.patch`
- Patch SHA-256: `6d94d4b84596c3ac23082ffdd6f740c912ce7fe445c0cc51e62cdb8617c2b497`

Apply only to the exact clean upstream baseline:

```bash
git apply --check /path/to/rs-3.59.0-multi-agent.patch
git apply /path/to/rs-3.59.0-multi-agent.patch
```

The 28-file patch preserves upstream prompt rewriting and migrations 0001 through 0050. It adds migration `0052_openai_multi_agent_settings.sql` and the matching SDK settings contract.

## Behavior

`openaiRequestSettings.multiAgent` defaults to:

```json
{"enabled":false,"model":"gpt-6-astra","maxParallelAgents":30}
```

The child model accepts custom names. The suggested parallel limit is 1 through 100; actual child execution remains controlled by the client. The primary model and existing instructions are preserved. Guidance covers HTTP and WebSocket Responses requests with OAuth and API Key accounts, excluding internal review, compacting and warmup requests.

## Build And Upgrade

Use the upstream toolchain and build process, with the following identity:

```bash
export CPR_VERSION=3.59.0
export CPR_GIT_SHA=4fc8f836be0b2a580350634a7a99c69909ea4d88
export CPR_BUILD_TYPE=custom-multi-agent
```

The version and base commit must match the preserved official-plugin release manifest. The custom build type and patch hash identify the modification; this is not an unmodified official release.

Keep the custom build type. RS correctly disables direct official online installation and native rollback for custom builds. An official binary rejects the added JSON field, so later upstream upgrades require rebasing this patch and reconciling migration compatibility before deployment. Changing the build type to bypass the guard can leave the database incompatible with the installed binary.

Back up the database, running binary, web resources, official-plugin files and update state together. Returning to the official binary requires the matching database rollback: verify this migration's checksum, remove only `multiAgent`, restore the captured previous JSON constraint and default, and remove only the exact migration 0052 entry. Do not replace only the executable or alter unrelated SQLx migration checksums.

## Verification

The clean 3.59 candidate passes 123 affected Rust tests, strict Clippy for six crates, frontend type checking, lint and production build. Real API and browser checks cover default-off behavior, custom model/count persistence, invalid count rejection, reload and a 390px viewport. Migration tests preserve existing request settings and prompt rewrite rules. Actual custom-build update and rollback requests return HTTP 409 before changing files or update state.
