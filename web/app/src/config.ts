/** Build-time & runtime configuration for BASA 2.0 Web. */
export const config = {
  chromiumExtensionId: import.meta.env.VITE_EXTENSION_ID_CHROMIUM || (typeof DEV_EXTENSION_ID !== 'undefined' ? DEV_EXTENSION_ID : ''),
  extensionChromeUrl: import.meta.env.VITE_EXTENSION_CHROME_URL || '/downloads/basa-extension-chrome.zip',
  extensionFirefoxUrl: import.meta.env.VITE_EXTENSION_FIREFOX_URL || '/downloads/basa-extension-firefox.zip',
  extensionManifestUrl: import.meta.env.VITE_EXTENSION_MANIFEST_URL || '/downloads/extension.json',
  repoUrl: 'https://github.com/sengodisachinbb-glitch/BASA2.0',
  androidAppUrl: import.meta.env.VITE_ANDROID_APP_URL || 'https://github.com/sengodisachinbb-glitch/BASA2.0/releases/latest',
} as const;
