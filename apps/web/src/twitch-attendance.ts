export type TwitchAttendanceRun = { join: number; first: number; last: number; streamId: string };
export type TwitchRecording = { streamId: string; videoId: string; start: number; end: number; expires: number };
export type TwitchRecordingLookup = {
  status: 'none' | 'ready' | 'pending' | 'unavailable';
  recordings: TwitchRecording[];
};
export type AttendancePoint = { at: number; streamId?: string };

/** Keep visits separate inside a rounded report interval, without redistributing its minutes. */
export function attendanceIntervals(
  from: number,
  to: number,
  runs: TwitchAttendanceRun[],
): [AttendancePoint, AttendancePoint][] {
  const visits = runs.filter((run) => run.first < to && run.last >= from);
  return visits.length
    ? visits.map((run) => [
        run.first >= from ? { at: run.join, streamId: run.streamId } : { at: from },
        run.last < to ? { at: run.last, streamId: run.streamId } : { at: to },
      ])
    : [[{ at: from }, { at: to }]];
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
