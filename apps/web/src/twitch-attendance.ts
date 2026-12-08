export type TwitchAttendanceRun = { join: number; first: number; last: number; streamId: string };
export type TwitchRecording = { streamId: string; videoId: string; start: number; end: number; expires: number };
export type TwitchRecordingLookup = {
  status: 'none' | 'ready' | 'pending' | 'unavailable';
  recordings: TwitchRecording[];
};
export type AttendancePoint = { at: number; streamId?: string };

export function attendanceInterval(
  from: number,
  to: number,
  runs: TwitchAttendanceRun[],
): [AttendancePoint, AttendancePoint] {
  const within = (at: number) => at >= from && at < to;
  const first = runs.find((run) => within(run.first));
  const last = runs.findLast((run) => within(run.last));
  return [
    first ? { at: first.join, streamId: first.streamId } : { at: from },
    last ? { at: last.last, streamId: last.streamId } : { at: to },
  ];
}

export function elapsedTime(at: number, start: number) {
  const seconds = Math.max(0, Math.floor((at - start) / 1000));
  const hh = Math.floor(seconds / 3600);
  const mm = Math.floor((seconds % 3600) / 60);
  const ss = String(seconds % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

export function recordingLink(point: AttendancePoint, recordings: TwitchRecording[], now: number) {
  const part = recordings.find((item) => item.streamId === point.streamId);
  if (!part || now >= part.expires || point.at < part.start || point.at >= part.end) return undefined;
  const sec = Math.floor((point.at - part.start) / 1000);
  const time = `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m${sec % 60}s`;
  return { href: `https://www.twitch.tv/videos/${part.videoId}?t=${time}`, expires: part.expires };
}
