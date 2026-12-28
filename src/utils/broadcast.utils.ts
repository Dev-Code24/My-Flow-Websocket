import WebSocket from 'ws';

import { ClientSocket } from '../interfaces';
import { ROOM_MANAGER } from '../room-manager';

export function broadcastToRoom<T>(
  roomId : string,
  payload : T,
  excludedClient? : ClientSocket,
) : void {
  const participants = ROOM_MANAGER.getRoomParticipants(roomId);
  const serializedPayload = JSON.stringify(payload);

  participants.forEach((client : ClientSocket) => {
    if (excludedClient === client || client.readyState !== WebSocket.OPEN) {
      return;
    }

    client.send(serializedPayload, (error) => {
      if (error) {
        console.error(`Failed to broadcast to ${ client.participantId }`, error);
        client.terminate();
      }
    });
  });
}

export function broadcastToClient<T>(data : T, client : ClientSocket) : void {
  if (client.readyState !== WebSocket.OPEN) {
    return;
  }

  client.send(JSON.stringify(data), (error) => {
    if (error) {
      console.error(`Failed to send message to ${ client.participantId }`, error);
      client.terminate();
    }
  });
}