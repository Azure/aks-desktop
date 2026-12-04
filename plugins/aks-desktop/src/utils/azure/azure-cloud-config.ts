// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

/** Azure national-cloud names supported by native device authentication. */
export type NativeCloudName = 'AzureCloud' | 'AzureUSGovernment' | 'AzureChinaCloud';

/** Authority and resource metadata for a supported native Azure cloud. */
export interface NativeCloudConfiguration {
  /** Canonical cloud name accepted by the OAuth capability and product manifest. */
  name: NativeCloudName;
  /** Microsoft Entra token authority origin for this national cloud. */
  authority: string;
  /** Device-authorization page opened for the user prompt. */
  deviceLoginUrl: string;
  /** Azure Resource Manager request endpoint and normalized `.default` scope. */
  arm: {
    /** ARM origin used for allowlisted HTTPS requests. */
    endpoint: string;
    /** ARM resource scope, including any Microsoft-required trailing slash. */
    scope: string;
  };
  /** Microsoft Graph request endpoint and normalized `.default` scope. */
  graph: {
    /** Microsoft Graph origin for the selected national cloud. */
    endpoint: string;
    /** Graph resource scope for access-token acquisition. */
    scope: string;
  };
}

const configurations: Record<NativeCloudName, NativeCloudConfiguration> = {
  AzureCloud: {
    name: 'AzureCloud',
    authority: 'https://login.microsoftonline.com',
    deviceLoginUrl: 'https://microsoft.com/devicelogin',
    arm: {
      endpoint: 'https://management.azure.com',
      scope: 'https://management.core.windows.net//.default',
    },
    graph: {
      endpoint: 'https://graph.microsoft.com',
      scope: 'https://graph.microsoft.com/.default',
    },
  },
  AzureUSGovernment: {
    name: 'AzureUSGovernment',
    authority: 'https://login.microsoftonline.us',
    deviceLoginUrl: 'https://microsoft.com/devicelogin',
    arm: {
      endpoint: 'https://management.usgovcloudapi.net',
      scope: 'https://management.core.usgovcloudapi.net//.default',
    },
    graph: {
      endpoint: 'https://graph.microsoft.us',
      scope: 'https://graph.microsoft.us/.default',
    },
  },
  AzureChinaCloud: {
    name: 'AzureChinaCloud',
    authority: 'https://login.chinacloudapi.cn',
    deviceLoginUrl: 'https://microsoft.com/devicelogin',
    arm: {
      endpoint: 'https://management.chinacloudapi.cn',
      scope: 'https://management.core.chinacloudapi.cn//.default',
    },
    graph: {
      endpoint: 'https://microsoftgraph.chinacloudapi.cn',
      scope: 'https://microsoftgraph.chinacloudapi.cn/.default',
    },
  },
};

/**
 * Returns built-in native login metadata, rejecting unsupported or custom CLI clouds.
 *
 * @param name - Canonical CLI cloud name; defaults to public Azure.
 * @returns The immutable authority, endpoint, and scope metadata for that cloud.
 * @throws {Error} If the cloud is custom or is not supported by native authentication.
 */
export function getNativeCloudConfiguration(name: string = 'AzureCloud'): NativeCloudConfiguration {
  if (!Object.prototype.hasOwnProperty.call(configurations, name)) {
    throw new Error(`Unsupported Azure cloud for native login: ${name}`);
  }
  return configurations[name as NativeCloudName];
}
