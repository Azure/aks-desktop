# AKS Desktop Headlamp plugin

The AKS Desktop plugin adds Azure and AKS workflows to Headlamp.

Application branding lives in the independent
[aks-desktop-theme plugin](../aks-desktop-theme/README.md). Without that plugin,
AKS workflows use Headlamp's default theme, logo, empty state, and Help menu.

## Upgrade Insights preview

The native Upgrade Insights UI is disabled by default in **Preview Features**.
It uses the existing Azure Account login and native Azure HTTP transport; no
standalone plugin or bridge installation is needed. Users explicitly choose
subscriptions to browse readiness, inspect stored scoped evaluations, and
confirm generation of a new stored insight. It never initiates an upgrade.
See the [feature guide](src/components/UpgradeInsights/README.md) for permissions,
the preview API contract, account isolation, and provenance.

## Cluster addon enablement

`enableClusterAddon` delegates KEDA, VPA, and Managed Prometheus selections to
`enableClusterAddonsViaRest`. Standalone and combined selections use a single
conditional AKS cluster PUT (`2026-01-01`), preserving writable cluster
configuration and omitting read-only fields. When all selected addons are already
enabled, no PUT is issued unless the cluster is in a failed or canceled
provisioning state. Clusters being deleted or canceling an operation are rejected.
Retry a canceling cluster after cancellation completes.

Cluster payload filtering, addon merging, and ETag validation live in
`az-cluster-update.ts`. Prometheus provisioning and addon orchestration remain in
`az-prometheus-provisioning.ts`.

Node pool profiles are omitted from addon updates so concurrent pool-only changes
are preserved independently of the cluster ETag.

Updates send the latest cluster ETag in `If-Match`. A `412` response triggers one
fresh read and merge; a second conflict is reported. Missing ETags stop the
update before monitor artifact provisioning rather than allowing an unconditional
write. Mixed Prometheus selections reuse the same path and re-read the cluster
after monitor artifact provisioning.

If Prometheus changes from enabled to disabled during a conflict, the operation
stops and asks the user to retry so monitoring resources are restored before
re-enabling it. Initial enablement still retries unrelated conflicts.

Cluster updates remain non-blocking: a successful or accepted PUT reports
submission, not completed provisioning. HTTP errors and terminal failures in
the PUT response are reported; later asynchronous failures are not polled here.

### Live addon tests

The opt-in `az-prometheus-provisioning.live.test.ts` creates two temporary AKS
clusters sequentially. It checks standalone KEDA/VPA, combined Prometheus
enablement, configuration preservation, repeat calls without PUTs, and real stale
ETag rejection. It does not exercise timed cancellation or deletion races.

Run from this plugin directory with Azure CLI installed and logged in:

```sh
AZ_LIVE_TESTS=1 AZ_LIVE_SUBSCRIPTION="<subscription-guid>" AZ_LIVE_LOCATION=eastus2 \
  npm run test:unit -- src/utils/azure/az-prometheus-provisioning.live.test.ts --reporter=verbose --disableConsoleIntercept
```

Set `AZ_LIVE_AKS_VM_SIZE` if the default `Standard_D2as_v6` is unavailable.
Use only `Cloud Native Tools` for live validation. The `<subscription-guid>` above
must identify that subscription; omit `AZ_LIVE_SUBSCRIPTION` to use the shared
default, not the current CLI default. Do not point the run at another subscription
or switch to another cloud. The account needs AKS, resource-group and monitoring
write/delete permissions, provider-registration permissions, and available VM
quota. These tests create billable resources.

The test wrapper deletes each temporary cluster's resource and node groups and
reports cleanup failures. Default Azure Monitor workspaces and their groups may
be shared with other clusters, so they are retained even if the run creates them.
Do not delete those shared resources without checking their other consumers.

## Azure sign-in and reloads

Native Azure credentials remain in memory and require sign-in again after an app
reload. The plugin stores only a non-secret policy to prevent silently switching
to an unrelated Azure CLI account after native sign-in or sign-out. A fresh
installation still supports the existing CLI account, and the CLI sign-in option
can explicitly restore CLI fallback.

If application storage is unavailable, implicit CLI fallback is blocked and
native sign-in cannot start safely. If storage fails during sign-out, the
in-memory session is cleared but the policy may not survive a reload; sign out
of Azure CLI manually and restore application storage.

## Command policy

The plugin requests commands through `pluginRunCommand`, but it does not define
its own permissions. The product owner reviews and declares allowed commands in
the root `package.json#headlamp.runCommands` policy. Each policy selects the
runtime environment and plugin installation location, identifies this plugin by bundle and
package name, and lists allowed commands:

```json
{
  "environment": "production",
  "pluginLocation": "shipped",
  "plugins": [{ "bundleName": "aks-desktop", "packageName": "aks-desktop" }],
  "commands": [
    {
      "tool": "kubectl",
      "args": ["config"],
      "allowTrailingArgs": true
    }
  ]
}
```

Do not add `headlamp.runCommands` to this plugin's `package.json`. A plugin-owned
policy would let the plugin grant commands to itself. The Headlamp source
package copies the product-owned policy into the generated product manifest.

Headlamp validates the selected product policy and enforces it in Electron's
main process before starting a command.
