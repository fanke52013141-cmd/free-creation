import { defineConfig } from 'eslint/config'
import tseslint from '@electron-toolkit/eslint-config-ts'
import eslintConfigPrettier from '@electron-toolkit/eslint-config-prettier'
import eslintPluginReact from 'eslint-plugin-react'
import eslintPluginReactHooks from 'eslint-plugin-react-hooks'
import eslintPluginReactRefresh from 'eslint-plugin-react-refresh'

export default defineConfig(
  // qa/ 与 .dsh-ops/ 是验证证据暂存区：一次性走查/验证脚本与截图，不承担生产质量约束。
  { ignores: ['**/node_modules', '**/dist', '**/out', 'qa/**', '.dsh-ops/**'] },
  tseslint.configs.recommended,
  eslintPluginReact.configs.flat.recommended,
  eslintPluginReact.configs.flat['jsx-runtime'],
  {
    settings: {
      react: {
        version: 'detect'
      }
    }
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': eslintPluginReactHooks,
      'react-refresh': eslintPluginReactRefresh
    },
    rules: {
      ...eslintPluginReactHooks.configs.recommended.rules,
      ...eslintPluginReactRefresh.configs.vite.rules
    }
  },
  // 测试夹具需要构造不完整的外部输入与 mock；对其强制生产代码的显式返回类型、
  // 禁止 any 和未使用变量只会制造噪声。生产源码仍保持严格规则。
  {
    files: ['test/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off'
    }
  },
  // 独立 Node 工具脚本（.cjs CommonJS / docs 下 .mjs 验证脚本）是纯 JavaScript，
  // 不是 TypeScript：写 TS 返回类型注解会破坏 Node 执行，require() 是 CommonJS 合法导入。
  // 因此关闭这两条仅适用于 TS 的规则；未使用变量等通用质量规则仍然保留。
  // 生产源码（src/**）与测试不受此影响。
  {
    files: ['scripts/**/*.cjs', 'docs/**/*.mjs'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-require-imports': 'off'
    }
  },
  // Node ESM 脚本无法使用 TypeScript 返回类型，保留其余检查。
  {
    files: ['scripts/**/*.mjs'],
    rules: { '@typescript-eslint/explicit-function-return-type': 'off' }
  },
  eslintConfigPrettier
)
