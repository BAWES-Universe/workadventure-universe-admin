'use client';

import { AlertCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useErrorInView } from '@/app/admin/hooks/use-error-in-view';

/** Why the address was not changed, under its field: the box at the top of the page is off screen on a phone. */
export function AddressRefusal({ message }: { message: string | null }) {
  const ref = useErrorInView(message);
  if (!message) return null;
  return (
    <div ref={ref}>
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertDescription>{message}</AlertDescription>
      </Alert>
    </div>
  );
}
