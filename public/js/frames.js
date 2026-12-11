// Протокол кадров, браузерная сторона. Спецификация одна с src/proto/frames.ts,
// расхождение ловится тестом test/frames-parity.test.ts (сравнение байт в обе стороны).

export const FRAME_CONTROL = 1;
export const FRAME_OUT = 2;
export const FRAME_IN = 3;
export const FRAME_FILE = 4;
export const MAX_FRAME = 1024 * 1024;
export const FILE_CHUNK = 256 * 1024; // как в src/proto/frames.ts

export function encodeFrame(type, payload) {
  const body = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  if (body.length > MAX_FRAME) throw new Error(`кадр ${body.length} больше предела`);
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out[4] = type;
  out.set(body, 5);
  return out;
}

export function encodeControl(msg) {
  return encodeFrame(FRAME_CONTROL, JSON.stringify(msg));
}

/** Кадр файлового канала: [4 байта BE — номер запроса][данные]. */
export function encodeFileFrame(id, data) {
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setUint32(0, id);
  out.set(data, 4);
  return encodeFrame(FRAME_FILE, out);
}

export class FrameDecoder {
  #buf = new Uint8Array(0);

  push(chunk) {
    if (this.#buf.length === 0) {
      this.#buf = chunk;
    } else {
      const merged = new Uint8Array(this.#buf.length + chunk.length);
      merged.set(this.#buf, 0);
      merged.set(chunk, this.#buf.length);
      this.#buf = merged;
    }
    const out = [];
    while (this.#buf.length >= 5) {
      const view = new DataView(this.#buf.buffer, this.#buf.byteOffset, 5);
      const len = view.getUint32(0);
      const type = this.#buf[4];
      if (len > MAX_FRAME) throw new Error(`кадр ${len} больше предела`);
      if (type !== FRAME_CONTROL && type !== FRAME_OUT && type !== FRAME_IN && type !== FRAME_FILE) {
        throw new Error(`неизвестный тип кадра ${type}`);
      }
      if (this.#buf.length < 5 + len) break;
      out.push({ type, payload: this.#buf.subarray(5, 5 + len) });
      this.#buf = this.#buf.subarray(5 + len);
    }
    return out;
  }
}

export function decodeControl(frame) {
  if (frame.type !== FRAME_CONTROL) throw new Error('ожидался control-кадр');
  return JSON.parse(new TextDecoder().decode(frame.payload));
}

/** Кадр файлового канала: [4 байта BE — номер запроса][данные]. */
export function decodeFileFrame(frame) {
  if (frame.type !== FRAME_FILE) throw new Error('ожидался файловый кадр');
  if (frame.payload.length < 4) throw new Error('файловый кадр короче заголовка');
  const id = new DataView(frame.payload.buffer, frame.payload.byteOffset, 4).getUint32(0);
  return { id, data: frame.payload.subarray(4) };
}
