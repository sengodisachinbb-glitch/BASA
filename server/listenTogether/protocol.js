export const ControlActions = new Set([
  'play',
  'pause',
  'seek',
  'setTrack',
  'setQueue',
  'queueAdd',
  'queueRemove',
  'queueClear',
  'queueMove',
  'next',
  'previous',
  'setAutoplay',
]);

export function validateJoinRequest(body) {
  const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  const displayName = typeof body?.displayName === 'string' ? body.displayName.trim() : '';
  let avatarUrl = typeof body?.avatarUrl === 'string' ? body.avatarUrl.trim() : null;
  if (!avatarUrl) avatarUrl = null;

  if (!userId || userId.length > 128) return { error: 'validation_error', message: 'Invalid userId' };
  if (!deviceId || deviceId.length > 128) return { error: 'validation_error', message: 'Invalid deviceId' };
  if (!displayName || displayName.length > 80) return { error: 'validation_error', message: 'Invalid displayName' };
  if (avatarUrl && (!/^https?:\/\//i.test(avatarUrl) || avatarUrl.length > 1000)) {
    return { error: 'validation_error', message: 'Invalid avatarUrl' };
  }

  let maxMembers = null;
  if (body?.maxMembers !== undefined && body?.maxMembers !== null) {
    const m = Number(body.maxMembers);
    if (!Number.isInteger(m) || m < 2 || m > 10) {
      return { error: 'validation_error', message: 'maxMembers must be between 2 and 10' };
    }
    maxMembers = m;
  }

  const autoplayEnabled = typeof body?.autoplayEnabled === 'boolean' ? body.autoplayEnabled : null;
  return {
    value: { userId, deviceId, displayName, avatarUrl, maxMembers, autoplayEnabled },
  };
}

export function trackFromWire(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const videoId = typeof raw.videoId === 'string' ? raw.videoId.trim() : '';
  if (!videoId || videoId.length > 128) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
  const artist = typeof raw.artist === 'string' ? raw.artist.trim().slice(0, 300) : '';
  let thumbnailUrl = typeof raw.thumbnailUrl === 'string' ? raw.thumbnailUrl.trim() : null;
  if (!thumbnailUrl || thumbnailUrl.length > 1000) thumbnailUrl = null;
  let durationMs = null;
  if (typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0) {
    durationMs = Math.round(raw.durationMs);
  }
  return {
    videoId,
    title,
    artist,
    thumbnailUrl,
    durationMs,
    fromAutoplay: !!raw.fromAutoplay,
  };
}
