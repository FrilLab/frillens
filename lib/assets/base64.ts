export function base64Bytes(input: string): Uint8Array<ArrayBuffer> {
  const native = (
    Uint8Array as typeof Uint8Array & {
      fromBase64?: (source: string) => Uint8Array<ArrayBuffer>;
    }
  ).fromBase64;
  return native
    ? native(input)
    : Uint8Array.from(atob(input), (char) => char.charCodeAt(0));
}
