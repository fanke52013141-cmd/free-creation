import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'

// Vite already resolves dev paths, data URLs and the packaged app's relative assets.
// The assets helper's default formatter would prepend '/' to relative file:// paths.
// One stable object also avoids reinitializing the editor on every React render.
export const localTldrawAssets = getAssetUrlsByImport((url) => url)
