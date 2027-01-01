'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { useState } from 'react';
import { Mail } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { dayWord, summariseRoles, type Worlds } from '@/lib/member-roles';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { EntityRow, StatLine } from '../../../components/ds';
import { RoleSummaryPills, type UniverseRole } from '../../../components/universe-people';

/** A waiting invitation to an email address. */
export interface EmailInvitation {
  id: string;
  email: string;
  invitedBy: { userId: string; name: string | null };
  sentAt: string;
  expiresAt: string;
  expired: boolean;
  deliveryFailed: boolean;
  roleIds: string[];
  worlds: Worlds;
  canCancel: boolean;
}

const shortDate = (value: string) => new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** The rows of Pending invitations that went to an address: {ar ? 'إعادة الإرسال' : 'Send again'} and {ar ? 'إلغاء الدعوة' : 'Cancel invite'}. */
export default function EmailInvitationRows({ universeId, invitations, rolesById, worldNames, onChange }: {
  universeId: string;
  invitations: EmailInvitation[];
  rolesById: Map<string, UniverseRole>;
  worldNames: Map<string, string>;
  /** Reload the list: something was sent or taken back. */
  onChange: () => void;
}) {
  const ar = useArabic();
  const { addToast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);

  async function act(invitation: EmailInvitation, method: 'POST' | 'DELETE') {
    if (busy) return;
    setBusy(invitation.id);
    const failed = method === 'POST' ? (ar ? 'تعذّر إعادة الإرسال. حاول مرة أخرى.' : 'Couldn’t send it again. Try again.') : (ar ? 'تعذّر إلغاء الدعوة.' : 'Couldn’t cancel the invite.');
    try {
      const response = await authenticatedFetch(`/api/admin/universes/${universeId}/email-invitations/${invitation.id}`, { method });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === 'string' ? body.error : failed);
      }
      if (method === 'POST') addToast({ description: (ar ? `أُعيد إرسال الدعوة إلى ${invitation.email}.` : `Invitation sent again to ${invitation.email}.`), variant: 'success' });
      onChange();
    } catch (cause) {
      addToast({ description: cause instanceof Error ? cause.message : failed, variant: 'error' });
    } finally {
      setBusy(null);
    }
  }

  return invitations.map((invitation) => {
    const held = invitation.roleIds
      .filter((roleId) => rolesById.has(roleId))
      .sort((a, b) => (rolesById.get(b)?.position ?? 0) - (rolesById.get(a)?.position ?? 0))
      .map((roleId) => ({ roleId, ...invitation.worlds }));
    return (
      <EntityRow
        key={invitation.id}
        kind="people"
        testId="email-invitation"
        leading={
          <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-foreground/[.08]">
            <Mail className="h-5 w-5" />
          </span>
        }
        title={invitation.email}
        context={
          <>
            <StatLine items={[ar ? `دعوة من ${invitation.invitedBy.name || 'شخص ما'}` : `Invited by ${invitation.invitedBy.name || 'someone'}`, ar ? new Date(invitation.sentAt).toLocaleDateString('ar-SA-u-ca-gregory') : dayWord(new Date(invitation.sentAt))]} />
            <StatLine items={[(ar ? 'عبر البريد الإلكتروني' : 'By email'), ar ? `${invitation.expired ? 'انتهت في' : 'تنتهي في'} ${new Date(invitation.expiresAt).toLocaleDateString('ar-SA-u-ca-gregory')}` : invitation.expired ? `expired ${shortDate(invitation.expiresAt)}` : `expires ${shortDate(invitation.expiresAt)}`]} />
            {invitation.deliveryFailed && (
              <span className="text-sm text-destructive">{ar ? 'تعذّر تسليم الرسالة. تحقّق من العنوان أو أعد إرسالها.' : 'The email couldn’t be delivered. Check the address or send it again.'}</span>
            )}
          </>
        }
        meta={<RoleSummaryPills summary={summariseRoles({ isOwner: false, worlds: invitation.worlds, roles: held }, rolesById, worldNames)} />}
        trailing={
          invitation.canCancel ? (
            <span className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" className="h-11 px-4" disabled={busy !== null} onClick={() => void act(invitation, 'POST')}>
                {ar ? 'إعادة الإرسال' : 'Send again'}
              </Button>
              <Button variant="outline" className="h-11 px-4" disabled={busy !== null} onClick={() => void act(invitation, 'DELETE')}>
                {ar ? 'إلغاء الدعوة' : 'Cancel invite'}
              </Button>
            </span>
          ) : undefined
        }
      />
    );
  });
}
