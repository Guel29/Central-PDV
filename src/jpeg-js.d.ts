declare module 'jpeg-js' {
  export interface RawImageData<T> {
    width: number;
    height: number;
    data: T;
  }

  export interface BufferRet extends RawImageData<Buffer> {}

  export function encode(
    imgData: RawImageData<Uint8Array | Buffer>,
    quality?: number,
  ): BufferRet;

  export function decode(
    jpegData: Uint8Array | Buffer,
    opts?: { useTArray?: boolean; formatAsRGBA?: boolean },
  ): BufferRet;
}
