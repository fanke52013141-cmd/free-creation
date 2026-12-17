/**
 * 历史构建使用的开发/测试根公钥（方案 §3.3）。此处只存开发根，不改成客户生产根。
 *
 * 商业离线构建使用外部公钥和受审发布指纹，由构建配置注入独立常量；
 * 此文件中的开发公钥在商业编译时丢弃，只保留拒绝该根所需的公开指纹。
 *
 * 根指纹（人工核对用）：
 *   kid: sha256-f3f96c67e1feba4ad7cbcc716baae11cd7bbecb2945a9fcfb1602e8026aefbb8
 * 生成时间：2026-11-09 · 用途：P1 隔离联调与验收
 * 换根说明：原开发根私钥仅存于旧开发机且已不可得，2026-11-09 在本机重新 init-root；
 * 旧根（sha256-fb796e4f…）签发的授权自本版起不再受信。
 */
import type { TrustedRoot } from '@free-creation/license-protocol'

export const TRUSTED_ROOT_ENVIRONMENT = 'development' as const

declare const __CANVAS_COMMERCIAL_OFFLINE__: boolean

export const LEGACY_DEVELOPMENT_ROOT_KID =
  'sha256-f3f96c67e1feba4ad7cbcc716baae11cd7bbecb2945a9fcfb1602e8026aefbb8'

export const TRUSTED_ROOT: TrustedRoot = {
  kid: LEGACY_DEVELOPMENT_ROOT_KID,
  publicKey:
    typeof __CANVAS_COMMERCIAL_OFFLINE__ === 'boolean' && __CANVAS_COMMERCIAL_OFFLINE__
      ? ''
      : 'MCowBQYDK2VwAyEAIxKi5Qt62YvygquKT4qW4J1MI9NGd1uvhblkIN_o-_8'
}
