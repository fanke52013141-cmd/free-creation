import { LITE_EDITION } from '../edition'

export const AI_PROCESS_MAX_OUTPUT_TOKENS = 500_000
// The portable editions prioritize compatibility on a fresh setup. The input
// ceiling remains configurable; explicit stored values and Full defaults stay intact.
export const AI_PROCESS_DEFAULT_OUTPUT_TOKENS = LITE_EDITION ? 4096 : AI_PROCESS_MAX_OUTPUT_TOKENS
