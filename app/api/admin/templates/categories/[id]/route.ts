import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { z } from 'zod';
import { reportFailure } from '@/lib/report-failure';

const updateCategorySchema = z.object({
  slug: z.string().min(1).max(100).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  order: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

// GET /api/admin/templates/categories/[id]
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    const { id } = await params;
    const category = await prisma.roomTemplateCategory.findUnique({
      where: { id },
      include: {
        _count: {
          select: { templates: true },
        },
      },
    });

    if (!category) {
      return NextResponse.json(
        { error: 'Category not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({ category });
  } catch (error) {
    console.error('Error fetching category:', error);
    reportFailure('api/admin/templates/categories/[id]', 'Error fetching category', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// PUT /api/admin/templates/categories/[id]
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    const { id } = await params;
    const body = await request.json();
    const data = updateCategorySchema.parse(body);

    // Check if category exists
    const existing = await prisma.roomTemplateCategory.findUnique({
      where: { id },
    });

    if (!existing) {
      return NextResponse.json(
        { error: 'Category not found' },
        { status: 404 }
      );
    }

    // If slug is being changed, check for conflicts
    if (data.slug && data.slug !== existing.slug) {
      const slugExists = await prisma.roomTemplateCategory.findUnique({
        where: { slug: data.slug },
      });
      if (slugExists) {
        return NextResponse.json(
          { error: 'Category with this slug already exists' },
          { status: 409 }
        );
      }
    }

    const category = await prisma.roomTemplateCategory.update({
      where: { id },
      data: {
        ...(data.slug && { slug: data.slug }),
        ...(data.name && { name: data.name }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.icon !== undefined && { icon: data.icon }),
        ...(data.order !== undefined && { order: data.order }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
      },
    });

    return NextResponse.json({ category });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    console.error('Error updating category:', error);
    reportFailure('api/admin/templates/categories/[id]', 'Error updating category', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE /api/admin/templates/categories/[id]
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    const { id } = await params;

    // Get category with all templates, maps, and rooms
    const category = await prisma.roomTemplateCategory.findUnique({
      where: { id },
      include: {
        templates: {
          include: {
            maps: {
              include: {
                rooms: {
                  select: {
                    id: true,
                    mapUrl: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!category) {
      return NextResponse.json(
        { error: 'Category not found' },
        { status: 404 }
      );
    }

    // Preserve all rooms by copying mapUrl from each map before deletion
    let totalRoomsPreserved = 0;
    let totalMapsDeleted = 0;
    
    for (const template of category.templates) {
      for (const map of template.maps) {
        totalMapsDeleted++;
        if (map.rooms.length > 0) {
          await prisma.room.updateMany({
            where: {
              templateMapId: map.id,
            },
            data: {
              mapUrl: map.mapUrl, // Copy the template map's URL to preserve the room
            },
          });
          totalRoomsPreserved += map.rooms.length;
        }
      }
    }

    if (totalRoomsPreserved > 0) {
      console.log(`Preserved ${totalRoomsPreserved} room(s) across ${totalMapsDeleted} map(s) in ${category.templates.length} template(s) before category deletion`);
    }

    // Delete the category (cascades to templates and maps)
    await prisma.roomTemplateCategory.delete({
      where: { id },
    });

    return NextResponse.json({ 
      success: true,
      roomsPreserved: totalRoomsPreserved,
      templatesDeleted: category.templates.length,
      mapsDeleted: totalMapsDeleted,
    });
  } catch (error) {
    console.error('Error deleting category:', error);
    reportFailure('api/admin/templates/categories/[id]', 'Error deleting category', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

