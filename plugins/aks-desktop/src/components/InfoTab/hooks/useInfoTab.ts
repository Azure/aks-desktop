// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { clusterAction, K8s, useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  getManagedNamespaceDetails,
  getManagedNamespaces,
  updateManagedNamespace,
} from '../../../utils/azure/az-namespaces';
import { RESOURCE_GROUP_LABEL, SUBSCRIPTION_LABEL } from '../../../utils/constants/projectLabels';
import {
  DEFAULT_FORM_DATA,
  type FormData,
  type ValidationState,
} from '../../CreateAKSProject/types';
import {
  buildNamespaceUpdateOptions,
  formDataFromNamespaceDetails,
  getInFlightNamespaceSave,
  hasFormChanges,
  hasInFlightNamespaceSave,
  type InFlightNamespaceSave,
  type InFlightSaveOutcome,
  isQuotaFieldKey,
  type OmittedQuotaFields,
  omittedQuotaFromDetails,
  reconcileSavedFormState,
  startInFlightNamespaceSave,
  subscribeInFlightSave,
  validationForFormData,
} from './infoTabSaveState';

/**
 * The shape of namespace details returned from the Azure CLI.
 */
export interface NamespaceDetails {
  properties?: {
    defaultNetworkPolicy?: {
      ingress?: string;
      egress?: string;
    };
    defaultResourceQuota?: {
      cpuRequest?: string;
      cpuLimit?: string;
      memoryRequest?: string;
      memoryLimit?: string;
    };
  };
}

/**
 * Return type for the {@link useInfoTab} hook.
 */
export interface UseInfoTabResult {
  /** Whether the initial namespace details fetch is in progress. */
  loading: boolean;
  /** Whether an update operation is in progress. */
  updating: boolean;
  /** Error message if fetch or update failed, otherwise null. */
  error: string | null;
  /** The fetched managed namespace details, or null if unavailable or not yet loaded. */
  namespaceDetails: NamespaceDetails | null;
  /** Current form field values. */
  formData: FormData;
  /** Current validation state of the form. */
  validation: ValidationState;
  /** Whether the form has unsaved changes relative to the last saved state. */
  hasChanges: boolean;
  /** Updates form fields and re-validates. */
  handleFormDataChange: (updates: Partial<FormData>) => void;
  /** Persists the current form data to the managed namespace. */
  handleSave: () => void;
}

/**
 * Manages data fetching, form state, validation, and save logic for the InfoTab component.
 *
 * Fetches managed namespace details from the Azure CLI and pre-populates the networking
 * and compute quota form fields. Provides handlers for form changes and persisting updates.
 *
 * @param project - The project whose first cluster and namespace are used for Azure CLI calls.
 * @returns State and handlers for the InfoTab component to render.
 */
export const useInfoTab = (project: {
  clusters: string[];
  namespaces: string[];
  id: string;
}): UseInfoTabResult => {
  const { t } = useTranslation();

  // Destructure stable primitives so the effects below don't re-run on
  // every render when the caller passes a new project object reference.
  const clusterName = project.clusters[0];
  const projectId = project.id;

  const [namespaceInstance] = K8s.ResourceClasses.Namespace.useGet(
    project.namespaces[0],
    undefined,
    { cluster: clusterName }
  );
  const subscription = namespaceInstance?.jsonData?.metadata?.labels?.[SUBSCRIPTION_LABEL];
  const resourceGroup = namespaceInstance?.jsonData?.metadata?.labels?.[RESOURCE_GROUP_LABEL];

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [namespaceDetails, setNamespaceDetails] = useState<NamespaceDetails | null>(null);
  const [formData, setFormData] = useState<FormData>(DEFAULT_FORM_DATA);
  const [omittedQuota, setOmittedQuota] = useState<OmittedQuotaFields>({});
  const formDataRef = useRef<FormData>(formData);
  const omittedQuotaRef = useRef<OmittedQuotaFields>({});
  const editGenerationsRef = useRef<Partial<Record<keyof FormData, number>>>({});
  const detailsGenerationRef = useRef(0);
  const detailsAbortRef = useRef<AbortController | null>(null);
  const activeSaveCleanupRef = useRef<(() => void) | null>(null);
  const [baselineFormData, setBaselineFormData] = useState<FormData | null>(null);
  const [baselineOmittedQuota, setBaselineOmittedQuota] = useState<OmittedQuotaFields>({});
  const baselineFormDataRef = useRef<FormData | null>(null);
  const baselineOmittedQuotaRef = useRef<OmittedQuotaFields>({});
  const scopeKey = JSON.stringify([clusterName, projectId, subscription, resourceGroup]);
  const scopeRef = useRef({ key: scopeKey });
  useLayoutEffect(() => {
    if (scopeRef.current.key !== scopeKey) {
      scopeRef.current = { key: scopeKey };
    }
  }, [scopeKey]);

  const [updating, setUpdating] = useState(false);
  const [validation, setValidation] = useState<ValidationState>({
    isValid: true,
    errors: [],
    warnings: [],
    fieldErrors: {},
  });

  const applyFormSnapshot = useCallback(
    (
      nextForm: FormData,
      nextOmitted: OmittedQuotaFields,
      nextBaseline: FormData | null,
      nextBaselineOmitted: OmittedQuotaFields
    ) => {
      baselineFormDataRef.current = nextBaseline;
      baselineOmittedQuotaRef.current = nextBaselineOmitted;
      setBaselineFormData(nextBaseline);
      setBaselineOmittedQuota(nextBaselineOmitted);
      formDataRef.current = nextForm;
      omittedQuotaRef.current = nextOmitted;
      setFormData(nextForm);
      setOmittedQuota(nextOmitted);
      setValidation(validationForFormData(nextForm, nextOmitted));
    },
    []
  );

  const reconcileSave = useCallback(
    (savedResource: unknown, inFlight: InFlightNamespaceSave) => {
      if (scopeRef.current.key !== scopeKey) return;
      const savedDetails = savedResource as NamespaceDetails;
      if (!savedDetails?.properties) {
        baselineFormDataRef.current = inFlight.submittedFormData;
        baselineOmittedQuotaRef.current = inFlight.submittedOmittedQuota;
        setBaselineFormData(inFlight.submittedFormData);
        setBaselineOmittedQuota(inFlight.submittedOmittedQuota);
        setError(null);
        return;
      }
      detailsGenerationRef.current += 1;
      detailsAbortRef.current?.abort();
      detailsAbortRef.current = null;
      const { savedFormData, savedOmittedQuota, reconciled, reconciledOmitted } =
        reconcileSavedFormState({
          savedDetails,
          currentFormData: formDataRef.current,
          currentOmittedQuota: omittedQuotaRef.current,
          currentEditGenerations: editGenerationsRef.current,
          submittedEditGenerations: inFlight.submittedEditGenerations,
        });
      setNamespaceDetails(savedDetails);
      applyFormSnapshot(reconciled, reconciledOmitted, savedFormData, savedOmittedQuota);
      setLoading(false);
      setError(null);
    },
    [scopeKey, applyFormSnapshot]
  );

  const observeInFlightSave = useCallback(
    (targetScopeKey: string, inFlight: InFlightNamespaceSave) => {
      activeSaveCleanupRef.current?.();
      activeSaveCleanupRef.current = subscribeInFlightSave(
        inFlight,
        (outcome: InFlightSaveOutcome) => {
          if (scopeRef.current.key !== targetScopeKey) return;
          if (outcome.status === 'succeeded') {
            reconcileSave(outcome.savedResource, inFlight);
          } else if (outcome.status === 'failed') {
            setError(
              outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
            );
          }
          setUpdating(false);
        }
      );
    },
    [reconcileSave]
  );

  useEffect(() => {
    activeSaveCleanupRef.current?.();
    activeSaveCleanupRef.current = null;
    const existing = getInFlightNamespaceSave(scopeKey);
    editGenerationsRef.current = existing ? { ...existing.submittedEditGenerations } : {};
    setUpdating(Boolean(existing));
    setError(null);
    setNamespaceDetails(null);
    applyFormSnapshot(DEFAULT_FORM_DATA, {}, null, {});
    if (existing) {
      observeInFlightSave(scopeKey, existing);
    }
    return () => {
      activeSaveCleanupRef.current?.();
      activeSaveCleanupRef.current = null;
    };
  }, [scopeKey, observeInFlightSave, applyFormSnapshot]);

  // Fetch managed namespace details from Azure CLI
  useEffect(() => {
    let isMounted = true;
    const fetchGeneration = ++detailsGenerationRef.current;
    const controller = new AbortController();
    detailsAbortRef.current = controller;
    if (!clusterName || !resourceGroup) {
      setLoading(false);
      setError(null);
      setNamespaceDetails(null);
      return () => {
        isMounted = false;
        controller.abort();
        if (detailsAbortRef.current === controller) detailsAbortRef.current = null;
      };
    }

    (async () => {
      try {
        setLoading(true);
        setError(null);

        let nsList: string[];
        try {
          nsList = await getManagedNamespaces({
            clusterName,
            resourceGroup,
            subscriptionId: subscription,
          });
        } catch (e) {
          console.error(e);
          if (isMounted && detailsGenerationRef.current === fetchGeneration) {
            setError(t('Failed to fetch managed namespaces'));
            setNamespaceDetails(null);
          }
          return;
        }

        if (!isMounted || detailsGenerationRef.current !== fetchGeneration) return;

        if (nsList.length === 0) {
          setNamespaceDetails(null);
          return;
        }

        try {
          const details = await getManagedNamespaceDetails({
            clusterName,
            resourceGroup,
            namespaceName: projectId,
            subscriptionId: subscription,
            signal: controller.signal,
          });
          if (!isMounted || detailsGenerationRef.current !== fetchGeneration) return;
          setNamespaceDetails(details);
          if (details) {
            const populated = formDataFromNamespaceDetails(details);
            const omitted = omittedQuotaFromDetails(details);
            applyFormSnapshot(populated, omitted, populated, omitted);
          }
        } catch (e) {
          if (!controller.signal.aborted) {
            console.error(e);
          }
          if (
            isMounted &&
            !controller.signal.aborted &&
            detailsGenerationRef.current === fetchGeneration
          ) {
            setError(t('Failed to fetch managed namespace details'));
            setNamespaceDetails(null);
          }
        }
      } finally {
        if (detailsAbortRef.current === controller) detailsAbortRef.current = null;
        if (isMounted && detailsGenerationRef.current === fetchGeneration) setLoading(false);
      }
    })();

    return () => {
      isMounted = false;
      controller.abort();
      if (detailsAbortRef.current === controller) detailsAbortRef.current = null;
    };
  }, [clusterName, projectId, subscription, resourceGroup]);

  const handleFormDataChange = useCallback((updates: Partial<FormData>) => {
    let nextOmitted = omittedQuotaRef.current;
    for (const key of Object.keys(updates) as (keyof FormData)[]) {
      editGenerationsRef.current[key] = (editGenerationsRef.current[key] ?? 0) + 1;
      if (isQuotaFieldKey(key) && nextOmitted[key]) {
        nextOmitted = { ...nextOmitted, [key]: false };
      }
    }
    const next = { ...formDataRef.current, ...updates };
    formDataRef.current = next;
    setFormData(next);
    if (nextOmitted !== omittedQuotaRef.current) {
      omittedQuotaRef.current = nextOmitted;
      setOmittedQuota(nextOmitted);
    }

    setValidation(validationForFormData(next, nextOmitted));
  }, []);

  const hasChanges = useMemo(
    () => hasFormChanges(formData, baselineFormData, omittedQuota, baselineOmittedQuota),
    [baselineFormData, baselineOmittedQuota, formData, omittedQuota]
  );

  const handleSave = useCallback(() => {
    if (!resourceGroup || !clusterName || !projectId) return;
    if (hasInFlightNamespaceSave(scopeKey)) return;

    const submittedFormData = formDataRef.current;
    const submittedOmittedQuota = { ...omittedQuotaRef.current };
    const submittedEditGenerations = { ...editGenerationsRef.current };
    const updateOptions = buildNamespaceUpdateOptions({
      clusterName,
      resourceGroup,
      namespaceName: projectId,
      subscriptionId: subscription,
      submittedFormData,
      submittedOmittedQuota,
      baselineFormData: baselineFormDataRef.current,
      baselineOmittedQuota: baselineOmittedQuotaRef.current,
    });
    const { inFlight, finish } = startInFlightNamespaceSave(
      scopeKey,
      submittedFormData,
      submittedOmittedQuota,
      submittedEditGenerations
    );
    observeInFlightSave(scopeKey, inFlight);
    setUpdating(true);
    try {
      clusterAction(
        async () => {
          try {
            const savedResource = await updateManagedNamespace(updateOptions);
            finish({ status: 'succeeded', savedResource });
          } catch (err) {
            finish({ status: 'failed', error: err });
            throw err;
          }
        },
        {
          startMessage: t('Updating namespace {{ name }}…', { name: projectId }),
          cancelledMessage: t('Cancelled update of namespace {{ name }}.', { name: projectId }),
          successMessage: t('Updated namespace {{ name }}.', { name: projectId }),
          errorMessage: t('Failed to update namespace {{ name }}.', { name: projectId }),
          startOptions: { autoHideDuration: null },
          cancelCallback: () => finish({ status: 'cancelled' }),
        }
      );
    } catch (err) {
      finish({ status: 'failed', error: err });
    }
  }, [resourceGroup, clusterName, projectId, subscription, scopeKey, observeInFlightSave, t]);

  return {
    loading,
    updating,
    error,
    namespaceDetails,
    formData,
    validation,
    hasChanges,
    handleFormDataChange,
    handleSave,
  };
};
