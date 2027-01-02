import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { z } from 'zod';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { viewerWorldId } from '@/lib/viewer-world';
import { penName } from '@/lib/discover-credit';
import { GalleryError } from '@/lib/discover-gallery';
import { claimAddress, ensureMakerPage, handle } from '@/lib/discover-makers';
import { PROFILE_FIELDS, sameField } from '@/lib/profile-fields';

const visitCardSchema = z.object({
  // Your name, as everyone sees it in the game (the game reads it from here when it loads).
  name: z.string().trim().min(1).max(64).optional(),
  bio: z.string().nullable().optional(),
  links: z.array(z.object({
    label: z.string().min(1),
    // Web links only: a javascript: or data: address would run in whoever opens the profile.
    url: z.string().url().refine((value) => /^https?:\/\//i.test(value), 'Links must start with http:// or https://'),
  })).optional(),
  // The web address of your page on Discover.
  address: handle.optional(),
  // What the editor showed for each field it changes, as it was loaded.
  loaded: z.object({
    name: z.string().nullable(),
    bio: z.string().nullable(),
    links: z.array(z.unknown()),
    address: z.string().nullable(),
  }).partial().optional(),
});

type Save = z.infer<typeof visitCardSchema>;
type Held = { name: string | null; bio: string | null; links: unknown; address: string | null };

/**
 * The fields this save writes. A field left out stays as it is, and so does one sent as it already reads or as it was loaded. A change is
 * taken only over what the editor loaded: otherwise the profile has moved on since, and the whole save is refused.
 */
function fieldsToWrite(sent: Save, held: Held) {
  const write: Omit<Save, 'loaded'> = {};
  for (const field of PROFILE_FIELDS) {
    const value = sent[field];
    if (value === undefined || sameField(field, value, held[field])) continue;
    const loaded = sent.loaded?.[field];
    if (loaded !== undefined && sameField(field, value, loaded)) continue;
    // Under an empty name there is nothing to write over
    const empty = field === 'name' && !held.name?.trim();
    if (!empty && (loaded === undefined || !sameField(field, loaded, held[field]))) throw new GalleryError('profile_changed');
    Object.assign(write, { [field]: value });
  }
  return write;
}

// GET /api/admin/profile - Get current user's visit card
export async function GET(request: NextRequest) {
  try {
    const user = await requireSession(request);
    
    // Get or create visit card
    let visitCard = await prisma.visitCard.findUnique({
      where: { userId: user.id },
    });
    
    // If no visit card exists, create one with empty values
    if (!visitCard) {
      visitCard = await prisma.visitCard.create({
        data: {
          userId: user.id,
          bio: null,
          links: [],
        },
      });
    }
    
    // Your page on Discover, made now if the timer has not made it yet. Its address is extra: a failure never costs you your profile.
    const page = await ensureMakerPage(user.id)
      .catch((error) => console.error('Error giving an account its page:', error instanceof Error ? error.message : 'unknown'))
      .then(() => prisma.discoverMaker.findUnique({ where: { userId: user.id }, select: { handle: true, name: true, enabled: true } }))
      .catch(() => null);

    // Your Woka is decoration: a failure to read it never costs you your profile.
    const woka = await wokaLayersFor(user.id, await viewerWorldId(request, user).catch(() => undefined)).catch(() => []);
    return NextResponse.json({
      name: user.name ?? null,
      woka,
      bio: visitCard.bio,
      links: visitCard.links as Array<{ label: string; url: string }>,
      address: page?.handle ?? null,
      // A name written on your page that others still see in place of this one, until you next save
      pageName: penName(page, user.name),
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    console.error('Error fetching visit card:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PUT or PATCH /api/admin/profile - Change the fields that are sent. The editor sends PATCH, which an Orbit from before this one does not
// take: after a rollback, a page that is still open cannot have the fields it left out emptied.
export async function PUT(request: NextRequest) {
  try {
    const user = await requireSession(request);
    
    const body = await request.json();
    const validated = visitCardSchema.parse(body);
    
    // Validate all URLs
    for (const link of validated.links || []) {
      try {
        new URL(link.url);
      } catch {
        return NextResponse.json(
          { error: `Invalid URL: ${link.url}` },
          { status: 400 }
        );
      }
    }
    
    // One transaction: an address that is taken saves nothing else either.
    const [visitCard, saved, page] = await prisma.$transaction(async (tx) => {
      // Every save of one person takes this first, as a page save does, so two of them never wait on each other's rows in a circle.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle-owner'), hashtext(${user.id}))`;
      const before = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { name: true, visitCard: { select: { bio: true, links: true } } } });
      const held = await tx.discoverMaker.findUnique({ where: { userId: user.id }, select: { handle: true } });
      const write = fieldsToWrite(validated, { name: before.name, bio: before.visitCard?.bio ?? null, links: before.visitCard?.links, address: held?.handle ?? null });
      if (write.address !== undefined) await claimAddress(tx, user.id, write.address);
      // Upsert visit card (create if doesn't exist, update if it does), and your name with it when it changed.
      const card = await tx.visitCard.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          bio: write.bio || null,
          links: write.links || [],
        },
        update: {
          bio: write.bio,
          links: write.links,
        },
      });
      // No name to write: keep the one read rather than run an update with nothing in it.
      const account = write.name !== undefined
        ? await tx.user.update({ where: { id: user.id }, data: { name: write.name }, select: { name: true } })
        : before;
      // From a profile save on, your page and your credits use this name: a pen name written on the page before goes.
      await tx.discoverMaker.updateMany({ where: { userId: user.id, enabled: true }, data: { enabled: false } });
      return [card, account, await tx.discoverMaker.findUnique({ where: { userId: user.id }, select: { handle: true } })] as const;
    });
    
    return NextResponse.json({
      name: saved.name,
      bio: visitCard.bio,
      links: visitCard.links as Array<{ label: string; url: string }>,
      address: page?.handle ?? null,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid request data', details: error.issues },
        { status: 400 }
      );
    }
    
    // The sentence is for an editor from before the code, which shows it as it is
    if (error instanceof GalleryError && error.code === 'profile_changed') {
      return NextResponse.json(
        { error: 'Your profile changed since this page was opened, so nothing was saved. Reload the page, then make your change again.', code: 'profile_changed' },
        { status: 409 }
      );
    }

    if (error instanceof GalleryError && error.code === 'handle_taken') {
      return NextResponse.json(
        { error: 'handle_taken', field: 'address' },
        { status: 409 }
      );
    }
    
    console.error('Error updating visit card:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export const PATCH = PUT;
