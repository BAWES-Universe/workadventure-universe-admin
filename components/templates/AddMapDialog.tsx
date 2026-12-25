'use client';

/**
 * "Add a map": paste its address. The map and every picture it needs are loaded in this browser, the picture people
 * see is drawn from them, and then you give it a name and a category.
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { drawMapPicture, fileName, MapReadError, readMap } from '@/lib/map-picture';
import { addressFromName } from '@/lib/drafts';

export interface MapTemplateChoice {
  /** The template a map in this category is added to. */
  templateId: string;
  category: string;
}

/** A key for the map among its template's: the time on the end keeps it apart, so a long name is what gets cut. */
function mapSlug(title: string) {
  const suffix = `-${Date.now().toString(36)}`;
  return `${(addressFromName(title) || 'map').slice(0, 100 - suffix.length)}${suffix}`;
}

type Step =
  | { at: 'address'; problem?: string }
  | { at: 'checking' }
  | { at: 'missing'; files: string[] }
  | { at: 'ready'; picture: Blob | null; preview: string | null };

export function AddMapDialog({
  open,
  onOpenChange,
  choices,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  choices: MapTemplateChoice[];
  onAdded: () => void;
}) {
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [step, setStep] = useState<Step>({ at: 'address' });
  const [saving, setSaving] = useState(false);
  const [saveProblem, setSaveProblem] = useState<string | null>(null);
  // A check still running when the dialog closes or the address changes must not come back.
  const run = useRef(0);

  useEffect(() => {
    if (open) return;
    run.current += 1;
    setAddress('');
    setName('');
    setTemplateId('');
    setStep({ at: 'address' });
    setSaving(false);
    setSaveProblem(null);
  }, [open]);

  const preview = step.at === 'ready' ? step.preview : null;
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);

  async function check() {
    const mine = (run.current += 1);
    const url = address.trim();
    if (!/^https:\/\//i.test(url)) {
      setStep({ at: 'address', problem: 'The address must start with https://.' });
      return;
    }
    setStep({ at: 'checking' });
    try {
      const read = await readMap(url);
      const { picture, missing } = await drawMapPicture(read, url);
      if (mine !== run.current) return;
      if (read.name) setName((current) => current || read.name!);
      setStep(missing.length ? { at: 'missing', files: missing } : { at: 'ready', picture, preview: picture ? URL.createObjectURL(picture) : null });
    } catch (error) {
      if (mine !== run.current) return;
      setStep({ at: 'address', problem: error instanceof MapReadError ? error.message : 'Universe could not check that map. Try again.' });
    }
  }

  async function add(hidden: boolean) {
    setSaving(true);
    setSaveProblem(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const template = templateId || choices[0]?.templateId;
      const title = name.trim();
      let previewImageUrl: string | null = null;
      if (step.at === 'ready' && step.picture) {
        const upload = new FormData();
        upload.append('file', new File([step.picture], 'map.jpg', { type: 'image/jpeg' }));
        upload.append('templateId', template);
        const response = await authenticatedFetch('/api/admin/templates/maps/upload-image', { method: 'POST', body: upload });
        if (!response.ok) throw new Error('The picture could not be saved. Try again.');
        previewImageUrl = (await response.json()).url;
      }
      const response = await authenticatedFetch('/api/admin/templates/maps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          templateId: template,
          // The key only has to differ from the template's other maps.
          slug: mapSlug(title),
          name: title,
          mapUrl: address.trim(),
          previewImageUrl,
          isActive: !hidden,
        }),
      });
      if (!response.ok) throw new Error((await response.json()).error || 'The map could not be added.');
      onAdded();
      onOpenChange(false);
    } catch (error) {
      setSaveProblem(error instanceof Error ? error.message : 'The map could not be added.');
    } finally {
      setSaving(false);
    }
  }

  const nameAndCategory = (
    <>
      <div className="grid gap-2">
        <Label htmlFor="add-map-name">Name</Label>
        <Input id="add-map-name" className="h-11" maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="add-map-category">Category</Label>
        <Select value={templateId || choices[0]?.templateId} onValueChange={setTemplateId}>
          <SelectTrigger id="add-map-category" className="h-11">
            <SelectValue placeholder="Pick a category" />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => (
              <SelectItem key={choice.templateId} value={choice.templateId}>
                {choice.category}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );

  return (
    // Stays open while saving, so that an earlier save cannot close or clear a later map.
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a map</DialogTitle>
          <DialogDescription>Universe takes the picture and checks that everything loads.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (step.at === 'ready') {
              if (name.trim() && choices.length) void add(false);
            }
            else void check();
          }}
        >
          {/* Nothing changes under a save that is on its way. */}
          <fieldset disabled={saving} className="contents">
          <div className="grid gap-2">
            <Label htmlFor="add-map-address">Map address</Label>
            <Input
              id="add-map-address"
              className="h-11"
              inputMode="url"
              placeholder="https://example.org/maps/library.tmj"
              value={address}
              onChange={(event) => {
                run.current += 1;
                setAddress(event.target.value);
                setStep({ at: 'address' });
              }}
            />
          </div>

          <div role="status" className="grid gap-2">
            {step.at === 'address' && step.problem && <p className="text-sm text-destructive">{step.problem}</p>}
            {step.at === 'checking' && (
              <p className="flex items-center gap-3 text-sm">
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                Loading the map and all its pictures
              </p>
            )}
            {step.at === 'missing' && (
              <>
                <p className="text-sm text-destructive">
                  {step.files.length === 1 ? '1 of the map’s pictures does' : `${step.files.length} of the map’s pictures do`} not load, so people would see holes.
                </p>
                <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {step.files.slice(0, 8).map(fileName).join(' · ')}
                  {step.files.length > 8 && ` · and ${step.files.length - 8} more`}
                </p>
              </>
            )}
            {step.at === 'ready' && (
              <>
                {step.preview && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={step.preview} alt="The map" className="aspect-[16/10] w-full rounded-xl object-cover" />
                )}
                <p className="text-sm text-emerald-400">Everything loads. This is the picture people will see.</p>
              </>
            )}
          </div>

          {(step.at === 'ready' || step.at === 'missing') && nameAndCategory}
          {saveProblem && <p className="text-sm text-destructive">{saveProblem}</p>}

          {step.at === 'ready' ? (
            <Button type="submit" className="h-12 rounded-full" disabled={saving || !choices.length || !name.trim()}>
              {saving ? 'Adding…' : 'Add to the list'}
            </Button>
          ) : (
            <div className="grid gap-2">
              <Button type="submit" className="h-12 rounded-full" disabled={step.at === 'checking' || !address.trim()}>
                {step.at === 'missing' ? 'Try again' : 'Check it'}
              </Button>
              {step.at === 'missing' && (
                <Button type="button" variant="outline" className="h-12 rounded-full" disabled={saving || !choices.length || !name.trim()} onClick={() => void add(true)}>
                  Add it, but don&apos;t show it yet
                </Button>
              )}
            </div>
          )}
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
