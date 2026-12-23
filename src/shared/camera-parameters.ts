// Portable camera payload used by code ports, Agent Flow, and persisted media graphs.
export interface CameraParameters {
  /** Stable camera identity; independent of the producing node. */
  id: string
  name: string
  x: number
  y: number
  z: number
  heading: number
  pitch: number
  focalLengthMm: number
  aspectRatio: '16:9' | '9:16' | '4:3' | '3:4'
  durationSec: number
  fps: 24 | 25 | 30
  /** Optional target used by the simple follow / look-at presets. */
  targetActorId?: string
  followActorId?: string
}
