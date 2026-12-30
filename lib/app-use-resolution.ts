import { Prisma } from '@prisma/client';

// A receipt may turn out to be shared only after a sweep has already used it.
// The new observation puts receipt-only decisions back on hold for every reader.
// Retain the historical decision and any separately confirmed reply or report.
export const currentAppResolutions = Prisma.sql`(
  SELECT r.event_id, r.action FROM app_use_resolutions r
  WHERE r.evidence IN ('reply', 'report') OR (r.evidence = 'receipt' AND EXISTS (
    SELECT 1 FROM app_use_outcomes o
    WHERE o.event_id = r.event_id AND o.provider_call_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM app_use_outcomes other
        WHERE other.provider = o.provider AND other.provider_call_id = o.provider_call_id
          AND other.event_id <> o.event_id
      )
  ))
)`;
