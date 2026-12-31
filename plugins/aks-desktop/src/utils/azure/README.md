# Azure Utilities (`utils/azure/`)

This directory contains the Azure integration layer for AKS Desktop. Azure resource operations use direct HTTP where available; retained CLI-backed operations and authentication also flow through these modules.

## Module Map

### Core Layer

| Module             | Responsibility                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `az-cli-path.ts`   | Resolve the `az` command path (bundled Electron build vs system CLI)                                         |
| `az-cli-core.ts`   | Foundation — `runCommandAsync`, `runAzCommand`, debug logging, error detection (`needsRelogin`, `isAzError`) |
| `az-validation.ts` | Input validation (`isValidAzResourceName`, `isValidGitHubName`)                                              |
| `az-token.ts`      | CLI-backed `TokenCredential` (`getAzToken`, `azCliCredential`)                                               |
| `az-http.ts`       | Azure REST requests (`azRequest`, `azRequestRaw`, `azListAll`)                                               |

### Domain Modules

| Module                           | Responsibility                                                               |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `az-auth.ts`                     | Login flows and status checks                                                |
| `az-resource-providers.ts`       | Subscription resource-provider registration                                  |
| `az-subscriptions.ts`            | Subscriptions and resource groups                                            |
| `az-clusters.ts`                 | AKS cluster listing (Resource Graph optimized), status, capabilities, addons |
| `az-resource-graph.ts`           | ARM Resource Graph queries for clusters, counts, and managed namespaces      |
| `az-namespaces.ts`               | Managed namespace create, list/show compatibility, update, and delete        |
| `az-managed-namespace-update.ts` | Typed REST namespace reads and lossless updates with bounded polling         |
| `az-namespace-access.ts`         | Namespace role assignments and access verification                           |
| `az-identity.ts`                 | Role assignments, scope building, and kubelet identity lookup                |
| `az-managed-identities.ts`       | Managed identity CRUD                                                        |
| `az-ad.ts`                       | Microsoft Graph Entra user search and identifier resolution                  |
| `az-acr.ts`                      | Container registry creation, listing, and role-assignment mode lookup        |
| `az-federation.ts`               | Federated credentials for GitHub Actions and Kubernetes OIDC                 |

### Orchestration Modules

These modules compose the `az-*` primitives into higher-level workflows used by UI components:

| Module                 | Responsibility                                                           |
| ---------------------- | ------------------------------------------------------------------------ |
| `aks.ts`               | Legacy cluster registration flow (subscriptions + clusters + kubeconfig) |
| `identitySetup.ts`     | Ensure resource group + managed identity exist (create-if-missing)       |
| `identityRoles.ts`     | Compute required role assignments for a given namespace context          |
| `identityWithRoles.ts` | End-to-end: ensure identity exists with all required roles               |
| `roleAssignment.ts`    | Assign roles to a namespace (used by CreateNamespace flow)               |

## Dependency Diagram

```
az-cli-path.ts  (standalone — CLI path resolution)
    ^
az-cli-core.ts  (foundation — runCommandAsync, runAzCommand, error helpers)
    ^
    ├── az-auth.ts ──────────────────> az-cli-path.ts
    ├── az-resource-providers.ts
    ├── az-subscriptions.ts ─────────> az-cloud.ts, az-http.ts, az-token.ts, az-validation.ts
    ├── az-resource-graph.ts ────────> az-http.ts
    ├── az-namespaces.ts ────────────> az-managed-clusters.ts, az-http.ts, az-managed-namespace-delete.ts
    ├── az-namespace-access.ts ──────> az-namespaces.ts
    ├── az-clusters.ts ──────────────> az-resource-graph.ts, az-subscriptions.ts
    ├── az-identity.ts ──────────────> az-managed-clusters.ts, az-validation.ts
    ├── az-managed-identities.ts ────> az-cloud.ts, az-http.ts, az-resource-providers.ts, az-subscriptions.ts, az-token.ts, az-validation.ts
    ├── az-ad.ts ────────────────────> az-http.ts
    ├── az-acr.ts ───────────────────> az-validation.ts
    └── az-federation.ts ────────────> az-validation.ts

az-validation.ts  (standalone — no internal imports)
```

No circular dependencies. `az-cli-core.ts` is the single hub — every domain module imports from it.

Unused repository/tag listing (`getContainerImages` and `getImagesFromRegistry`)
was removed, not migrated to REST. Its Azure client callers and interface were
deleted in commit `3513ae020`. Registry creation, listing, and role-assignment mode
lookup remain active through ARM REST. The desktop plugin no longer needs `az acr`
command permissions; CLI commands in external GitHub workflows and the standalone
ACR test harness do not use those permissions.

## Direct REST calls

Use `azRequest`/`azListAll` from `az-http.ts` for Azure REST calls. Tokens come from `azCliCredential` unless a `credential` is passed.

Subscription-bound credentials select the CLI account with `--subscription`,
never both `--subscription` and `--tenant`. An explicit tenant must be a GUID
matching the token response; tenant-only, unbound credentials still accept tenant
domains. Tokens are cached separately by subscription, tenant and audience.

Live tests (`*.live.test.ts`) verify real ARM results through REST and require a
logged-in `az` for authentication, not resource-operation parity commands.
Packaged builds retain the `connectedk8s` extension for its active consumers.
Resource Graph and Prometheus discovery use ARM REST, and runtime code must not
install extensions or change the user's Azure CLI extension configuration.

For read-only managed AKS list/info checks in the current CLI subscription, run
`AZ_LIVE_TESTS=1 npm run test:unit -- az-clusters.live.test.ts` from this plugin
directory. See [live test setup and inventory](../../../../../test/live/README.md)
for coverage, skip conditions and differences from the resource-creating suites.

Container Service and Container Registry registration use direct REST on the
selected subscription. Success means accepted; pass `waitUntilRegistered: true`
to poll for completion. An optional signal and timeout bound the entire operation.
REST subscription discovery reads the active CLI cloud using local `az cloud show`
configuration, uses its ARM endpoint and token audience for tenant/subscription
requests, and returns its name as `environmentName` on every subscription.
Resource group requests use the same cloud and authenticate with the
subscription-bound credential, so groups in another tenant use that tenant's token.
The wizard retains that cloud name and the selected account's tenant. Registration
resolves that named cloud's configured ARM endpoint and token audience, including
Government, China and custom clouds. Local `az cloud show` metadata is cached per
cloud and invalidated on account changes; it does not switch the active CLI cloud.
Metadata failures are reported without falling back to public Azure. Registration
itself remains REST-only, and the product grants only read-only `cloud show`.
The token resource is preserved verbatim: a configured trailing slash remains
before the appended `/.default` (for example, `https://management.core.windows.net//.default`).
Submission captures that registration's cancellation signal: closing the wizard or
changing subscriptions cannot resume namespace creation or success handling when
an aborted registration resolves its failure result.
After a timeout, retrying in the same subscription starts a fresh registration
lifecycle; the old attempt remains cancelled. Cancelling during the delayed success
dialog also releases busy/progress state only for the current, still-mounted attempt.

Run its opt-in E2E test from the plugin directory:
`AZ_LIVE_TESTS=1 npm run test:unit -- az-resource-providers.live.test.ts`.
`az` must be available and logged in. The default subscription is Cloud Native
Tools; `AZ_LIVE_SUBSCRIPTION` may select that same subscription by GUID.
Each test uses a uniquely prefixed/tagged group with per-test cleanup, including
failure paths. This idempotently registers Microsoft.ContainerService, so the
account also needs provider-registration permission. Registration is subscription
state and is not undone by cleanup. Authentication tokens are cached;
registration and verification use REST, with no CLI resource calls.
See [live test setup and inventory](../../../../../test/live/README.md).

The opt-in production-credential E2E case omits a registration credential override,
executes real account-bound CLI token acquisition, checks tenant/principal/audience
claims without logging tokens, and verifies registration plus cached reuse.
Live validation is restricted to Cloud Native Tools/public Azure; sovereign/custom
routing is unit-tested but is not claimed to have real-account live coverage.
From the repository root, explicitly opt in with `npm run test:e2e:azure`.
It sets the shared `AZ_LIVE_TESTS=1` guard only in child processes and runs the
read-only REST parity suite, then the mutating ACR sandbox suite, stopping on failure.
Use `npm run test:e2e:azure -- --suite rest` for only `az-http.live.test.ts`,
or `--suite acr` for only ACR; `--suite all` is the default.
Ordinary offline tests do not enable live suites.

REST tests require a logged-in `az` and the plugin's installed dependencies.
Optional `AZ_LIVE_SUBSCRIPTION` selects an existing subscription; otherwise they use
the CLI's current subscription. The runner does not log in or change accounts.
The ACR suite additionally requires the dedicated sandbox configuration described in
the [E2E README](../../../../../test/e2e/README.md); all selected suite configuration
is validated before any suite starts. No resources are provisioned by the runner.
Mutating provider-registration live tests remain a separate opt-in command
documented above; they are not included in this runner's read-only REST selector.

### Entra user lookup

`searchAzureADUsers` and `resolveAzureADUser` use Microsoft Graph
`v1.0/users` endpoints through `az-http.ts`. Each lookup checks the current CLI
account and resolves its named cloud's `microsoftGraphResourceId` from local
`az cloud show` metadata. The endpoint and token audience follow that Graph
configuration, not the ARM or legacy Azure AD Graph endpoint. Missing or invalid
configuration fails explicitly without falling back to public Graph.

Native sessions use the shared token provider with the discovered subscription
tenant. CLI-only lookups observe the requested subscription's user, tenant, and
cloud before consulting cached credentials. An identity change invalidates that
subscription's shared tokens, including ARM tokens, without invalidating another
subscription merely because it was selected. Unchanged contexts retain shared
token caching and refresh.
The existing focus/periodic account checks also invalidate token and cloud
metadata caches when the observed account changes or becomes unavailable, using
a separate notification that does not trigger another login-status check.
Overlapping account reads follow the newest observation, including lookup
failures, so a delayed older result cannot invalidate newer caches or restore
an earlier Graph context.
These helpers do not change the selected account or request directory writes.

Search retains a two-character minimum, prefix matching on display name, mail,
and UPN, and a maximum of 15 results. Resolution returns both the object ID and
UPN, including guest UPNs and users without mail: Azure role assignments require
the object ID, while Kubernetes user subjects require the UPN.

The signed-in identity needs delegated permission to read other users' basic
profiles, such as `User.ReadBasic.All`, with consent permitted by tenant policy.
`User.Read` alone is not sufficient for directory search; acquiring a Graph token
does not grant missing permissions. The helper does not request consent or
bypass conditional access. Guests may be returned as records, but a guest
signed-in account cannot use Graph's list-users API.

Directory, consent, and authentication failures remain explicit lookup errors
so the existing manual-entry UI stays available. Submission requires a
well-formed object ID and, for native Kubernetes RBAC, a well-formed UPN.
Missing or invalid required identifiers block submission; a failed Graph lookup
does not block it when those identifiers have been supplied manually. Directory
resolution is not required in that case, and the UI preserves a manually entered
UPN when an object-ID lookup fails. Grant operations still require the caller's
Azure or Kubernetes authorization; manual entry does not grant directory access.

See the Graph [list users](https://learn.microsoft.com/en-us/graph/api/user-list?view=graph-rest-1.0)
and [get user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0)
permission requirements. Offline transport and caller tests do not establish
live consent or conditional-access behavior in a particular tenant. Public,
Government, and China Graph routing is tested with mocked cloud configuration;
this is not a claim of live sovereign-cloud validation.

### Managed identities

Managed identity create, get and list use ARM (`2023-01-31`) in the configured
cloud with subscription-scoped authentication.
Creation retries transient failures up to three times.
If ARM returns `MissingSubscriptionRegistration`, the operation registers
`Microsoft.ManagedIdentity` on the target subscription, waits up to five minutes
for registration to complete, then retries once. This requires provider
registration permission on that subscription.
See the [opt-in live test](../../../../../test/live/README.md#resource-creating-suites).

### Managed namespace creation

Creation, status reads, and deletion share `managedNamespaceRequest` for target
validation, the namespace URL/API version, and credential/cloud defaults.
It honors `cloudName` when supplied and uses the active CLI cloud otherwise.
Explicit endpoint/scope overrides are preserved; injected credentials skip cloud discovery.
Each operation retains its own polling, absence handling, and timeout budget.

`createManagedNamespace` uses ARM 2026-01-01 PUT with the parent cluster's location
from `getManagedClusterDetails`. It preserves labels, annotations, network policies,
CPU millicores (`m`), and memory MiB (`Mi`). Creation requires cluster read and managed
namespace read/write permissions; network policy enforcement requires a network policy engine.
Creation rejects an existing managed namespace before sending the PUT. This preflight
read is not an atomic create-only guarantee against concurrent writers.
Within the same wizard session, the error dialog's Retry button resumes the last stage.
After Azure acknowledges the PUT, retries only poll that accepted request until creation
completes. Later retries resume verification and role assignments. Neither sends another PUT.
Changing the namespace target or creation settings clears this progress and cancels the
previous attempt. Closing the wizard also discards its progress.

Defaults match the bundled Azure CLI command:
`AllowSameNamespace` ingress, `AllowAll` egress, `Never` adoption, and `Keep` deletion.
Existing unmanaged Kubernetes namespaces are not adopted. Deleting the ARM resource
leaves the Kubernetes namespace and workloads in place; cleanup does not unregister
`Microsoft.ContainerService`.

Creation polls the named namespace with GET and tolerates transient namespace-not-found
responses. Missing resource groups and denied access remain errors. Reads can retry;
the PUT is never retried automatically. One five-minute timeout covers cloud lookup,
cluster lookup, the preflight read, the PUT, and polling.
Cancellation or timeout does not undo an accepted PUT. Arc creation remains on Kubernetes APIs.
Terminal creation failures include the operation's Azure error code and message when
available. Operation diagnostics are read only from the same ARM origin.
See the [opt-in live test](../../../../../test/live/README.md#resource-creating-suites).

### Managed namespace deletion

Managed namespace deletion uses ARM 2026-01-01 DELETE, follows trusted operation
URLs and Retry-After, and waits for both operation completion and resource absence.
One deadline/cancellation signal covers all requests and polling.
Production deletion also resolves missing endpoint/scope defaults from the
selected or active CLI cloud under this signal. The resolved endpoint governs trusted
operation origins. Explicit overrides win; injected credentials retain
caller-controlled transport defaults without local metadata reads. Configuration
failures never fall back to public ARM; non-public defaults are unit-tested only.
The transport shares this deadline budget, including throttled GET retries with
long `Retry-After` delays, rather than imposing a separate one-minute cutoff.
Transport retries and deletion polling reuse `waitForAzureRetry` for seconds/date
`Retry-After` parsing and abortable waits. Without a valid header, deletion polling
waits one second; transport retries use capped exponential backoff. Explicit server
delays are not capped, but still stop at the shared cancellation/deadline.
Keep/Delete policy is honored, never overwritten. Only positively ARM-marked,
AKS-owned namespaces take this path; native/Arc and imported projects retain their
native deletion or label-removal paths.
Namespace names must match the existing Kubernetes DNS-label validator before any
authentication or HTTP request; dot segments cannot retarget the DELETE. A 404
when refetching labels after ARM deletion also completes successfully, while
authorization and server errors still fail.
Post-ARM label cleanup reuses `fetchNamespaceData` for the latest raw namespace
and resourceVersion, including API subscription cleanup and preserved HTTP status.

Run `AZ_LIVE_TESTS=1 npm run test:unit -- az-managed-namespace-delete.live.test.ts`.
The E2E suite creates a fresh AKS cluster in Cloud Native Tools, exercises Keep and
Delete policies, and verifies actual Kubernetes namespace retention/deletion using
ephemeral admin certificates and CA-verified direct HTTPS (no kubectl or resource
CLI calls). The account needs AKS creation/admin-credential permission.
All run-owned groups/resources are cleaned in per-test `finally`, including failures.
See [live test setup and inventory](../../../../../test/live/README.md).

### Managed cluster details

Managed AKS status, capabilities, kubelet identity and OIDC/workload-identity
checks share the typed ARM detail read in `az-managed-clusters.ts` (2026-01-01).
The response retains top-level SKU and nested properties; Arc callers are excluded.
Credentials, tenant, cloud endpoint, audience, timeout and cancellation can be injected.
Without an injected credential, missing endpoint/scope defaults come from the
cached configured CLI cloud; explicit overrides win. Injected credentials retain
caller-controlled transport defaults without reading local cloud metadata.
Configuration failures never fall back to public ARM. Sovereign/custom default
routing is unit-tested, not live-validated.
The existing HTTP deadline helper also bounds cold cloud-metadata discovery:
timeoutMs (60 seconds by default) and caller cancellation cover the whole detail
read. Timers/listeners are disposed on both success and failure.

Run `AZ_LIVE_TESTS=1 npm run test:unit -- az-managed-clusters.live.test.ts`
from this plugin directory. The E2E test creates an Entra-enabled AKS cluster in a
uniquely tagged run group and cleans both it and its node group in `finally`.
It defaults to Cloud Native Tools, `eastus2`, and one `Standard_D2as_v6` node;
`AZ_LIVE_SUBSCRIPTION`, `AZ_LIVE_LOCATION` and `AZ_LIVE_AKS_VM_SIZE` override these.
Only authentication uses CLI; all setup, verification and cleanup use REST.
See [live test setup and inventory](../../../../../test/live/README.md).

### Role assignment creation

Role creation uses ARM 2022-04-01 PUT requests, typed User/Group/ServicePrincipal
object IDs, scoped role-definition lookup and deterministic SHA-256 UUIDv8 names.
This idempotent PUT opts into three transport retries for throttling, transient
HTTP failures and network errors, respecting Retry-After, cancellation and the
request timeout. Other writes retain their existing retry defaults.
Writes remain sequential with per-role results. A RoleAssignmentExists conflict
is successful only after confirming the principal, principal type, definition and
exact scope match. No directory lookup is performed for known IDs.
As with the previous CLI scoped lookup, verification uses ARM `atScope()` and
filters the known principal and exact scope client-side.
Conflict verification polls stale assignment lists once per second under one
request-timeout budget (60 seconds by default). It never replays the PUT for
visibility, accepts an inherited/nonmatching assignment, or retries denied reads.
Namespace role creation resolves the managed namespace through ARM; native
namespace absence remains distinct from denied/error responses. CLI role-assignment
creation and listing are no longer granted to the plugin.
Lookup and deletion share the same recognized HTTP 404 absence codes, including
flat ContainerService `NotFound` responses. Denied and unrecognized failures
remain errors rather than being classified as native namespaces.
Production role creation and managed-namespace lookup resolve missing endpoint and
audience defaults with the cached configured-cloud helper. Explicit overrides win;
an injected credential retains caller-controlled transport defaults without CLI
metadata reads. Cloud failures never fall back to public ARM. Sovereign/custom
defaults are unit-tested; live execution remains Cloud Native Tools/public Azure.
Both paths share `getAzureRoleTransport`, which reuses the HTTP deadline helper
to bound cold metadata discovery (60 seconds by default), including cancellation
and timer cleanup. Existing per-request budgets for later paged reads/writes remain
unchanged; there is no new whole-batch role timeout.

Run `AZ_LIVE_TESTS=1 npm run test:unit -- az-role-assignments.live.test.ts`.
The default Cloud Native Tools subscription needs group/identity creation and
role-assignment write permission. The test creates a fresh tagged group and
identity, assigns only a Reader role inside that group, verifies idempotency
through REST, and observes cleanup in `finally`, including failures.
See [live test setup and inventory](../../../../../test/live/README.md).

### Namespace role-assignment reads

The Access tab lists direct assignments through ARM, following all pages and
excluding both inherited and descendant scopes. Managed AKS resolves the actual
managed namespace ID over REST. Arc constructs its namespace scope under
`Microsoft.Kubernetes/connectedClusters` without a namespace lookup. Managed
projects without a subscription label still use the signed-in subscription.

Verification after a grant checks whether the specified Entra object has any
direct assignment at that scope; it does not calculate effective permissions or
group membership. Role names come from ARM role definitions; if a name cannot
be resolved, the role ID is shown instead. The Access tab also tries to enrich
principal names through the configured cloud's Microsoft Graph endpoint. Missing,
deleted, or inaccessible directory objects keep their assignment rows with a null
name. Verification does not call Graph.

The resource operations are HTTP-only. Production still uses the shared,
CLI-backed account, cloud, and token helpers during the authentication migration.

### Managed namespace updates

`getManagedNamespaceDetails` and `updateManagedNamespace` use the managed namespace
GET/PUT API version `2026-01-01`. Updates first read the existing resource and
preserve unrelated writable quotas, network policies, labels, annotations,
adoption/deletion policies, location, and ARM tags. A failed initial read aborts
the update. Read-only identity/status fields are not sent back in the PUT body.

Quota inputs remain numeric millicores for CPU and MiB for memory, serialized as
`m` and `Mi` quantities. Explicit zero is an update; an omitted value leaves the
existing setting unchanged. Project labels merge over existing labels rather
than replacing them. Native namespace labels remain Kubernetes API operations.

`noWait` returns after the service accepts the PUT; otherwise the helper waits
for operation completion and reads the final namespace. Errors and conflicts
are surfaced rather than replaying a failed PUT or reporting accepted work as
completed, except when ARM rejects the PUT with HTTP 400 `BadRequest` because
the parent AKS cluster is still `Updating` — in that case, the helper waits
and retries with a fresh GET and merged PUT until the update deadline (even
with `noWait`). Default token acquisition remains CLI-backed through
`az-token.ts` unless a `credential` is injected (which bypasses CLI account
and cloud discovery); the migrated resource operations themselves use HTTP.

Update requests use the ten-minute transport budget so GET retries can honor
`Retry-After` values longer than one minute. The outer deadline still bounds the
entire account/cloud lookup, update, retries, polling, and final read; a late poll
does not restart that deadline. Caller cancellation also interrupts retry waits.
Standalone details reads retain the transport's normal request timeout.
Update polling, deletion polling, and transport retries share
`waitForAzureRetry` for `Retry-After` parsing and abort cleanup.

An empty HTTP 200 or 204 from a `Location` poll ends polling, not success
verification: the final namespace GET must still confirm `Succeeded`. Empty
HTTP 202 responses remain pending, while operation-status and resource polls
still require their expected response bodies.

Reads and updates resolve the selected subscription's account with read-only
`az account show --subscription`, or the current account when no subscription is
provided. The resolved tenant is used for every resource and polling request;
the CLI default account is not changed. Failed account resolution aborts before
requesting a token or sending a resource request.

The credential is bound to the resolved subscription, not just its tenant, so
other signed-in identities in the same tenant do not supply the request token.
The selected account's named cloud (or the active CLI cloud when older account
metadata omits it) supplies both the ARM endpoint and exact token audience.
Polling URLs must stay on that resolved ARM origin; missing cloud configuration
fails without falling back to public Azure. Public, Government, China, and custom
cloud routing is covered offline, not claimed verified against live services.

When Azure supplies an ETag, the update sends it as `If-Match`. Live validation
observed an ETag but ARM accepted a stale `If-Match` PUT, so callers must treat
this as best-effort metadata rather than an atomic compare-and-swap guarantee.

## Adding a New Function

1. **Find the right module.** Match the Azure resource type: subscriptions go in `az-subscriptions.ts`, cluster operations in `az-clusters.ts`, etc.
2. **Create a new module** only when the function targets a new Azure resource domain (e.g., `az-dns.ts` for DNS zones). Prefix with `az-` and import from `az-cli-core.ts`.
3. **Use `runAzCommand`** for typed JSON responses with automatic error handling. Use `runCommandAsync` when you need raw stdout/stderr control.
4. **Validate inputs** with `isValidGuid` (from `az-cli-core`) or helpers from `az-validation.ts` before interpolating values into KQL queries, OData `--filter` expressions, or JMESPath `--query` strings — this prevents query injection. (CLI args are passed as arrays via `pluginRunCommand`, so shell injection is not a concern.)

## Return Type Conventions

**Operations that can fail gracefully:**

```typescript
{ success: boolean; error?: string }
```

**Operations returning raw CLI output:**

```typescript
{
  stdout: string;
  stderr: string;
}
```

Returned by `runCommandAsync`. Callers check `stderr` for errors.

**Operations returning data with status:**

```typescript
{ success: boolean; stdout: string; stderr: string; error?: string }
```

`createManagedNamespace` and `deleteManagedNamespace` keep this return shape for existing
callers. Because they use REST, `stdout` and `stderr` are empty; failures are reported in `error`.

**`runAzCommand<T>`** — runs an `az` CLI command and returns `{ success: boolean; data?: T; error?: string }`. Does **not** throw on CLI errors — returns `success: false` with an `error` message instead. JSON parsing is not automatic; callers pass an optional `parseOutput` function (commonly `JSON.parse`) to convert stdout into `T`. Handles `needsRelogin` detection internally.

**`runCommandAsync`** — always resolves (never throws). Returns `{ stdout, stderr }`. Callers must check stderr.

## Error Handling

- **`runCommandAsync`** uses Headlamp's `pluginRunCommand` bridge under the hood and always resolves. Check `stderr` for errors.
- **`runAzCommand`** builds on `runCommandAsync` and adds optional JSON parsing via a caller-provided `parseOutput` function, plus `needsRelogin` detection and `isAzError` checking. It never throws on CLI errors; instead it returns `{ success: false, error }`.
- **`needsRelogin(stderr)`** — returns `true` when the error indicates an expired/invalid token. UI components use this to redirect to the login page.
- **`isAzError(stderr)`** — returns `true` when stderr includes the Azure CLI `ERROR:` prefix. Other stderr output (warnings, informational messages) does not trigger this check.
- **`isValidGuid(value)`** — validates subscription/tenant IDs before interpolating into KQL queries or other string-based query contexts to prevent query injection.
