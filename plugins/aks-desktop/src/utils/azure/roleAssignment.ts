// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { mapUIRoleToAzureRole, UserAssignment } from '../../components/CreateAKSProject/types';
import { createNamespaceRoleAssignment, verifyNamespaceAccess } from './az-namespace-access';

const AKS_NAMESPACE_USER_ROLE = 'Azure Kubernetes Service Namespace User';
const AKS_NAMESPACE_CONTRIBUTOR_ROLE = 'Azure Kubernetes Service Namespace Contributor';

/** Per-submission inputs for managed namespace role grants and final verification. */
export interface AssignRolesOptions {
  /** AKS managed cluster containing the namespace. */
  clusterName: string;
  /** Resource group containing the managed cluster. */
  resourceGroup: string;
  /** Kubernetes namespace resource to update. */
  namespaceName: string;
  /** Subscription GUID containing the managed namespace. */
  subscriptionId: string;
  /** Entra assignments resolved before this batch begins. */
  assignments: UserAssignment[];
  /** Cancels subsequent grants when the selected tenant or submission changes. */
  signal?: AbortSignal;
  /** Receives localized, incremental user-facing progress messages. */
  onProgress?: (message: string) => void;
  /** Translation function for user-facing messages. Falls back to identity if not provided. */
  t?: (key: string, options?: Record<string, any>) => string;
}

/** Aggregate outcome for a potentially partial multi-user grant batch. */
export interface AssignRolesResult {
  /** Whether every resolved assignee completed and verified successfully. */
  success: boolean;
  /** User-facing success messages, one per completed assignee. */
  results: string[];
  /** User-facing failures retained after continuing other assignees. */
  errors: string[];
}

/**
 * Assigns Azure RBAC roles to users on a managed namespace.
 * For each user, assigns the selected role plus the namespace connectivity role.
 * Verifies access after assignment.
 *
 * @param options - Namespace scope, resolved assignees, cancellation, and UI reporting.
 * @returns Per-user aggregate outcomes; partial grants are reported and never rolled back.
 */
export async function assignRolesToNamespace(
  options: AssignRolesOptions
): Promise<AssignRolesResult> {
  const { clusterName, resourceGroup, namespaceName, subscriptionId, assignments, onProgress } =
    options;
  const translate =
    options.t ??
    ((key: string, opts?: Record<string, any>) => {
      if (!opts) return key;
      return Object.entries(opts).reduce(
        (str, [k, v]) => str.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v)),
        key
      );
    });

  const validAssignments = assignments.filter(a => a.objectId.trim() !== '');
  options.signal?.throwIfAborted();

  if (validAssignments.length === 0) {
    onProgress?.(translate('No user assignments to process') + '...');
    return { success: true, results: [], errors: [] };
  }

  onProgress?.(
    translate('Adding user access for {{count}} assignee', {
      count: validAssignments.length,
    }) + '...'
  );

  const assignmentResults: string[] = [];
  const assignmentErrors: string[] = [];

  for (const assignment of validAssignments) {
    options.signal?.throwIfAborted();
    const assigneeObjectId = assignment.objectId.trim();
    try {
      onProgress?.(translate('Adding user {{objectId}}', { objectId: assigneeObjectId }) + '...');
      const azureRole = mapUIRoleToAzureRole(assignment.role);

      const rolesToAssign = [azureRole, AKS_NAMESPACE_USER_ROLE];
      if (assignment.role === 'Admin') {
        rolesToAssign.push(AKS_NAMESPACE_CONTRIBUTOR_ROLE);
      }

      const roleResults: Array<{
        role: string;
        success: boolean;
        error?: string;
        stderr?: string;
      }> = [];

      for (const role of rolesToAssign) {
        options.signal?.throwIfAborted();
        onProgress?.(
          translate('Assigning {{role}} to {{objectId}}', { role, objectId: assigneeObjectId }) +
            '...'
        );

        const roleResult = await createNamespaceRoleAssignment({
          clusterName,
          resourceGroup,
          namespaceName,
          assigneeObjectId,
          role,
          subscriptionId,
          signal: options.signal,
        });

        if (!roleResult.success) {
          const errorDetails = roleResult.stderr || roleResult.error || translate('Unknown error');
          roleResults.push({
            role,
            success: false,
            error: errorDetails,
            stderr: roleResult.stderr,
          });
        } else {
          roleResults.push({ role, success: true });
        }
      }

      const failedRoles = roleResults.filter(r => !r.success);
      if (failedRoles.length > 0) {
        const failedRoleDetails = failedRoles
          .map(r => {
            const errorMsg = r.stderr || r.error || translate('Unknown error');
            return `${r.role}: ${errorMsg}`;
          })
          .join('; ');
        assignmentErrors.push(
          translate('Failed to assign roles to user {{objectId}}. {{details}}', {
            objectId: assigneeObjectId,
            details: failedRoleDetails,
          })
        );
        continue;
      }

      onProgress?.(
        translate('Verifying access for user {{objectId}}', { objectId: assigneeObjectId }) + '...'
      );
      options.signal?.throwIfAborted();
      const verifyResult = await verifyNamespaceAccess({
        clusterName,
        resourceGroup,
        namespaceName,
        assigneeObjectId,
        subscriptionId,
        expectedRoles: rolesToAssign,
        forbiddenRoles: assignment.role === 'Admin' ? [] : [AKS_NAMESPACE_CONTRIBUTOR_ROLE],
        signal: options.signal,
      });
      options.signal?.throwIfAborted();

      if (!verifyResult.success) {
        assignmentErrors.push(
          translate('Failed to verify access for user {{objectId}}: {{message}}', {
            objectId: assigneeObjectId,
            message: verifyResult.error || translate('Verification failed'),
          })
        );
      } else if (!verifyResult.hasAccess) {
        assignmentErrors.push(
          translate('User {{objectId}} does not have the expected access to the namespace', {
            objectId: assigneeObjectId,
          })
        );
      } else {
        assignmentResults.push(
          translate('User {{objectId}} added successfully', { objectId: assigneeObjectId })
        );
      }
    } catch (userError) {
      options.signal?.throwIfAborted();
      assignmentErrors.push(
        translate('Error processing user {{objectId}}: {{message}}', {
          objectId: assigneeObjectId,
          message: userError instanceof Error ? userError.message : String(userError),
        })
      );
    }
  }

  return {
    success: assignmentErrors.length === 0,
    results: assignmentResults,
    errors: assignmentErrors,
  };
}
