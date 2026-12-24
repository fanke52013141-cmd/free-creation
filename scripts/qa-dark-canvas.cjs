// Exercise the real OS preference without mutating classes on the product DOM.
const assert = require('node:assert/strict')

async function setSystemSchemeAndAssertDark(page, colorScheme) {
  await page.emulateMedia({ colorScheme })
  const actual = await page.evaluate((scheme) => ({
    preference: window.matchMedia(`(prefers-color-scheme: ${scheme})`).matches,
    pageDark: document.querySelector('.canvas-page')?.classList.contains('canvas-theme-dark'),
    hostDark: document.querySelector('.canvas-host')?.classList.contains('canvas-theme-dark'),
    nativeControls: getComputedStyle(document.documentElement).colorScheme
  }), colorScheme)
  assert.deepEqual(actual, {
    preference: true, pageDark: true, hostDark: true, nativeControls: 'dark'
  }, `Canvas must remain dark with OS preference ${colorScheme}`)
}

module.exports = { setSystemSchemeAndAssertDark }
