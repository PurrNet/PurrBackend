// File bytes in flight on this instance. A download holds the whole file in
// memory until the client has taken it, and an upload holds what arrived until the last byte: one player's unread
// downloads, or one secret key's stalled uploads, ran a 1 GB machine out of memory. Each transfer takes a place here
// before it reads a byte (from storage, or of its body) and gives it back once the body has left or arrived, or the
// connection closed. Per process and atomic in it, as the request gate is: what it bounds is this process's memory.

/** Every transfer counts at least this much, so many tiny files still have a bound. */
export const MIN_TRANSFER_COST = 64 * 1024;
/** The pieces a download's body is handed to the socket in: the socket holds about one while the client is slow. */
export const DOWNLOAD_CHUNK_BYTES = 64 * 1024;

export interface FileTransferLimits {
  /** Transfers at once for one player (the one a request acts for, or reads as). */
  perPlayer: number;
  /** Bytes in flight for one project, every scope and key together. */
  perProjectBytes: number;
  /** Bytes in flight on this instance, every project together. */
  perInstanceBytes: number;
}

/** Which bound refused a transfer: the player's count, the project's bytes, or the instance's. */
export type TransferRefusal = "player" | "project" | "instance";

export interface FileTransfers {
  /**
   * Takes a place for `bytes` (at least `MIN_TRANSFER_COST`) for the player and project, or answers which bound is full.
   * The release it returns gives the place back once; calling it again does nothing.
   */
  take(projectId: string, playerKey: string, bytes: number): (() => void) | TransferRefusal;
  /** What is in flight now (tests, logs). */
  inFlight(): { transfers: number; bytes: number };
}

export function createFileTransfers(limits: FileTransferLimits): FileTransfers {
  let transfers = 0;
  let bytesInFlight = 0;
  const players = new Map<string, number>();
  const projects = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, by: number) => {
    const next = (map.get(key) ?? 0) + by;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };
  return {
    take(projectId, playerKey, bytes) {
      const cost = Math.max(MIN_TRANSFER_COST, Math.ceil(bytes));
      if ((players.get(playerKey) ?? 0) >= limits.perPlayer) return "player";
      // One transfer alone is always let through when nothing else holds the place, so a cap below a file's size never
      // makes the file unservable.
      const project = projects.get(projectId) ?? 0;
      if (project > 0 && project + cost > limits.perProjectBytes) return "project";
      if (bytesInFlight > 0 && bytesInFlight + cost > limits.perInstanceBytes) return "instance";
      transfers++;
      bytesInFlight += cost;
      add(players, playerKey, 1);
      add(projects, projectId, cost);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        transfers--;
        bytesInFlight -= cost;
        add(players, playerKey, -1);
        add(projects, projectId, -cost);
      };
    },
    inFlight: () => ({ transfers, bytes: bytesInFlight }),
  };
}

/**
 * A download's body: `bytes` handed out in `DOWNLOAD_CHUNK_BYTES` pieces as the reader asks, with
 * `release` called once the last piece is taken or the reader cancels (the client went away, or the send deadline cut
 * it). The bytes are let go at the same moment. `release` is told how many bytes were handed out by then (all of them,
 * or what a reader that cancelled had taken), for a download's budget to give back the rest.
 */
export function releasingBody(bytes: Uint8Array, release: (sent: number) => void): ReadableStream<Uint8Array> {
  let held: Uint8Array | null = bytes;
  let offset = 0;
  const done = () => {
    held = null;
    release(offset);
  };
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (held === null) return;
        if (offset >= held.byteLength) {
          done();
          controller.close();
          return;
        }
        const end = Math.min(offset + DOWNLOAD_CHUNK_BYTES, held.byteLength);
        // A copy of the piece, never a view: a view the socket still queues would keep the whole file alive after its
        // place was given back. Copied by hand: `held` is often a Buffer, whose `slice` is a view.
        const piece = new Uint8Array(end - offset);
        piece.set(held.subarray(offset, end));
        controller.enqueue(piece);
        offset = end;
        if (offset >= held.byteLength) {
          done();
          controller.close();
        }
      },
      cancel() {
        done();
      },
    },
    { highWaterMark: 0 }
  );
}
