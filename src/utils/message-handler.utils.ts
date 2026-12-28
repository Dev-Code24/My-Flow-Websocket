import { RawData } from 'ws';

import { ClientSocket, WsMessage, WsMessageType } from '../interfaces';
import { broadcastToClient, broadcastToRoom, isHistoryEntryDraft } from '../utils';
import { EDIT_SERVICE, HISTORY_SERVICE, YJS_SERVICE } from '../services';
import { publishRoomMessage } from '../redis';
import { randomUUID } from 'node:crypto';

export async function handleWebSocketMessage(
  client : ClientSocket,
  data : RawData,
) : Promise<void> {
  const {roomId, participantId} = client;

  let message : WsMessage;

  try {
    message = JSON.parse(data.toString()) as WsMessage;
  } catch (error) {
    console.error(`Failed to parse websocket message from ${ participantId }`, error);

    return;
  }

  switch (message.type) {
    case WsMessageType.YJS_UPDATE: {
      try {
        await YJS_SERVICE.persistUpdate(
          roomId,
          message.message.updateId,
          message.message.update,
        );
      } catch (error) {
        console.error('Failed to persist YJS_UPDATE', error);
      }

      return;
    }

    case WsMessageType.CONTINUE_IMPORT: {
      if (message.message.action !== 'request') {
        return;
      }

      const {requestId, elements} = message.message;

      try {
        await YJS_SERVICE.continueImport(roomId, requestId, elements);

        const documentUpdate = await YJS_SERVICE.getEncodedDocumentState(roomId);

        const yjsUpdateMessage : WsMessage<WsMessageType.YJS_UPDATE> = {
          type: WsMessageType.YJS_UPDATE,
          message: {
            updateId: randomUUID(),
            update: documentUpdate,
          },
        };

        broadcastToClient<WsMessage<WsMessageType.YJS_UPDATE>>(yjsUpdateMessage, client);

        const completedMessage : WsMessage<WsMessageType.CONTINUE_IMPORT> = {
          type: WsMessageType.CONTINUE_IMPORT,
          message: {
            action: 'result',
            requestId,
            status: 'completed',
          },
        };

        broadcastToClient<WsMessage<WsMessageType.CONTINUE_IMPORT>>(completedMessage, client);
      } catch (error) {
        console.error(`Failed Continue import for room ${ roomId }`, error);

        const failedMessage : WsMessage<WsMessageType.CONTINUE_IMPORT> = {
          type: WsMessageType.CONTINUE_IMPORT,
          message: {
            action: 'result',
            requestId: message.message.requestId,
            status: 'failed',
          },
        };

        broadcastToClient<WsMessage<WsMessageType.CONTINUE_IMPORT>>(failedMessage, client);
      }

      return;
    }

    case WsMessageType.HISTORY_ENTRY_COMMIT: {
      if (!isHistoryEntryDraft(message.message)) {
        console.error('Invalid history entry received', participantId);
        return;
      }

      try {
        const result = await HISTORY_SERVICE.commitEntry(roomId, participantId, message.message);
        const response : WsMessage<WsMessageType.ROOM_HISTORY_STATE> = {
          type: WsMessageType.ROOM_HISTORY_STATE,
          message: result.state,
        };

        if (result.appended) {
          try {
            await publishRoomMessage<WsMessageType.ROOM_HISTORY_STATE>(roomId, response);
          } catch (error) {
            console.error(`Failed to publish ROOM_HISTORY_STATE for room ${ roomId }`, error);
          }

          broadcastToRoom(roomId, response);
        } else {
          broadcastToClient(response, client);
        }
      } catch (error) {
        console.error('Failed to commit history entry', error);
      }

      return;
    }

    case WsMessageType.UNDO_REQUEST: {
      const {expectedVersion} = message.message;
      const result = await HISTORY_SERVICE.undo(roomId, expectedVersion);

      const roomHistoryStateMessage : WsMessage<WsMessageType.ROOM_HISTORY_STATE> = {
        type: WsMessageType.ROOM_HISTORY_STATE,
        message: result.state,
      };

      if (result.status !== 'committed' && result.status !== 'already_committed') {
        broadcastToClient<WsMessage<WsMessageType.ROOM_HISTORY_STATE>>(roomHistoryStateMessage, client);
        return;
      }

      try {
        await publishRoomMessage<WsMessageType.ROOM_HISTORY_STATE>(roomId, roomHistoryStateMessage);
      } catch (error) {
        console.error(`Failed to publish ROOM_HISTORY_STATE for room ${ roomId }`, error);
      }

      broadcastToRoom<WsMessage<WsMessageType.ROOM_HISTORY_STATE>>(roomId, roomHistoryStateMessage);

      return;
    }

    case WsMessageType.REDO_REQUEST: {
      const {expectedVersion} = message.message;
      const result = await HISTORY_SERVICE.redo(roomId, expectedVersion);

      const roomHistoryStateMessage : WsMessage<WsMessageType.ROOM_HISTORY_STATE> = {
        type: WsMessageType.ROOM_HISTORY_STATE,
        message: result.state,
      };

      if (result.status !== 'committed' && result.status !== 'already_committed') {
        broadcastToClient<WsMessage<WsMessageType.ROOM_HISTORY_STATE>>(roomHistoryStateMessage, client);
        return;
      }

      try {
        await publishRoomMessage<WsMessageType.ROOM_HISTORY_STATE>(roomId, roomHistoryStateMessage);
      } catch (error) {
        console.error(`Failed to publish ROOM_HISTORY_STATE for room ${ roomId }`, error);
      }

      broadcastToRoom<WsMessage<WsMessageType.ROOM_HISTORY_STATE>>(roomId, roomHistoryStateMessage);

      return;
    }

    case WsMessageType.EDIT_BEGIN: {
      const {editId, elementIds} = message.message;

      if (elementIds.length === 0) {
        return;
      }

      const accepted = await EDIT_SERVICE.beginEdit(
        roomId,
        participantId,
        editId,
        elementIds,
      );

      if (accepted) {
        const response : WsMessage<WsMessageType.EDIT_ACCEPTED> = {
          type: WsMessageType.EDIT_ACCEPTED,
          message: {
            editId,
          },
        };

        broadcastToClient<WsMessage<WsMessageType.EDIT_ACCEPTED>>(response, client);

        return;
      }

      const response : WsMessage<WsMessageType.EDIT_REJECTED> = {
        type: WsMessageType.EDIT_REJECTED,
        message: {
          editId,
        },
      };

      broadcastToClient<WsMessage<WsMessageType.EDIT_REJECTED>>(response, client);

      return;
    }

    case WsMessageType.EDIT_KEEP_ALIVE: {
      const {editId, elementIds} = message.message;

      await EDIT_SERVICE.keepAlive(
        roomId,
        participantId,
        editId,
        elementIds,
      );

      return;
    }

    case WsMessageType.EDIT_END: {
      const {editId, elementIds} = message.message;

      await EDIT_SERVICE.endEdit(
        roomId,
        client.participantId,
        editId,
        elementIds,
      );

      return;
    }
  }
}