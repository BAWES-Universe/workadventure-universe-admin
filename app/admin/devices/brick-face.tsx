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

/** A Brick's name and line. One that is switched off says so: the device can't reach it until it is on again. */
export function BrickText({ brick }: { brick: { name: string; description: string | null; enabled: boolean } }) {
  return (
    <span className={styles.brickText}>
      <span className={styles.brickName}>
        <strong>{brick.name}</strong>
        {!brick.enabled && <span className={styles.off}>Off</span>}
      </span>
      {brick.description && <span className={styles.brickLine}>{brick.description}</span>}
    </span>
  );
}
