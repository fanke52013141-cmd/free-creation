import { resolve } from 'path'
import { defineConfig, type UserConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { ConfigEnv, Plugin } from 'vite'
import { COMMERCIAL_OFFLINE_RELEASE } from './build/commercial-offline-release'
import { resolveBuildProfile } from './scripts/commercial-build-profile'

/**
 * 节点卡片渲染链（NodeCardView / NodeCardShape / 端口布局 / nodes 目录下的 body 与注册表）
 * 被 tldraw 的 shapeUtils 和 spec 注册表在挂载时缓存了组件引用，
 * React Fast Refresh 的热替换到达不了它们——改动后界面停留在旧版节点卡片。
 * 对这些文件改为整页刷新，保证形状相关改动总能生效。
 */
const forceReloadCanvasShapes = (): Plugin => ({
  name: 'force-reload-canvas-shapes',
  handleHotUpdate(ctx) {
    const normalized = ctx.file.replaceAll('\\', '/')
    const isShapeModule =
      /\/src\/renderer\/src\/canvas\/NodeCardView\.tsx$/.test(normalized) ||
      /\/src\/renderer\/src\/canvas\/NodeCardShape\.tsx$/.test(normalized) ||
      /\/src\/renderer\/src\/canvas\/node-port-layout\.ts$/.test(normalized) ||
      /\/src\/renderer\/src\/nodes\//.test(normalized)
    if (isShapeModule) {
      ctx.server.ws.send({ type: 'full-reload' })
      return []
    }
    return undefined
  }
})

// These entry points write test fixtures or exercise real IPC. Only an explicit
// QA build may emit them; ordinary dev, preview and release builds must not.
const qaEntries: Record<string, string> = {
  'agent-flow-c0': resolve('test/harness/agent-flow/c0-electron.ts'),
  'agent-flow-model-probe': resolve('test/harness/agent-flow/model-probe-electron.ts'),
  'agent-flow-assets': resolve('test/harness/agent-flow/assets-electron.ts'),
  'agent-flow-commands': resolve('test/harness/agent-flow/commands-electron.ts'),
  'agent-flow-desktop': resolve('test/harness/agent-flow/desktop-electron.ts'),
  'media-local': resolve('src/main/media/local-media-electron.ts'),
  'save-recovery': resolve('src/main/store/save-recovery-electron.ts')
}

export function appBuildConfig({ mode, command }: ConfigEnv): UserConfig {
  const profile = resolveBuildProfile(process.env, {
    mode,
    command,
    approvedRootKid: COMMERCIAL_OFFLINE_RELEASE.approvedRootKid
  })
  const editionDefine = {
    __CANVAS_LITE_EDITION__: JSON.stringify(profile.lite ?? null),
    __CANVAS_DISTRIBUTION__: JSON.stringify(profile.distribution),
    __CANVAS_OWNER__: JSON.stringify(profile.owner),
    __CANVAS_COMMERCIAL_OFFLINE__: JSON.stringify(profile.commercial)
  }
  const commercialOutput = (
    part: 'main' | 'preload' | 'renderer'
  ): { outDir?: string; sourcemap?: false } =>
    profile.commercial
      ? { outDir: resolve(COMMERCIAL_OFFLINE_RELEASE.compileRoot, part), sourcemap: false }
      : {}
  return {
    main: {
      define: {
        ...editionDefine,
        __CANVAS_COMMERCIAL_TRUSTED_ROOT__: JSON.stringify(profile.trustedRoot)
      },
      build: {
        ...commercialOutput('main'),
        emptyOutDir: true,
        rollupOptions: {
          input: profile.lite ? { index: resolve('src/main/lite/bootstrap.ts') } : {
            index: resolve('src/main/index.ts'),
            'local-agent': resolve('src/local-agent/index.ts'),
            ...(mode === 'qa' ? qaEntries : {})
          }
        }
      },
      resolve: {
        alias: {
          '@shared': resolve('src/shared'),
          '@free-creation/model-contracts': resolve('packages/model-contracts/src/index.ts'),
          '@free-creation/model-runtime': resolve('packages/model-runtime/src/index.ts'),
          '@free-creation/license-protocol': resolve('packages/license-protocol/src/index.ts')
        }
      }
    },
    preload: {
      define: editionDefine,
      build: {
        ...commercialOutput('preload'),
        emptyOutDir: true,
        rollupOptions: {
          input: {
            index: resolve('src/preload/index.ts'),
            // 授权窗隔离 preload：与业务 preload 完全分离（方案 §3.3）。
            ...(profile.lite ? {} : { license: resolve('src/preload/license.ts') })
          }
        }
      },
      resolve: {
        alias: {
          '@shared': resolve('src/shared'),
          '@free-creation/model-contracts': resolve('packages/model-contracts/src/index.ts'),
          '@free-creation/license-protocol': resolve('packages/license-protocol/src/index.ts')
        }
      }
    },
    renderer: {
      define: editionDefine,
      optimizeDeps: { exclude: ['@tldraw/assets'] },
      build: {
        ...commercialOutput('renderer'),
        // en.json is only "{}". Keep translations as files: connect-src 'self'
        // intentionally excludes data URIs from packaged translation requests.
        assetsInlineLimit: (file) =>
          file.replaceAll('\\', '/').includes('/@tldraw/assets/translations/') ? false : undefined,
        emptyOutDir: true,
        rollupOptions: {
          input: {
            index: resolve('src/renderer/index.html'),
            // 授权窗第二入口（极简页面，不引入业务模块）。
            ...(profile.lite ? {} : { license: resolve('src/renderer/license.html') })
          }
        }
      },
      resolve: {
        alias: {
          '@renderer': resolve('src/renderer/src'),
          '@shared': resolve('src/shared'),
          '@free-creation/model-contracts': resolve('packages/model-contracts/src/index.ts'),
          '@free-creation/license-protocol': resolve('packages/license-protocol/src/index.ts')
        }
      },
      plugins: [forceReloadCanvasShapes(), react()]
    }
  }
}

export default defineConfig(appBuildConfig)
