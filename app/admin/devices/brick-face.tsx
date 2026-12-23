'use client';

import { Bot } from 'lucide-react';
import { brickSpriteUrl, isBrickSpriteId } from '@/lib/brick-sprites';
import { PLAY_URL } from '@/lib/play-origin';
import styles from './devices.module.css';

/** A Brick as it stands on the map (the first frame of its sheet, which the game serves); any other look, the Brick icon. */
export function BrickFace({ look }: { look: string | null }) {
  if (look && isBrickSpriteId(look)) {
    return <span className={styles.face} style={{ backgroundImage: `url(${JSON.stringify(brickSpriteUrl(look, PLAY_URL))})` }} aria-hidden="true" />;
  }
  return (
    <span className={styles.faceBox} aria-hidden="true">
      <Bot size={24} />
    </span>
  );
}
