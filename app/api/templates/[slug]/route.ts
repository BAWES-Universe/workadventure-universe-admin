import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { hiddenSystemOwnerId, notSystemRoom } from '@/lib/system-user';

// GET /api/templates/[slug]
// Public endpoint - no authentication required
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    const hidden = await hiddenSystemOwnerId();
    const template = await prisma.roomTemplate.findUnique({
      where: {
        slug,
        isActive: true,
        visibility: 'public',
      },
      include: {
        category: {
          select: {
            id: true,
            slug: true,
            name: true,
            description: true,
            icon: true,
          },
        },
        maps: {
          where: {
            isActive: true,
          },
          select: {
            id: true,
            slug: true,
            name: true,
            description: true,
            mapUrl: true,
            previewImageUrl: true,
            sizeLabel: true,
            recommendedWorldTags: true,
            order: true,
            // Rooms using the map; System's not counted once they are hidden
            _count: {
              select: {
                rooms: hidden ? { where: notSystemRoom(hidden) } : true,
              },
            },
          },
          // Two maps can share an order (one a super admin kept beside a new one): the name settles it
          orderBy: [{ order: 'asc' }, { slug: 'asc' }],
        },
      },
    });

    if (!template) {
      return NextResponse.json(
        { error: 'Template not found' },
        { status: 404 }
      );
    }

    // Return template with all fields (including future fields for extensibility)
    return NextResponse.json({
      template: {
        id: template.id,
        slug: template.slug,
        name: template.name,
        shortDescription: template.shortDescription,
        philosophy: template.philosophy,
        purpose: template.purpose,
        whoItsFor: template.whoItsFor,
        typicalUseCases: template.typicalUseCases,
        isFeatured: template.isFeatured,
        category: template.category,
        maps: template.maps,
      },
    });
  } catch (error) {
    console.error('Error fetching template:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

