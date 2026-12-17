export const roomMessage = {
  hello: 0,
  vector: 1,
  update: 2,
  acknowledged: 3,
  presence: 4,
  helloWithPresence: 5,
  bindRoom: 6,
  bindVersion: 7,
} as const;

export const grantExpiredCode = 4001;
export const formRoomProtocolVersion = 1;
export const incompatibleProtocolCode = 4006;
export const roomMismatchCode = 4004;
export const roomSealedCode = 4005;
export const acknowledgementTimeoutCode = 4008;

export const roomPayloadLimit = 512 * 1_024;

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export function frame(kind: number, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(data.length + 1);
  message[0] = kind;
  message.set(data, 1);
  return message;
}
