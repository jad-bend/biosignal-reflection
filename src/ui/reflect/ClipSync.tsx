import { useEffect, useRef, useState } from 'react';
import type { Episode } from '../../core/types';

/**
 * Keeps the moment's clip and the curve chart on one timeline. The clip is cut from the moment's start to its
 * end in the film (pilot/process.py film_clip), so clip time / clip length is the position across the chart:
 * a playhead on the chart follows the video, and clicking the chart plays the video from there.
 */
export function useClipSync(ep: Pick<Episode, 'filmPosition'>) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const pending = useRef<number | null>(null);
  const span = ep.filmPosition ? ep.filmPosition.end_s - ep.filmPosition.start_s : 0;
  const length = () => {
    const d = video.current?.duration;
    return d && Number.isFinite(d) ? d : span;
  };
  const frac = () => {
    const v = video.current;
    const len = length();
    return v && len ? Math.min(1, Math.max(0, v.currentTime / len)) : null;
  };
  /** f = 0..1 across the moment. Opens the clip first if it is hidden. */
  const seek = (f: number) => {
    setAt(f);
    const v = video.current;
    if (v && v.readyState >= 1) {
      v.currentTime = f * length();
      void v.play().catch(() => {});
    } else {
      pending.current = f;
      setOpen(true);
    }
  };
  return { video, at, setAt, open, setOpen, pending, frac, length, seek };
}

export type ClipSync = ReturnType<typeof useClipSync>;

export function SyncedClip({ src, sync, onPlay, autoPlay }: { src: string; sync: ClipSync; onPlay?: () => void; autoPlay?: boolean }) {
  const raf = useRef(0);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  // timeupdate fires only a few times a second, so follow playback frame by frame while it plays
  const tick = () => {
    sync.setAt(sync.frac());
    const v = sync.video.current;
    if (v && !v.paused && !v.ended) raf.current = requestAnimationFrame(tick);
  };
  return (
    <video
      ref={sync.video}
      src={src}
      controls
      autoPlay={autoPlay}
      preload="metadata"
      playsInline
      onLoadedMetadata={() => {
        const v = sync.video.current;
        const f = sync.pending.current;
        if (v && f != null) {
          sync.pending.current = null;
          v.currentTime = f * sync.length();
          void v.play().catch(() => {});
        }
      }}
      onPlay={() => {
        onPlay?.();
        cancelAnimationFrame(raf.current);
        raf.current = requestAnimationFrame(tick);
      }}
      onSeeked={() => sync.setAt(sync.frac())}
      onTimeUpdate={() => {
        if (sync.video.current?.paused) sync.setAt(sync.frac());
      }}
    />
  );
}
