import './assets/app.css'
import './assets/ui-foundation.css'
import './assets/ui-surfaces.css'
import './assets/modal-shell.css'
import './assets/scrollbars.css'
import './assets/window-chrome.css'
import './assets/topbar-icon-buttons.css'
import './canvas/node-visual-system.css'
import './canvas/node-interaction-refinement.css'

import { createRoot } from 'react-dom/client'
import App from './App'
import { installBrowserMock } from './dev/browserMock'

if (import.meta.env.DEV) {
  installBrowserMock()
}

// Native Windows controls are overlaid only by the desktop shell.
if (/Electron\//.test(navigator.userAgent) && /Windows/.test(navigator.userAgent)) {
  document.documentElement.classList.add('desktop-window-overlay')
}

// 真·系统全屏时给根元素打标：原生标题栏按钮被 Windows 隐藏，
// 顶部拖拽条与按钮预留位一并让位给页面内容（见 window-chrome.css）。
window.api?.windowChrome?.onFullscreenChange((full) => {
  document.documentElement.classList.toggle('is-os-fullscreen', full)
})

// 不用 StrictMode：避免开发模式双挂载导致 tldraw onMount 触发两次
createRoot(document.getElementById('root')!).render(<App />)
