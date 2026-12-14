import type { WebContents } from 'electron'

interface AudioPreviewObservation {
  hasInlinePlayer: boolean
  hasPreviewPlayer: boolean
  controls: boolean
  sameSource: boolean
  readyState: number
  mediaError: number
  positiveDuration: boolean
  matchingDuration: boolean
}

/**
 * A trusted double-click has already opened the preview. Check that it is the
 * reopened fixed card's audio, not merely that some <audio> was mounted.
 * Decoding metadata does not require an output device or autoplay permission.
 */
export async function verifyFixedAudioPreview(
  contents: Pick<WebContents, 'executeJavaScript'>,
  shapeId: string
): Promise<void> {
  const probe = `(() => {
    const card = document.querySelector('[data-node-id="' + CSS.escape(${JSON.stringify(shapeId)}) + '"]');
    const inline = card?.querySelector('audio[data-node-pointer="control"]');
    const modal = document.querySelector('.media-preview-mask .media-preview-audio .media-preview-stage audio');
    return {
      hasInlinePlayer: !!inline,
      hasPreviewPlayer: !!modal,
      controls: modal?.controls === true,
      sameSource: !!inline?.getAttribute('src') && inline.src === modal?.src,
      readyState: modal?.readyState ?? 0,
      mediaError: modal?.error?.code ?? 0,
      positiveDuration: Number.isFinite(modal?.duration) && modal.duration > 0,
      matchingDuration: Number.isFinite(inline?.duration) && Number.isFinite(modal?.duration)
        && Math.abs(modal.duration - inline.duration) < 0.01
    };
  })()`
  for (let attempt = 0; attempt < 100; attempt++) {
    const view: AudioPreviewObservation = await contents.executeJavaScript(probe)
    if (!view.hasInlinePlayer) throw new Error('AUDIO_FIXED_INLINE_PLAYER_MISSING')
    if (!view.hasPreviewPlayer) throw new Error('AUDIO_FIXED_PREVIEW_PLAYER_MISSING')
    if (!view.controls) throw new Error('AUDIO_FIXED_PREVIEW_CONTROLS_MISSING')
    if (!view.sameSource) throw new Error('AUDIO_FIXED_PREVIEW_SOURCE_MISMATCH')
    if (view.mediaError > 0) throw new Error('AUDIO_FIXED_PREVIEW_DECODE_FAILED')
    if (view.readyState >= 1) {
      if (!view.positiveDuration) throw new Error('AUDIO_FIXED_PREVIEW_DURATION_INVALID')
      if (!view.matchingDuration) throw new Error('AUDIO_FIXED_PREVIEW_DURATION_MISMATCH')
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('AUDIO_FIXED_PREVIEW_METADATA_TIMEOUT')
}
