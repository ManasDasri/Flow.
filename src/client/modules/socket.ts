import type { RealtimeChannel } from '@supabase/supabase-js';
import type { SocketHandlers, Participants, Participant, Signal, TimerState, AudioProvider } from '../types';
import { getSupabase } from './supabase';
import { currentUser } from './session';
import settings from '../../../supabase.config.json';

// Off until sql/007 is applied; see SECURITY.md, "Turning on private room channels".
const PRIVATE_CHANNELS = settings.privateRoomChannels === true;

let channel: RealtimeChannel | null = null;
let currentRoomId: string | null = null;
let myUserId = '';
let myUsername = '';
let currentHandlers: SocketHandlers | null = null;
// What this browser has told the room about itself. Kept here so a reconnect sends it again.
let mine = { isDummyMedia: false, handRaised: false, micOff: false };
let connectionGeneration = 0;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
const HEARTBEAT_INTERVAL_MS = 20000;

// Back off exponentially: a flat 3 s retry made a struggling connection worse. Reset once a connection holds.
let reconnectAttempts = 0;
const MAX_RECONNECT_DELAY_MS = 30000;

export const initSocket = (roomId: string, username: string, media: { isDummyMedia: boolean; micOff: boolean }, handlers: SocketHandlers) => {
    currentRoomId = roomId;
    myUsername = username;
    currentHandlers = handlers;
    mine = { ...media, handRaised: false };
    reconnectAttempts = 0;
    myUserId = currentUser()?.id || crypto.randomUUID();

    connectChannel();
};

export const disconnectSocket = async () => {
    connectionGeneration++;
    currentRoomId = null;
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    const previous = channel;
    channel = null;
    if (previous) {
        try { await previous.untrack(); } catch { /* Teardown continues after a network failure. */ }
        try { await getSupabase().removeChannel(previous); } catch { /* Generation guard already prevents reconnection. */ }
    }
};

// A Realtime channel can join() only once, and subscribing again breaks every handler, so reconnecting builds a new channel.
const connectChannel = () => {
    const roomId = currentRoomId;
    const handlers = currentHandlers;
    if (!roomId || !handlers) return;

    // The status callback can fire twice for one failure (CHANNEL_ERROR, then CLOSED), and each would start its own reconnect chain.
    const myGeneration = ++connectionGeneration;
    handlers.onConnectionStatus?.('CONNECTING');

    if (heartbeatInterval) {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }

    if (channel) {
        getSupabase().removeChannel(channel);
        channel = null;
    }

    const activeChannel = channel = getSupabase().channel(`room:${roomId}`, {
        config: {
            private: PRIVATE_CHANNELS,
            presence: { key: myUserId },
            broadcast: { ack: true, self: false }
        }
    });

    // Every room message arrives here, our own too (dropped by tab id). `from` is stamped by the database and can't be forged (sql/009).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listen = (event: string, handle: (payload: any) => void) =>
        activeChannel.on('broadcast', { event }, ({ payload }) => { if (payload?.sid !== SID) handle(payload); });
    const senderOf = (payload: { from?: unknown; userId?: unknown }) => typeof payload?.from === 'string' ? payload.from : payload?.userId;

    const emitRoomState = () => {
        const state = activeChannel.presenceState<Participant>();
        const participants: Participants = {};
        for (const [key, presences] of Object.entries(state)) {
            participants[key] = presences[0];
        }
        handlers.onRoomState({ participants });
    };

    activeChannel.on('presence', { event: 'sync' }, emitRoomState);

    // A status change re-tracks presence as a join, then a leave. Only a join with none before, or a leave with none left, is real.
    activeChannel.on('presence', { event: 'join' }, ({ key, currentPresences, newPresences }) => {
        if (key !== myUserId && !currentPresences?.length) {
            handlers.onUserJoined({ userId: key, ...newPresences[0] });
        }
    });

    activeChannel.on('presence', { event: 'leave' }, ({ key, currentPresences }) => {
        if (key !== myUserId && !currentPresences?.length) {
            handlers.onUserLeft(key);
        }
    });

    listen('signal', payload => {
        if (payload?.to === myUserId) {
            handlers.onSignal({ from: payload.from, signal: payload.signal });
        }
    });

    listen('youtube-sync', payload => {
        if (typeof payload?.url === 'string') handlers.onYouTubeSync?.(payload.url);
    });
    listen('audio-sync', payload => {
        if (payload?.provider === 'spotify' && typeof payload.url === 'string') handlers.onAudioSync?.(payload.provider, payload.url);
    });

    // Flood guard: past 20 timer messages in five seconds, the rest are dropped, so nobody can lock up everyone's clock.
    let timerWindow = 0, timerCount = 0;
    listen('timer-updated', payload => {
        const now = Date.now();
        if (now - timerWindow > 5000) { timerWindow = now; timerCount = 0; }
        if (++timerCount > 20) return;
        handlers.onTimerUpdated(payload);
    });

    listen('chat-message', payload => {
        handlers.onChatMessage?.(payload);
    });

    // The leaver says so themselves, since presence's own "leave" does not always arrive.
    listen('bye', payload => {
        const who = senderOf(payload);
        if (typeof who === 'string' && who !== myUserId) handlers.onBye?.(who);
    });

    // The database tells the room when something needs its attention (sent from sql/008, never by a browser).
    listen('notice', payload => { if (typeof payload?.kind === 'string' && !payload.from) handlers.onNotice?.(payload.kind); });

    // Sent by the database (sql/010): room_send always adds `from`, so a copy with one is from a browser, and ignored.
    listen('host-changed', payload => {
        if (!payload?.from && typeof payload?.host === 'string') handlers.onHostChanged?.(payload.host, typeof payload.name === 'string' ? payload.name.slice(0, 40) : '');
    });
    listen('room-ended', payload => { if (!payload?.from) handlers.onRoomEnded?.(); });

    // The host removed someone. The room page confirms with the database before acting on it.
    listen('removed', payload => {
        if (typeof payload?.userId === 'string') handlers.onRemoved?.(payload.userId);
    });

    listen('reaction', payload => {
        const who = senderOf(payload);
        if (typeof who === 'string' && typeof payload?.emoji === 'string') handlers.onReaction?.({ userId: who, emoji: payload.emoji.slice(0, 8) });
    });

    // Presence can silently drop a join, so every client broadcasts who it is now and then, and anyone who missed it catches up.
    listen('presence-heartbeat', payload => {
        const who = senderOf(payload);
        if (typeof who === 'string' && who !== myUserId) handlers.onPresenceHeartbeat?.({ ...payload, userId: who });
    });

    activeChannel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'tasks', filter: `room_id=eq.${roomId}` },
        () => fetchTasks(roomId, handlers.onRoomTasksUpdate, handlers.onTasksError)
    );

    const onStatus = async (status: string, err?: Error): Promise<void> => {
        // Ignore callbacks from a channel that a newer connectChannel() has replaced.
        if (myGeneration !== connectionGeneration) return;
        handlers.onConnectionStatus?.(status);

        if (err) console.error(`[socket] channel error on status ${status}:`, err);
        if (status === 'SUBSCRIBED') {
            try {
                reconnectAttempts = 0;
                await activeChannel.track({
                    username: myUsername,
                    status: 'Online',
                    nowPlaying: null,
                    ...mine
                });
                if (myGeneration !== connectionGeneration) return;
                fetchTasks(roomId, handlers.onRoomTasksUpdate, handlers.onTasksError);
                emitRoomState();

                const sendHeartbeat = () => {
                    if (myGeneration !== connectionGeneration) return;
                    sendToRoom('presence-heartbeat', { userId: myUserId, username: myUsername, isDummyMedia: mine.isDummyMedia });
                };
                sendHeartbeat();
                heartbeatInterval = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
            } catch { return onStatus('CHANNEL_ERROR'); }
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            const delay = Math.min(1000 * 2 ** reconnectAttempts, MAX_RECONNECT_DELAY_MS);
            reconnectAttempts++;
            console.warn(`Channel status: ${status}, reconnecting in ${delay}ms...`);
            setTimeout(() => {
                if (myGeneration === connectionGeneration && currentRoomId === roomId) connectChannel();
            }, delay);
        }
    };
    // A private channel needs the user's token, which the socket may not have right after page load, so hand it over first.
    const ready = PRIVATE_CHANNELS ? getSupabase().realtime.setAuth().catch(err => console.warn('Realtime token not handed over; joining anyway', err)) : Promise.resolve();
    ready.then(() => { if (myGeneration === connectionGeneration) activeChannel.subscribe(onStatus); });
};

const fetchTasks = async (roomId: string, callback: SocketHandlers['onRoomTasksUpdate'], onError?: () => void) => {
    try {
        const { data, error } = await getSupabase().from('tasks').select('*').eq('room_id', roomId).order('created_at', { ascending: true });
        if (error) throw error;
        if (currentRoomId === roomId && Array.isArray(data)) callback({ tasks: data });
    } catch {
        if (currentRoomId === roomId) onError?.();
    }
};
export const reloadTasks = () => {
    if (currentRoomId && currentHandlers) return fetchTasks(currentRoomId, currentHandlers.onRoomTasksUpdate, currentHandlers.onTasksError);
};

export const getMyUserId = () => myUserId;

// Changes the name in this client's own presence from now on; callers follow up with a presence update.
export const updateMyUsername = (username: string) => {
    myUsername = username;
};

// Sending: through the database (room_send, sql/008), which stamps the sender. In order, as an answer can't overtake its offer.
const SID = crypto.randomUUID();
let viaDatabase = true;
let outbox: Promise<unknown> = Promise.resolve();
export function sendToRoom(event: string, payload: Record<string, unknown>): Promise<string> {
    const deliver = async () => {
        const room = currentRoomId, direct = channel;
        if (!room || !direct) return 'closed';
        const message = { ...payload, sid: SID };
        if (viaDatabase) {
            const { error } = await getSupabase().rpc('room_send', { p_room: room, p_event: event, p_payload: message });
            if (!error) return 'ok';
            // A refusal is final: the room's channel only takes what room_send stamps (sql/009), so going around it can't help.
            if (error.code !== 'PGRST202') return 'denied';
            // PGRST202: this server has not run sql/008 yet. Use the direct path for the rest of this visit.
            viaDatabase = false;
        }
        // Direct broadcast: only for a database without room_send (before sql/008).
        return String(await direct.send({ type: 'broadcast', event, payload: message }));
    };
    const result = outbox.then(deliver, deliver);
    // fixmyslop-ignore[slop/empty-catch]: the caller gets the failure through `result`; the queue only needs to move on to the next message.
    outbox = result.catch(() => {});
    return result;
}

export const sendSignal = (to: string, signal: Signal) => { sendToRoom('signal', { to, from: myUserId, signal }); };

// Timer changes go out at most every 250 ms: a burst of clicks becomes its first and last state.
let lastTimerSend = 0;
let trailingTimerSend: ReturnType<typeof setTimeout> | undefined;
export const updateTimer = (_roomId: string | null, action: string, payload: Partial<TimerState>) => {
    const send = () => {
        lastTimerSend = Date.now();
        sendToRoom('timer-updated', { action, ...payload });
    };
    const wait = 250 - (Date.now() - lastTimerSend);
    // The periodic time-only sync never displaces a real state change that is waiting to go out.
    if (wait > 0 && trailingTimerSend && payload.mode === undefined) return;
    clearTimeout(trailingTimerSend);
    trailingTimerSend = undefined;
    if (wait <= 0) send(); else trailingTimerSend = setTimeout(() => { trailingTimerSend = undefined; send(); }, wait);
};

export const updatePresence = async (_roomId: string | null, status: string, nowPlaying?: string | null) => {
    if (!channel) return;
    const state = channel.presenceState<Participant>();
    const myState: Participant = state[myUserId] ? state[myUserId][0] : {};
    // Task changes call this too, with nothing new to send: skip it, as each re-track is a message to everyone (20 a second on the free plan).
    const nextPlaying = nowPlaying !== undefined ? nowPlaying : myState.nowPlaying;
    if (state[myUserId] && myState.status === status && myState.username === myUsername && (myState.nowPlaying ?? null) === (nextPlaying ?? null)) return;

    await trackPresence({
        ...myState,
        username: myUsername,
        status,
        nowPlaying: nowPlaying !== undefined ? nowPlaying : myState.nowPlaying
    });
};

const updateMine = async (fields: Partial<typeof mine>) => {
    Object.assign(mine, fields);
    if (!channel) return;
    const state = channel.presenceState<Participant>();
    await trackPresence({ ...(state[myUserId]?.[0] || {}), ...fields });
};
export const updateCameraState = (isVideoActive: boolean) => updateMine({ isDummyMedia: !isVideoActive });
// The others see a muted mic on your tile. Rides on presence, like a raised hand.
export const updateMicState = (on: boolean) => updateMine({ micOff: !on });

export const sendBye = () => sendToRoom('bye', { userId: myUserId });
export const sendRemoved = (userId: string) => sendToRoom('removed', { userId });
export const sendReaction = (emoji: string) => { sendToRoom('reaction', { userId: myUserId, emoji }); };

// Presence, not a broadcast: a raised hand must survive a reconnect, and presence syncs again after one.
export const sendHandRaise = (raised: boolean) => updateMine({ handRaised: raised });

export const broadcastAudio = (provider: AudioProvider, url: string) =>
    provider === 'youtube' ? sendToRoom('youtube-sync', { url }) : sendToRoom('audio-sync', { provider, url });

async function trackPresence(payload: Participant) {
    const current = channel;
    if (!current) return;
    try {
        const status = await current.track(payload);
        if (status && status !== 'ok') currentHandlers?.onConnectionStatus?.('CHANNEL_ERROR');
    } catch { currentHandlers?.onConnectionStatus?.('CHANNEL_ERROR'); }
}
