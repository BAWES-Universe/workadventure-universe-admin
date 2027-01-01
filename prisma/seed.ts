import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import 'dotenv/config';
import { createWamFile } from '../lib/map-storage';
import { discoveryBinding, findRoomWam, reserveRoomAddress, RoomAddressError, roomWamAddresses } from '../lib/room-wam';

// Ensure DATABASE_URL is set
if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is not set');
}

// Create PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Create Prisma adapter
const adapter = new PrismaPg(pool);

const prisma = new PrismaClient({
  adapter,
  log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
});

// Set when the default room could not be created for a reason that another run can get past.
let defaultRoomFailed = false;

/** Provision the default space only when its address is available or the room already exists. */
async function seedDefaultRoom(): Promise<boolean> {
  const defaultMapUrl = process.env.BASE_START_MAP_URL || 'https://rveiio.github.io/BAWES-virtual/office.tmj';
  
  // Check if default universe already exists
  const existingUniverse = await prisma.universe.findUnique({
    where: { slug: 'default' },
    include: {
      worlds: {
        where: { slug: 'default' },
        include: {
          rooms: {
            where: { slug: 'default' },
          },
        },
      },
    },
  });

  let universe, world, room;

  if (existingUniverse) {
    console.log('✓ Default universe already exists');
    universe = existingUniverse;
    
    // Find or create default world
    world = existingUniverse.worlds[0];
    if (!world) {
      world = await prisma.world.create({
        data: {
          universeId: universe.id,
          slug: 'default',
          name: 'Default World',
          description: 'Default world for WorkAdventure',
          isPublic: true,
        },
      });
      console.log('✓ Created default world');
    } else {
      console.log('✓ Default world already exists');
    }
    
    // Find or create default room
    // If world was fetched with rooms, use it; otherwise query separately
    if ('rooms' in world && Array.isArray(world.rooms)) {
      room = world.rooms[0];
    } else {
      // Query for rooms separately if not included in the world object
      const existingRoom = await prisma.room.findFirst({
        where: {
          worldId: world.id,
          slug: 'default',
        },
      });
      room = existingRoom || undefined;
    }
  } else {
    // Create a system user for the default universe
    // In a real system, you might want to use a specific system user UUID
    // For now, we'll create a placeholder user or use an existing one
    let systemUser = await prisma.user.findFirst({
      where: { email: 'system@workadventure.local' },
    });

    if (!systemUser) {
      systemUser = await prisma.user.create({
        data: {
          uuid: '00000000-0000-0000-0000-000000000000',
          email: 'system@workadventure.local',
          name: 'System',
        },
      });
      console.log('✓ Created system user');
    }

    // Create default universe
    universe = await prisma.universe.create({
      data: {
        slug: 'default',
        name: 'Default Universe',
        description: 'Default universe for WorkAdventure',
        ownerId: systemUser.id,
        isPublic: true,
      },
    });
    console.log('✓ Created default universe');

    // Create default world
    world = await prisma.world.create({
      data: {
        universeId: universe.id,
        slug: 'default',
        name: 'Default World',
        description: 'Default world for WorkAdventure',
        isPublic: true,
      },
    });
    console.log('✓ Created default world');
  }

  if (!room) {
    const worldId = world.id;
    try {
      room = await reserveRoomAddress(prisma, universe.slug, world.slug, 'default', tx => tx.room.create({
        data: {
          worldId,
          slug: 'default',
          name: 'Default Room',
          description: 'Default room with the default map',
          mapUrl: defaultMapUrl,
          isPublic: true,
          authenticationMandatory: false,
        },
      }));
      console.log('✓ Created default room with map:', defaultMapUrl);
    } catch (error) {
      if (!(error instanceof RoomAddressError)) throw error;
      // 409: the address is taken, and stays so. Anything else is worth running again.
      if (error.status !== 409) defaultRoomFailed = true;
      console.warn('Skipping default room:', error.message);
      return false;
    }
  } else if (!room.mapUrl) {
    const defaultRoom = {
      id: room.id, worldId: world.id, slug: 'default',
      world: { slug: 'default', universe: { slug: 'default' } },
    };
    const updated = await prisma.room.updateMany({
      where: { ...defaultRoom, mapUrl: room.mapUrl },
      data: { mapUrl: defaultMapUrl },
    });
    if (updated.count) console.log('✓ Updated default room with map:', defaultMapUrl);
    // Another seed or an editor may have selected the map first. Discover against
    // the current selection only while this is still the default room.
    room = await prisma.room.findUnique({ where: defaultRoom });
    if (!room?.mapUrl) {
      console.warn('Skipping storage setup because the default room changed.');
      return false;
    }
  } else {
    console.log('✓ Default room already exists');
  }

  // Create WAM file in map-storage if configured
  const publicMapStorageUrl = process.env.PUBLIC_MAP_STORAGE_URL;
  const mapStorageApiToken = process.env.MAP_STORAGE_API_TOKEN;
  const playUrl = process.env.PLAY_URL;
  
  // Ensure universe, world, and room are defined before using them
  if (!universe || !world || !room) {
    throw new Error('Failed to create or find universe, world, or room during seeding');
  }

  if (publicMapStorageUrl && mapStorageApiToken && playUrl) {
    try {
      const addresses = roomWamAddresses(
        publicMapStorageUrl, new URL(playUrl).hostname, universe.slug, world.slug, room.slug, room.wamUrl
      );
      const existing = await findRoomWam(publicMapStorageUrl, mapStorageApiToken, addresses);
      if (!existing) {
        await createWamFile(prisma, room, publicMapStorageUrl, addresses[0].path, mapStorageApiToken, playUrl);
        console.log('✓ Room map ready:', addresses[0].url);
      } else {
        // WAM exists, update room with the URL
        await prisma.room.update({
          where: discoveryBinding(room, existing.url, universe.slug, world.slug, existing.url !== addresses[0].url),
          data: { wamUrl: existing.url },
        });
        console.log('✓ WAM file already exists in map-storage, updated room with URL');
      }
    } catch (wamError) {
      console.warn('⚠️  Failed to create WAM file during seeding (will be created on first access):', wamError instanceof Error ? wamError.message : String(wamError));
    }
  } else {
    console.log('ℹ️  Map-storage not configured, WAM file will be created on first room access');
  }

  return true;
}

async function main() {
  console.log('🌱 Starting database seed...');
  const hasDefaultRoom = await seedDefaultRoom();

  // These catalogs are independent of the default room and map storage.
  await seedRoomTemplates();

  // Seed default avatar catalog (woka textures + companions)
  console.log('🌱 Seeding avatar catalog...');
  try {
    const { main: seedAvatarCatalog } = await import('./seed-avatar-catalog');
    await seedAvatarCatalog();
  } catch (avatarErr) {
    console.warn('⚠️  Failed to seed avatar catalog:', avatarErr instanceof Error ? avatarErr.message : String(avatarErr));
  }

  if (defaultRoomFailed) {
    // The catalogs above are seeded. Fail the run so that it is not taken for a complete one.
    console.error('❌ The default room was not created. Run the seed again once map-storage answers.');
    process.exitCode = 1;
    return;
  }
  console.log('✅ Database seed completed successfully!');
  if (hasDefaultRoom) console.log(`   Default room URL: /@/default/default/default`);
}

/**
 * Seed room templates, categories, and maps
 * Idempotent - can be run multiple times safely
 */
async function seedRoomTemplates() {
  console.log('🌱 Seeding room templates...');

  // Define categories (without id - let Prisma generate UUIDs)
  const categories = [
    {
      slug: 'empty',
      name: 'Empty',
      description: 'Neutral starting points with minimal assumptions.',
      icon: '⬜',
      order: 5,
    },
    {
      slug: 'work',
      name: 'Work',
      description: 'Rooms designed for focused productivity and real operations.',
      icon: '🛠️',
      order: 2,
    },
    {
      slug: 'social',
      name: 'Meet',
      description: 'Casual spaces for community interaction and belonging.',
      icon: '💬',
      order: 3,
    },
    {
      slug: 'knowledge',
      name: 'Learn',
      description: 'Learning, teaching, and structured attention spaces.',
      icon: '🧠',
      order: 1,
    },
    {
      slug: 'event',
      name: 'Events',
      description: 'Spaces built for shared moments and broadcast-style experiences.',
      icon: '🎤',
      order: 4,
    },
  ];

  // Seed categories
  // First, delete existing categories with slug-based IDs to ensure clean UUIDs
  const existingCategories = await prisma.roomTemplateCategory.findMany({
    where: {
      slug: {
        in: categories.map(c => c.slug),
      },
    },
  });
  
  // Delete categories that have non-UUID IDs (slug-based IDs)
  for (const existing of existingCategories) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(existing.id)) {
      await prisma.roomTemplateCategory.delete({
        where: { id: existing.id },
      });
    }
  }
  
  // Now upsert categories (Prisma will generate UUIDs)
  for (const catData of categories) {
    await prisma.roomTemplateCategory.upsert({
      where: { slug: catData.slug },
      update: {
        name: catData.name,
        description: catData.description,
        icon: catData.icon,
        order: catData.order,
      },
      create: catData,
    });
  }
  console.log(`✓ Seeded ${categories.length} categories`);

  // Define templates
  const templates = [
    {
      id: 'tpl-empty-room',
      slug: 'empty-room',
      name: 'Empty Room',
      shortDescription: 'Absolute freedom with no predefined layout.',
      philosophy: 'Nothing is wrong here because nothing is defined.',
      purpose: 'Provide a neutral canvas for any idea.',
      whoItsFor: 'Builders, artists, thinkers, experimental users',
      typicalUseCases: ['First room in a world', 'Creative experiments', 'Private thinking', 'Ritual or meditation'],
      visibility: 'public',
      isFeatured: true,
      categorySlug: 'empty',
      authorId: 'author-universe-core',
    },
    {
      id: 'tpl-work-room',
      slug: 'work-room',
      name: 'Work Room',
      shortDescription: 'Structured space for real work and paid roles.',
      philosophy: 'Work becomes visible when presence has shape.',
      purpose: 'Enable focused productivity and operational flow.',
      whoItsFor: 'Teams, staff, operators, paid contributors',
      typicalUseCases: ['Support desks', 'Remote jobs', 'Shift-based work', 'Operations rooms'],
      visibility: 'public',
      isFeatured: true,
      categorySlug: 'work',
      authorId: 'author-studio-atlas',
    },
    {
      id: 'tpl-social-room',
      slug: 'social-room',
      name: 'Social Room',
      shortDescription: 'Low-pressure space for conversation and hanging out.',
      philosophy: "Belonging doesn't need instruction.",
      purpose: 'Encourage organic social interaction.',
      whoItsFor: 'Communities, creators, informal groups',
      typicalUseCases: ['Lounges', 'Hangouts', 'After-events', 'Community rooms'],
      visibility: 'public',
      isFeatured: false,
      categorySlug: 'social',
      authorId: 'author-universe-core',
    },
    {
      id: 'tpl-knowledge-room',
      slug: 'knowledge-room',
      name: 'Knowledge Room',
      shortDescription: 'Presentation-oriented learning environment.',
      philosophy: 'Knowledge flows where attention is respected.',
      purpose: 'Support teaching, learning, and mentorship.',
      whoItsFor: 'Students, teachers, mentors, researchers',
      typicalUseCases: ['Lectures', 'Study groups', 'Workshops', 'Mentorship sessions'],
      visibility: 'public',
      isFeatured: false,
      categorySlug: 'knowledge',
      authorId: 'author-universe-core',
    },
    {
      id: 'tpl-event-room',
      slug: 'event-room',
      name: 'Event Room',
      shortDescription: 'Stage-focused room for shared moments.',
      philosophy: 'Moments matter when everyone faces the same direction.',
      purpose: 'Host talks, launches, and town halls.',
      whoItsFor: 'Hosts, speakers, audiences',
      typicalUseCases: ['Talks', 'Town halls', 'Product launches', 'Performances'],
      visibility: 'public',
      isFeatured: true,
      categorySlug: 'event',
      authorId: 'author-studio-atlas',
    },
  ];

  // Seed templates
  for (const tplData of templates) {
    const category = await prisma.roomTemplateCategory.findUnique({
      where: { slug: tplData.categorySlug },
    });

    if (!category) {
      console.warn(`⚠️  Category ${tplData.categorySlug} not found, skipping template ${tplData.slug}`);
      continue;
    }

    // Remove 'id' and 'categorySlug' from templateData - Prisma will generate UUID for id
    const { categorySlug, id, ...templateData } = tplData;
    await prisma.roomTemplate.upsert({
      where: { slug: tplData.slug },
      update: {
        name: templateData.name,
        shortDescription: templateData.shortDescription,
        philosophy: templateData.philosophy,
        purpose: templateData.purpose,
        whoItsFor: templateData.whoItsFor,
        typicalUseCases: templateData.typicalUseCases,
        visibility: templateData.visibility,
        isFeatured: templateData.isFeatured,
        authorId: templateData.authorId,
        categoryId: category.id,
      },
      create: {
        ...templateData,
        categoryId: category.id,
      },
    });
  }
  console.log(`✓ Seeded ${templates.length} templates`);

  // Define template maps
  // Note: IDs are auto-generated by Prisma as UUIDs, so we don't set them here
  // A change to a map here also needs a migration: production does not run this seed.
  const mapsBase = 'https://bawes-universe.github.io/universe-maps';
  const templateMaps = [
    {
      templateSlug: 'empty-room',
      slug: 'default',
      name: 'Empty Room',
      tagline: 'Build it yourself',
      description: 'Minimal orthogonal room with spawn point only.',
      mapUrl: `${mapsBase}/universe-empty.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/empty-island.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-universe-core',
      order: 0,
    },
    {
      templateSlug: 'work-room',
      slug: 'maker-workshop',
      name: 'Maker Workshop',
      tagline: 'Benches and side rooms',
      description: 'An open workshop floor with benches and side rooms.',
      mapUrl: `${mapsBase}/templates/2026-10-11-path-repairs/workshop-walkability-r3-review2/map32/map.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/maker-workshop.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-studio-atlas',
      recommendedWorldTags: ['staff', 'admin'],
      order: 0,
    },
    {
      templateSlug: 'work-room',
      slug: 'mission-control',
      name: 'Mission Control',
      tagline: 'Wall of screens and desks',
      description: 'A control room with a wall of screens and rows of desks.',
      mapUrl: `${mapsBase}/templates/2026-10-11-r1/operations/map32/map.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/mission-control.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-studio-atlas',
      order: 1,
    },
    {
      templateSlug: 'social-room',
      slug: 'lantern-souk',
      name: 'Lantern Souk',
      tagline: 'Market square at dusk',
      description: 'A market square at dusk with stalls around a fountain.',
      mapUrl: `${mapsBase}/templates/2026-10-11-path-repairs/souk-floor-r8b/map32/lantern-souk-bazaar-r5.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/lantern-souk.jpg`,
      sizeLabel: 'Large',
      authorId: 'author-universe-core',
      order: 0,
    },
    {
      templateSlug: 'social-room',
      slug: 'tea-garden',
      name: 'Tea Garden',
      tagline: 'Tables by the water',
      description: 'Tables by the water, a tea pavilion and a gazebo.',
      mapUrl: `${mapsBase}/templates/2026-10-11-r1/waterside-cafe/willow-quay-tea-garden.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/tea-garden.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-universe-core',
      order: 1,
    },
    {
      templateSlug: 'knowledge-room',
      slug: 'olive-academy',
      name: 'Olive Academy',
      tagline: 'Classroom and study rooms',
      description: 'A classroom with rows of seats, two study rooms and a courtyard.',
      mapUrl: `${mapsBase}/templates/2026-10-11-path-repairs/academy-floor-r7/map32/map.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/olive-academy.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-universe-core',
      order: 0,
    },
    {
      templateSlug: 'knowledge-room',
      slug: 'quiet-observatory',
      name: 'Quiet Observatory',
      tagline: 'Telescope hall and desks',
      description: 'A telescope hall with desks on one side and seats on the other.',
      mapUrl: `${mapsBase}/templates/2026-10-11-r1/research-observatory/map32/map.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/quiet-observatory.jpg`,
      sizeLabel: 'Medium',
      authorId: 'author-universe-core',
      order: 1,
    },
    {
      templateSlug: 'event-room',
      slug: 'auditorium',
      name: 'Auditorium',
      tagline: 'Room for a crowd',
      description: 'An open stone square with room for a crowd.',
      mapUrl: `${mapsBase}/universe-empty.tmj`,
      previewImageUrl: `${mapsBase}/templates/previews/empty-island.jpg`,
      sizeLabel: 'Large',
      authorId: 'author-studio-atlas',
      order: 0,
    },
  ];

  // Seed template maps
  for (const mapData of templateMaps) {
    const template = await prisma.roomTemplate.findUnique({
      where: { slug: mapData.templateSlug },
    });

    if (!template) {
      console.warn(`⚠️  Template ${mapData.templateSlug} not found, skipping map ${mapData.slug}`);
      continue;
    }

    const { templateSlug, recommendedWorldTags, ...mapFields } = mapData;
    
    // Check if a map with this slug already exists
    const existing = await prisma.roomTemplateMap.findUnique({
      where: {
        templateId_slug: {
          templateId: template.id,
          slug: mapData.slug,
        },
      },
    });
    
    if (existing) {
      // If it exists with a slug-based ID, delete it first so we can create a new one with a UUID
      if (existing.id.startsWith('map-')) {
        console.log(`  Deleting map with slug-based ID: ${existing.id}`);
        await prisma.roomTemplateMap.delete({
          where: { id: existing.id },
        });
        // Fall through to create new record with UUID
      } else {
        // If it already has a UUID, just update it
        await prisma.roomTemplateMap.update({
          where: { id: existing.id },
          data: {
            name: mapFields.name,
            tagline: mapFields.tagline,
            description: mapFields.description,
            mapUrl: mapFields.mapUrl,
            previewImageUrl: mapFields.previewImageUrl,
            sizeLabel: mapFields.sizeLabel,
            authorId: mapFields.authorId,
            order: mapFields.order,
            recommendedWorldTags: recommendedWorldTags || [],
          },
        });
        continue; // Skip to next map - already updated
      }
    }
    
    // Create new record (will get auto-generated UUID)
    await prisma.roomTemplateMap.create({
      data: {
        ...mapFields,
        templateId: template.id,
        recommendedWorldTags: recommendedWorldTags || [],
      },
    });
  }
  console.log(`✓ Seeded ${templateMaps.length} template maps`);
  console.log('✅ Room templates seeding completed!');
}

main()
  .catch((e) => {
    console.error('❌ Error seeding database:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

