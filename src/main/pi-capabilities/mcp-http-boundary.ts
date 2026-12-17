/** Common bounded Streamable HTTP response body; no transport authority. */
export function boundedMcpResponse(response: Response, maxBytes = 512 * 1024): Response {
  if (!response.body) return response
  let size = 0
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > maxBytes) throw new Error('MCP_PACKET_TOO_LARGE')
      controller.enqueue(chunk)
    }
  }))
  return new Response(stream, { status: response.status, headers: response.headers })
}
