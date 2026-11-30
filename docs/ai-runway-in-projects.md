# Run AI Runway in an AKS desktop Project

[AI Runway](https://github.com/ai-runway/airunway) provides a web dashboard and a `ModelDeployment` API for deploying models on Kubernetes. This guide shows how to run AI Runway with KAITO and the Gateway API Inference Extension inside an AKS desktop Project.

The walkthrough is pinned to [AI Runway v0.8.0](https://github.com/ai-runway/airunway/releases/tag/v0.8.0). That release pins Gateway API `v1.5.1`, Gateway API Inference Extension `v1.5.0`, KAITO `0.10.0`, and Istio `1.30.0` in [`versions.env`](https://github.com/ai-runway/airunway/blob/v0.8.0/versions.env). AI Runway's APIs are experimental and can change between releases.

## Prerequisites

Before you begin, make sure you have:

- An AKS cluster that meets the [AKS desktop cluster requirements](cluster-requirements.md). Microsoft Entra ID, Azure RBAC, and a network policy engine are required for the Project behavior in this guide.
- Enough CPU, memory, and, for GPU models, GPU capacity for the model and the resources AI Runway creates around it.
- `kubectl`, `helm`, and access to the cluster.
- Permission to install cluster-scoped components and CRDs. A cluster operator normally installs AI Runway, KAITO, Gateway API, the inference extension, and the gateway implementation. A Project user deploys the model inside the Project.
- AI Runway v0.8.0, its controller and dashboard, the KAITO provider, KAITO `0.10.0`, and a gateway that supports the inference extension. Follow AI Runway's [v0.8.0 deployment guide](https://github.com/ai-runway/airunway/blob/v0.8.0/deploy/README.md) and [gateway guide](https://github.com/ai-runway/airunway/blob/v0.8.0/docs/gateway.md).

Selecting the v0.8.0 Git tag alone does not pin the running components. The checked-in AI Runway manifests use `latest`, so replace those component images with `ghcr.io/ai-runway/airunway/<component>:0.8.0` (or immutable digests for the same release). Use the versioned Gateway API, Gateway API Inference Extension, Istio, and KAITO artifacts named in `versions.env`; do not substitute the `latest` Gateway API manifest. See the [v0.8.0 release notes](https://github.com/ai-runway/airunway/releases/tag/v0.8.0) for the image and three-phase controller installation requirements.

The AI Runway dashboard is installed outside the Project, typically in `airunway-system`. The Project contains the model's `ModelDeployment` and the resources the operators create for it.

## Create the Project

Create an AKS managed-namespace Project in AKS desktop, or open an existing Project that you want to use.

When you set the Networking Policies:

1. Keep ingress at **Allow traffic within same namespace**. The two policies below add the external namespaces that AI Runway needs without opening all ingress.
1. Keep egress at **Allow all traffic**. The model needs DNS and access to model downloads.

At the Compute Quota step, raise the CPU and memory quota if the selected model needs more than the wizard defaults. The defaults are 2000 millicores of CPU and 4096 MiB of memory for both requests and limits. The quota applies to all containers in the Project, including AI Runway's endpoint picker.

Before deploying, the cluster operator should verify the Project user's permissions for each operation: creating and updating `ModelDeployment` and Project resources, accessing the dashboard namespace, and using `pods/portforward` and `services/proxy`. The wizard's role choices and the exact Azure role scope are separate permission concerns; select the existing Project role that your operator has approved for those operations.

## Add container defaults for the quota

An AKS managed-namespace Project gets a `ResourceQuota` for CPU and memory requests and limits, but it does not get a `LimitRange`. A container that omits any of those four values is rejected by the quota.

AI Runway v0.8.0 cannot supply all four values itself for the KAITO llama.cpp path. The `ModelDeployment` CPU and memory fields become container **requests** only, and the endpoint picker (`<model>-epp`) has no resource requirements. Add a `LimitRange` so Kubernetes fills in the missing requests and limits when the operator creates pods:

```yaml
apiVersion: v1
kind: LimitRange
metadata:
  name: default-container-resources
  namespace: <project>
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 500m
        memory: 1Gi
      default:
        cpu: "1"
        memory: 2Gi
```

Save the manifest as `limitrange.yaml`, replace `<project>`, and apply it before you deploy a model:

```bash
kubectl apply -f limitrange.yaml
```

The values above are sized for the sample later in this guide, not for every model. A Kubernetes request cannot exceed the corresponding container limit, so a model with a larger request also needs a larger `default` limit in this `LimitRange`. Set both the injected defaults and the Project quota before the deployment. For the sample only, the model container and endpoint picker use all of the default 2-CPU and 4-GiB limit quota. This calculation assumes one container in each pod and no injected sidecars; raise the quota if the model needs more capacity, you deploy more models, or the pod gains additional containers.

> [!IMPORTANT]
> A `LimitRange` supplies defaults only for containers that omit a value. A model can still request more CPU or memory than the Project quota allows. Check the model's own resource requirements before deploying it.

## Add the required ingress policies

The Project's default ingress policy allows traffic from pods in the same namespace. AI Runway also needs traffic from the inference gateway and, for the dashboard chat, from the API server proxy. Add both policies.

### Allow the inference gateway

Replace `<gateway-namespace>` with the namespace that contains the Gateway resource.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-inference-gateway
  namespace: <project>
spec:
  podSelector: {}
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: <gateway-namespace>
      ports:
        - protocol: TCP
          port: 5000
        - protocol: TCP
          port: 9002
```

The Gateway reaches the llama.cpp model on port 5000 and the endpoint picker on its default port 9002. Without this policy, a request through the Gateway can time out even while the model pods are running. The example is scoped to the ports used by this guide, but still admits matching traffic from every pod in the Gateway namespace. If that namespace contains unrelated pods, have the gateway operator add a pod selector for the actual data-plane pods.

### Allow the API server proxy used by the dashboard chat

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-api-server-proxy
  namespace: <project>
spec:
  podSelector: {}
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              app: konnectivity-agent
      ports:
        - protocol: TCP
          port: 5000
```

The namespace selector and pod selector are in the same `from` entry. Together, they admit only `konnectivity-agent` pods in `kube-system`, rather than admitting all pods in that namespace. Port 5000 is the llama.cpp serving port in the sample; adjust the port if the selected model uses a different serving port.

> [!NOTE]
> This policy targets clusters that route API server proxy traffic through `konnectivity-agent`. The source and labels for API Server VNet Integration haven't been verified for this guide. If your cluster uses VNet Integration, ask the cluster operator to identify the proxy source and adapt this policy before relying on the dashboard chat.

Save the two manifests as `allow-inference-gateway.yaml` and `allow-api-server-proxy.yaml`, replace their placeholders, and apply them with `kubectl` or AKS desktop's resource editor (**Create / Apply**):

```bash
kubectl apply -f allow-inference-gateway.yaml
kubectl apply -f allow-api-server-proxy.yaml
```

After an Info tab update, check that the Project still has the added `LimitRange` and NetworkPolicies and reapply them if needed. Whether AKS preserves user-added policy and quota resources during managed-namespace updates has not been verified in this guide.

## Deploy a model

You can deploy from the AI Runway dashboard or apply a `ModelDeployment` directly. The following CPU-only KAITO example is based on the [AI Runway v0.8.0 end-to-end sample](https://github.com/ai-runway/airunway/blob/v0.8.0/controller/test/e2e/testdata/cpu-modeldeployment.yaml). Replace `<project>` with the Project namespace.

```yaml
apiVersion: airunway.ai/v1alpha1
kind: ModelDeployment
metadata:
  name: llama-cpu
  namespace: <project>
spec:
  model:
    source: custom
  provider:
    name: kaito
  engine:
    type: llamacpp
  resources:
    cpu: "1"
    memory: 2Gi
  image: ghcr.io/kaito-project/aikit/llama3.2:1b
  gateway:
    enabled: true
```

Save the manifest as `modeldeployment.yaml`, set your Project namespace, and apply it:

```bash
PROJECT_NAMESPACE=my-project
kubectl apply -f modeldeployment.yaml
kubectl get modeldeployments -n "$PROJECT_NAMESPACE" -w
```

Wait for the `ModelDeployment` to become ready, then inspect the operator-created resources:

```bash
PROJECT_NAMESPACE=my-project
kubectl get pods,services,inferencepools,httproutes -n "$PROJECT_NAMESPACE"
kubectl describe modeldeployment llama-cpu -n "$PROJECT_NAMESPACE"
```

If the deployment stays at “Workspace created, waiting for pods to be ready,” inspect events on the KAITO-created workload. A quota error such as `failed quota: defaultresourcequota: must specify limits.cpu` means the `LimitRange` is missing or is not meeting the quota's requirements.

For GPU or Hugging Face models, choose a supported model in the AI Runway dashboard and add the model-specific resource requests and any required token secret. For the KAITO llama.cpp path checked here, the CPU and memory values in a `ModelDeployment` become requests; the `LimitRange` supplies missing limits. Other providers and KAITO's vLLM preset path render their workloads differently.

## Open the dashboard and use chat

The AI Runway dashboard Service is `airunway-system/airunway`. It is outside the Project, so it does not appear in the Project's resource list. Your user needs permission to read and port-forward pods in `airunway-system`.

In AKS desktop:

1. Select the cluster.
1. Open **Network** > **Services**.
1. Find the `airunway` Service in the `airunway-system` namespace.
1. Open **Ports**, select **Forward port**, enter a local port (or leave it empty), and select **Start**.
1. Open `http://localhost:<port>` in a browser.

The command-line equivalent is:

```bash
kubectl port-forward -n airunway-system svc/airunway 3001:80
```

Open the forwarded URL. If the dashboard shows a login page, run `airunway login` in the terminal or paste an access token as directed by AI Runway.

Select **Deployments**, open the running model, and use **Chat with model**. The chat panel appears for a running deployment that has a frontend Service.

If chat returns an authorization error, check the user's Kubernetes permissions, including access to the model Service through `services/proxy`. If chat times out with a proxy error while the model is healthy, check the API server proxy NetworkPolicy and confirm that the cluster routes this traffic through `konnectivity-agent`.

## What AKS desktop shows today

AKS desktop can show the core Kubernetes resources in the Project, including the model workload, endpoint picker, Services, ConfigMaps, NetworkPolicies, `LimitRange`, and `ResourceQuota`.

Some AI Runway resources are custom resources. AKS desktop does not list or count `ModelDeployment`, `Workspace`, `InferencePool`, or `HTTPRoute` in the Project views today. Open them from the cluster's **Custom Resources** view instead. The Project map also might not draw ownership edges for these custom resources, and it does not include the Gateway when the Gateway is in another namespace.

The Project Logs and Metrics views currently list Deployments, so a model implemented as a StatefulSet may not be selectable there. AI Runway's dashboard provides deployment details, logs, and its own chat panel.

## Troubleshooting and current limits

- **Pods are rejected with `failed quota: defaultresourcequota`**: Apply the `LimitRange`, then compare the resulting requests and limits for every Project container with the quota. Check the model workload's events; the Project overview does not currently flag this rejection.
- **Gateway requests time out**: Confirm that the Gateway is in the namespace named by `allow-inference-gateway`, that the gateway route is accepted, and that the Project has the policy.
- **The dashboard opens but chat returns a 504 proxy error**: Check the `allow-api-server-proxy` policy. On an API Server VNet Integration cluster, the exact proxy source must be confirmed by the cluster operator.
- **A Project update changes the policy or quota setup**: Verify the user-added `LimitRange` and NetworkPolicies after the update. Managed-namespace update preservation is not yet verified here.
- **A different AI Runway release is installed**: Check the upstream [`versions.env`](https://github.com/ai-runway/airunway/blob/v0.8.0/versions.env) and generated resource behavior again. The KAITO llama.cpp requests-only finding and resource snippets in this page were checked against `v0.8.0`.

This guide was validated by parsing the YAML examples and comparing the behavior with AI Runway v0.8.0 source. It was not run against a live AKS cluster.
