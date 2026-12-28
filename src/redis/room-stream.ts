import { randomUUID } from 'crypto';
import { setTimeout } from 'node:timers/promises';

import { REDIS_CLIENT } from './client';
import { WsMessage, WsMessageType } from '../interfaces';
import { YJS_REPOSITORY } from '../repository';
import { broadcastToRoom } from '../utils';

interface RoomStreamReader {
  client : typeof REDIS_CLIENT;
  lastProcessedStreamId : string;
}

const STREAM_READ_RETRY_DELAY_MS = 500;

const roomStreamReaders = new Map<string, RoomStreamReader>();

function isStreamIdAfter(candidate : string, reference : string) : boolean {
  const [ candidateTimestamp = "0", candidateSequence = "0" ] = candidate.split("-");
  const [ referenceTimestamp = "0", referenceSequence = "0" ] = reference.split("-");

  if (BigInt(candidateTimestamp) !== BigInt(referenceTimestamp)) {
    return BigInt(candidateTimestamp) > BigInt(referenceTimestamp);
  }

  return BigInt(candidateSequence) > BigInt(referenceSequence);
}

function isCurrentReader(roomId : string, reader : RoomStreamReader) : boolean {
  return roomStreamReaders.get(roomId) === reader;
}

async function readRoomStream(roomId : string, reader : RoomStreamReader) : Promise<void> {
  while (isCurrentReader(roomId, reader)) {
    try {
      if (!reader.client.isOpen) {
        await reader.client.connect();
      }

      if (!isCurrentReader(roomId, reader)) {
        return;
      }

      if (!reader.client.isReady) {
        await setTimeout(STREAM_READ_RETRY_DELAY_MS);
        continue;
      }

      const updates = await YJS_REPOSITORY.readUpdatesBlocking(roomId, reader.lastProcessedStreamId, reader.client);

      if (!isCurrentReader(roomId, reader)) {
        return;
      }

      const snapshotWatermark = await YJS_REPOSITORY.getSnapshotWatermark(roomId, reader.client);

      if (!isCurrentReader(roomId, reader)) {
        return;
      }

      if (snapshotWatermark && isStreamIdAfter(snapshotWatermark, reader.lastProcessedStreamId)) {
        const snapshot = await YJS_REPOSITORY.getSnapshot(roomId, reader.client);

        if (!isCurrentReader(roomId, reader)) {
          return;
        }

        if (!snapshot) {
          throw new Error(`Missing Yjs snapshot for room ${ roomId }`);
        }

        const message : WsMessage<WsMessageType.YJS_UPDATE> = {
          type: WsMessageType.YJS_UPDATE,
          message: {
            updateId: randomUUID(),
            update: snapshot.update,
          },
        };

        broadcastToRoom<WsMessage<WsMessageType.YJS_UPDATE>>(roomId, message);

        reader.lastProcessedStreamId = snapshot.watermark;

        continue;
      }

      for (const entry of updates) {
        const message : WsMessage<WsMessageType.YJS_UPDATE> = {
          type: WsMessageType.YJS_UPDATE,
          message: {
            updateId: entry.updateId,
            update: entry.update,
          },
        };

        broadcastToRoom<WsMessage<WsMessageType.YJS_UPDATE>>(roomId, message);

        reader.lastProcessedStreamId = entry.id;
      }
    } catch (error) {
      if (!isCurrentReader(roomId, reader)) {
        return;
      }

      console.error(`Failed to read Yjs stream for room ${ roomId }`, error);

      await setTimeout(STREAM_READ_RETRY_DELAY_MS);
    }
  }
}

export function startRoomStream(roomId : string) : void {
  if (roomStreamReaders.has(roomId)) {
    return;
  }

  const client = REDIS_CLIENT.duplicate({
    disableOfflineQueue: true,
    name: `myflow-stream:${ process.env.PORT }:${ roomId }`,
  });

  client.on('error', (error) => {
    console.error(`Redis stream reader error for room ${ roomId }`, error);
  });

  const reader : RoomStreamReader = {
    client,
    lastProcessedStreamId: '0-0',
  };

  roomStreamReaders.set(roomId, reader);

  void readRoomStream(roomId, reader);
}

export function stopRoomStream(roomId : string) : void {
  const reader = roomStreamReaders.get(roomId);

  if (!reader) {
    return;
  }

  roomStreamReaders.delete(roomId);

  if (reader.client.isOpen) {
    reader.client.destroy();
  }
}