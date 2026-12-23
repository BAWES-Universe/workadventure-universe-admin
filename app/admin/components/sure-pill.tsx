import styles from './ds/ds.module.css';
import type { Sure } from '@/lib/meter-costs';

/** How sure a figure is: the same quiet pill as Public and Private. */
export function SurePill({ how }: { how: Sure }) {
  return <span className={styles.pill}>{how}</span>;
}
