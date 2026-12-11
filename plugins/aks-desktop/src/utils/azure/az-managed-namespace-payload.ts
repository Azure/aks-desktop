// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Resource validation and writable-payload projection for managed namespace updates. */

import { AzureRequestError } from './az-http';
import type {
  ManagedNamespaceResource,
  ManagedNamespaceUpdateOptions,
} from './az-managed-namespace-update';

const WRITABLE_PROPERTIES = [
  'labels',
  'annotations',
  'defaultResourceQuota',
  'defaultNetworkPolicy',
  'adoptionPolicy',
  'deletePolicy',
] as const;
const ALLOWED_POLICIES: ReadonlySet<string> = new Set([
  'AllowAll',
  'AllowSameNamespace',
  'DenyAll',
]);
const QUOTA_KEYS = ['cpuRequest', 'cpuLimit', 'memoryRequest', 'memoryLimit'] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringMap(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

function malformed(field: string): never {
  throw new AzureRequestError(`Malformed managed namespace response: ${field}`);
}

/** Validates that an ARM response carries the expected managed namespace resource shape. */
export function validateManagedNamespaceResource(value: unknown): ManagedNamespaceResource {
  if (!isRecord(value)) malformed('expected full ARM resource');
  for (const key of ['id', 'name', 'type', 'location']) {
    if (typeof value[key] !== 'string' || !value[key].trim()) malformed(key);
  }
  if (!isRecord(value.properties)) malformed('properties');
  if (value.tags !== undefined && !isStringMap(value.tags)) malformed('tags');
  if (value.eTag !== undefined && typeof value.eTag !== 'string') malformed('eTag');
  for (const key of WRITABLE_PROPERTIES) {
    const field = value.properties[key];
    if (field === undefined) continue;
    if (['adoptionPolicy', 'deletePolicy'].includes(key)) {
      if (typeof field !== 'string') malformed(`properties.${key}`);
    } else if (['labels', 'annotations'].includes(key)) {
      if (!isStringMap(field)) malformed(`properties.${key}`);
    } else {
      if (!isRecord(field)) malformed(`properties.${key}`);
      const known =
        key === 'defaultResourceQuota'
          ? ['cpuRequest', 'cpuLimit', 'memoryRequest', 'memoryLimit']
          : ['ingress', 'egress'];
      for (const name of known) {
        if (field[name] !== undefined && typeof field[name] !== 'string') {
          malformed(`properties.${key}.${name}`);
        }
      }
    }
  }
  return value as ManagedNamespaceResource;
}

/** Validates caller-supplied quota, label, and network-policy updates before external calls. */
export function validateUpdateOptions(options: ManagedNamespaceUpdateOptions): void {
  if (options.labels !== undefined && !isStringMap(options.labels)) {
    throw new AzureRequestError('Namespace labels must be a string map');
  }
  for (const key of QUOTA_KEYS) {
    const value = options[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new AzureRequestError(`Invalid namespace quota: ${key}`);
    }
  }
  for (const key of ['ingressPolicy', 'egressPolicy'] as const) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || !ALLOWED_POLICIES.has(value))) {
      throw new AzureRequestError(`Invalid namespace network policy: ${key}`);
    }
  }
}

function plainDecimal(value: number): string {
  const [coefficient, exponent = '0'] = value.toString().split(/e/i);
  const [integer, fraction = ''] = coefficient.split('.');
  const digits = `${integer}${fraction}`;
  const decimalPosition = integer.length + Number(exponent);
  if (decimalPosition <= 0) return `0.${'0'.repeat(-decimalPosition)}${digits}`;
  if (decimalPosition >= digits.length)
    return `${digits}${'0'.repeat(decimalPosition - digits.length)}`;
  return `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
}

/** Projects a writable-only ARM PUT payload by merging changes onto the current resource. */
export function buildManagedNamespaceUpdateBody(
  current: ManagedNamespaceResource,
  options: ManagedNamespaceUpdateOptions
) {
  validateUpdateOptions(options);
  const properties: Record<string, unknown> = {};
  for (const key of WRITABLE_PROPERTIES) {
    if (current.properties[key] !== undefined) properties[key] = current.properties[key];
  }
  if (options.labels !== undefined) {
    properties.labels = { ...(properties.labels as Record<string, string>), ...options.labels };
  }
  const quota = { ...(properties.defaultResourceQuota as Record<string, unknown>) };
  for (const key of QUOTA_KEYS) {
    const value = options[key];
    if (value === undefined) continue;
    quota[key] = `${plainDecimal(value)}${key.startsWith('cpu') ? 'm' : 'Mi'}`;
    properties.defaultResourceQuota = quota;
  }
  for (const [option, key] of [
    ['ingressPolicy', 'ingress'],
    ['egressPolicy', 'egress'],
  ] as const) {
    if (options[option] !== undefined) {
      properties.defaultNetworkPolicy = {
        ...(properties.defaultNetworkPolicy as Record<string, unknown>),
        [key]: options[option],
      };
    }
  }
  return {
    location: current.location,
    ...(current.tags === undefined ? {} : { tags: current.tags }),
    properties,
  };
}
