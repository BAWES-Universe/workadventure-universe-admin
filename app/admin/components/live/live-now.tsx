'use client';

import Link from 'next/link';
import { useContext, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, EyeOff } from 'lucide-react';
import type { LiveStatus, LivePlace, LiveView } from '@/lib/live-presence';
import { cn } from '@/lib/utils';
import { WorkAdventureContext } from '../../workadventure-context';
import { useLive } from '../../hooks/use-live';
import { Context, NameGlyph, Place, SectionHeader } from '../ds';
import { PersonSheet } from '../person-sheet';
import { WokaAvatar } from '../profile-card';
import { DoorEnterIcon } from './door-enter-icon';
import { useScrollRow } from '../orbit/scroll-row';
import styles from './live.module.css';

/**
 * Live now: the rooms with people in them right now, and who is where. Only rooms you could enter, only people who
 * share where they are. Left out entirely while the game can't say, rather than claiming nobody is online.
 */

const STATUS_LABEL: Record<LiveStatus, string> = { online: 'Online', busy: 'Busy', away: 'Away' };
const STATUS_AR: Record<LiveStatus, string> = { online: 'متصل', busy: 'مشغول', away: 'بعيد' };
const listen = (notify: () => void) => {
  window.addEventListener('languagechange', notify);
  return () => window.removeEventListener('languagechange', notify);
};
const FACES = 4;
const EVERYWHERE = 'everywhere';
const FRIENDS = 'friends';

type Layout =
  /** Space: rooms beside People online on a wide screen, above them otherwise. */
  | 'space'
  /** Orbit home, wide: a column of its own beside Here and Recently visited. */
  | 'home-column'
  /** Orbit home, narrow: rooms only, under Here; nothing when nobody is around. */
  | 'home-inline'
  /** The Live now page: everything. */
  | 'all';

type Person = LiveView['people'][number];

/** Goes to a room: straight there inside the game, its page otherwise. */
function useVisit() {
  const wa = useContext(WorkAdventureContext);
  const ready = Boolean(wa?.isReady);
  return {
    ready,
    visit: (playPath: string) =>
      wa?.navigateToRoom(playPath).catch((error) => console.error('[Live] Could not go to the room:', error)),
  };
}

function Dot({ status, arabic = false }: { status: LiveStatus; arabic?: boolean }) {
  return <i className={styles.dot} data-status={status} title={(arabic ? STATUS_AR : STATUS_LABEL)[status]} aria-hidden="true" />;
}

function VisitButton({
  place,
  label,
  className,
}: {
  place: Pick<LivePlace, 'roomId' | 'name' | 'playPath'>;
  label: string;
  className: string;
}) {
  const { ready, visit } = useVisit();
  const children = (
    <>
      {className === styles.go && <DoorEnterIcon size={14} />}
      {label}
    </>
  );
  return ready ? (
    <button
      type="button"
      className={cn('orbit-press', className)}
      onClick={() => visit(place.playPath)}
      aria-label={`${label}: ${place.name}`}
    >
      {children}
    </button>
  ) : (
    <Link href={`/admin/rooms/${place.roomId}`} className={cn('orbit-press', className)} aria-label={`${label}: ${place.name}`}>
      {children}
    </Link>
  );
}

function PlaceCard({ place, friendsOnly = false, rtl }: { place: LivePlace; friendsOnly?: boolean; rtl: boolean }) {
  const faces = place.people.slice(0, FACES);
  // Friends view: the faces are your friends, so the rest of the room isn't counted as "more" of them.
  const more = friendsOnly ? Math.max(0, place.people.length - faces.length) : place.count - faces.length;
  return (
    <article className={styles.place} data-here={place.here || undefined} data-testid="live-place">
      <div className={styles.placeTop}>
        <div className={styles.placeText}>
          <h3 className={styles.name}>
            <NameGlyph kind="room" />
            <Link href={`/admin/rooms/${place.roomId}`} className={styles.cardLink}>
              {place.name}
            </Link>
          </h3>
          <div className={styles.ctx}>
            <Context parts={[{ label: place.universe.name, kind: 'universe' }, { label: place.world.name, kind: 'world' }]} />
          </div>
        </div>
        <span className={styles.count}>
          <Dot status="online" />
          {place.count} {rtl ? 'هنا' : 'here'}
        </span>
      </div>
      <div className={styles.placeBottom}>
        <span className={styles.stack}>
          {faces.map((person) => (
            <WokaAvatar key={person.uuid} layers={person.woka} name={person.name} size={34} tinted />
          ))}
          {more > 0 && <span className={styles.more}>+{more}</span>}
        </span>
        {place.bots > 0 && (
          <span className={styles.bot}>
            {botsText(place.bots)}
          </span>
        )}
        {place.here ? (
          <span className={styles.youHere}>{rtl ? 'أنت هنا' : 'You’re here'}</span>
        ) : (
          <VisitButton place={place} label={rtl ? 'زيارة' : 'Visit'} className={styles.action} />
        )}
      </div>
    </article>
  );
}

function PersonRow({ person, hereRoomId, onOpen, arabic }: { person: Person; hereRoomId: string | null; onOpen: () => void; arabic: boolean }) {
  const { place } = person;
  return (
    <li className={styles.person} data-testid="live-person">
      {/* The whole row opens their profile card; Go sits above it. */}
      <button type="button" className={styles.personOpen} onClick={onOpen} aria-haspopup="dialog">
        <WokaAvatar layers={person.woka} name={person.name} size={40} />
        <span className={styles.who}>
          <strong>
            <span>{person.name}</span>
            {person.you && <span className={styles.youTag}>{arabic ? 'أنت' : 'You'}</span>}
            <Dot status={person.status} arabic={arabic} />
            <span className="sr-only">{(arabic ? STATUS_AR : STATUS_LABEL)[person.status]}</span>
          </strong>
          <span className={styles.where}>
            <Place kind="room" label={place.name} /> · <Place kind="universe" label={place.universe.name} /> › <Place kind="world" label={place.world.name} />
          </span>
        </span>
      </button>
      {place.roomId === hereRoomId ? (
        <span className={styles.sameRoom}>{arabic ? 'هنا' : 'Here'}</span>
      ) : (
        <VisitButton place={place} label={arabic ? 'اذهب' : 'Go'} className={styles.go} />
      )}
    </li>
  );
}

function Chips({
  rtl,
  universes,
  value,
  onChange,
}: {
  rtl: boolean;
  universes: { id: string; name: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.chips} role="group" aria-label="Show">
      <button type="button" className={styles.chip} aria-pressed={value === EVERYWHERE} onClick={() => onChange(EVERYWHERE)}>
        {rtl ? 'كل الأماكن' : 'Everywhere'}
      </button>
      {universes.map((universe) => (
        <button
          key={universe.id}
          type="button"
          className={styles.chip}
          aria-pressed={value === universe.id}
          onClick={() => onChange(universe.id)}
        >
          {universe.name}
        </button>
      ))}
      <button type="button" className={styles.chip} aria-pressed={value === FRIENDS} onClick={() => onChange(FRIENDS)}>
        {rtl ? 'الأصدقاء' : 'Friends'}
      </button>
    </div>
  );
}

function Note({ arabic }: { arabic: boolean }) {
  return (
    <p className={styles.note}>
      <EyeOff size={13} aria-hidden="true" />
      <span>
        {arabic ? 'فقط من يشاركون موقعهم في الغرف التي يمكنك دخولها.' : 'Only people who share where they are, in rooms you can enter.'}{' '}
        <Link href="/admin/sharing">{arabic ? 'المشاركة' : 'Sharing'}</Link>
      </span>
    </p>
  );
}

/** "1 bot", "21 bots", kept on one line. */
export function botsText(bots: number): string {
  return `${bots}\u00a0${bots === 1 ? 'Brick' : 'Bricks'}`;
}

/** "A, B, C and D"; past four rooms, the first three and how many more. */
function roomNames(names: string[]): string {
  const shown = names.length > 4 ? names.slice(0, 3) : names;
  const rest = names.length - shown.length;
  const list = rest > 0 ? [...shown, `${rest} more`] : shown;
  return list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** Orbit's top line: how many people are live and in how many rooms, which rooms, and a few faces; opens Live now. Nothing when nobody is around. */
export function LiveStrip({ view }: { view: LiveView }) {
  const people = view.places.reduce((sum, place) => sum + place.count, 0);
  const bots = view.places.reduce((sum, place) => sum + place.bots, 0);
  if (view.places.length === 0 || people === 0) return null;
  const rooms = view.places.length;
  const faces = view.places.flatMap((place) => place.people).slice(0, 4);
  return (
    <Link href="/admin/live" className={cn('orbit-press', styles.strip)} data-testid="live-strip">
      <i className={styles.stripDot} aria-hidden="true" />
      <p className={styles.stripText}>
        <b>
          {people} {people === 1 ? 'person' : 'people'} live in {rooms} {rooms === 1 ? 'room' : 'rooms'}
        </b>
        <small>
          {roomNames(view.places.map((place) => place.name))}
          {bots > 0 && `\u00a0·\u00a0${botsText(bots)}`}
        </small>
      </p>
      <span className={styles.stripFaces} aria-hidden="true">
        {faces.map((person) => (
          <WokaAvatar key={person.uuid} layers={person.woka} name={person.name} size={26} tinted />
        ))}
        {people > faces.length && <span className={styles.more}>+{people - faces.length}</span>}
      </span>
      <ArrowUpRight size={18} className={styles.stripArrow} aria-hidden="true" />
    </Link>
  );
}

export function LiveNow({ layout }: { layout: Layout }) {
  const view = useLive();
  if (!view) return null;
  return <LiveNowView view={view} layout={layout} />;
}

/** The view itself, for a snapshot already in hand. */
export function LiveNowView({ view, layout }: { view: LiveView; layout: Layout }) {
  const arabic = useSyncExternalStore(
    listen,
    () => navigator.language.startsWith('ar') || document.documentElement.lang.startsWith('ar'),
    () => false,
  );
  const here = view.places.find((place) => place.here) ?? null;
  const universes = useMemo(() => {
    const seen = new Map<string, { id: string; name: string }>();
    for (const place of view.places) if (!seen.has(place.universe.id)) seen.set(place.universe.id, place.universe);
    return [...seen.values()];
  }, [view.places]);
  // On Orbit home, the universe you're in comes first; everywhere else, everywhere.
  const [picked, setPicked] = useState<string | null>(null);
  const [opened, setOpened] = useState<Person | null>(null);
  const filter = picked ?? (layout.startsWith('home') && here ? here.universe.id : EVERYWHERE);
  const active =
    filter === EVERYWHERE || filter === FRIENDS || universes.some((universe) => universe.id === filter) ? filter : EVERYWHERE;

  // Friends: only the rooms your friends are in, with only your friends on the cards, and only them under People online.
  const places =
    active === EVERYWHERE
      ? view.places
      : active === FRIENDS
        ? view.places.flatMap((place) => {
            const friends = place.people.filter((person) => person.friend);
            return friends.length > 0 ? [{ ...place, people: friends }] : [];
          })
        : view.places.filter((place) => place.universe.id === active);
  const people =
    active === EVERYWHERE
      ? view.people
      : active === FRIENDS
        ? view.people.filter((person) => person.friend)
        : view.people.filter((person) => person.place.universe.id === active);
  const total =
    active === FRIENDS ? people.length : places.reduce((sum, place) => sum + place.count, 0);
  const hereRoomId = here?.roomId ?? null;
  const empty = view.places.length === 0;

  const limit = layout === 'all' ? Infinity : layout === 'home-inline' ? 5 : 4;
  const peopleLimit = layout === 'all' ? Infinity : layout === 'home-column' ? 3 : 4;
  const scroll = useScrollRow(
    { en: 'live now', ar: 'مباشر الآن' },
    places.slice(0, limit).map(place => place.roomId).join('|'),
    layout === 'space' && places.length > 0,
  );
  if (empty && layout === 'home-inline') return null;

  const rtl = layout === 'space' && scroll.arabic;
  const seeAll = layout === 'all' ? null : { href: '/admin/live', label: rtl ? 'عرض الكل' : 'See all' };

  const placesSection = (
    <section className={styles.section} dir={rtl ? 'rtl' : undefined} aria-labelledby={`live-${layout}-heading`} data-testid="live-now">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <SectionHeader id={`live-${layout}-heading`} title={rtl ? 'مباشر الآن' : 'Live now'} count={total} action={seeAll} />
        </div>
        {scroll.arrows}
      </div>
      {!empty && <Chips rtl={rtl} universes={universes} value={active} onChange={setPicked} />}
      {empty ? (
        <p className={styles.empty}>Nobody is in a room you can enter right now. When people come in, they show up here.</p>
      ) : active === FRIENDS && places.length === 0 ? (
        <p className={styles.empty}>None of your friends are in a room you can enter right now. When one comes in, they show up here.</p>
      ) : (
        <div
          {...(layout === 'space' && scroll.rowProps)}
          className={layout === 'all' ? styles.placesGrid : layout === 'home-column' ? styles.places : cn(styles.placesScroll, layout === 'space' && scroll.edges)}
          data-wide-grid={layout === 'space' || undefined}
        >
          {places.slice(0, limit).map((place) => (
            <PlaceCard rtl={rtl} key={place.roomId} place={place} friendsOnly={active === FRIENDS} />
          ))}
        </div>
      )}
    </section>
  );

  if (layout === 'home-inline') return placesSection;

  // Nothing to list under Friends when none are online: the empty message above says so.
  const peopleSection = empty || (active === FRIENDS && people.length === 0) ? null : (
    <section className={styles.section} aria-labelledby={`people-${layout}-heading`} data-testid="people-online" dir={arabic ? 'rtl' : 'ltr'} lang={arabic ? 'ar' : 'en'}>
      <SectionHeader
        id={`people-${layout}-heading`}
        title={arabic ? 'المتصلون الآن' : 'People online'}
        count={people.length}
        action={layout === 'all' ? null : { href: '/admin/live#people', label: arabic ? 'عرض الكل' : 'See all' }}
      />
      {people.length === 0 ? (
        <p className={styles.empty}>{arabic ? 'لا يوجد هنا الآن سوى ضيوف وBricks.' : 'Only guests and Bricks here right now.'}</p>
      ) : (
        <ul className={styles.people} id={layout === 'all' ? 'people' : undefined}>
          {people.slice(0, peopleLimit).map((person) => (
            <PersonRow key={person.uuid} person={person} arabic={arabic} hereRoomId={hereRoomId} onOpen={() => setOpened(person)} />
          ))}
        </ul>
      )}
      <Note arabic={arabic} />
    </section>
  );

  // Outside People online, so a refresh that empties the list doesn't unmount an open card and bring it back later.
  const personSheet = (
    <PersonSheet
      person={opened}
      onClose={() => setOpened(null)}
      testId="live-person-sheet"
      description={opened && <>{STATUS_LABEL[opened.status]} · In {opened.place.name}</>}
    />
  );

  if (layout === 'home-column') {
    return (
      <aside className={styles.column} aria-label="Live now">
        {placesSection}
        {peopleSection}
        {personSheet}
      </aside>
    );
  }
  return (
    <div className={layout === 'space' ? styles.split : 'grid gap-8'}>
      {placesSection}
      {peopleSection}
      {personSheet}
    </div>
  );
}
