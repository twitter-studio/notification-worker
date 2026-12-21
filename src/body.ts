/** Read up to the body size limit. Return undefined if the body exceeds it. */
export async function readBody(
  request: Request | Response,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > maxBytes) {
    await request.body?.cancel();
    return undefined;
  }
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/**
 * Discard the remaining body. A reader may still hold the lock after reading, so ignore rejections
 * from cancel().
 */
export async function discardBody(response: Response | undefined): Promise<void> {
  await response?.body?.cancel().catch(() => {});
}
