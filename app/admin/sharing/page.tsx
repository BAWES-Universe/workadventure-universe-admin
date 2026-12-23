'use client';

import { Users } from 'lucide-react';
import { SharingSettings } from '../components/live/sharing-settings';
import styles from './sharing.module.css';

/** Sharing: what people outside your room can see about you. The ones in it always see you. */
export default function SharingPage() {
  return (
    <div className={styles.page}>
      <header>
        <h1 className={styles.title}>Sharing</h1>
        <p className={styles.lede}>What people outside your room can see about you.</p>
      </header>
      <section className={styles.roomNote}>
        <Users size={20} aria-hidden="true" />
        <p>
          <b>People in the same room always see you</b> and can talk to you, whatever you pick here. Someone can also look in
          from outside: you see how many do, and they see you only if you share your room with them.
        </p>
      </section>
      <SharingSettings />
    </div>
  );
}
