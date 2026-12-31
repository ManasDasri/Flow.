import type { Signal, SignalMessage, RemoteStream } from '../types';
import { sendSignal, getMyUserId } from './socket';
import { api } from './api';

let localStream: MediaStream | null = null;
let mediaGeneration = 0;
const peers: Record<string, RTCPeerConnection> = {};
const makingOffer: Record<string, boolean> = {};
const candidateQueues: Record<string, RTCIceCandidateInit[]> = {};
// A real negotiation makes a few dozen candidates; the rest are ignored, so a flood can't tie up the browser's ICE agent.
const MAX_CANDIDATES_PER_PEER = 200;
const candidateCounts: Record<string, number> = {};
const pendingPeers: Partial<Record<string, Promise<RTCPeerConnection>>> = {};
const remoteStreams: Record<string, MediaStream> = {};
// Every connection gets an id, sent with each message. A new id means their side rebuilt the call, so ours is replaced.
const myConn: Record<string, string> = {};
const theirConn: Record<string, string> = {};
const startedAt: Record<string, number> = {};
const sendTagged = (userId: string, message: Signal) => sendSignal(userId, { ...message, conn: myConn[userId] });

const DEFAULT_ICE: RTCConfiguration = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
    ]
};

let iceConfig = { ...DEFAULT_ICE };
let fetchTurnPromise: Promise<void> | null = null;
let hasRelay = false;

// Hide my IP: calls go through the relay (TURN), so others never learn this address. Applies to calls set up after it changes.
let hideIp = false;
export const setHideIp = (on: boolean) => { hideIp = on; };
let onRelayUnavailable: (() => void) | undefined;
export const whenRelayUnavailable = (run: () => void) => { onRelayUnavailable = run; };
let warnedNoRelay = false;

// Every signal is a database round trip, one at a time, so candidates are gathered for 100 ms and sent together.
const outgoingCandidates: Record<string, RTCIceCandidateInit[]> = {};
const candidateFlush: Record<string, ReturnType<typeof setTimeout>> = {};
function queueCandidate(userId: string, candidate: RTCIceCandidateInit | null) {
    if (!candidate) return;
    (outgoingCandidates[userId] ||= []).push(candidate);
    if (candidateFlush[userId]) return;
    candidateFlush[userId] = setTimeout(() => {
        delete candidateFlush[userId];
        const batch = outgoingCandidates[userId];
        delete outgoingCandidates[userId];
        if (batch?.length) sendTagged(userId, { type: 'candidates', candidates: batch });
    }, 100);
}

const serializeCandidate = (candidate: RTCIceCandidate | null) => {
    if (!candidate) return null;
    if (typeof candidate.toJSON === 'function') return candidate.toJSON();
    return {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment
    };
};

// The relay's credentials last an hour (server.js), and it refuses stale ones, so a call set up later needs fresh ones.
const TURN_FRESH_MS = 50 * 60 * 1000;
let turnFetchedAt = 0;
const fetchTurnCredentials = async () => {
    if (fetchTurnPromise && Date.now() - turnFetchedAt < TURN_FRESH_MS) return fetchTurnPromise;
    turnFetchedAt = Date.now();
    fetchTurnPromise = (async () => {
        try {
            const response = await api('/api/turn-credentials', {}, 5000);
            if (!response.ok) return;
            const data = await response.json();
            if (Array.isArray(data.iceServers) && data.iceServers.length) {
                hasRelay = data.iceServers.some((server: RTCIceServer) => [server.urls].flat().some(url => /^turns?:/.test(String(url))));
                iceConfig = {
                    iceServers: [...(DEFAULT_ICE.iceServers || []), ...data.iceServers]
                };
            }
        } catch (e) {
            console.warn('TURN fetch failed, using STUN only.', e);
        } finally {
            // A failed fetch is not remembered, so the next call tries again.
            if (!hasRelay) fetchTurnPromise = null;
        }
    })();
    return fetchTurnPromise;
};

export const hasPeer = (userId: string) => !!peers[userId];
// True only while media is actually flowing to this person.
export const isPeerConnected = (userId: string) => peers[userId]?.connectionState === 'connected';

const NEGOTIATION_TIMEOUT_MS = 15000;
// A live call always carries some traffic, so one silent this long is dead, whatever its state says. Measured between samples.
const SILENT_MS = 10000;
const lastBytes: Record<string, number> = {}, lastHeardFrom: Record<string, number> = {}, lastSampled: Record<string, number> = {};
export const sampleCalls = () => Promise.all(Object.entries(peers).map(async ([userId, pc]) => {
    let bytes = 0;
    try { (await pc.getStats()).forEach(report => { if (report.type === 'transport') bytes += report.bytesReceived || 0; }); } catch { return; }
    if (peers[userId] !== pc) return;
    const now = Date.now();
    if (bytes !== lastBytes[userId]) { lastBytes[userId] = bytes; lastHeardFrom[userId] = now; }
    lastSampled[userId] = now;
}));

export const peerNeedsCall = (userId: string) => {
    const pc = peers[userId];
    if (!pc) return true;
    const state = pc.connectionState;
    if (state === 'failed' || state === 'closed') return true;
    // Never connected: an offer or answer was lost (the network dropped mid-call), so start again.
    if ((state === 'new' || state === 'connecting') && Date.now() - (startedAt[userId] || Date.now()) > NEGOTIATION_TIMEOUT_MS) return true;
    return (lastSampled[userId] ?? 0) - (lastHeardFrom[userId] ?? startedAt[userId] ?? 0) > SILENT_MS;
};

// A new network leaves calls on the old address; an ICE restart moves them over. handleSignal sorts out both sides sending it.
export const restartCall = (userId: string) => {
    const pc = peers[userId];
    if (!pc || pc.connectionState === 'closed') return;
    pc.restartIce();
    if (pc.signalingState === 'stable') sendOffer(userId, pc);
};
export const restartCalls = () => Object.keys(peers).forEach(restartCall);

export let isDummyMedia = false;

let dummyRAFId: number | null = null;
let dummyAudioCtx: AudioContext | null = null;
let dummyOscillator: OscillatorNode | null = null;

const createDummyStream = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;

    const draw = () => {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, 1, 1);
        dummyRAFId = requestAnimationFrame(draw);
    };
    draw();

    const canvasStream = canvas.captureStream(15);

    dummyAudioCtx = new (window.AudioContext || window.webkitAudioContext!)();
    const destination = dummyAudioCtx.createMediaStreamDestination();
    dummyOscillator = dummyAudioCtx.createOscillator();
    const gainNode = dummyAudioCtx.createGain();
    gainNode.gain.value = 0;
    dummyOscillator.connect(gainNode);
    gainNode.connect(destination);
    dummyOscillator.start();

    return new MediaStream([
        canvasStream.getVideoTracks()[0],
        destination.stream.getAudioTracks()[0]
    ]);
};

export const cleanupDummyStream = () => {
    if (dummyRAFId) {
        cancelAnimationFrame(dummyRAFId);
        dummyRAFId = null;
    }
    if (dummyOscillator) {
        try { dummyOscillator.stop(); } catch (e) { /* already stopped */ }
        dummyOscillator = null;
    }
    if (dummyAudioCtx) {
        try { dummyAudioCtx.close(); } catch (e) { /* already closed */ }
        dummyAudioCtx = null;
    }
};

export const cleanupMedia = () => {
    mediaGeneration++;
    cleanupDummyStream();
    localStream?.getTracks().forEach(track => track.stop());
    localStream = null;
    Object.keys(peers).forEach(removePeer);
    document.querySelectorAll('video').forEach(video => { video.srcObject = null; });
};

export const initMedia = async (videoEl: HTMLVideoElement) => {
    const generation = ++mediaGeneration;
    isDummyMedia = false;
    try {
        if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error('getUserMedia unsupported');
        }

        try {
            localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        } catch (e) {
            console.warn('Failed video+audio, trying fallbacks', e);
            try {
                localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            } catch (e2) {
                localStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
                isDummyMedia = true;
            }
        }

        if (generation !== mediaGeneration) {
            localStream?.getTracks().forEach(track => track.stop());
            return false;
        }
        watchCamera(localStream.getVideoTracks()[0]);
        videoEl.srcObject = localStream;
        videoEl.muted = true;
        // Not awaited: Safari holds play() until the video is on screen, which left "Join now" stuck with the camera off.
        videoEl.play().catch((err) => console.error('Autoplay failed:', err));
        return true;
    } catch (err) {
        if (generation !== mediaGeneration) return false;
        console.warn('Using dummy stream to keep WebRTC alive.', err);
        localStream = createDummyStream();
        isDummyMedia = true;
        videoEl.srcObject = localStream;
        videoEl.muted = true;
        videoEl.play().catch((e) => console.error('Autoplay failed:', e));
        return true;
    }
};

// A camera can stop mid-call without a word (sleep, another app, USB), so a fresh one is swapped in. Short mutes are left alone.
let onCameraLost: (() => void) | undefined;
export const whenCameraLost = (run: () => void) => { onCameraLost = run; };
const MUTED_TOO_LONG_MS = 4000;
const watchCamera = (track?: MediaStreamTrack) => {
    if (!track) return;
    let mutedTimer: ReturnType<typeof setTimeout> | undefined;
    track.addEventListener('ended', () => { recoverCamera(); }, { once: true });
    track.addEventListener('mute', () => { clearTimeout(mutedTimer); mutedTimer = setTimeout(recoverCamera, MUTED_TOO_LONG_MS); });
    track.addEventListener('unmute', () => clearTimeout(mutedTimer));
};
let recovering: Promise<void> | null = null;
export const recoverCamera = () => recovering ??= (async () => {
    const old = localStream?.getVideoTracks()[0];
    if (!localStream || isDummyMedia || !old || (old.readyState !== 'ended' && !old.muted)) return;
    const stream = localStream, generation = mediaGeneration;
    try {
        const [track] = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks();
        if (generation !== mediaGeneration) { track.stop(); return; }
        track.enabled = old.enabled;
        stream.removeTrack(old);
        stream.addTrack(track);
        old.stop(); // a muted one still holds the camera
        watchCamera(track);
        await Promise.all(Object.values(peers).map(pc => pc.getSenders().find(sender => sender.track === old)?.replaceTrack(track)));
        document.querySelectorAll('video').forEach(video => {
            if (video.srcObject === stream) { video.srcObject = stream; video.play().catch(err => console.warn('Video did not restart after the camera came back', err)); }
        });
    } catch (err) {
        console.warn('Camera could not be restarted', err);
        if (old.enabled) { old.enabled = false; onCameraLost?.(); }
    }
})().finally(() => { recovering = null; });
// The camera may still be busy when it ends (another app, the lid just opened); try again on return.
document.addEventListener('visibilitychange', () => { if (!document.hidden) recoverCamera(); });

// Returns the new enabled state, or null when there's no mic at all, so callers can tell that from muting yourself.
export const toggleAudio = () => {
    const audioTrack = localStream?.getAudioTracks()[0];
    if (!audioTrack) return null;
    audioTrack.enabled = !audioTrack.enabled;
    return audioTrack.enabled;
};

export const hasAudioTrack = () => !!localStream?.getAudioTracks()[0];
// A real camera (not the stand-in stream used when there's none or it was refused).
export const hasCamera = () => !isDummyMedia && !!localStream?.getVideoTracks()[0];
// Set rather than flip: the camera preview hands its choice to the room.
export const setCameraOn = (on: boolean) => { const track = localStream?.getVideoTracks()[0]; if (track && !isDummyMedia) track.enabled = on; };
export const setMicOn = (on: boolean) => { const track = localStream?.getAudioTracks()[0]; if (track) track.enabled = on; };
export const isMicOn = () => !!localStream?.getAudioTracks()[0]?.enabled;
// Shows the stream already started (by the preview) in another video element.
export const showLocalStream = async (videoEl: HTMLVideoElement) => {
    if (!localStream) return false;
    videoEl.srcObject = localStream;
    videoEl.muted = true;
    videoEl.play().catch(err => console.error('Autoplay failed:', err)); // not awaited, as in initMedia: Safari holds it while the tile is hidden
    return true;
};

export const toggleVideo = () => {
    const videoTrack = localStream?.getVideoTracks()[0];
    if (!videoTrack || isDummyMedia) return false;
    videoTrack.enabled = !videoTrack.enabled;
    return videoTrack.enabled;
};

export const isVideoActive = () => {
    if (isDummyMedia) return false;
    const videoTrack = localStream?.getVideoTracks()[0];
    return !!(videoTrack && videoTrack.enabled && videoTrack.readyState === 'live');
};



export const getOrCreatePeerConnection = async (userId: string, onRemoteStream: RemoteStream) => {
    if (peers[userId] && peers[userId].signalingState !== 'closed') return peers[userId];
    if (pendingPeers[userId]) return pendingPeers[userId];

    pendingPeers[userId] = (async () => {
        const generation = mediaGeneration;
        await fetchTurnCredentials();
        if (generation !== mediaGeneration) throw new Error('Room media has been closed');
        // Fails closed: with an address to hide and no relay, the call doesn't connect, and the person is told how to choose.
        const relayOnly = hideIp;
        if (hideIp && !hasRelay && !warnedNoRelay) { warnedNoRelay = true; onRelayUnavailable?.(); }
        if (hasRelay) warnedNoRelay = false;
        const pc = new RTCPeerConnection({ ...iceConfig, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
        peers[userId] = pc;
        myConn[userId] = crypto.randomUUID();
        startedAt[userId] = lastHeardFrom[userId] = Date.now();
        delete lastBytes[userId]; delete lastSampled[userId];
        candidateQueues[userId] = candidateQueues[userId] || [];
        makingOffer[userId] = false;

        if (localStream) {
            localStream.getTracks().forEach((track) => {
                pc.addTrack(track, localStream!);
            });
        }

        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            // Belt and braces: in relay mode nothing but relay candidates ever leaves this browser.
            if (relayOnly && !/ typ relay/.test(event.candidate.candidate)) return;
            queueCandidate(userId, serializeCandidate(event.candidate));
        };

        pc.ontrack = (event) => {
            let stream = remoteStreams[userId];
            if (!stream) {
                stream = new MediaStream();
                remoteStreams[userId] = stream;
            }
            stream.addTrack(event.track);

            if (event.track) {
                event.track.onunmute = () => onRemoteStream(userId, stream);
            }
            onRemoteStream(userId, stream);
        };

        pc.onconnectionstatechange = () => {
            console.log(`[WebRTC] ${userId}: ${pc.connectionState}`);
            // Don't wait for it to come back by itself: a restart is cheap, and a call that stays silent is replaced anyway.
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') restartCall(userId);
        };

        return pc;
    })();

    try {
        return await pendingPeers[userId];
    } finally {
        delete pendingPeers[userId];
    }
};

const flushCandidates = async (userId: string, pc: RTCPeerConnection) => {
    const queued = candidateQueues[userId] || [];
    candidateQueues[userId] = [];
    for (const candidate of queued) {
        try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
            console.warn('Failed to apply queued ICE candidate', err);
        }
    }
};

const isPolite = (remoteId: string) => {
    const mine = getMyUserId() || '';
    return mine > remoteId;
};

export const handleSignal = async (data: SignalMessage, onRemoteStream: RemoteStream) => {
    const { from, signal } = data || {};
    if (!from || !signal) return;

    try {
        if (signal.conn && theirConn[from] && signal.conn !== theirConn[from]) {
            // Their side has a new connection: an offer starts it here; anything else is from a call we never joined, so ring theirs.
            removePeer(from);
            if (signal.type === 'answer') { callUser(from, onRemoteStream); return; }
            if (signal.type !== 'offer') return;
        }
        const pc = await getOrCreatePeerConnection(from, onRemoteStream);
        if (signal.conn) theirConn[from] = signal.conn;
        if (!candidateQueues[from]) candidateQueues[from] = [];
        if (signal.type === 'offer') {
            const offerCollision = makingOffer[from] || pc.signalingState !== 'stable';
            if (offerCollision) {
                if (!isPolite(from)) return;
                try {
                    await pc.setLocalDescription({ type: 'rollback' });
                } catch (e) {
                    console.warn('Rollback skipped', e);
                }
            }

            await pc.setRemoteDescription(new RTCSessionDescription(signal.offer));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendTagged(from, { type: 'answer', answer: { type: answer.type, sdp: answer.sdp } });
            await flushCandidates(from, pc);
        } else if (signal.type === 'answer') {
            if (pc.signalingState !== 'have-local-offer') return;
            await pc.setRemoteDescription(new RTCSessionDescription(signal.answer));
            await flushCandidates(from, pc);
        } else if (signal.type === 'candidate' || signal.type === 'candidates') {
            // One candidate (older pages) or a batch of them.
            const incoming = signal.type === 'candidate' ? [signal.candidate] : Array.isArray(signal.candidates) ? signal.candidates.slice(0, 50) : [];
            for (const candidate of incoming) {
                if (!candidate) continue;
                candidateCounts[from] = (candidateCounts[from] || 0) + 1;
                if (candidateCounts[from] > MAX_CANDIDATES_PER_PEER) return;
                if (pc.remoteDescription) await pc.addIceCandidate(new RTCIceCandidate(candidate));
                else candidateQueues[from].push(candidate);
            }
        }
    } catch (err) {
        console.error('Signal handling error:', err);
    }
};

export const callUser = async (userId: string, onRemoteStream: RemoteStream) => {
    try {
        if (peers[userId] && peerNeedsCall(userId)) removePeer(userId); // a dead or stuck call is replaced, not renegotiated
        const pc = await getOrCreatePeerConnection(userId, onRemoteStream);
        if (pc.signalingState !== 'stable') return;
        if (pc.connectionState === 'connected' || pc.connectionState === 'connecting') return;
        await sendOffer(userId, pc);
    } catch (err) {
        console.error('Failed to initiate call:', err);
    }
};
async function sendOffer(userId: string, pc: RTCPeerConnection) {
    try {
        makingOffer[userId] = true;
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendTagged(userId, { type: 'offer', offer: { type: offer.type, sdp: offer.sdp } });
    } catch (err) {
        console.error('Failed to send an offer:', err);
    } finally {
        makingOffer[userId] = false;
    }
}

export const removePeer = (userId: string) => {
    if (peers[userId]) {
        peers[userId].onicecandidate = null;
        peers[userId].ontrack = null;
        peers[userId].close();
        delete peers[userId];
    }
    delete makingOffer[userId];
    delete candidateQueues[userId];
    delete candidateCounts[userId];
    delete pendingPeers[userId];
    delete remoteStreams[userId];
    delete lastBytes[userId]; delete lastHeardFrom[userId]; delete lastSampled[userId];
    delete myConn[userId];
    delete theirConn[userId];
    delete startedAt[userId];
};
