import type { Level } from './brick-reports-types';
import styles from './brick-reports.module.css';

/** Three bars, as many filled as the level. The word beside it says the same, so the drawing is not read out. */
export function LevelBars({ level }: { level: Level }) {
  const filled = level === 'high' ? 3 : level === 'medium' ? 2 : 1;
  return (
    <span className={styles.bars} data-level={level} aria-hidden>
      {[1, 2, 3].map((n) => <i key={n} data-on={n <= filled} />)}
    </span>
  );
}
