import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

// GET /api/templates/gallery
// Public, like the rest of the template list: every map a new room can start from, for "Pick a map".
export async function GET() {
  try {
    const maps = await prisma.roomTemplateMap.findMany({
      where: { isActive: true, template: { isActive: true, visibility: 'public', category: { isActive: true } } },
      select: {
        id: true,
        name: true,
        tagline: true,
        description: true,
        mapUrl: true,
        previewImageUrl: true,
        sizeLabel: true,
        template: { select: { name: true, shortDescription: true, category: { select: { slug: true, name: true } } } },
      },
      orderBy: [{ template: { category: { order: 'asc' } } }, { order: 'asc' }, { slug: 'asc' }],
    });

    return NextResponse.json({
      maps: maps.map(({ template, ...map }) => ({
        ...map,
        // A map added without its own words shows its template's.
        tagline: map.tagline || template.name,
        description: map.description || template.shortDescription,
        category: template.category,
      })),
    });
  } catch (error) {
    console.error('Error fetching the map gallery:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
