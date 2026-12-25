/** GET /api/templates gives each template the picture of its first listed map */
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/templates/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({ prisma: { roomTemplate: { findMany: jest.fn() }, roomTemplateCategory: { findMany: jest.fn() } } }));

it('takes the picture from the first active map, or none', async () => {
  const template = (id: string, maps: { previewImageUrl: string | null }[]) => ({ id, slug: id, name: id, category: {}, _count: { maps: maps.length }, maps });
  (prisma.roomTemplate.findMany as jest.Mock).mockResolvedValue([template('a', [{ previewImageUrl: 'https://maps.example/a.jpg' }]), template('b', [])]);
  (prisma.roomTemplateCategory.findMany as jest.Mock).mockResolvedValue([]);

  const body = await (await GET(new NextRequest('http://localhost/api/templates'))).json();

  expect(body.templates.map((t: { previewImageUrl: string | null }) => t.previewImageUrl)).toEqual(['https://maps.example/a.jpg', null]);
  expect((prisma.roomTemplate.findMany as jest.Mock).mock.calls[0][0].include.maps).toEqual({
    where: { isActive: true },
    orderBy: [{ order: 'asc' }, { slug: 'asc' }],
    take: 1,
    select: { previewImageUrl: true },
  });
});
