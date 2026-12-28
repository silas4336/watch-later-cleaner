// 視覺回歸測試設定：npm run test:visual（基準截圖放在 tests/visual/*-snapshots/，依作業系統分開）
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
  testDir: 'tests/visual',
  testMatch: '*.spec.js',
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' } },
  use: { locale: 'zh-TW', timezoneId: 'Asia/Taipei', colorScheme: 'dark', viewport: { width: 1280, height: 800 } },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } }],
});
