import { PageHeader } from '../../../components/ds';

export const metadata = { title: 'How to design a good map' };

const PARTS: { title: string; points: string[] }[] = [
  {
    title: 'So it opens at all',
    points: [
      'Make it in Tiled with square 32 × 32 tiles, not isometric, and save it as a .tmj (JSON) file.',
      'Embed every tileset in the map. Separate tileset files do not open.',
      'Add an object layer named floorLayer. People are drawn on it; layers above it are drawn over them.',
      'Put the map and its pictures on an https address that lets other sites load them.',
    ],
  },
  {
    title: 'So people can walk in it',
    points: [
      'Mark where people arrive with a layer named start.',
      'Give walls and furniture tiles the true/false property collides, or people walk through them.',
      'Keep paths and doorways at least two tiles wide, so they are easy on a phone.',
      'Put where people arrive in the open, not behind the phone buttons at the top or bottom.',
    ],
  },
  {
    title: 'So it is quick to load',
    points: [
      'Use as few picture files as you can, and remove the ones the map no longer uses.',
      'Keep the whole map, pictures and sounds together, well under 30 MB.',
      'Credit whoever made the art and the sound, and use only what you may use.',
    ],
  },
  {
    title: 'Before people can pick it',
    points: [
      'Add it here: Universe checks that every picture loads and draws its picture.',
      'Walk through it on a computer and on a phone. Hide it if anything is off.',
    ],
  },
];

export default function MapGuidePage() {
  return (
    <div className="space-y-6">
      <PageHeader kind="map" title="How to design a good map" />
      <div className="grid gap-4 md:grid-cols-2">
        {PARTS.map((part) => (
          <section key={part.title} className="rounded-[18px] border bg-card p-5">
            <h2 className="mb-3 text-lg font-bold">{part.title}</h2>
            <ul className="grid list-disc gap-2 pl-5 text-sm text-foreground/85">
              {part.points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
