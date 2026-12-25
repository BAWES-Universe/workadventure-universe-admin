'use client';

import { useEffect, useState } from 'react';
import { CONTACT_LIMITS_START, CONTACT_RANGES, type ContactLimits } from '@/lib/contact-limit-values';
import { useToast } from '@/components/ui/toast';
import { LimitGroup, sendLimits, type Limit } from './limits';
import { LoadError } from './ds';

/** The limits on writing to people you don't know, as rows. No size of a universe is suggested: that one is the owner's to set. */
export function contactLimits(values: ContactLimits): Limit[] {
  const rows: Limit[] = [
    {
      id: 'bigUniverse',
      label: 'A universe is too big for direct messages above',
      hint: 'Its members then ask first, like people who don’t know each other. Friends, and chats they already have, carry on.',
      unit: 'members',
      value: values.bigUniverse ?? -1,
      recommended: -1,
      unset: values.bigUniverse === null,
      clearable: { label: 'No size', meaning: 'Members of every universe write to each other directly.' },
      options: [],
    },
    {
      id: 'requestsWaiting',
      label: 'First messages one person can have waiting',
      hint: 'To people they don’t know. The ones sent in the last day count too, answered or not.',
      unit: 'messages',
      value: values.requestsWaiting,
      recommended: CONTACT_LIMITS_START.requestsWaiting,
      options: [
        { value: 10, label: '10 messages', meaning: 'Strict: a few new people a day.' },
        { value: 50, label: '50 messages', meaning: 'Room for someone who meets many people.' },
      ],
    },
    {
      id: 'asksPerPerson',
      label: 'Times someone can send the same person a first message',
      hint: 'Taking it back and sending it again counts.',
      unit: 'times',
      value: values.asksPerPerson,
      recommended: CONTACT_LIMITS_START.asksPerPerson,
      options: [
        { value: 1, label: '1 time', meaning: 'No second try.' },
        { value: 3, label: '3 times', meaning: 'Room to write it better.' },
      ],
    },
    {
      id: 'requestCharacters',
      label: 'Longest first message',
      hint: 'Words only: a first message can’t carry links or files.',
      unit: 'characters',
      value: values.requestCharacters,
      recommended: CONTACT_LIMITS_START.requestCharacters,
      options: [
        { value: 150, label: '150 characters', meaning: 'One or two sentences.' },
        { value: 300, label: '300 characters', meaning: 'A short paragraph.' },
      ],
    },
  ];
  return rows.map((row) => ({ ...row, range: CONTACT_RANGES[row.id as keyof ContactLimits] }));
}

/** On Universe AI's Limits, for a super admin: who may write to whom without asking, in big universes, and how much a stranger may ask. */
export function ContactLimitsGroup() {
  const { addToast } = useToast();
  const [limits, setLimits] = useState<ContactLimits | null>(null);
  const [failed, setFailed] = useState(false);

  async function load() {
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/contact-limits');
      if (!response.ok) throw new Error(`Contact limits answered ${response.status}`);
      setLimits(((await response.json()) as { limits: ContactLimits }).limits);
    } catch {
      setFailed(true);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function save(id: string, value: number): Promise<boolean> {
    const result = await sendLimits('/api/admin/contact-limits', { [id]: value < 0 ? null : value });
    if (!result.ok) {
      addToast({ description: result.error, variant: 'error' });
      return false;
    }
    setLimits((result.data as { limits: ContactLimits }).limits);
    addToast({ description: 'Saved', variant: 'success', duration: 2000 });
    return true;
  }

  if (failed) return <LoadError label="the limits on first messages" retry={load} />;
  if (!limits) return null;
  return <LimitGroup title="People who don’t know each other" limits={contactLimits(limits)} onChange={save} />;
}
