// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Form/quota helpers and cross-mount in-flight save coordination for {@link useInfoTab}. */

import { parseCpuToMillicores, parseMemoryToBytes } from '../../../utils/shared/resourceUnits';
import {
  DEFAULT_FORM_DATA,
  type FormData,
  type ValidationState,
} from '../../CreateAKSProject/types';
import {
  validateComputeQuota,
  validateNetworkingPolicies,
} from '../../CreateAKSProject/validators';
import type { NamespaceDetails } from './useInfoTab';

export type QuotaFieldKey = 'cpuRequest' | 'cpuLimit' | 'memoryRequest' | 'memoryLimit';
export type OmittedQuotaFields = Partial<Record<QuotaFieldKey, boolean>>;

export const QUOTA_FIELD_KEYS: QuotaFieldKey[] = [
  'cpuRequest',
  'cpuLimit',
  'memoryRequest',
  'memoryLimit',
];
export const MANAGED_FORM_KEYS: (keyof FormData)[] = ['ingress', 'egress', ...QUOTA_FIELD_KEYS];

export type InFlightSaveOutcome =
  | { status: 'succeeded'; savedResource: unknown }
  | { status: 'failed'; error: unknown }
  | { status: 'cancelled' };

export interface InFlightNamespaceSave {
  submittedFormData: FormData;
  submittedOmittedQuota: OmittedQuotaFields;
  submittedEditGenerations: Partial<Record<keyof FormData, number>>;
  listeners: Set<(outcome: InFlightSaveOutcome) => void>;
  settled: boolean;
  outcome?: InFlightSaveOutcome;
}

const inFlightNamespaceSaves = new Map<string, InFlightNamespaceSave>();
const BYTES_PER_MEBIBYTE = 1024 ** 2;

export function isQuotaFieldKey(key: keyof FormData): key is QuotaFieldKey {
  return QUOTA_FIELD_KEYS.includes(key as QuotaFieldKey);
}

function normalizePolicy(value: string): FormData['ingress'] {
  const allowed: Record<FormData['ingress'], true> = {
    AllowSameNamespace: true,
    AllowAll: true,
    DenyAll: true,
  };
  return (value as FormData['ingress']) in allowed
    ? (value as FormData['ingress'])
    : 'AllowSameNamespace';
}

export function formDataFromNamespaceDetails(details: NamespaceDetails): FormData {
  const quota = details.properties?.defaultResourceQuota;
  const policy = details.properties?.defaultNetworkPolicy;
  return {
    ...DEFAULT_FORM_DATA,
    ingress: normalizePolicy(policy?.ingress ?? 'AllowSameNamespace'),
    egress: normalizePolicy(policy?.egress ?? 'AllowAll'),
    cpuRequest: parseCpuToMillicores(quota?.cpuRequest ?? '0m'),
    cpuLimit: parseCpuToMillicores(quota?.cpuLimit ?? '0m'),
    memoryRequest: parseMemoryToBytes(quota?.memoryRequest ?? '0Mi') / BYTES_PER_MEBIBYTE,
    memoryLimit: parseMemoryToBytes(quota?.memoryLimit ?? '0Mi') / BYTES_PER_MEBIBYTE,
  };
}

export function omittedQuotaFromDetails(details: NamespaceDetails): OmittedQuotaFields {
  const quota = details.properties?.defaultResourceQuota;
  return {
    cpuRequest: !quota?.cpuRequest?.trim(),
    cpuLimit: !quota?.cpuLimit?.trim(),
    memoryRequest: !quota?.memoryRequest?.trim(),
    memoryLimit: !quota?.memoryLimit?.trim(),
  };
}

export function validationForFormData(
  data: FormData,
  omittedQuota: OmittedQuotaFields = {}
): ValidationState {
  const compute = validateComputeQuota({
    cpuRequest: data.cpuRequest,
    cpuLimit: omittedQuota.cpuLimit ? Math.max(data.cpuLimit, data.cpuRequest, 0) : data.cpuLimit,
    memoryRequest: data.memoryRequest,
    memoryLimit: omittedQuota.memoryLimit
      ? Math.max(data.memoryLimit, data.memoryRequest, 0)
      : data.memoryLimit,
  });
  const networking = validateNetworkingPolicies({
    ingress: data.ingress,
    egress: data.egress,
  });
  const fieldErrors: Record<string, string[]> = {};
  if (compute.fieldErrors) Object.assign(fieldErrors, compute.fieldErrors);
  if (!networking.isValid) fieldErrors.networking = networking.errors;
  return {
    isValid: compute.isValid && networking.isValid,
    errors: [...(compute.errors || []), ...(networking.errors || [])],
    warnings: [],
    fieldErrors,
  };
}

export function hasFormChanges(
  formData: FormData,
  baselineFormData: FormData | null,
  omittedQuota: OmittedQuotaFields,
  baselineOmittedQuota: OmittedQuotaFields
): boolean {
  if (!baselineFormData) return false;
  return (
    MANAGED_FORM_KEYS.some(k => formData[k] !== baselineFormData[k]) ||
    QUOTA_FIELD_KEYS.some(k => Boolean(omittedQuota[k]) !== Boolean(baselineOmittedQuota[k]))
  );
}

export function buildNamespaceUpdateOptions(params: {
  clusterName: string;
  resourceGroup: string;
  namespaceName: string;
  subscriptionId: string | undefined;
  submittedFormData: FormData;
  submittedOmittedQuota: OmittedQuotaFields;
  baselineFormData: FormData | null;
  baselineOmittedQuota: OmittedQuotaFields;
}) {
  const {
    clusterName,
    resourceGroup,
    namespaceName,
    subscriptionId,
    submittedFormData,
    submittedOmittedQuota,
    baselineFormData,
    baselineOmittedQuota,
  } = params;
  const isQuotaChanged = (key: QuotaFieldKey) =>
    baselineFormData === null ||
    submittedFormData[key] !== baselineFormData[key] ||
    Boolean(submittedOmittedQuota[key]) !== Boolean(baselineOmittedQuota[key]);

  return {
    clusterName,
    resourceGroup,
    namespaceName,
    ...(baselineFormData === null || submittedFormData.ingress !== baselineFormData.ingress
      ? { ingressPolicy: submittedFormData.ingress }
      : {}),
    ...(baselineFormData === null || submittedFormData.egress !== baselineFormData.egress
      ? { egressPolicy: submittedFormData.egress }
      : {}),
    ...(isQuotaChanged('cpuRequest') ? { cpuRequest: submittedFormData.cpuRequest } : {}),
    ...(isQuotaChanged('cpuLimit') ? { cpuLimit: submittedFormData.cpuLimit } : {}),
    ...(isQuotaChanged('memoryRequest') ? { memoryRequest: submittedFormData.memoryRequest } : {}),
    ...(isQuotaChanged('memoryLimit') ? { memoryLimit: submittedFormData.memoryLimit } : {}),
    subscriptionId,
  };
}

export function reconcileSavedFormState(params: {
  savedDetails: NamespaceDetails;
  currentFormData: FormData;
  currentOmittedQuota: OmittedQuotaFields;
  currentEditGenerations: Partial<Record<keyof FormData, number>>;
  submittedEditGenerations: Partial<Record<keyof FormData, number>>;
}) {
  const {
    savedDetails,
    currentFormData,
    currentOmittedQuota,
    currentEditGenerations,
    submittedEditGenerations,
  } = params;
  const savedFormData = formDataFromNamespaceDetails(savedDetails);
  const savedOmittedQuota = omittedQuotaFromDetails(savedDetails);
  const reconciled = { ...currentFormData };
  const reconciledOmitted: OmittedQuotaFields = { ...currentOmittedQuota };
  for (const key of MANAGED_FORM_KEYS) {
    if ((currentEditGenerations[key] ?? 0) === (submittedEditGenerations[key] ?? 0)) {
      Object.assign(reconciled, { [key]: savedFormData[key] });
      if (isQuotaFieldKey(key)) {
        reconciledOmitted[key] = savedOmittedQuota[key];
      }
    }
  }
  return { savedFormData, savedOmittedQuota, reconciled, reconciledOmitted };
}

export function getInFlightNamespaceSave(scopeKey: string): InFlightNamespaceSave | undefined {
  return inFlightNamespaceSaves.get(scopeKey);
}

export function hasInFlightNamespaceSave(scopeKey: string): boolean {
  return inFlightNamespaceSaves.has(scopeKey);
}

export function startInFlightNamespaceSave(
  scopeKey: string,
  submittedFormData: FormData,
  submittedOmittedQuota: OmittedQuotaFields,
  submittedEditGenerations: Partial<Record<keyof FormData, number>>
): { inFlight: InFlightNamespaceSave; finish: (outcome: InFlightSaveOutcome) => void } {
  const inFlight: InFlightNamespaceSave = {
    submittedFormData,
    submittedOmittedQuota,
    submittedEditGenerations,
    listeners: new Set(),
    settled: false,
  };
  const finish = (outcome: InFlightSaveOutcome) => {
    if (inFlight.settled) return;
    inFlight.settled = true;
    inFlight.outcome = outcome;
    if (inFlightNamespaceSaves.get(scopeKey) === inFlight) {
      inFlightNamespaceSaves.delete(scopeKey);
    }
    for (const listener of Array.from(inFlight.listeners)) {
      listener(outcome);
    }
    inFlight.listeners.clear();
  };
  inFlightNamespaceSaves.set(scopeKey, inFlight);
  return { inFlight, finish };
}

export function subscribeInFlightSave(
  inFlight: InFlightNamespaceSave,
  listener: (outcome: InFlightSaveOutcome) => void
): (() => void) | null {
  if (inFlight.settled && inFlight.outcome) {
    listener(inFlight.outcome);
    return null;
  }
  inFlight.listeners.add(listener);
  return () => {
    inFlight.listeners.delete(listener);
  };
}
