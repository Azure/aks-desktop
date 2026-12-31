// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

// Temporary: the published SDK's Storybook still minifies its page, which needs
// html-minifier-terser. Delete this folder once this plugin uses a newer SDK.
import base from '@kinvolk/headlamp-plugin/config/.storybook/main.mjs';

export default {
  ...base,
  stories: ['../src/**/*.stories.@(js|jsx|ts|tsx)'],
  staticDirs: ['../node_modules/@kinvolk/headlamp-plugin/config/.storybook/public'],
  webpackFinal: async config => {
    const result = await base.webpackFinal(config);
    result.plugins = result.plugins.map(plugin =>
      plugin?.constructor?.name === 'HtmlWebpackPlugin'
        ? new plugin.constructor({ ...plugin.userOptions, minify: false })
        : plugin
    );
    return result;
  },
};
