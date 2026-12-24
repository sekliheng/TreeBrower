import type { IncomingMessage } from 'electron';

/**
 * Electron's net IncomingMessage is a Node Readable stream at run time (pausing it stops
 * reading from the network), but its type declarations leave out pause() and resume().
 */
export function flow(res: IncomingMessage): { pause(): void; resume(): void } {
  return res as unknown as { pause(): void; resume(): void };
}
