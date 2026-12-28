// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import {
  Headlamp,
  registerRoute,
  registerSidebarEntry,
  registerSidebarEntryFilter,
  useTranslation,
} from '@kinvolk/headlamp-plugin/lib';
import { PageGrid, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import ProjectList from '@kinvolk/headlamp-plugin/lib/components/project/ProjectList';
import React from 'react';
import { TelemetryErrorBoundary } from '../TelemetryErrorBoundary';

function ProjectsPage() {
  const { t } = useTranslation();
  return (
    <PageGrid>
      <SectionBox title={t('Projects')} headerProps={{ headerStyle: 'main' }}>
        <ProjectList />
      </SectionBox>
    </PageGrid>
  );
}

type SidebarFilter = Parameters<typeof registerSidebarEntryFilter>[0];
type SidebarEntry = Parameters<SidebarFilter>[0];
type SidebarTreeEntry = SidebarEntry & { subList?: SidebarTreeEntry[] };

/**
 * Places the cluster Projects shortcut immediately after Namespaces.
 * @param entry - Sidebar entry supplied by Headlamp's registration pipeline.
 * @returns The entry with the Projects shortcut ordered under Cluster when applicable.
 */
function orderProjectsAfterNamespaces(entry: SidebarTreeEntry): SidebarTreeEntry | null {
  if (entry.name !== 'cluster' || !entry.subList) return entry;
  const projects = entry.subList.find(item => item.name === 'projects-cluster');
  if (!projects) return entry;
  const remaining = entry.subList.filter(item => item.name !== 'projects-cluster');
  const namespaces = remaining.findIndex(item => item.name === 'namespaces');
  if (namespaces === -1) return entry;
  return {
    ...entry,
    subList: [...remaining.slice(0, namespaces + 1), projects, ...remaining.slice(namespaces + 1)],
  };
}

/** Registers the existing Projects experience as a selected-cluster sidebar entry. */
export function registerProjectsSidebar(): void {
  if (!Headlamp.isRunningAsApp()) return;

  registerSidebarEntry({
    name: 'projects-cluster',
    label: 'Projects (App Mgmt)',
    url: '/projects',
    icon: 'mdi:folder-multiple',
    parent: 'cluster',
    useClusterURL: false,
  });
  registerSidebarEntryFilter(entry => orderProjectsAfterNamespaces(entry as SidebarTreeEntry));
  registerRoute({
    path: '/projects',
    name: 'Projects',
    component: () => (
      <TelemetryErrorBoundary>
        <ProjectsPage />
      </TelemetryErrorBoundary>
    ),
    exact: true,
    noAuthRequired: true,
    useClusterURL: false,
    sidebar: 'projects-cluster',
  });
}

export { orderProjectsAfterNamespaces };
