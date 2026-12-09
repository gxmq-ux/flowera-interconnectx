import type { Server } from 'socket.io';

/** Thin indirection so REST routes can push realtime events without importing the socket layer. */
let io: Server | null = null;
const deviceSockets = new Map<string, number>();

export function setIo(server: Server) {
  io = server;
}
export function emitToUser(userId: string, event: string, data: unknown) {
  io?.to(`user:${userId}`).emit(event, data);
}
export function emitToDevice(deviceId: string, event: string, data: unknown) {
  io?.to(`device:${deviceId}`).emit(event, data);
}
export function disconnectDevice(deviceId: string) {
  io?.in(`device:${deviceId}`).disconnectSockets(true);
}
export function deviceConnectionCount(deviceId: string) {
  return deviceSockets.get(deviceId) ?? 0;
}
export function trackDeviceSocket(deviceId: string, delta: 1 | -1) {
  const n = Math.max(0, (deviceSockets.get(deviceId) ?? 0) + delta);
  if (n === 0) deviceSockets.delete(deviceId);
  else deviceSockets.set(deviceId, n);
  return n;
}
