# Azure authentication

AKS Desktop supports native Azure sign-in for REST-based features and a separate,
optional Azure CLI sign-in for features that still execute `az`, `kubelogin`, or
other CLI-backed operations.

## Native sign-in

The shipped AKS plugin starts the
[Microsoft identity platform device authorization flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)
through a private Headlamp capability. Device-code polling, refresh-token storage,
token caching, refresh-token rotation, and authenticated Azure requests run in
Electron's main process. The renderer receives the user prompt, account metadata,
and the requested response status, headers, and body text; the body itself is not
sanitized or redacted by the broker and can contain resource data. Access and
refresh tokens are not exposed to plugin code or persisted in browser storage.
The renderer cannot replace the transport's global `fetch` to observe a bearer
header.

### Client registration and tenant-visible identity

The current implementation deliberately reuses Microsoft's Azure CLI public-client
registration, `04b07795-8ddb-461a-bbee-02f9e1bf7b46`, rather than a dedicated AKS
Desktop registration. Microsoft identifies this application as **Azure CLI** in
[its application-ID guidance](https://learn.microsoft.com/en-ie/answers/questions/5512252/migrate-service-principals-from-the-retiring-azure).
The client ID is a public identifier, not a client secret.

Consequently, tenant-facing consent, sign-in records, and application audit
metadata identify the client as Azure CLI, not a separately registered AKS Desktop
application. Conditional Access, consent restrictions, and enterprise-application
policies targeting Azure CLI can also affect native AKS Desktop sign-in.
Administrators must not infer that an Azure CLI client-ID event necessarily came
from the `az` executable or use that ID alone to distinguish the two products.

"Native" describes where authentication and credential lifecycle run; it does
not imply a distinct tenant-visible application registration. Native credentials
remain separate from CLI session storage, and the private desktop capability
limits plugin access, but neither changes the identity shown by Microsoft Entra.
A dedicated product registration would require separate public-client setup,
cloud/scope validation, and an explicit manifest change; this implementation does
not create that registration or widen consent grants.

The product manifest limits the capability to the exact shipped plugin identity,
known Azure clouds, and approved token scopes. Main-process handlers also require
the trusted main frame. Every login attempt has an unguessable identifier so a
late cancellation or failure cannot clear a newer session. Terminal login
failures, document navigation, and application shutdown clear refresh tokens and
abort pending authorization.

This is a plugin-bundle trust boundary, not a component-level sandbox. Every
component and dependency executed by a product manifest entry that receives the
`azureOAuth` private capability can invoke the broker for its approved clouds and
scopes. Granting the capability to another plugin expands that trust set; sharing
the product with an untrusted or compromised plugin would not make its renderer
requests isolated. The broker keeps bearer credentials out of that code, but it is
trusted to read the account metadata and Azure response data it requests.

Azure Resource Manager callers sometimes identify ARM by its request endpoint,
while the app registration uses the cloud's configured token resource. AKS Desktop
normalizes that endpoint scope before requesting a token. Microsoft documents the
`{resource}/.default` convention and ARM trailing-slash behavior in
[Scopes and permissions](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#trailing-slash-and-default).
Public Azure, Azure US Government, and Azure China use separate, explicitly
allowlisted authorities and endpoints, following Microsoft's
[national cloud authentication guidance](https://learn.microsoft.com/en-us/entra/identity-platform/authentication-national-cloud).
Microsoft Graph requests likewise use the matching national-cloud host and token
scope documented in
[Microsoft Graph national cloud deployments](https://learn.microsoft.com/en-us/graph/deployments).

Subscription discovery first reads the signed-in account's tenants, then requests
subscriptions with a token issued by each tenant. The selected authority can
differ from the signed-in user's home tenant, including for guest or delegated
access. The query tenant is retained for subsequent ARM and Graph requests;
callers cannot silently substitute another tenant for a selected subscription.
Ordinary discovery warns and skips a tenant whose subscription lookup fails, so a
partial inventory does not prove that a same-name cluster is absent in the failed
tenant. Cluster-name resolution requests fail-closed discovery and requires every
tenant and subscription binding to be known before choosing a resource. This
follows
Microsoft's tenant-specific authority guidance for
[single- and multitenant apps](https://learn.microsoft.com/en-us/entra/identity-platform/howto-convert-app-to-be-multi-tenant#update-your-code-to-send-requests-to-common).

If the effective tenant changes without changing the subscription ID, the project
wizard-wide form state clears tenant-bound assignees, including while the Access
or later steps are active. This protection is not owned by the Basics step.
Directory fields clear cached suggestions
and invalidate queued/in-flight lookups so older results cannot restore an
identity from the previous tenant.
An active submission is invalidated too: no subsequent managed-namespace grants,
Arc RoleBindings, or Arc access grants are issued from its old assignee snapshot.
The wizard reports the tenant change and asks the user to inspect and recover any
partially created project and review existing grants before retrying. Already-issued
writes are not rolled back: an Arc namespace is create-only, so retrying against an
existing namespace fails rather than adopting it. Managed namespaces can also retain
partially completed access grants. Completed attempts keep their success result if
the tenant changes during the delayed success dialog.
Cancellation also reaches the namespace lookup and ensuing role-assignment
request, so a lookup completed after the tenant changes cannot start a new grant.

## Security model

The authentication path has these STRIDE boundaries and controls:

| Threat                 | Boundary                                     | Control and validation                                                                                                                                                                                                                                                                                                              |
| ---------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing               | Renderer-to-main OAuth IPC                   | The request must come from the configured `webContents` and main frame, carry an exact live plugin capability, use a UUIDv4 session, and address a configured cloud/scope. Offline integration tests reject an impostor sender.                                                                                                     |
| Tampering              | Azure request and role-assignment data       | Destination, method, ETag, content type, body size, timeout, scope, and subscription tenant are validated in main. Renderer cancellation targets one request UUID and is checked again before resource I/O; native requests reject redirects, and managed-namespace grants verify the exact direct roles at the intended ARM scope. |
| Repudiation            | Sign-in, account changes, and grant batches  | Account generations, subscription-tenant generations, and per-submission cancellation distinguish stale operations. User-facing recovery reports partial irreversible grants instead of claiming an atomic rollback. Tokens and full Azure response bodies are not written to reports; diagnostic warnings can contain tenant IDs.  |
| Information disclosure | Renderer plugin access to credentials        | Access and refresh tokens remain in Electron main. The renderer receives selected status/headers and the unredacted requested response body; integration tests prove it cannot observe bearer headers through global `fetch`. Diagnostic warnings can contain tenant IDs and other account/resource identifiers, but not tokens.    |
| Denial of service      | Device polling and authenticated HTTP        | Poll intervals, token/request timeouts, a 1 MiB request-body limit, bounded retries, exact-request cancellation, and per-scope token deduplication constrain hostile or stalled operations. The timeout and session-abort listeners remain active through response-body consumption.                                                |
| Elevation of privilege | Plugin capability and managed-namespace RBAC | The product manifest grants the exact shipped plugin identity and approved clouds/scopes. A Reader receives Reader plus Namespace User, never Namespace Contributor; final verification rejects missing expected roles and forbidden direct roles.                                                                                  |

Security-sensitive unit coverage is measured with
`npm --prefix plugins/aks-desktop run test:security-coverage`. The command runs
negative, cancellation, boundary, tenant-switch, and exact-grant tests and fails unless
each measured auth/authorization module has at least 90% branch coverage. Real
completed native login, refresh, and sign-out are separately available through
`npm run test:live:native-azure-auth`.

## Azure CLI boundary

[Azure CLI interactive authentication](https://learn.microsoft.com/en-us/cli/azure/authenticate-azure-cli-interactively)
is offered separately because some cluster registration, proxy, and data-plane
operations still require CLI tooling. Skipping or failing that step leaves native
REST access and cluster browsing available. It blocks only operations that
specifically execute the CLI (or use a CLI-provided credential), not access to the
accessible cluster inventory.

After native sign-in, detecting an installed CLI only presents an explicit
**Sign in to Azure CLI** action. Skipping before choosing that action does not
start `az login` or change the CLI account. Leaving a pending step cancels the
attempt and asks the command bridge to stop the child. A running command can
still finish; the next login waits for its exit. Late results and nonzero exits
cannot approve the current session, even if the CLI also returned account data.

Before CLI-backed work, AKS Desktop verifies the CLI account, tenant, cloud, and
target subscription against the active native session. Identity-changing CLI
commands are serialized, and capability operations retain a reader lease from
verification through completion so a queued login, logout, account switch, or
cloud switch cannot create a check/use race. Capability operations recheck the
native session generation, CLI epoch, and blocking state immediately before
launching the operation. Capability calls validate the final account response as
well as the preliminary verification, including user, tenant, cloud, and subscription.
For CLI-only sessions with a saved identity, a subscription-scoped command also
checks the selected account before starting. The user and cloud must match the
verified default account, but the subscription can belong to a guest tenant.
Managed namespace creation carries the active submission's cancellation signal
through its ARM REST request and polling lifecycle.
Final namespace access verification receives the same cancellation signal; a
result completed after cancellation cannot report a successful grant batch.

CLI-only subscription observations invalidate only the affected subscription's
credentials when its user, tenant, or cloud changes. Native subscription
discovery resolves older snapshots against current tenant bindings, including
bindings reconciled during CLI verification.
Established CLI tenant changes also clear tenant-bound wizard and directory
state. Scoped credential notifications do not interrupt the authenticated page
or discard unrelated subscriptions' pending Graph lookups.
Upgrade Insights also tracks the subscriptions selected or applied in its
workspace. A change affecting one of them cancels pending work, clears stored
results from the page and reloads the available subscriptions. Select the
subscriptions again to start a new workspace. If only an unselected subscription
changes, the list refreshes without interrupting the current workspace. Selection
stays disabled until the refresh succeeds; use **Retry** if it fails.
Resolved cluster context refreshes only for its subscription's tenant changes,
preserving open pipeline-wizard state on unrelated events. Unresolved context
still refreshes because its owning subscription is not yet known.
Graph credentials are retained per subscription, so looking up another subscription
does not invalidate an unchanged subscription's in-flight token.
Unavailable or incomplete subscription accounts clear only their own Graph
context; failed unscoped lookups still invalidate all directory contexts.

Prometheus polling checks the selected CLI subscription identity before reusing
cached credentials. Native metrics sessions do not consult the CLI. Metrics
audiences are currently configured for Azure public cloud and Azure China;
other clouds report an explicit unsupported-cloud error rather than requesting
a public-cloud audience.
Concurrent metrics queries share one pending identity check per subscription;
later refreshes read the account again instead of caching that observation.
Each shared identity observation has its own 30-second deadline, independent of
individual query cancellation or timeouts. A hung observation is discarded so a
later poll can retry.
The merged REST migrations remain in place: Prometheus endpoint discovery,
managed addon provisioning, and federated credentials use ARM requests, not the retired CLI helper,
monitor commands, or alerts-management extension. Range queries retain HTTPS
validation, credential overrides, cancellation/deadlines, and a single 401 retry.
Token refresh evicts only the selected cloud's Prometheus scope, without
invalidating cached or pending ARM tokens. Failures retain main's logged-error
and empty-result contract. Injected credentials do not require CLI discovery.
In native sessions the private capability brokers the complete HTTP request. On a
401 the main process checks and refreshes the rejected bearer internally, then
performs one retry. Neither rejected nor replacement access tokens enter renderer
code. Concurrent or delayed failures reuse the replacement token already acquired.

Signing out clears the in-memory native session, cancels pending device
authorization, blocks implicit CLI reuse, and separately attempts `az logout`.
The signed-out profile card continues to show logout progress while the CLI
operation is queued or pending, rather than disappearing when the native account
is cleared. Native cleanup immediately notifies global authentication consumers
even if CLI logout later fails. The progress card offers **Back** so the user can
leave while logout remains queued, with CLI reuse still blocked; late completion
does not redirect an unmounted profile page.

Recovery instructions distinguish the failed phase: native cleanup failure
requires retrying native sign-out. Manual `az logout` is offered only after native
cleanup has succeeded and the remaining failure belongs to the CLI.
A missing command bridge is a CLI cleanup failure, not evidence that CLI
credentials are absent. When the CLI executable is unavailable, the native-only
completion notice replaces progress while the scheduled redirect is pending.
Every nonzero command exit retains a failure marker, even with warning-only stderr;
failed CLI cleanup remains retryable except for the known no-active-account case.

A verified CLI sign-in advances the shared policy revision while CLI reuse is
blocked. A login started in another window against the old revision cannot
overwrite the new account. The revision, account binding and permission must
all be saved and read back. If that fails, restore application storage and retry.
Only legacy callers without an account binding can retain an explicit CLI
choice in memory if writing the policy fails.
Every persisted native-login/sign-out block also advances a non-sensitive revision,
so another renderer's recovered write invalidates that exception even when the
stored policy was already blocked.
Storage availability checks use a unique key per probe, preventing overlapping
renderers from deleting one another's probes and falsely blocking valid CLI reuse.

## Offline native-request isolation regression

Run `npm run test:azure-auth` after installing the patched source dependencies.
The offline CLI regression starts with an existing session and exercises account
selection, token acquisition, ARM and metrics requests without starting login.
It drives the real main-process device-session handler and renderer Prometheus
query with separate main and renderer `fetch` implementations. The renderer fetch
throws if called, proving that native ARM and metrics requests cannot expose
bearer headers through shared plugin globals. The test verifies that a main-process
401 receives a replacement token and that unrelated tenant metrics and ARM request
state remain isolated. It also runs from the existing
`npm run test:headlamp-patches` CI entry point.

## Unattended live checks

With dependencies and the patched Headlamp package installed, run:

```sh
npm run test:live:azure-auth
```

The command runs four opt-in live checks without browser approval or console
input:

- The real main-process OAuth handler requests a Microsoft device challenge,
  observes `authorization_pending`, and cancels. Device codes are never printed
  or approved, and no user session is established.
- Cached Azure CLI credentials authenticate a real ARM subscription read.
  Repeated token use and the ARM request must share one CLI token acquisition.
  The returned subscription ID and tenant metadata are validated. For Azure
  Lighthouse delegation, the resource's owning tenant can differ from the
  credential's managing tenant; successful access does not require those IDs to
  be equal.
- Cluster discovery and identity/context lookup use real Azure responses. An
  empty subscription is checked for successful absence without creating a cluster.
- The profile-page hook loads the real cached account and navigates to cluster
  selection without opening a browser. This is not a packaged-Electron UI test.

The authenticated checks require an existing public-cloud `az login` session in
the current subscription. They never run login/logout, change accounts or clouds,
create resources, or access CLI credential-cache files. The command adapter closes
stdin and bounds CLI reads to 30 seconds. Missing permissions or expired/revoked
credentials fail the run rather than prompting or being counted as passes; renew
credentials separately if required by tenant policy. Tests redact account and
resource identifiers, token contents, and Azure response bodies from failures.

Only the selected child processes receive `AZ_LIVE_TESTS=1`; normal tests skip the
live checks. The command does not select the resource-creating Azure suites.

For a human-approved native session, run the separate gated test:

```sh
npm run test:live:native-azure-auth
```

The runner prints only the Microsoft verification URL and short device code, waits
for approval, completes native authentication through the real main-process
handler, performs a read-only ARM subscription request, advances only the test
clock beyond the token lifetime to exercise a real refresh-token grant, verifies
the request after refresh, and signs out. The command never reads Azure CLI
credentials. It must be run interactively in public Azure; tenant policy may
require MFA or consent.

Together these checks validate the completed public-cloud native path and its
refresh/sign-out lifecycle. They still do **not** prove sovereign-cloud access,
Graph permissions, or packaged multi-window behavior. A packaged run can also
expose desktop-specific navigation that the Node-based main-process live test
does not cover. Native session races and renderer token isolation remain covered
by deterministic offline/integration tests.

The remaining live validation gaps are:

1. Completed native login, MFA/Conditional Access, and sovereign-cloud requests
   in packaged Electron.
2. Multiple packaged windows racing native sign-in, CLI fallback, and sign-out
   while application storage becomes unavailable.
3. External CLI account, tenant, cloud, or subscription changes immediately
   before cluster registration and proxy startup.
4. Tenant changes during live managed-namespace creation and role-assignment
   batches, including partial-write recovery (see the manual gate in
   `test/live/README.md`).
5. Redirect, proxy, and DNS behavior against real Azure Monitor endpoints with a
   packaged main-process broker.
