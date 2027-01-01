// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { K8s, useTranslation } from '@kinvolk/headlamp-plugin/lib';
import React, { useEffect, useRef, useState } from 'react';
import { useHistory } from 'react-router-dom';
import { trackError, trackFeature } from '../../../telemetry';
import { checkClusterAccessible } from '../../../utils/azure/aksHybridEdgeProxy';
import { debugLog } from '../../../utils/azure/az-cli-core';
import { assignAzureRoles } from '../../../utils/azure/az-identity';
import { checkNamespaceExists } from '../../../utils/azure/az-namespace-access';
import {
  createManagedNamespace,
  type ManagedNamespaceCreation,
} from '../../../utils/azure/az-namespaces';
import { registerContainerServiceProvider } from '../../../utils/azure/az-resource-providers';
import { AZURE_SUBSCRIPTION_TENANT_CHANGE_EVENT } from '../../../utils/azure/az-token';
import { computeArcProjectRoles } from '../../../utils/azure/identityRoles';
import { assignRolesToNamespace } from '../../../utils/azure/roleAssignment';
import {
  AUTHZ_MODEL_AZURE_RBAC,
  AUTHZ_MODEL_KUBERNETES_RBAC,
  AUTHZ_MODEL_LABEL,
  PROJECT_ID_LABEL,
  PROJECT_MANAGED_BY_LABEL,
  PROJECT_MANAGED_BY_VALUE,
  RESOURCE_GROUP_LABEL,
  SUBSCRIPTION_LABEL,
} from '../../../utils/constants/projectLabels';
import { reviewNamespaceAccess } from '../../../utils/kubernetes/accessReview';
import { applyNamespaceManifest } from '../../../utils/kubernetes/namespaceUtils';
import { getClusterSettings, setClusterSettings } from '../../../utils/shared/clusterSettings';
import { isEntraObjectId } from '../../../utils/shared/entraIdentifiers';
import { STEPS } from '../types';
import { useAzureResources } from './useAzureResources';
import { getClusterRegistrationState } from './useBasicsStep';
import { useClusterCapabilities } from './useClusterCapabilities';
import { useFormData } from './useFormData';
import { useNamespaceCheck } from './useNamespaceCheck';
import { useValidation } from './useValidation';

/** Set to `true` locally to enable verbose debug logging. Never enable in production. */
const DEBUG = false;

function safelyTrackFeature(properties: Parameters<typeof trackFeature>[0]) {
  try {
    trackFeature(properties);
  } catch {}
}

function safelyTrackError(properties: Parameters<typeof trackError>[0]) {
  try {
    trackError(properties);
  } catch {}
}

/**
 * All state and handlers returned by {@link useCreateAKSProjectWizard}.
 * Pass the whole object (plus a few derived values) into
 * {@link CreateAKSProjectPure} as props.
 */
export interface UseCreateAKSProjectWizardResult {
  // ── Step navigation ──────────────────────────────────────────────────────
  /** Zero-based index of the currently visible wizard step. */
  activeStep: number;
  /** Ordered step labels used to render the breadcrumb navigation bar. */
  steps: typeof STEPS;
  /** Advances `activeStep` and clears any Azure resource errors. */
  handleNext: () => void;
  /** Decrements `activeStep`. */
  handleBack: () => void;
  /** Jumps directly to `step`. */
  handleStepClick: (step: number) => void;
  /**
   * Submits the project-creation form.  Creates the managed namespace,
   * polls for readiness, assigns user roles, and updates the creation
   * overlay state throughout.  A 10-minute timeout guard prevents silent hangs.
   */
  handleSubmit: () => Promise<void>;
  /** Navigates back to the home route (`/`). */
  onBack: () => void;

  // ── Creation-overlay state ────────────────────────────────────────────────
  /** `true` while the namespace-creation request is in-flight. */
  isCreating: boolean;
  /** Status message updated at each stage of the creation process. */
  creationProgress: string;
  /** Error message if creation failed, or `null` when not in an error state. */
  creationError: string | null;
  /**
   * Non-fatal problems from a project that was still created — a grant that could
   * not be made, or one that could not be verified. Empty on a clean run.
   */
  creationWarnings: string[];
  /** Direct setter for {@link creationError} (used by the connector to dismiss the overlay). */
  setCreationError: React.Dispatch<React.SetStateAction<string | null>>;
  /** Direct setter for {@link creationProgress} (used by the connector to clear on dismiss). */
  setCreationProgress: React.Dispatch<React.SetStateAction<string>>;
  /** `true` when the project was created successfully and the success dialog is open. */
  showSuccessDialog: boolean;
  /** Direct setter for {@link showSuccessDialog}. */
  setShowSuccessDialog: React.Dispatch<React.SetStateAction<boolean>>;
  /** Name of the first application entered by the user in the success dialog. */
  applicationName: string;
  /** Setter for {@link applicationName}. */
  setApplicationName: React.Dispatch<React.SetStateAction<string>>;

  // ── Sub-hook results (forwarded to step components) ───────────────────────
  /** Collected form values from the wizard steps. */
  formData: ReturnType<typeof useFormData>['formData'];
  /** Updates a single key in {@link formData}. */
  updateFormData: ReturnType<typeof useFormData>['updateFormData'];
  /** Subscriptions, clusters, loading states, and fetch actions for Azure resources. */
  azureResources: ReturnType<typeof useAzureResources>;
  /** Namespace existence check state and action. */
  namespaceCheck: ReturnType<typeof useNamespaceCheck>;
  /** Cluster capability flags (SKU, network policy, add-on status). */
  clusterCapabilities: ReturnType<typeof useClusterCapabilities>;
  /** Per-step validation result used to gate the "Next" / "Create Project" button. */
  validation: ReturnType<typeof useValidation>;
  /** Error raised while persisting an adopted managed-cluster scope on the Basics step. */
  scopeAdoptionError: string | null;
  /**
   * `true` when the cluster name in the form is not found in the local Headlamp
   * cluster registry, `undefined` when no cluster is selected.
   */
  isClusterMissing: boolean | undefined;
  /**
   * True when the selected cluster is Arc (AKS Hybrid & Edge).
   */
  isArcCluster: boolean;
  /**
   * True when the grant will be a Kubernetes RoleBinding, making a UPN mandatory
   * for every assignee. False for managed AKS and for Arc clusters authorizing
   * through Azure RBAC, both of which key on the object ID.
   */
  requiresUpn: boolean;
  /**
   * Live reachability of the selected Arc (AKS Hybrid & Edge) cluster. `accessible`
   * is `null` when not applicable (managed cluster, none selected, or not connected),
   * `true`/`false` once the API probe resolves. Used by the Basics step to explain a
   * disabled "Next" button.
   */
  clusterAccess: { checking: boolean; accessible: boolean | null };
  /** Ref object for the step content container, used to manage focus and scroll position. */
  stepContentRef: React.RefObject<HTMLDivElement>;
}

/**
 * Manages all wizard state and side-effects for the Create AKS Project flow.
 *
 * Extracted from `CreateAKSProject.tsx` so it can be unit-tested independently
 * and so that {@link CreateAKSProjectPure} remains a pure presentational component.
 * The hook composes every domain-specific sub-hook and exposes a single flat
 * object that can be spread directly onto {@link CreateAKSProjectPure}.
 *
 * @returns Wizard state and handlers ready to spread into {@link CreateAKSProjectPure}.
 */
export function useCreateAKSProjectWizard(): UseCreateAKSProjectWizardResult {
  const history = useHistory();
  const { t } = useTranslation();

  const [activeStep, setActiveStep] = useState(0);
  const [isCreating, setIsCreating] = useState(false);
  const creatingRef = useRef(false);
  const [creationProgress, setCreationProgress] = useState('');
  const [creationError, setCreationError] = useState<string | null>(null);
  const azureResources = useAzureResources();
  const [subscriptionMetadataFresh, setSubscriptionMetadataFresh] = useState(
    () => azureResources.subscriptions.length > 0
  );
  const [scopeAdoptionError, setScopeAdoptionError] = useState<string | null>(null);
  // Non-fatal problems from a project that was still created — e.g. a grant that
  // could not be made or could not be verified.
  const [creationWarnings, setCreationWarnings] = useState<string[]>([]);
  const [showSuccessDialog, setShowSuccessDialog] = useState(false);
  const [applicationName, setApplicationName] = useState('');
  const terminalTrackedRef = useRef(false);
  /** Guards asynchronous completion after the hook's mounted lifetime. */
  const isMountedRef = useRef(false);
  /** Monotonic owner token so cancelled attempts cannot clear a newer attempt's UI. */
  const submissionIdRef = useRef(0);
  const submissionInProgressRef = useRef<string | null>(null);
  /** Retains accepted or completed creation for the current namespace settings. */
  const namespaceCreationRef = useRef<
    | { key: string; stage: 'accepted'; creation: ManagedNamespaceCreation }
    | { key: string; stage: 'completed' }
    | null
  >(null);
  const tenantRevisionRef = useRef(0);
  // Live accessibility of the selected Arc (AKS Hybrid & Edge) cluster, determined
  // by a real Kubernetes API probe rather than a cached Arc heartbeat. `accessible`
  // is `null` when not applicable (managed cluster, none selected, or not connected).
  const [clusterAccess, setClusterAccess] = useState<{
    checking: boolean;
    accessible: boolean | null;
  }>({ checking: false, accessible: null });
  const stepContentRef = useRef<HTMLDivElement>(null);

  // Retains the in-flight Microsoft.ContainerService registration promise so
  // handleSubmit can await it before creating the namespace. See the comment
  // on the subscription effect below for what this does and doesn't guarantee.
  const registrationRef = useRef<Promise<void> | null>(null);
  const registrationAbortRef = useRef<AbortController | null>(null);
  const submissionRegistrationAbortRef = useRef<AbortController | null>(null);

  // Track the 2-second success-dialog delay timer so it can be cleared on unmount,
  // preventing a setState call on an unmounted component (React warning / memory leak).
  const successTimeoutRef = useRef<number | undefined>(undefined);
  const subscriptionRefreshRef = useRef(0);

  const refreshSubscriptionMetadata = React.useCallback(
    async (invalidate = true) => {
      const refreshId = ++subscriptionRefreshRef.current;
      if (invalidate) setSubscriptionMetadataFresh(false);
      try {
        const subscriptions = await azureResources.fetchSubscriptions();
        if (refreshId === subscriptionRefreshRef.current) {
          setSubscriptionMetadataFresh(true);
        }
        return subscriptions;
      } catch (error) {
        if (refreshId === subscriptionRefreshRef.current) {
          setSubscriptionMetadataFresh(false);
        }
        throw error;
      }
    },
    [azureResources.fetchSubscriptions]
  );

  useEffect(() => {
    safelyTrackFeature({ feature: 'aksd.project-create', status: 'opened' });
  }, []);

  const { formData, updateFormData } = useFormData();

  useEffect(() => {
    const handleTenantChange = (event: Event) => {
      const subscriptionIds =
        event instanceof CustomEvent && Array.isArray(event.detail?.subscriptionIds)
          ? event.detail.subscriptionIds
          : undefined;
      if (
        subscriptionIds &&
        !subscriptionIds.some(
          (id: unknown) =>
            typeof id === 'string' && id.toLowerCase() === formData.subscription.toLowerCase()
        )
      ) {
        return;
      }
      tenantRevisionRef.current++;
      const namespaceWasCompleted = namespaceCreationRef.current?.stage === 'completed';
      namespaceCreationRef.current = null;
      if (!namespaceWasCompleted || successTimeoutRef.current === undefined) {
        registrationAbortRef.current?.abort();
        submissionRegistrationAbortRef.current?.abort();
      }
      void refreshSubscriptionMetadata().catch(error => {
        if (creatingRef.current) {
          setCreationError(
            t(
              'Could not refresh Azure subscription metadata after the account change: {{message}}',
              {
                message: error instanceof Error ? error.message : t('Unknown error'),
              }
            )
          );
        }
      });
      if (!creatingRef.current) return;
      clearTimeout(successTimeoutRef.current);
      if (creatingRef.current) {
        creatingRef.current = false;
        setIsCreating(false);
        setCreationProgress('');
        setCreationError(
          t(
            'Azure tenant changed. Project creation stopped; resources and access grants may already exist. Inspect and recover the partially created project and review existing grants before retrying.'
          )
        );
      }
    };
    window.addEventListener(AZURE_SUBSCRIPTION_TENANT_CHANGE_EVENT, handleTenantChange);
    window.addEventListener('azure-account-change', handleTenantChange);
    return () => {
      window.removeEventListener(AZURE_SUBSCRIPTION_TENANT_CHANGE_EVENT, handleTenantChange);
      window.removeEventListener('azure-account-change', handleTenantChange);
    };
  }, [formData.subscription, refreshSubscriptionMetadata, t]);

  const registrationSubscription = azureResources.subscriptions.find(
    subscription => subscription.id === formData.subscription
  );
  const registrationTenant = registrationSubscription?.tenant;
  const registrationCloud = registrationSubscription?.environmentName;
  const namespaceSettingsKey = JSON.stringify([
    formData.subscription,
    formData.resourceGroup,
    formData.cluster,
    formData.clusterType ?? 'aks',
    formData.projectName,
    formData.cpuRequest,
    formData.cpuLimit,
    formData.memoryRequest,
    formData.memoryLimit,
    formData.ingress,
    formData.egress,
  ]);
  const namespaceSettingsKeyRef = useRef(namespaceSettingsKey);
  namespaceSettingsKeyRef.current = namespaceSettingsKey;
  const submissionTargetKey = JSON.stringify([namespaceSettingsKey, formData.userAssignments]);
  const submissionTargetKeyRef = useRef(submissionTargetKey);
  submissionTargetKeyRef.current = submissionTargetKey;
  const namespaceCreationKey = JSON.stringify([
    namespaceSettingsKey,
    registrationTenant,
    registrationCloud,
  ]);
  useEffect(() => {
    namespaceCreationRef.current = null;
    if (submissionInProgressRef.current !== null) {
      registrationAbortRef.current?.abort();
      submissionRegistrationAbortRef.current?.abort();
    }
  }, [namespaceCreationKey]);
  const clusterCapabilities = useClusterCapabilities();
  const namespaceCheck = useNamespaceCheck();

  const clustersConf = K8s.useClustersConf();
  const clusterRegistrationState = formData.cluster
    ? getClusterRegistrationState(
        clustersConf,
        formData.cluster,
        formData.subscription,
        formData.resourceGroup,
        formData.clusterType
      )
    : undefined;
  const isClusterMissing =
    clusterRegistrationState === 'missing' || clusterRegistrationState === 'scope-conflict'
      ? true
      : undefined;

  // Whether the selected cluster is an Arc-connected (AKS Hybrid & Edge) cluster.
  // Arc clusters have no `az aks namespace` surface, so the wizard applies a native
  // Kubernetes manifest via the K8s API instead of creating a managed namespace, and
  // the `az`-only preflight side-effects below are skipped for them.
  // Resolved by kind and resource group as well as name: a managed AKS cluster and
  // an Arc one can share a name, and matching the wrong one here would send the
  // project down the wrong creation path entirely.
  const selectedClusterObj = formData.cluster
    ? azureResources.clusters.find(
        c =>
          c.name === formData.cluster &&
          c.resourceGroup === formData.resourceGroup &&
          (formData.clusterType === undefined || c.clusterType === formData.clusterType)
      )
    : undefined;
  const isArcCluster = selectedClusterObj?.clusterType === 'aksarc';
  // Which authorization model the selected cluster uses. Only a cluster granting
  // through native Kubernetes RBAC writes a RoleBinding, and only that grant needs
  // a UPN — Azure RBAC keys on the object ID instead.
  const azureRbacEnabled = selectedClusterObj?.azureRbacEnabled === true;
  const requiresUpn = isArcCluster && !azureRbacEnabled;

  const validation = useValidation(
    activeStep,
    formData,
    namespaceCheck,
    isClusterMissing,
    clusterCapabilities.capabilities,
    isArcCluster,
    clusterAccess,
    requiresUpn
  );

  useEffect(() => {
    void refreshSubscriptionMetadata(false).catch(() => undefined);
  }, [refreshSubscriptionMetadata]);

  /**
   * @param subscriptionId - Current selection; empty skips provider registration.
   * @param tenantId - Selected account tenant, when metadata is available.
   * @param cloudName - Selected CLI cloud; missing metadata defers the request.
   * @returns A fresh cancellation lifecycle, with its registration promise retained
   * for submission. Timeout retries replace an aborted lifecycle, never revive it.
   */
  const startProviderRegistration = React.useCallback(
    (subscriptionId: string, tenantId?: string, cloudName?: string) => {
      const controller = new AbortController();
      registrationAbortRef.current = controller;
      registrationRef.current = null;
      if (subscriptionId && cloudName) {
        // An existing AKS cluster already requires registration, so acceptance is sufficient.
        registrationRef.current = registerContainerServiceProvider(subscriptionId, {
          signal: controller.signal,
          tenantId,
          cloudName,
        }).then(result => {
          if (!result.success) {
            debugLog('Microsoft.ContainerService registration failed:', result.error);
          }
        });
      } else if (subscriptionId) {
        debugLog('Waiting for selected subscription cloud metadata before provider registration');
      }
      return controller;
    },
    []
  );

  useEffect(() => {
    const controller = startProviderRegistration(
      formData.subscription,
      registrationTenant,
      registrationCloud
    );
    if (formData.subscription) {
      azureResources.fetchClusters(formData.subscription);
    } else {
      azureResources.clearClusters();
    }
    clusterCapabilities.clearCapabilities();
    return () => {
      controller.abort();
      if (registrationAbortRef.current === controller) {
        registrationAbortRef.current.abort();
      }
    };
  }, [formData.subscription, registrationTenant, registrationCloud, startProviderRegistration]);

  useEffect(() => {
    // Managed AKS detail reads do not apply to Arc
    // (AKS Hybrid & Edge) clusters — skip the fetch for them.
    if (!isArcCluster && formData.cluster && formData.subscription && formData.resourceGroup) {
      clusterCapabilities.fetchCapabilities(
        formData.subscription,
        formData.resourceGroup,
        formData.cluster
      );
    } else {
      clusterCapabilities.clearCapabilities();
    }
  }, [formData.cluster, formData.subscription, formData.resourceGroup, isArcCluster]);

  useEffect(() => {
    namespaceCheck.clearStatus();
    const timeoutId = setTimeout(() => {
      if (!formData.projectName || !formData.cluster) {
        return;
      }
      if (isArcCluster) {
        if (isClusterMissing) {
          return;
        }
        // Arc clusters: check existence directly via the Kubernetes API.
        namespaceCheck.checkNamespaceViaK8s(formData.cluster, formData.projectName);
      } else if (formData.resourceGroup && formData.subscription) {
        namespaceCheck.checkNamespace(
          formData.cluster,
          formData.resourceGroup,
          formData.projectName,
          formData.subscription
        );
      }
    }, 500);

    return () => clearTimeout(timeoutId);
  }, [
    formData.projectName,
    formData.cluster,
    formData.resourceGroup,
    formData.subscription,
    isArcCluster,
    isClusterMissing,
  ]);

  // Verify an Arc (AKS Hybrid & Edge) cluster is actually reachable with a live
  // Kubernetes API probe when it's selected — a cluster can report a `Succeeded`
  // state in Azure yet be unreachable (proxy down / cluster offline). The result
  // gates the "Next" button (via validation) so the user can't proceed with an
  // unreachable cluster. Only applies to Arc clusters that are already connected;
  // managed clusters create their namespace through Azure ARM, which doesn't need
  // the cluster's API to be reachable from here.
  useEffect(() => {
    if (!isArcCluster || isClusterMissing || !formData.cluster) {
      setClusterAccess({ checking: false, accessible: null });
      return;
    }
    let cancelled = false;
    setClusterAccess({ checking: true, accessible: null });
    checkClusterAccessible(formData.cluster)
      .then(res => {
        if (!cancelled) setClusterAccess({ checking: false, accessible: res.accessible });
      })
      .catch(() => {
        if (!cancelled) setClusterAccess({ checking: false, accessible: false });
      });
    return () => {
      cancelled = true;
    };
  }, [formData.cluster, isArcCluster, isClusterMissing]);

  // Track mounted lifetime and cancel the delayed dialog before any late completion.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearTimeout(successTimeoutRef.current);
      registrationAbortRef.current?.abort();
      submissionRegistrationAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setScopeAdoptionError(null);
  }, [formData.cluster, formData.clusterType, formData.resourceGroup, formData.subscription]);

  const adoptManagedClusterScope = (): boolean => {
    if (clusterRegistrationState === 'scope-adoption-required' && formData.cluster) {
      if (!formData.subscription || !formData.resourceGroup) {
        setActiveStep(0);
        return false;
      }
      try {
        const settings = getClusterSettings(formData.cluster);
        setClusterSettings(formData.cluster, {
          ...settings,
          azureRegistration: {
            subscriptionId: formData.subscription,
            resourceGroup: formData.resourceGroup,
          },
        });
        setScopeAdoptionError(null);
      } catch (error) {
        setScopeAdoptionError(
          t('Failed to save the selected cluster scope: {{message}}', {
            message: error instanceof Error ? error.message : t('Unknown error'),
          })
        );
        setActiveStep(0);
        return false;
      }
    }
    return true;
  };

  const handleNext = () => {
    azureResources.clearError();
    azureResources.clearClusterError();
    if (!adoptManagedClusterScope()) return;
    setActiveStep(prevStep => prevStep + 1);
  };

  const handleBack = () => {
    setActiveStep(prevStep => prevStep - 1);
  };

  const handleStepClick = (step: number) => {
    // Block breadcrumb navigation while a creation request is in-flight to prevent
    // navigating away mid-creation which could corrupt the wizard state.
    if (isCreating) return;
    if (step > activeStep && !adoptManagedClusterScope()) return;
    setActiveStep(step);
  };

  // Focus on the content when changing steps.
  // Prioritise form inputs over alert action buttons so that the first
  // interactable field receives focus (e.g. "Project Name" on the Basics step).
  useEffect(() => {
    requestAnimationFrame(() => {
      const container = stepContentRef.current;
      if (!container) return;
      const focusable =
        container.querySelector<HTMLElement>(
          'input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
        ) ??
        container.querySelector<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
        );
      focusable?.focus();
    });
  }, [activeStep]);

  /**
   * Creates the project using the form and registration lifecycle captured at submission.
   * @returns Completion of creation, handled failure or cancellation. A successful
   * attempt schedules the success dialog separately; changing subscription or
   * unmounting prevents stale work from continuing or reporting success.
   * Cancellation releases busy/progress state only while mounted and while the
   * cancelled attempt still owns that state, never over a newer submission.
   */
  const handleSubmit = async () => {
    if (
      !isMountedRef.current ||
      submissionInProgressRef.current === namespaceCreationKey ||
      !adoptManagedClusterScope()
    )
      return;
    submissionInProgressRef.current = namespaceCreationKey;
    const submissionId = ++submissionIdRef.current;
    const tenantRevision = tenantRevisionRef.current;
    const isCurrentTenant = () => tenantRevisionRef.current === tenantRevision;
    const capturedSubmissionTargetKey = submissionTargetKey;
    const capturedNamespaceSettingsKey = namespaceSettingsKey;
    const ownsSubmission = () => isMountedRef.current && submissionIdRef.current === submissionId;
    const isCurrentSubmission = () =>
      ownsSubmission() &&
      isCurrentTenant() &&
      submissionTargetKeyRef.current === capturedSubmissionTargetKey;
    let submissionRegistrationTenant = registrationTenant;
    let submissionRegistrationCloud = registrationCloud;
    if (
      !isArcCluster &&
      formData.subscription &&
      (!subscriptionMetadataFresh || !submissionRegistrationTenant || !submissionRegistrationCloud)
    ) {
      try {
        const refreshedSubscriptions = await refreshSubscriptionMetadata();
        const refreshedSubscription = refreshedSubscriptions.find(
          subscription => subscription.id === formData.subscription
        );
        if (!refreshedSubscription?.tenant || !refreshedSubscription.environmentName) {
          throw new Error(t('Selected subscription metadata is unavailable'));
        }
        submissionRegistrationTenant = refreshedSubscription.tenant;
        submissionRegistrationCloud = refreshedSubscription.environmentName;
        if (!isCurrentSubmission()) {
          if (submissionInProgressRef.current === namespaceCreationKey) {
            submissionInProgressRef.current = null;
          }
          return;
        }
        startProviderRegistration(
          formData.subscription,
          submissionRegistrationTenant,
          submissionRegistrationCloud
        );
      } catch (error) {
        if (submissionInProgressRef.current === namespaceCreationKey) {
          submissionInProgressRef.current = null;
        }
        if (!isCurrentSubmission()) return;
        setCreationError(
          t('Could not refresh Azure subscription metadata: {{message}}', {
            message: error instanceof Error ? error.message : t('Unknown error'),
          })
        );
        return;
      }
    } else if (registrationAbortRef.current?.signal.aborted) {
      startProviderRegistration(
        formData.subscription,
        submissionRegistrationTenant,
        submissionRegistrationCloud
      );
    }
    const submissionNamespaceCreationKey = JSON.stringify([
      capturedNamespaceSettingsKey,
      submissionRegistrationTenant,
      submissionRegistrationCloud,
    ]);
    clearTimeout(successTimeoutRef.current);
    /** @returns Nothing; releases only the still-current, mounted attempt's UI. */
    const resetCancelledState = () => {
      if (ownsSubmission()) {
        creatingRef.current = false;
        setIsCreating(false);
        setCreationProgress('');
      }
    };
    const registration = registrationRef.current;
    const registrationController = registrationAbortRef.current;
    submissionRegistrationAbortRef.current = registrationController;
    const registrationSignal = registrationController?.signal;
    let aborted = registrationSignal?.aborted === true;
    const onRegistrationAbort = () => {
      aborted = true;
    };
    registrationSignal?.addEventListener('abort', onRegistrationAbort, { once: true });
    let creationTimeoutId: number | undefined;
    let didTimeout = false;
    terminalTrackedRef.current = false;
    safelyTrackFeature({ feature: 'aksd.project-create', status: 'started' });
    try {
      if (DEBUG)
        console.debug('handleSubmit', {
          cluster: formData.cluster,
          projectName: formData.projectName,
        });

      creatingRef.current = true;
      setIsCreating(true);
      setCreationError(null);
      setCreationWarnings([]);
      setCreationProgress(`${t('Starting project creation')}...`);

      // Guard flag: set to true if the timeout wins the race so the still-running
      // creationPromise does not continue mutating UI state after an error is shown.
      const timeoutPromise = new Promise((_, reject) => {
        creationTimeoutId = window.setTimeout(() => {
          aborted = true;
          didTimeout = true;
          registrationController?.abort();
          reject(
            new Error(
              t(
                'Project creation timed out after 10 minutes. Please check if the namespace was created and try again.'
              )
            )
          );
        }, 10 * 60 * 1000);
      });

      const creationPromise = (async () => {
        // Arc (AKS Hybrid & Edge) clusters have no managed-namespace API. Apply a
        // native Kubernetes manifest (Namespace + ResourceQuota + NetworkPolicy +
        // RoleBindings) through the cluster's kubeconfig context instead. RBAC is
        // baked into the manifest as RoleBindings, so no separate az role assignment.
        if (isArcCluster) {
          // Confirm the cluster is actually reachable with a live Kubernetes API
          // probe (retried up to 3 times) rather than trusting a cached Arc
          // heartbeat. If every probe fails, the cluster is inaccessible and we
          // stop before attempting to apply anything.
          setCreationProgress(`${t('Checking cluster accessibility')}...`);
          const access = await checkClusterAccessible(formData.cluster);
          if (aborted) return;
          if (!access.accessible) {
            throw new Error(
              t('Cluster "{{cluster}}" is not accessible: {{message}}', {
                cluster: formData.cluster,
                message: access.error || t('no response after 3 attempts'),
              })
            );
          }

          // The authorization model decides where the grant lives: native
          // Kubernetes RBAC puts it in a RoleBinding in the manifest, Azure RBAC
          // puts it in an Azure role assignment and the manifest carries no
          // bindings at all.
          if (aborted || !isCurrentTenant()) return;
          const manifestOptions = {
            signal: registrationSignal,
            namespaceName: formData.projectName,
            cpuRequest: formData.cpuRequest,
            cpuLimit: formData.cpuLimit,
            memoryRequest: formData.memoryRequest,
            memoryLimit: formData.memoryLimit,
            ingressPolicy: formData.ingress,
            egressPolicy: formData.egress,
            labels: {
              [PROJECT_ID_LABEL]: formData.projectName,
              [PROJECT_MANAGED_BY_LABEL]: PROJECT_MANAGED_BY_VALUE,
              // Azure coordinates, so the project can be tied back to its cluster
              // resource later without re-deriving them. Managed namespaces get
              // these from `applyProjectLabels`; an Arc namespace is applied
              // directly through the K8s API, so they are set here.
              [SUBSCRIPTION_LABEL]: formData.subscription,
              [RESOURCE_GROUP_LABEL]: formData.resourceGroup,
              // Records where this project's grants actually live. The Access tab
              // reads it to decide whether to list Azure role assignments or
              // Kubernetes RoleBindings — it cannot be re-derived from the
              // namespace, since the model is a property of the cluster.
              [AUTHZ_MODEL_LABEL]: azureRbacEnabled
                ? AUTHZ_MODEL_AZURE_RBAC
                : AUTHZ_MODEL_KUBERNETES_RBAC,
            },
            userAssignments: formData.userAssignments,
            includeRoleBindings: !azureRbacEnabled,
          };

          setCreationProgress(`${t('Applying namespace manifest')}...`);
          const applyResult = await applyNamespaceManifest(formData.cluster, manifestOptions);

          if (aborted) return;

          if (!applyResult.success) {
            throw new Error(
              t('Namespace creation failed: {{message}}', {
                message: applyResult.error || t('Unknown error'),
              })
            );
          }

          // Authorization does not grant reachability: every assignee also needs
          // the Arc connectivity role, or `az connectedk8s proxy` refuses to open
          // for them and they never reach the grant above. The namespace already
          // exists at this point and the operator may not hold
          // Microsoft.Authorization/roleAssignments/write, so failures here are
          // reported as warnings rather than failing the project.
          const arcWarnings: string[] = [];
          if (formData.userAssignments.length > 0) {
            setCreationProgress(`${t('Granting cluster access')}...`);
          }
          for (const assignment of formData.userAssignments) {
            if (aborted || !isCurrentTenant()) return;
            const who = assignment.upn || assignment.displayName || assignment.objectId;
            if (!isEntraObjectId(assignment.objectId)) {
              arcWarnings.push(
                t('Could not grant cluster access to {{user}}: no object ID available', {
                  user: who,
                })
              );
              continue;
            }
            const roleResult = await assignAzureRoles({
              principalId: assignment.objectId.trim(),
              subscriptionId: formData.subscription,
              principalType: 'User',
              signal: registrationSignal,
              roles: computeArcProjectRoles({
                subscriptionId: formData.subscription,
                resourceGroup: formData.resourceGroup,
                clusterName: formData.cluster,
                namespaceName: formData.projectName,
                uiRole: assignment.role,
                azureRbacEnabled,
              }),
            });
            if (!roleResult.success) {
              const detail =
                roleResult.error ??
                roleResult.results
                  .filter(r => !r.success)
                  .map(r => `${r.role}: ${r.error}`)
                  .join('; ');
              arcWarnings.push(
                t('Could not grant cluster access to {{user}}: {{message}}', {
                  user: who,
                  message: detail || t('Unknown error'),
                })
              );
            }
          }

          // Confirm the grants actually took effect. A RoleBinding cannot fail
          // loudly — a subject the authenticator never produces applies cleanly
          // and grants nothing — so ask the apiserver rather than assume.
          if (formData.userAssignments.length > 0) {
            setCreationProgress(`${t('Verifying access')}...`);
          }
          for (const assignment of formData.userAssignments) {
            if (aborted) return;
            const subject = assignment.upn || assignment.objectId;
            if (!subject) {
              continue;
            }
            const review = await reviewNamespaceAccess(
              formData.cluster,
              subject,
              assignment.objectId || undefined,
              formData.projectName
            );
            if (review.allowed === false && azureRbacEnabled) {
              // A brand-new Azure role assignment reads as denied until the
              // apiserver's webhook cache expires. Measured at roughly a minute:
              // it is the *unauthorized* TTL that applies to a new grant
              // (--authorization-webhook-cache-unauthorized-ttl, 30s by default),
              // not the 5-minute authorized TTL — that one governs how long a
              // revocation takes to bite. Expected, not a failure.
              arcWarnings.push(
                t('Access for {{user}} may take a minute to take effect', { user: subject })
              );
            } else if (review.allowed === false) {
              arcWarnings.push(
                t('{{user}} was granted {{role}} but cannot access the namespace yet', {
                  user: subject,
                  role: assignment.role,
                })
              );
            } else if (review.allowed === null) {
              arcWarnings.push(
                t('Could not verify access for {{user}}: {{message}}', {
                  user: subject,
                  message: review.error || t('Unknown error'),
                })
              );
            }
          }

          if (aborted) return;

          if (arcWarnings.length > 0) {
            console.warn('[CreateAKSProject] Project created with warnings', {
              warningCount: arcWarnings.length,
            });
            setCreationWarnings(arcWarnings);
          }

          setCreationProgress(t('Project creation completed successfully!'));
          return;
        }

        // Wait for any in-flight Microsoft.ContainerService registration to settle
        // before creating the namespace. Normally a no-op, since registration
        // completes long before the form is filled in. This sits inside the promise
        // raced against timeoutPromise so a stalled REST registration trips the
        // creation timeout rather than leaving the wizard stuck in isCreating. Arc
        // clusters return above - they apply a manifest directly and never call the
        // managed-namespace API, so provider registration does not apply to them.
        if (registration) {
          await registration;
        }
        if (aborted) return;

        setCreationProgress(`${t('Initiating managed namespace creation')}...`);
        const requestOptions = {
          signal: registrationSignal,
          tenantId: submissionRegistrationTenant,
          cloudName: submissionRegistrationCloud,
        };
        const checkpoint = namespaceCreationRef.current;
        if (
          checkpoint?.key !== submissionNamespaceCreationKey ||
          checkpoint.stage !== 'completed'
        ) {
          const namespaceResult =
            checkpoint?.key === submissionNamespaceCreationKey && checkpoint.stage === 'accepted'
              ? await checkpoint.creation.waitForCompletion({ signal: registrationSignal })
              : await createManagedNamespace({
                  ...requestOptions,
                  clusterName: formData.cluster,
                  resourceGroup: formData.resourceGroup,
                  namespaceName: formData.projectName,
                  subscriptionId: formData.subscription,
                  cpuRequest: formData.cpuRequest,
                  cpuLimit: formData.cpuLimit,
                  memoryRequest: formData.memoryRequest,
                  memoryLimit: formData.memoryLimit,
                  ingressPolicy: formData.ingress,
                  egressPolicy: formData.egress,
                  labels: {
                    [PROJECT_ID_LABEL]: formData.projectName,
                    [PROJECT_MANAGED_BY_LABEL]: PROJECT_MANAGED_BY_VALUE,
                    [SUBSCRIPTION_LABEL]: formData.subscription,
                    [RESOURCE_GROUP_LABEL]: formData.resourceGroup,
                  },
                  onAccepted: creation => {
                    if (!aborted && isCurrentSubmission()) {
                      namespaceCreationRef.current = {
                        key: submissionNamespaceCreationKey,
                        stage: 'accepted',
                        creation,
                      };
                    }
                  },
                });

          if (!namespaceResult.success) {
            throw new Error(
              t('Namespace creation failed: {{message}}', {
                message: namespaceResult.error || t('Unknown error'),
              })
            );
          }
          if (aborted || !isCurrentSubmission()) return;
          namespaceCreationRef.current = {
            key: submissionNamespaceCreationKey,
            stage: 'completed',
          };
        }

        if (aborted) return;
        setCreationProgress(`${t('Namespace creation initiated! Monitoring creation status')}...`);
        if (DEBUG)
          console.debug('🚀 Namespace creation initiated for namespace:', formData.projectName);

        if (DEBUG) console.debug('⏳ Waiting 5 seconds for namespace to propagate...');
        setCreationProgress(`${t('Waiting for namespace to propagate')}...`);
        await new Promise(resolve => setTimeout(resolve, 5000));
        if (aborted) return;

        let namespaceVerified = false;
        let retryCount = 0;
        const maxRetries = 8;
        const retryDelay = 4000;

        while (!namespaceVerified && retryCount < maxRetries) {
          try {
            if (DEBUG)
              console.debug(
                `🔍 Verification attempt ${retryCount + 1} for namespace: ${formData.projectName}`
              );

            const result = await checkNamespaceExists(
              formData.cluster,
              formData.resourceGroup,
              formData.projectName,
              formData.subscription,
              requestOptions
            );
            if (aborted) return;

            if (DEBUG) {
              console.debug(`   Direct result exists: ${result.exists}`);
              console.debug(`   Direct result error: ${result.error || 'None'}`);
            }

            if (result.error) {
              if (DEBUG) console.debug(`   ❌ Namespace check error: ${result.error}`);
              throw new Error(
                t('Namespace status check failed: {{message}}', { message: result.error })
              );
            }

            if (result.exists === true) {
              namespaceVerified = true;
              if (DEBUG) console.debug('✅ Namespace verified successfully');
            } else {
              retryCount++;
              if (retryCount < maxRetries) {
                if (DEBUG)
                  console.debug(`⏳ Namespace not found yet, retrying in ${retryDelay / 1000}s...`);
                setCreationProgress(`${t('Waiting for namespace to be created')}...`);
                await new Promise(resolve => setTimeout(resolve, retryDelay));
                if (aborted) return;
              } else {
                if (DEBUG) console.debug(`❌ Max retries reached, namespace still not found`);
              }
            }
          } catch (statusError) {
            const statusErrorMessage =
              statusError instanceof Error ? statusError.message : String(statusError);
            if (DEBUG) console.debug(`❌ Verification attempt failed:`, statusErrorMessage);
            throw new Error(
              t('Namespace status verification failed: {{message}}', {
                message: statusErrorMessage,
              })
            );
          }
        }

        if (aborted) return;

        if (!namespaceVerified) {
          if (DEBUG)
            console.debug('⚠️ Namespace verification failed, continuing (timing issue likely).');
          setCreationProgress(
            `${t('Namespace creation API succeeded, proceeding with user assignments')}...`
          );
        }

        // Step 2: Add users to the namespace
        setCreationProgress(
          `${t('Namespace creation completed successfully! Adding user access')}...`
        );

        if (aborted || !isCurrentTenant()) return;
        const roleResult = await assignRolesToNamespace({
          clusterName: formData.cluster,
          resourceGroup: formData.resourceGroup,
          namespaceName: formData.projectName,
          subscriptionId: formData.subscription,
          assignments: formData.userAssignments,
          signal: registrationSignal,
          onProgress: msg => {
            if (!aborted) setCreationProgress(msg);
          },
          t: t,
        });

        if (aborted) return;

        if (!roleResult.success) {
          const errorMessage = `${t(
            'User assignment completed with errors'
          )}\n${roleResult.errors.join('\n')}`;
          if (roleResult.results.length > 0) {
            console.warn('Some user assignments succeeded:', roleResult.results);
          }
          throw new Error(errorMessage);
        }

        setCreationProgress(t('Project creation completed successfully!'));

        setCreationProgress(`${t('Performing final status verification')}...`);

        let finalVerified = false;
        for (let attempt = 0; attempt < 2 && !finalVerified; attempt++) {
          try {
            const result = await checkNamespaceExists(
              formData.cluster,
              formData.resourceGroup,
              formData.projectName,
              formData.subscription,
              requestOptions
            );

            if (aborted) return;

            if (result.error) {
              throw new Error(
                t('Final status check failed: {{message}}', { message: result.error })
              );
            }

            if (result.exists) {
              finalVerified = true;
              if (DEBUG) console.debug('✅ Final namespace verification successful');
            } else if (attempt === 0) {
              if (DEBUG)
                console.debug('⏳ Final verification: namespace not found, retrying once...');
              await new Promise(resolve => setTimeout(resolve, 2000));
              if (aborted) return;
            }
          } catch (finalError) {
            const finalErrorMessage =
              finalError instanceof Error ? finalError.message : String(finalError);
            throw new Error(
              t('Final status verification failed: {{message}}', {
                message: finalErrorMessage,
              })
            );
          }
        }

        if (!finalVerified) {
          if (DEBUG)
            console.debug('⚠️ Final verification failed, but namespace creation API succeeded.');
        }

        setCreationProgress(t('All verifications completed successfully!'));
      })();

      // Attach a rejection handler to prevent an unhandled promise rejection if
      // the timeout wins the race while creationPromise is still running and later rejects.
      // When DEBUG is enabled, log the late rejection for post-timeout diagnostics.
      creationPromise.catch(err => {
        if (DEBUG) {
          console.debug(
            'Namespace creation promise rejected after timeout or component unmount:',
            err
          );
        }
      });

      await Promise.race([creationPromise, timeoutPromise]);
      if (aborted || !isCurrentSubmission()) return;

      creatingRef.current = false;
      terminalTrackedRef.current = true;
      safelyTrackFeature({ feature: 'aksd.project-create', status: 'succeeded' });

      // Store the timer id so the cleanup effect can cancel it if the component
      // unmounts before the 2 seconds elapse, preventing setState on an unmounted component.
      successTimeoutRef.current = window.setTimeout(() => {
        if (!ownsSubmission()) return;
        if (namespaceSettingsKeyRef.current !== capturedNamespaceSettingsKey) {
          resetCancelledState();
          return;
        }
        creatingRef.current = false;
        setIsCreating(false);
        setShowSuccessDialog(true);
      }, 2000);
    } catch (error) {
      if (!isCurrentSubmission() || (registrationSignal?.aborted && !didTimeout)) return;
      terminalTrackedRef.current = true;
      safelyTrackFeature({ feature: 'aksd.project-create', status: 'failed' });
      safelyTrackError({
        area: 'project-create',
        errorClass: didTimeout ? 'TimeoutError' : 'UnknownError',
        phase: 'failed',
      });
      const rawErrorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      // Sanitize potential PII (e.g., email addresses) from the error message and stack
      // for non-debug logging.  JS stack traces include the message on the first line, so
      // the stack must be redacted with the same pattern as the message.
      const PII_REDACT_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
      const sanitizedErrorMessage = rawErrorMessage
        ? rawErrorMessage.replace(PII_REDACT_RE, '<redacted>')
        : '';
      const sanitizedErrorStack = errorStack
        ? errorStack.replace(PII_REDACT_RE, '<redacted>')
        : undefined;

      if (DEBUG) {
        // In debug mode, log full error details for troubleshooting.
        console.error('Error creating AKS project (debug):', error);
        console.error('Error details (debug):', {
          message: rawErrorMessage,
          stack: errorStack,
          formDataRedacted: true,
        });
      } else {
        // In non-debug/production, avoid logging raw PII-bearing messages or stacks.
        console.error('Error creating AKS project:', sanitizedErrorMessage || 'Unknown error');
        console.error('Error details (sanitized):', {
          message: sanitizedErrorMessage || 'Unknown error',
          stack: sanitizedErrorStack,
          formDataRedacted: true,
        });
      }

      // Use the raw (un-redacted) message for the user-visible error dialog so
      // actionable details (e.g., the assignee that failed) are visible.
      // Sanitization is only applied to console logging above.
      setCreationError(rawErrorMessage || t('Failed to create project'));
      creatingRef.current = false;
      setIsCreating(false);
      setCreationProgress('');
    } finally {
      if (ownsSubmission()) submissionInProgressRef.current = null;
      if (submissionRegistrationAbortRef.current === registrationController) {
        submissionRegistrationAbortRef.current = null;
      }
      registrationSignal?.removeEventListener('abort', onRegistrationAbort);
      // Clear the 10-minute guard timer so it cannot fire (and cause an unhandled
      // rejection) after creationPromise has already won the Promise.race.
      clearTimeout(creationTimeoutId);
      if (aborted && !didTimeout) resetCancelledState();
    }
  };

  const onBack = () => {
    if (!terminalTrackedRef.current) {
      terminalTrackedRef.current = true;
      safelyTrackFeature({ feature: 'aksd.project-create', status: 'cancelled' });
    }
    history.push('/');
  };

  return {
    activeStep,
    steps: STEPS,
    handleNext,
    handleBack,
    handleStepClick,
    handleSubmit,
    onBack,
    isCreating,
    creationProgress,
    creationWarnings,
    creationError,
    setCreationError,
    setCreationProgress,
    showSuccessDialog,
    setShowSuccessDialog,
    applicationName,
    setApplicationName,
    formData,
    updateFormData,
    azureResources,
    namespaceCheck,
    clusterCapabilities,
    validation,
    scopeAdoptionError,
    isClusterMissing,
    isArcCluster,
    requiresUpn,
    clusterAccess,
    stepContentRef,
  };
}
