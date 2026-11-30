# WIN11AL build31 operator source snapshots

These historical PowerShell sources preserve the reviewed, machine-specific
build31 staging and protected activation logic so regression tests can parse
helpers from a clean checkout. The `.ps1.txt` extension is intentional: these
are archived source examples, not generic deployment commands. They are not
registered in application startup, packaging, or an automatic test runner.
Do not dot-source or auto-run them.

The sources retain WIN11AL's fixed user/workspace/runtime paths, staged-bundle
identifier, and executable, ASAR, manifest, package and Docker image digest pins.
Those values are historical context, not secrets or proof of current machine
state. Replacing paths with the current user's profile or repository directory
would change the reviewed trust boundaries, so this archive leaves executable
statements unchanged. It contains no credentials, pairing tokens, runtime
state, package artifacts or `activation-paths.json`.

Any operational reuse requires a fresh machine/build-specific review of paths,
private ACLs, bundle provenance, exact digest pins, image availability and
rollback prerequisites, followed by a separately reviewed copy in an approved
protected operator location. The snapshots' existing gates remain intact:
staging requires `-ExecuteStaging` to write; activation requires `-Activate` to
copy state and launch. Neither switch makes a repository copy trusted. The
local-build pins do not establish independent release provenance. Readiness
checks do not replace a real upload smoke test.

Run the regression tests with PowerShell 7 on Windows, from the repository root:

```powershell
pwsh -NoProfile -File test/build31-staging-preflight.test.ps1
pwsh -NoProfile -File test/protected-build31-activation.test.ps1
```

The tests parse source and evaluate selected helpers, never either operational
entrypoint. ACL checks use mocked descriptors; activation fixtures use a fresh
`.build/activation-test-<guid>` directory and remove only that directory after
checking its resolved path and rejecting reparse points in its ancestors and children. A mocked junction ancestor exercises the rejection without requiring link-creation privileges. The staging test uses synthetic ZIPs; when the local
ignored build31 ZIP is present, it additionally checks its envelope and expected
84-entry count. Absence prints a skip message and requires no downloaded
artifact. The tests do not establish end-to-end deployment safety or audit all
snapshot code paths.