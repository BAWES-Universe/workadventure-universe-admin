import { useAdminLanguage } from '../use-admin-language';
import styles from './ds/ds.module.css';
import type { Sure } from '@/lib/meter-costs';

/** How sure a figure is: the same quiet pill as Public and Private. */
export function SurePill({ how }: { how: Sure }) {
  const { ar } = useAdminLanguage();
  const labels: Record<Sure, string> = { Measured: 'مقاس', Estimated: 'تقديري', 'Paid by someone else': 'دفعه شخص آخر', Unknown: 'غير معروف' };
  return <span className={styles.pill}>{ar ? labels[how] : how}</span>;
}
