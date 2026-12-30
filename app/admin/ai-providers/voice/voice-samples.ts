'use client';

import { useEffect, useRef, useState } from 'react';

/** Plays one voice's free sample, one at a time. A sample that needs the key is fetched through Orbit. */
export function useSamples() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const link = useRef<string | null>(null);
  // Goes up with every start and stop: a sample that is still being fetched when it changes is dropped, never played
  const turn = useRef(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  function stop() {
    turn.current += 1;
    audio.current?.pause();
    audio.current = null;
    if (link.current) URL.revokeObjectURL(link.current);
    link.current = null;
    setPlaying(null);
  }
  useEffect(() => stop, []);
  async function play(voice: { voiceId: string; name: string; previewUrl: string | null }) {
    if (playing === voice.voiceId) return stop();
    stop();
    if (!voice.previewUrl) return;
    const mine = turn.current;
    setFailed(null);
    setPlaying(voice.voiceId);
    let fetched: string | null = null;
    try {
      let src = voice.previewUrl;
      if (src.startsWith('/')) {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch(src);
        if (!response.ok) throw new Error('sample');
        const blob = await response.blob();
        if (mine !== turn.current) return;
        fetched = URL.createObjectURL(blob);
        src = fetched;
      }
      const element = new Audio(src);
      element.onended = stop;
      audio.current = element;
      link.current = fetched;
      await element.play();
    } catch {
      // Stopped, or another sample started, while this one was loading: nothing to say
      if (mine !== turn.current) {
        if (fetched && link.current !== fetched) URL.revokeObjectURL(fetched);
        return;
      }
      stop();
      setFailed(`Couldn’t play ${voice.name}’s sample.`);
    }
  }
  return { playing, failed, play, stop };
}
