/**
 * The one thing the room stream's two halves have to agree on beyond "a poke
 * means refetch": the name of the frame the server sends just before it ends a
 * stream that reached its maximum lifetime. A named event, so it never reaches
 * `onmessage` and can never be mistaken for a poke by an older client — one that
 * does not know the name simply sees the stream end and takes its ordinary
 * reconnect path.
 */
export const ROOM_STREAM_ROTATE_EVENT = 'rotate'
