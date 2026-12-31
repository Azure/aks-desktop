// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import * as preview from '@kinvolk/headlamp-plugin/config/.storybook/preview.tsx';

export const { decorators, loaders, parameters } = preview;

// Storybook only finds tags written in this file, and needs this one for docs pages.
export const tags = ['autodocs'];
