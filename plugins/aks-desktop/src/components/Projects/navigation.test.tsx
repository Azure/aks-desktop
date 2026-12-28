// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orderProjectsAfterNamespaces, registerProjectsSidebar } from './navigation';

const mocks = vi.hoisted(() => ({
  app: true,
  route: vi.fn(),
  sidebar: vi.fn(),
  filter: vi.fn(),
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  Headlamp: { isRunningAsApp: () => mocks.app },
  registerRoute: mocks.route,
  registerSidebarEntry: mocks.sidebar,
  registerSidebarEntryFilter: mocks.filter,
  useTranslation: () => ({ t: (text: string) => text }),
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  PageGrid: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SectionBox: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@kinvolk/headlamp-plugin/lib/components/project/ProjectList', () => ({
  default: () => <div>projects</div>,
}));
vi.mock('../TelemetryErrorBoundary', () => ({
  TelemetryErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.app = true;
});

describe('Projects sidebar navigation', () => {
  it('does not register the desktop-only entry in browser builds', () => {
    mocks.app = false;
    registerProjectsSidebar();
    expect(mocks.sidebar).not.toHaveBeenCalled();
    expect(mocks.filter).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
  });

  it('registers a cluster entry and a global Projects route', () => {
    registerProjectsSidebar();
    expect(mocks.sidebar).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'projects-cluster',
        label: 'Projects (App Mgmt)',
        parent: 'cluster',
        url: '/projects',
        useClusterURL: false,
      })
    );
    expect(mocks.route).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/projects',
        sidebar: 'projects-cluster',
        useClusterURL: false,
      })
    );
  });

  it('places Projects immediately below Namespaces under Cluster', () => {
    const projects = { name: 'projects-cluster', label: 'Projects (App Mgmt)' };
    const cluster = {
      name: 'cluster',
      label: 'Cluster',
      subList: [
        { name: 'namespaces', label: 'Namespaces' },
        { name: 'nodes', label: 'Nodes' },
        { name: 'advancedSearch', label: 'Advanced Search' },
        projects,
      ],
    };
    expect(orderProjectsAfterNamespaces(cluster)).toEqual({
      name: 'cluster',
      label: 'Cluster',
      subList: [
        { name: 'namespaces', label: 'Namespaces' },
        projects,
        { name: 'nodes', label: 'Nodes' },
        { name: 'advancedSearch', label: 'Advanced Search' },
      ],
    });
  });

  it('leaves unrelated sidebar entries unchanged', () => {
    const entry = {
      name: 'workloads',
      label: 'Workloads',
      subList: [{ name: 'Pods', label: 'Pods' }],
    };
    expect(orderProjectsAfterNamespaces(entry)).toBe(entry);
  });
});
