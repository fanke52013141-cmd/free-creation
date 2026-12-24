import { afterEach, expect, it, vi } from 'vitest'
import type { LibraryCategory, LibraryNodeType } from '@shared/library/blueprint'
import type { LibraryResourceDetail, LibraryValueType } from '@shared/library/types'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it.each(['lite-image', 'lite-media', null] as const)('%s: resource edition parity', async (edition) => {
  vi.stubGlobal('__CANVAS_LITE_EDITION__', edition)
  const { categoryAvailableForNewResource, cannotReuseResourceInEdition } =
    await import('@renderer/library/library-edition-availability')
  const category = (slots: Array<[LibraryNodeType, boolean]>): LibraryCategory =>
    ({
      id: 'fixture',
      blueprint: { slots: slots.map(([nodeType, required]) => ({ nodeType, required, id: nodeType })) }
    }) as LibraryCategory
  const detail = (
    types: LibraryValueType[],
    stored?: LibraryCategory,
    slot = 'video-asset'
  ): LibraryResourceDetail =>
    ({
      formPreset: 'custom',
      category: stored,
      components: types.map((valueType) => ({ valueType, role: valueType, metadata: { librarySlotId: slot } }))
    }) as LibraryResourceDetail

  const mixed = category([['image', true], ['video-asset', false]])
  expect(categoryAvailableForNewResource(mixed)).toBe(true)
  expect(categoryAvailableForNewResource(category([['image', true], ['video-asset', true]])))
    .toBe(edition !== 'lite-image')
  expect(categoryAvailableForNewResource(category([['json', true]]))).toBe(edition === null)
  expect(cannotReuseResourceInEdition(detail(['image'], mixed, 'image'))).toBe(false)
  expect(cannotReuseResourceInEdition(detail(['video'], mixed))).toBe(edition === 'lite-image')
  expect(cannotReuseResourceInEdition(detail(['text', 'audio']))).toBe(edition === 'lite-image')
  expect(cannotReuseResourceInEdition(detail(['json']))).toBe(edition !== null)
  expect(cannotReuseResourceInEdition(detail(['image', 'recipe', 'file']))).toBe(false)
})
