/**
 * Кадры между веб-слоем, хабом и воркерами сессий.
 *
 * Формат: [4 байта BE — длина полезной нагрузки][1 байт тип][payload].
 * Терминальный вывод — поток байт, а не JSON: base64 на каждый keystroke раздувает трафик
 * и ломает escape-последовательности при побайтовой нарезке. Control-сообщения остаются JSON,
 * чтобы протокол можно было читать глазами в логах.
 */

export const FRAME_CONTROL = 1;
export const FRAME_OUT = 2;
export const FRAME_IN = 3;
// Файловый канал (SFTP). Отдельный тип, а не control с base64: фото с телефона — это
// мегабайты, и 33% накладных расходов здесь заметны там, где их не должно быть вовсе.
export const FRAME_FILE = 4;

export type FrameType = typeof FRAME_CONTROL | typeof FRAME_OUT | typeof FRAME_IN | typeof FRAME_FILE;

export const MAX_FRAME = 1024 * 1024; // 1 МиБ на кадр: больше — уже не терминал

// Полезная нагрузка кадра файла: только данные плюс 4 байта номера запроса в начале.
// Чанк меньше MAX_FRAME, иначе кадр не собрать обратно.
export const FILE_CHUNK = 256 * 1024;

/** Элемент каталога на удалённой стороне (SFTP readdir). */
export interface FsEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
}

export type Control =
  | { t: 'hello'; sessionId: string; status: SessionStatus; rows: number; cols: number; lastSeq: number; pid: number }
  | { t: 'attach'; from?: number }
  | { t: 'attached'; fromSeq: number; replayedBytes: number }
  | { t: 'detach' }
  | { t: 'resize'; rows: number; cols: number }
  | { t: 'status'; status: SessionStatus; message?: string }
  | { t: 'exit'; code: number | null; signal?: string }
  | { t: 'error'; message: string }
  | { t: 'ping'; at: number }
  | { t: 'pong'; at: number }
  // ── Файловый менеджер ─────────────────────────────────────────────────────────────
  // Запросы адресные: id выбирает клиент, ответы уходят только тому, кто спросил.
  // Иначе два открытых окна «Файлы» перепутали бы листинги и потоки байт.
  | { t: 'fs.list'; id: number; path: string }
  | { t: 'fs.mkdir'; id: number; path: string }
  | { t: 'fs.rename'; id: number; from: string; to: string }
  | { t: 'fs.delete'; id: number; path: string }
  | { t: 'fs.download'; id: number; path: string }
  | { t: 'fs.upload'; id: number; path: string; size?: number }
  | { t: 'fs.uploadEnd'; id: number }
  | { t: 'fs.abort'; id: number }
  | { t: 'fs.entries'; id: number; path: string; entries: FsEntry[] }
  | { t: 'fs.ok'; id: number; path?: string }
  | { t: 'fs.ack'; id: number; received: number }
  | { t: 'fs.done'; id: number; bytes: number }
  | { t: 'fs.error'; id: number; message: string };

export type SessionStatus = 'starting' | 'active' | 'detached' | 'exited' | 'lost';

export function encodeFrame(type: FrameType, payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (body.length > MAX_FRAME) throw new Error(`кадр ${body.length} байт больше предела ${MAX_FRAME}`);
  const head = Buffer.allocUnsafe(5);
  head.writeUInt32BE(body.length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, body]);
}

export function encodeControl(msg: Control): Buffer {
  return encodeFrame(FRAME_CONTROL, JSON.stringify(msg));
}

/** Кадр файлового канала: [4 байта BE — номер запроса][данные]. */
export function encodeFileFrame(id: number, data: Buffer): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(id, 0);
  return encodeFrame(FRAME_FILE, Buffer.concat([head, data]));
}

export function decodeFileFrame(frame: DecodedFrame): { id: number; data: Buffer } {
  if (frame.type !== FRAME_FILE) throw new Error(`ожидался файловый кадр, получен ${frame.type}`);
  if (frame.payload.length < 4) throw new Error('файловый кадр короче заголовка');
  return { id: frame.payload.readUInt32BE(0), data: frame.payload.subarray(4) };
}

export interface DecodedFrame {
  type: FrameType;
  payload: Buffer;
}

/**
 * Потоковый декодер: TCP/Unix-сокет не обязан отдавать кадр целиком, поэтому буфер
 * накапливается, а кадры выдаются по мере готовности. Ошибка длины — фатальная: продолжать
 * читать поток с неизвестной границей нельзя, поэтому вызывающий обязан закрыть соединение.
 */
export class FrameDecoder {
  #buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedFrame[] {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    const out: DecodedFrame[] = [];
    while (this.#buf.length >= 5) {
      const len = this.#buf.readUInt32BE(0);
      const type = this.#buf.readUInt8(4) as FrameType;
      if (len > MAX_FRAME) throw new Error(`кадр ${len} байт больше предела ${MAX_FRAME}`);
      if (type !== FRAME_CONTROL && type !== FRAME_OUT && type !== FRAME_IN && type !== FRAME_FILE) {
        throw new Error(`неизвестный тип кадра ${type}`);
      }
      if (this.#buf.length < 5 + len) break;
      out.push({ type, payload: this.#buf.subarray(5, 5 + len) });
      this.#buf = this.#buf.subarray(5 + len);
    }
    return out;
  }

  get pending(): number {
    return this.#buf.length;
  }
}

export function decodeControl(frame: DecodedFrame): Control {
  if (frame.type !== FRAME_CONTROL) throw new Error(`ожидался control-кадр, получен ${frame.type}`);
  const parsed = JSON.parse(frame.payload.toString('utf8')) as Control;
  if (typeof (parsed as { t?: unknown }).t !== 'string') throw new Error('control-кадр без поля t');
  return parsed;
}
