import { createSHA256 } from 'hash-wasm';
import {
  FILE_CHUNK_SIZE,
  openChunk,
  randomId,
  RELAY_CHUNK_SIZE,
  sealChunk,
  sealJson,
  type DeviceDTO,
  type RelayOfferPayload,
} from '@flowera/shared';
import { apiFetch, getPublicConfig } from './api';

export interface ActiveTransfer {
  id: string;
  direction: 'send' | 'receive';
  peerDeviceId: string;
  fileName: string;
  mimeType: string;
  totalBytes: number;
  transferredBytes: number;
  bytesPerSec: number;
  transport: 'WEBRTC_P2P' | 'ENCRYPTED_RELAY';
  status: 'NEGOTIATING' | 'STREAMING' | 'VERIFYING' | 'COMPLETED' | 'FAILED';
  sha256?: string;
  verified?: boolean;
  error?: string;
  downloadUrl?: string;
}

export interface SignalPayload {
  sessionId: string;
  purpose: 'file' | 'media';
  mediaKind?: 'camera' | 'screen';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit | null;
}

interface FileHeaderMessage {
  type: 'header';
  transferLogId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}

interface FileControlMessage {
  type: 'eof' | 'verified' | 'failed';
  sha256?: string;
  reason?: string;
}

export function triggerBrowserDownload(blobUrl: string, fileName: string) {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function sha256File(file: File): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  const reader = file.stream().getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) hasher.update(value);
  }
  return hasher.digest('hex');
}

export interface SendEncryptedFn {
  (toDeviceId: string, event: string, payload: unknown): Promise<{ delivered: boolean; reason?: string }>;
}

/**
 * Manages all live WebRTC RTCPeerConnections (P2P file DataChannels + Camera/Screen MediaStreams)
 * and automatic AES-GCM-256 chunked HTTP relay fallback.
 */
export class PeerTransportManager {
  private pcs = new Map<string, RTCPeerConnection>();
  private pendingCandidates = new Map<string, RTCIceCandidateInit[]>();

  constructor(
    private getMyDeviceId: () => string | null,
    private getPeerKey: (peerId: string) => Promise<CryptoKey>,
    private sendEncrypted: SendEncryptedFn,
    private onTransferUpdate: (t: ActiveTransfer) => void,
    private onRemoteMediaStream: (sessionId: string, peerId: string, stream: MediaStream, kind: 'camera' | 'screen') => void,
    private onMediaEnded: (sessionId: string) => void,
  ) {}

  dispose() {
    for (const pc of this.pcs.values()) pc.close();
    this.pcs.clear();
    this.pendingCandidates.clear();
  }

  private async createPc(sessionId: string, peerId: string, purpose: 'file' | 'media', mediaKind?: 'camera' | 'screen') {
    const cfg = await getPublicConfig();
    const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
    this.pcs.set(sessionId, pc);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.sendEncrypted(peerId, 'webrtc:ice-candidate', {
          sessionId,
          purpose,
          mediaKind,
          candidate: ev.candidate.toJSON(),
        } satisfies SignalPayload);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if (purpose === 'media' && (pc.connectionState === 'closed' || pc.connectionState === 'failed')) {
          this.onMediaEnded(sessionId);
        }
      }
    };

    return pc;
  }

  async handleSignal(fromDeviceId: string, event: 'webrtc:offer' | 'webrtc:answer' | 'webrtc:ice-candidate' | 'webrtc:close', sig: SignalPayload) {
    if (event === 'webrtc:close') {
      const pc = this.pcs.get(sig.sessionId);
      pc?.close();
      this.pcs.delete(sig.sessionId);
      this.onMediaEnded(sig.sessionId);
      return;
    }

    if (event === 'webrtc:ice-candidate') {
      const pc = this.pcs.get(sig.sessionId);
      if (pc && pc.remoteDescription && sig.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(sig.candidate)).catch(() => {});
      } else if (sig.candidate) {
        const q = this.pendingCandidates.get(sig.sessionId) ?? [];
        q.push(sig.candidate);
        this.pendingCandidates.set(sig.sessionId, q);
      }
      return;
    }

    if (event === 'webrtc:answer') {
      const pc = this.pcs.get(sig.sessionId);
      if (!pc || !sig.sdp) return;
      await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
      await this.flushCandidates(sig.sessionId, pc);
      return;
    }

    if (event === 'webrtc:offer' && sig.sdp) {
      const pc = await this.createPc(sig.sessionId, fromDeviceId, sig.purpose, sig.mediaKind);
      if (sig.purpose === 'file') {
        pc.ondatachannel = (ev) => this.attachIncomingFileChannel(sig.sessionId, fromDeviceId, pc, ev.channel);
      } else if (sig.purpose === 'media') {
        pc.ontrack = (ev) => {
          const stream = ev.streams[0] ?? new MediaStream([ev.track]);
          this.onRemoteMediaStream(sig.sessionId, fromDeviceId, stream, sig.mediaKind ?? 'camera');
        };
      }
      await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
      await this.flushCandidates(sig.sessionId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.sendEncrypted(fromDeviceId, 'webrtc:answer', {
        sessionId: sig.sessionId,
        purpose: sig.purpose,
        mediaKind: sig.mediaKind,
        sdp: pc.localDescription ?? answer,
      } satisfies SignalPayload);
    }
  }

  private async flushCandidates(sessionId: string, pc: RTCPeerConnection) {
    const queued = this.pendingCandidates.get(sessionId);
    if (!queued) return;
    this.pendingCandidates.delete(sessionId);
    for (const c of queued) {
      await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  private attachIncomingFileChannel(sessionId: string, fromDeviceId: string, pc: RTCPeerConnection, dc: RTCDataChannel) {
    dc.binaryType = 'arraybuffer';
    let header: FileHeaderMessage | null = null;
    const chunks: Uint8Array[] = [];
    let received = 0;
    let startedAt = performance.now();
    let hasherPromise = createSHA256();
    let hasherReady: Awaited<ReturnType<typeof createSHA256>> | null = null;

    const emitState = (patch: Partial<ActiveTransfer>) => {
      if (!header) return;
      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      this.onTransferUpdate({
        id: header.transferLogId,
        direction: 'receive',
        peerDeviceId: fromDeviceId,
        fileName: header.name,
        mimeType: header.mime,
        totalBytes: header.size,
        transferredBytes: received,
        bytesPerSec: received / elapsed,
        transport: 'WEBRTC_P2P',
        status: 'STREAMING',
        sha256: header.sha256,
        ...patch,
      });
    };

    dc.onmessage = async (ev) => {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data) as FileHeaderMessage | FileControlMessage;
        if (msg.type === 'header') {
          header = msg;
          startedAt = performance.now();
          hasherReady = await hasherPromise;
          hasherReady.init();
          emitState({ status: 'STREAMING' });
        } else if (msg.type === 'eof' && header) {
          emitState({ status: 'VERIFYING' });
          if (!hasherReady) hasherReady = await hasherPromise;
          const digest = hasherReady.digest('hex');
          if (digest !== header.sha256) {
            dc.send(JSON.stringify({ type: 'failed', reason: 'SHA-256 mismatch' } satisfies FileControlMessage));
            emitState({ status: 'FAILED', verified: false, error: 'SHA-256 integrity check failed.' });
            return;
          }
          const blob = new Blob(chunks as BlobPart[], { type: header.mime || 'application/octet-stream' });
          const url = URL.createObjectURL(blob);
          triggerBrowserDownload(url, header.name);
          dc.send(JSON.stringify({ type: 'verified', sha256: digest } satisfies FileControlMessage));
          emitState({ status: 'COMPLETED', verified: true, downloadUrl: url });
          setTimeout(() => {
            dc.close();
            pc.close();
            this.pcs.delete(sessionId);
          }, 800);
        }
        return;
      }

      const buf = new Uint8Array(ev.data as ArrayBuffer);
      if (!hasherReady) hasherReady = await hasherPromise;
      hasherReady.update(buf);
      chunks.push(buf);
      received += buf.byteLength;
      emitState({ status: 'STREAMING' });
    };
  }

  /**
   * Sends a file to `target` over WebRTC P2P RTCDataChannel (64 KB chunks + backpressure),
   * falling back automatically to AES-GCM-256 Chunked Relay if P2P cannot connect or target is a Companion Agent.
   */
  async sendFile(file: File, target: DeviceDTO, forceRelay = false): Promise<void> {
    const myId = this.getMyDeviceId();
    if (!myId) throw new Error('Register this browser as a device before sending files.');
    const key = await this.getPeerKey(target.id);
    const sha256 = await sha256File(file);
    const nameEnc = await sealJson(key, myId, target.id, 'transfer:filename', { name: file.name });

    const useRelayFirst = forceRelay || target.clientMode === 'COMPANION_AGENT' || !target.isOnline;
    const initialTransport = useRelayFirst ? 'ENCRYPTED_RELAY' : 'WEBRTC_P2P';

    const created = await apiFetch<{ transfer: { id: string } }>('/api/transfers', {
      method: 'POST',
      body: JSON.stringify({
        receiverDeviceId: target.id,
        fileNameEnc: nameEnc,
        sizeBytes: file.size,
        mimeType: file.type || 'application/octet-stream',
        transport: initialTransport,
        sha256,
      }),
    });
    const transferId = created.transfer.id;

    const report = (patch: Partial<ActiveTransfer>) => {
      this.onTransferUpdate({
        id: transferId,
        direction: 'send',
        peerDeviceId: target.id,
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        totalBytes: file.size,
        transferredBytes: 0,
        bytesPerSec: 0,
        transport: initialTransport,
        status: 'NEGOTIATING',
        sha256,
        ...patch,
      });
    };

    report({ status: 'NEGOTIATING' });

    if (!useRelayFirst) {
      try {
        await this.streamViaWebRtc(transferId, file, sha256, target.id, report);
        await apiFetch(`/api/transfers/${transferId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'COMPLETED', sha256, transport: 'WEBRTC_P2P' }),
        });
        return;
      } catch {
        // Switch transfer log to ENCRYPTED_RELAY and fall back seamlessly
        await apiFetch(`/api/transfers/${transferId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'IN_PROGRESS', transport: 'ENCRYPTED_RELAY' }),
        });
      }
    }

    try {
      await this.streamViaEncryptedRelay(transferId, file, sha256, target.id, key, report);
    } catch (err) {
      await apiFetch(`/api/transfers/${transferId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'FAILED' }),
      }).catch(() => {});
      report({
        transport: 'ENCRYPTED_RELAY',
        status: 'FAILED',
        error: err instanceof Error ? err.message : 'Transfer failed.',
      });
      throw err;
    }
  }

  private async streamViaWebRtc(
    transferId: string,
    file: File,
    sha256: string,
    peerId: string,
    report: (p: Partial<ActiveTransfer>) => void,
  ): Promise<void> {
    const sessionId = randomId(12);
    const pc = await this.createPc(sessionId, peerId, 'file');
    const dc = pc.createDataChannel('flowera-file', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = FILE_CHUNK_SIZE * 8; // 512 KB low-water mark

    const openPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebRTC P2P negotiation timed out')), 7500);
      dc.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      dc.onerror = () => {
        clearTimeout(timer);
        reject(new Error('RTCDataChannel error'));
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') {
          clearTimeout(timer);
          reject(new Error('WebRTC ICE failed'));
        }
      };
    });

    const verifiedPromise = new Promise<void>((resolve, reject) => {
      dc.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        const msg = JSON.parse(ev.data) as FileControlMessage;
        if (msg.type === 'verified') resolve();
        else if (msg.type === 'failed') reject(new Error(msg.reason ?? 'Receiver verification failed'));
      };
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const ack = await this.sendEncrypted(peerId, 'webrtc:offer', {
      sessionId,
      purpose: 'file',
      sdp: pc.localDescription ?? offer,
    } satisfies SignalPayload);
    if (!ack.delivered) {
      pc.close();
      this.pcs.delete(sessionId);
      throw new Error('Peer offline for direct WebRTC');
    }

    try {
      await openPromise;
      const startedAt = performance.now();
      dc.send(
        JSON.stringify({
          type: 'header',
          transferLogId: transferId,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          sha256,
        } satisfies FileHeaderMessage),
      );

      let offset = 0;
      while (offset < file.size) {
        if (dc.bufferedAmount > FILE_CHUNK_SIZE * 24) {
          await new Promise<void>((resolve, reject) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
            if (dc.readyState !== 'open') reject(new Error('DataChannel closed mid-stream'));
          });
        }
        const slice = await file.slice(offset, offset + FILE_CHUNK_SIZE).arrayBuffer();
        dc.send(slice);
        offset += slice.byteLength;
        const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        report({
          transport: 'WEBRTC_P2P',
          status: 'STREAMING',
          transferredBytes: offset,
          bytesPerSec: offset / elapsed,
        });
      }

      report({
        transport: 'WEBRTC_P2P',
        status: 'VERIFYING',
        transferredBytes: file.size,
      });
      dc.send(JSON.stringify({ type: 'eof' } satisfies FileControlMessage));

      await Promise.race([
        verifiedPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Verification ack timeout')), 15_000)),
      ]);

      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      report({
        transport: 'WEBRTC_P2P',
        status: 'COMPLETED',
        transferredBytes: file.size,
        bytesPerSec: file.size / elapsed,
        verified: true,
      });
    } finally {
      setTimeout(() => {
        dc.close();
        pc.close();
        this.pcs.delete(sessionId);
      }, 600);
    }
  }

  private async streamViaEncryptedRelay(
    transferId: string,
    file: File,
    sha256: string,
    peerId: string,
    key: CryptoKey,
    report: (p: Partial<ActiveTransfer>) => void,
  ): Promise<void> {
    const chunkCount = Math.max(1, Math.ceil(file.size / RELAY_CHUNK_SIZE));
    const startedAt = performance.now();
    let uploaded = 0;

    for (let i = 0; i < chunkCount; i++) {
      const raw = new Uint8Array(await file.slice(i * RELAY_CHUNK_SIZE, (i + 1) * RELAY_CHUNK_SIZE).arrayBuffer());
      const sealed = await sealChunk(key, transferId, i, raw);
      await apiFetch(`/api/transfers/relay/${transferId}/${i}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: sealed as unknown as BodyInit,
      });
      uploaded += raw.byteLength;
      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      report({
        transport: 'ENCRYPTED_RELAY',
        status: 'STREAMING',
        transferredBytes: uploaded,
        bytesPerSec: uploaded / elapsed,
      });
    }

    const offer: RelayOfferPayload = {
      transferId,
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      chunkCount,
      chunkSize: RELAY_CHUNK_SIZE,
      sha256,
    };
    const ack = await this.sendEncrypted(peerId, 'rpc:transfer:relay-offer', offer);
    if (!ack.delivered) {
      throw new Error('Target device is offline; connect it to receive encrypted relay chunks.');
    }
    const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
    report({
      transport: 'ENCRYPTED_RELAY',
      status: 'COMPLETED',
      transferredBytes: file.size,
      bytesPerSec: file.size / elapsed,
      verified: true,
    });
  }

  /** Receives and decrypts an incoming Encrypted Relay transfer, verifies SHA-256, and saves the file. */
  async receiveEncryptedRelay(fromDeviceId: string, offer: RelayOfferPayload): Promise<void> {
    const key = await this.getPeerKey(fromDeviceId);
    const hasher = await createSHA256();
    hasher.init();
    const parts: Uint8Array[] = [];
    let received = 0;
    const startedAt = performance.now();

    const update = (patch: Partial<ActiveTransfer>) => {
      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      this.onTransferUpdate({
        id: offer.transferId,
        direction: 'receive',
        peerDeviceId: fromDeviceId,
        fileName: offer.name,
        mimeType: offer.mime,
        totalBytes: offer.size,
        transferredBytes: received,
        bytesPerSec: received / elapsed,
        transport: 'ENCRYPTED_RELAY',
        status: 'STREAMING',
        sha256: offer.sha256,
        ...patch,
      });
    };

    update({ status: 'STREAMING' });

    for (let i = 0; i < offer.chunkCount; i++) {
      const ab = await apiFetch<ArrayBuffer>(`/api/transfers/relay/${offer.transferId}/${i}`);
      const pt = await openChunk(key, offer.transferId, i, new Uint8Array(ab));
      hasher.update(pt);
      parts.push(pt);
      received += pt.byteLength;
      update({ status: 'STREAMING' });
    }

    update({ status: 'VERIFYING' });
    const digest = hasher.digest('hex');
    if (digest !== offer.sha256) {
      await apiFetch(`/api/transfers/${offer.transferId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'FAILED' }),
      }).catch(() => {});
      update({ status: 'FAILED', verified: false, error: 'SHA-256 mismatch on relay download.' });
      return;
    }

    await apiFetch(`/api/transfers/${offer.transferId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'COMPLETED', sha256: digest }),
    }).catch(() => {});

    const blob = new Blob(parts as BlobPart[], { type: offer.mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, offer.name);
    await this.sendEncrypted(fromDeviceId, 'rpc:transfer:relay-status', {
      transferId: offer.transferId,
      status: 'COMPLETED',
      sha256: digest,
    });
    update({ status: 'COMPLETED', verified: true, downloadUrl: url });
  }

  /** Starts streaming a local MediaStream (`camera` or `screen`) directly to `peerId` over WebRTC. */
  async startOutgoingMedia(sessionId: string, peerId: string, stream: MediaStream, kind: 'camera' | 'screen'): Promise<() => void> {
    const pc = await this.createPc(sessionId, peerId, 'media', kind);
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
      track.onended = () => {
        void this.stopMediaSession(sessionId, peerId);
      };
    }
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.sendEncrypted(peerId, 'webrtc:offer', {
      sessionId,
      purpose: 'media',
      mediaKind: kind,
      sdp: pc.localDescription ?? offer,
    } satisfies SignalPayload);

    return () => {
      for (const t of stream.getTracks()) t.stop();
      void this.stopMediaSession(sessionId, peerId);
    };
  }

  async stopMediaSession(sessionId: string, peerId: string) {
    const pc = this.pcs.get(sessionId);
    if (pc) {
      pc.close();
      this.pcs.delete(sessionId);
    }
    this.onMediaEnded(sessionId);
    await this.sendEncrypted(peerId, 'webrtc:close', { sessionId, purpose: 'media' } satisfies SignalPayload).catch(() => {});
  }
}
