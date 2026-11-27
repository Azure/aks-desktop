// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { useTranslation } from '@kinvolk/headlamp-plugin/lib';
import { useEffect } from 'react';
import { setPrivateClusterTranslator } from './privateClusterMessage';

/**
 * Renders nothing. Keeps the plugin's translator available to the private
 * cluster pre-open hook, which runs outside React.
 */
export default function PrivateClusterTranslations() {
  const { t } = useTranslation();
  useEffect(() => {
    setPrivateClusterTranslator(t);
    return () => setPrivateClusterTranslator(undefined);
  }, [t]);
  return null;
}
