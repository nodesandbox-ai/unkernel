// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A vsock connection whose host end is another thread (worker mode with the
// shared transport): that thread exchanges the connection's packets with the
// kernel's worker itself, through one SharedArrayBuffer, and may block on the
// answer (Atomics.wait). The owner's thread is not on the path, so a thread
// that cannot return to its event loop (one answering a synchronous call)
// still talks to a guest program. WorkerKernel.vsockDelegate() makes one.
// Universal.
//
// The delegate speaks the vsock protocol itself (the packets are VsockHost's:
// vsock.ts), from the host port it was given: the worker hands the guest's
// packets for that port to it instead of to the owner.
//
// The buffer: an Int32 header, then two single-producer byte rings of
// records (a u32 length, little-endian, then the packet), as the shared
// transport's vsock ring (worker-shared.ts):
//   TX   the delegate's packets for the guest. After a write the delegate
//        rings the shared transport's bell (BELL, and a "kick" on its port
//        if the kernel waits idle), as the owner does; the worker takes the
//        packets where it takes the owner's, and wakes a writer that waits
//        for room (Atomics.notify on TX_TAIL).
//   RX   the guest's packets for the delegate, written from inside the
//        kernel's vsock import; the worker wakes a reader (Atomics.notify
//        on RX_HEAD).
//   STATE  1 once the worker released the delegate (or the kernel exited):
//        both sides stop, and waiters are woken.
// The delegate's credit (its bufAlloc) must fit RX with room for the
// headers: a packet that does not fit is dropped and counted (DROPPED).

import {
	VSOCK_HEADER_SIZE, VSOCK_HOST_CID, VSOCK_OP_CREDIT_REQUEST, VSOCK_OP_CREDIT_UPDATE, VSOCK_OP_REQUEST, VSOCK_OP_RESPONSE,
	VSOCK_OP_RST, VSOCK_OP_RW, VSOCK_OP_SHUTDOWN, VSOCK_SHUTDOWN_SEND, VSOCK_TYPE_STREAM,
} from "./vsock.ts";

const TX_HEAD = 0, TX_TAIL = 1, RX_HEAD = 2, RX_TAIL = 3, STATE = 4, DROPPED = 5;
const HEADER_BYTES = 64;
/** Ring sizes, bytes (powers of two). */
export const VSOCK_DELEGATE_TX_CAP = 1 << 20;
export const VSOCK_DELEGATE_RX_CAP = 1 << 21;
/** The most a delegate may offer the guest as credit (bufAlloc): RX less room for the headers of small packets. */
export const VSOCK_DELEGATE_MAX_CREDIT = VSOCK_DELEGATE_RX_CAP >>> 1;

/** The shared transport's control words a delegate rings (worker-shared.ts). */
export const SHARED_BELL = 0, SHARED_IDLE = 1;

/** What WorkerKernel.vsockDelegate() gives; every field can be posted to another thread (transfer `port`). */
export interface VsockDelegate {
	/** The rings (this file's layout). */
	buffer: SharedArrayBuffer;
	/** The shared transport's control block: BELL at Int32 index `bell`, IDLE at `idle`. */
	control: SharedArrayBuffer;
	bell: number;
	idle: number;
	/** Post `{ t: "kick" }` here after a write while the kernel waits idle (IDLE was 1, set to 2). */
	port: MessagePort;
	/** The host port the delegate's connection uses (srcPort of its packets). */
	hostPort: number;
	/** The guest's CID (dstCid of its packets). */
	guestCid: number;
	/** The largest payload the guest takes in one packet (VsockHost.maxPayload). */
	maxPayload: number;
}

export function newVsockDelegateBuffer(): SharedArrayBuffer {
	return new SharedArrayBuffer(HEADER_BYTES + VSOCK_DELEGATE_TX_CAP + VSOCK_DELEGATE_RX_CAP);
}

function put(ring: Uint8Array, cap: number, head: number, pkt: Uint8Array): number {
	const len = pkt.length;
	for (let i = 0; i < 4; i++) ring[(head + i) & (cap - 1)] = (len >>> (i * 8)) & 255;
	const at = (head + 4) & (cap - 1), first = Math.min(len, cap - at);
	ring.set(pkt.subarray(0, first), at);
	if (len > first) ring.set(pkt.subarray(first), 0);
	return (head + 4 + len) | 0;
}

function take(ring: Uint8Array, cap: number, tail: number): Uint8Array {
	let len = 0;
	for (let i = 0; i < 4; i++) len |= ring[(tail + i) & (cap - 1)]! << (i * 8);
	const at = (tail + 4) & (cap - 1), first = Math.min(len, cap - at);
	const pkt = new Uint8Array(len);
	pkt.set(ring.subarray(at, at + first));
	if (len > first) pkt.set(ring.subarray(0, len - first), first);
	return pkt;
}

/** The worker's end of one delegate. */
export class VsockDelegateServer {
	readonly hostPort: number;
	/** The guest port of the last packet for the delegate (its connection's), 0 before any. */
	peerPort = 0;
	#h: Int32Array;
	#tx: Uint8Array;
	#rx: Uint8Array;

	constructor(buffer: SharedArrayBuffer, hostPort: number) {
		this.hostPort = hostPort;
		this.#h = new Int32Array(buffer, 0, HEADER_BYTES / 4);
		this.#tx = new Uint8Array(buffer, HEADER_BYTES, VSOCK_DELEGATE_TX_CAP);
		this.#rx = new Uint8Array(buffer, HEADER_BYTES + VSOCK_DELEGATE_TX_CAP, VSOCK_DELEGATE_RX_CAP);
	}

	/** Take the delegate's packets for the guest. */
	drain(deliver: (pkt: Uint8Array) => void): void {
		const h = this.#h;
		const head = Atomics.load(h, TX_HEAD);
		let tail = Atomics.load(h, TX_TAIL);
		if (head === tail) return;
		while (tail !== head) {
			const pkt = take(this.#tx, VSOCK_DELEGATE_TX_CAP, tail);
			tail = (tail + 4 + pkt.length) | 0;
			if (pkt.length >= VSOCK_HEADER_SIZE) deliver(pkt);
		}
		Atomics.store(h, TX_TAIL, tail);
		Atomics.notify(h, TX_TAIL);
	}

	/** A packet from the guest for the delegate. False: no room (dropped). */
	push(pkt: Uint8Array, srcPort: number): boolean {
		const h = this.#h;
		this.peerPort = srcPort;
		const head = Atomics.load(h, RX_HEAD);
		if (VSOCK_DELEGATE_RX_CAP - ((head - Atomics.load(h, RX_TAIL)) | 0) < 4 + pkt.length) {
			Atomics.add(h, DROPPED, 1);
			return false;
		}
		Atomics.store(h, RX_HEAD, put(this.#rx, VSOCK_DELEGATE_RX_CAP, head, pkt));
		Atomics.notify(h, RX_HEAD);
		return true;
	}

	/** Released, or the kernel exited: wake both of the delegate's waits. */
	close(): void {
		const h = this.#h;
		Atomics.store(h, STATE, 1);
		Atomics.notify(h, RX_HEAD);
		Atomics.notify(h, TX_TAIL);
	}
}

/** The delegate's own end, synchronous: for the thread that holds a VsockDelegate. */
export class VsockDelegateClient {
	#h: Int32Array;
	#tx: Uint8Array;
	#rx: Uint8Array;
	#ctl: Int32Array;
	#d: VsockDelegate;

	constructor(d: VsockDelegate) {
		this.#d = d;
		this.#h = new Int32Array(d.buffer, 0, HEADER_BYTES / 4);
		this.#tx = new Uint8Array(d.buffer, HEADER_BYTES, VSOCK_DELEGATE_TX_CAP);
		this.#rx = new Uint8Array(d.buffer, HEADER_BYTES + VSOCK_DELEGATE_TX_CAP, VSOCK_DELEGATE_RX_CAP);
		this.#ctl = new Int32Array(d.control);
	}

	/** The worker released the delegate, or the kernel exited. */
	get closed(): boolean {
		return Atomics.load(this.#h, STATE) !== 0;
	}

	#ring(): void {
		Atomics.add(this.#ctl, this.#d.bell, 1);
		if (Atomics.compareExchange(this.#ctl, this.#d.idle, 1, 2) === 1) this.#d.port.postMessage({ t: "kick" });
	}

	/** Queue a packet for the guest, waiting for room. False once closed. */
	send(pkt: Uint8Array): boolean {
		const h = this.#h;
		for (;;) {
			if (this.closed) return false;
			const head = Atomics.load(h, TX_HEAD), tail = Atomics.load(h, TX_TAIL);
			if (VSOCK_DELEGATE_TX_CAP - ((head - tail) | 0) >= 4 + pkt.length) {
				Atomics.store(h, TX_HEAD, put(this.#tx, VSOCK_DELEGATE_TX_CAP, head, pkt));
				this.#ring();
				return true;
			}
			this.#ring();
			Atomics.wait(h, TX_TAIL, tail, 100);
		}
	}

	/** The guest's next packet; null after `timeoutMs` without one, or once closed with none left. */
	recv(timeoutMs = Infinity): Uint8Array | null {
		const h = this.#h;
		const end = timeoutMs === Infinity ? Infinity : performance.now() + timeoutMs;
		for (;;) {
			const tail = Atomics.load(h, RX_TAIL), head = Atomics.load(h, RX_HEAD);
			if (head !== tail) {
				const pkt = take(this.#rx, VSOCK_DELEGATE_RX_CAP, tail);
				Atomics.store(h, RX_TAIL, (tail + 4 + pkt.length) | 0);
				return pkt;
			}
			if (this.closed) return null;
			const left = end - performance.now();
			if (left <= 0) return null;
			Atomics.wait(h, RX_HEAD, head, Math.min(left, 1000));
		}
	}
}

/** Why a delegate's connection failed: `code` is the errno name. */
export class VsockDelegateError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "VsockDelegateError";
		this.code = code;
	}
}

/**
 * One stream connection to a guest program, on a delegate, synchronous: the
 * vsock protocol as VsockHost's connections speak it (vsock.ts), for a
 * thread that blocks until the guest answers. Not for two threads at once.
 */
export class VsockDelegateConnection {
	#client: VsockDelegateClient;
	#d: VsockDelegate;
	#guestPort = 0;
	#open = false;
	/** Our receive window, and what the guest has of it. */
	#bufAlloc: number;
	#rxCnt = 0;
	#sentFwd = 0;
	/** The guest's window. */
	#peerBufAlloc = 0;
	#peerFwdCnt = 0;
	#txCnt = 0;
	#peerShutSend = false;
	#head = new Uint8Array(VSOCK_HEADER_SIZE);
	#headView: DataView;

	constructor(d: VsockDelegate, bufAlloc = 1 << 18) {
		this.#d = d;
		this.#client = new VsockDelegateClient(d);
		this.#bufAlloc = Math.min(bufAlloc, VSOCK_DELEGATE_MAX_CREDIT);
		this.#headView = new DataView(this.#head.buffer);
	}

	#send(op: number, payload?: Uint8Array, flags = 0): void {
		const n = payload?.length ?? 0;
		const pkt = n ? new Uint8Array(VSOCK_HEADER_SIZE + n) : this.#head;
		const dv = n ? new DataView(pkt.buffer) : this.#headView;
		dv.setUint32(0, VSOCK_HOST_CID, true);
		dv.setUint32(4, 0, true);
		dv.setUint32(8, this.#d.guestCid, true);
		dv.setUint32(12, 0, true);
		dv.setUint32(16, this.#d.hostPort, true);
		dv.setUint32(20, this.#guestPort, true);
		dv.setUint32(24, n, true);
		dv.setUint16(28, VSOCK_TYPE_STREAM, true);
		dv.setUint16(30, op, true);
		dv.setUint32(32, flags, true);
		dv.setUint32(36, this.#bufAlloc, true);
		dv.setUint32(40, this.#rxCnt, true);
		if (payload) pkt.set(payload, VSOCK_HEADER_SIZE);
		this.#sentFwd = this.#rxCnt;
		if (!this.#client.send(pkt)) throw new VsockDelegateError("ECONNABORTED", "the kernel exited");
	}

	/** The guest's next packet for this connection: its op, and the payload of an RW. */
	#next(timeoutMs: number): { op: number; payload: Uint8Array | null } {
		for (;;) {
			const pkt = this.#client.recv(timeoutMs);
			if (!pkt) throw this.#client.closed ? new VsockDelegateError("ECONNABORTED", "the kernel exited") : new VsockDelegateError("ETIMEDOUT", "the guest did not answer");
			if (pkt.length < VSOCK_HEADER_SIZE) continue;
			const dv = new DataView(pkt.buffer, pkt.byteOffset, VSOCK_HEADER_SIZE);
			if (dv.getUint32(16, true) !== this.#guestPort) continue; // an earlier connection's
			const op = dv.getUint16(30, true);
			this.#peerBufAlloc = dv.getUint32(36, true);
			this.#peerFwdCnt = dv.getUint32(40, true);
			if (op === VSOCK_OP_RST) {
				this.#open = false;
				return { op, payload: null };
			}
			if (op === VSOCK_OP_CREDIT_REQUEST) {
				this.#send(VSOCK_OP_CREDIT_UPDATE);
				continue;
			}
			if (op === VSOCK_OP_SHUTDOWN && dv.getUint32(32, true) & VSOCK_SHUTDOWN_SEND) this.#peerShutSend = true;
			if (op !== VSOCK_OP_RW) return { op, payload: null };
			// Taken as it arrives (the caller keeps it), so the guest's credit never waits on us.
			const payload = pkt.subarray(VSOCK_HEADER_SIZE, VSOCK_HEADER_SIZE + dv.getUint32(24, true));
			this.#rxCnt = (this.#rxCnt + payload.length) >>> 0;
			// The guest's window is the smaller of ours and its own (see VsockHost's #consume).
			const buf = Math.min(this.#bufAlloc, this.#peerBufAlloc || this.#bufAlloc);
			if (buf - ((this.#rxCnt - this.#sentFwd) >>> 0) < buf / 2) this.#send(VSOCK_OP_CREDIT_UPDATE);
			return { op, payload };
		}
	}

	/** Connect to a guest program listening on `guestPort`. Throws ECONNREFUSED, ETIMEDOUT or ECONNABORTED. */
	connect(guestPort: number, timeoutMs = 10000): void {
		this.#guestPort = guestPort >>> 0;
		this.#rxCnt = this.#sentFwd = this.#txCnt = 0;
		this.#peerShutSend = false;
		this.#send(VSOCK_OP_REQUEST);
		for (;;) {
			const { op } = this.#next(timeoutMs);
			if (op === VSOCK_OP_RESPONSE) break;
			if (op === VSOCK_OP_RST) throw new VsockDelegateError("ECONNREFUSED", `nothing listens on guest port ${guestPort}`);
		}
		this.#open = true;
	}

	/** Bytes that came while write() waited for credit, for the next read(). */
	#inbox: Uint8Array[] = [];

	/** Send `data`, waiting for the guest's credit. Throws EPIPE once the connection is gone. */
	write(data: Uint8Array): void {
		let at = 0;
		while (at < data.length) {
			if (!this.#open) throw new VsockDelegateError("EPIPE", "the connection is closed");
			const credit = (this.#peerBufAlloc - ((this.#txCnt - this.#peerFwdCnt) >>> 0)) | 0;
			if (credit <= 0) {
				this.#send(VSOCK_OP_CREDIT_REQUEST);
				const { op, payload } = this.#next(30000);
				if (op === VSOCK_OP_RW && payload) this.#inbox.push(payload);
				continue;
			}
			const n = Math.min(credit, this.#d.maxPayload, data.length - at);
			this.#send(VSOCK_OP_RW, data.subarray(at, at + n));
			this.#txCnt = (this.#txCnt + n) >>> 0;
			at += n;
		}
	}

	/** The next bytes the guest sent (a view, valid until the next call); null at its end of stream or a reset. */
	read(timeoutMs = Infinity): Uint8Array | null {
		for (;;) {
			let payload = this.#inbox.shift() ?? null;
			if (!payload) {
				if (!this.#open || this.#peerShutSend) return null;
				const next = this.#next(timeoutMs);
				if (next.op === VSOCK_OP_RST || next.op === VSOCK_OP_SHUTDOWN) {
					if (!this.#open || this.#peerShutSend) return null;
					continue;
				}
				payload = next.payload;
			}
			if (!payload?.length) continue;
			return payload;
		}
	}

	/** Shut down the sending side: the guest reads the end of the stream, and may still send. */
	shutdown(): void {
		if (this.#open) this.#send(VSOCK_OP_SHUTDOWN, undefined, VSOCK_SHUTDOWN_SEND);
	}

	/** Reset the connection. */
	close(): void {
		if (!this.#open) return;
		this.#open = false;
		try {
			this.#send(VSOCK_OP_RST);
		} catch {
			// The kernel exited.
		}
	}
}
